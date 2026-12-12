const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const {webcrypto, createHash} = require('node:crypto');

test('INFO decodes the UUID and clears it on disconnect', () => {
  const label = {title: '', removeAttribute() { this.title = ''; }};
  const context = {document: {getElementById: id => id === 'midi-label' ? label : null}};
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/js/user-ir.js'), 'utf8'), context);
  const uuid = [0x12,0x34,0x56,0x78,0x9a,0xbc,0x4d,0xef,0x81,0x23,0x45,0x67,0x89,0xab,0xcd,0xef];
  const packed = [];
  for (let i = 0; i < uuid.length; i += 7) {
    const group = uuid.slice(i, i + 7);
    packed.push(group.reduce((m, b, j) => m | ((b >> 7) << j), 0), ...group.map(b => b & 127));
  }
  context.handleUserIrMessage([0xf0,0x13,0x0b,0,0x12,0x79,0x60,0,1,1,25,3,1,0,1,...packed,0xf7]);
  assert.equal(context.userIrInfo.uuid, '12345678-9abc-4def-8123-456789abcdef');
  assert.equal(context.userIrInfo.build, 153);
  assert.equal(context.userIrInfo.ready, true);
  context.resetUserIr();
  assert.equal(context.userIrInfo, null);
  assert.equal(label.title, '');
});

test('record matches firmware integration test vector', async () => {
  const context = {crypto:webcrypto, TextEncoder}; vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/js/user-ir.js'), 'utf8'), context);
  const a=new Float32Array(1024), b=new Float32Array(1024); a[0]=0.25; b[0]=0.5;
  const record=await context.userIrRecord([a,b], 1, 'Test');
  assert.equal(record.length, 9216);
  assert.equal(createHash('sha256').update(record).digest('hex'), '6e54fa83940dbd2d84b2ae4b1928f966a829cbe88c243bef447111833323cceb');
});

test('BIN backup restores the original taps to a different slot and rejects corruption', async () => {
  const context={crypto:webcrypto,TextEncoder,TextDecoder}; vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/js/user-ir.js'), 'utf8'), context);
  const a=new Float32Array(1024), b=new Float32Array(1024); a[0]=0.25; a[43]=-0.125; b[0]=0.5;
  const original=await context.userIrRecord([a,b], 1, 'My IR');
  const backup=await context.userIrParseRecord(original);
  assert.equal(backup.name,'My IR'); assert.equal(backup.slot,1);
  const restored=await context.userIrRecord(backup.versions,7,backup.name);
  assert.equal(restored[8],7);
  assert.deepEqual(Array.from(restored.slice(512,8704)),Array.from(original.slice(512,8704)));
  await context.userIrParseRecord(restored,7);
  original[900]^=1;
  await assert.rejects(context.userIrParseRecord(original),/checksum/);
  await assert.rejects(context.userIrParseRecord(original.slice(0,200)),/valid User IR backup/);
});

test('custom cabinet mappings match hardware observations', () => {
  const context={}; vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/js/user-ir.js'), 'utf8'), context);
  context.userIrInfo={build:153};
  for (const [value,index] of [[0x62,4],[0x04,8],[0x26,12],[0x37,14],[0x3f,15]])
    assert.equal(context.userIrCabIndex(value),index);
});

test('upload sends 83 chunks and waits for the slot event', async () => {
  let cursor=0, chunks=0;
  const context={bridgeMidiReady:true,setTimeout,clearTimeout,document:{getElementById:()=>null}};
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/js/user-ir.js'), 'utf8'), context);
  context.userIrInfo={build:153};
  context.sendHex = hex => {
    const frame=hex.split(' ').map(x=>parseInt(x,16)), cmd=frame[6];
    let response=[];
    if (cmd===0x63) {
      const packed=frame.slice(7,-1); let length=0;
      for (let i=0;i<packed.length;i+=8) length+=Math.min(7,packed.length-i-1);
      cursor += length-2; chunks++; response=[cursor>>7,cursor&127];
    }
    setImmediate(() => {
      context.handleUserIrMessage([0xf0,0x13,0x0b,0,0x12,0x79,cmd,0,...response,0xf7]);
      if (cmd===0x64) context.handleUserIrMessage([0xf0,0x13,0x0b,0,2,0x79,0x6a,3,0,0,0xf7]);
    });
    return true;
  };
  await context.userIrStore(3,new Uint8Array(9216));
  assert.equal(chunks,83); assert.equal(cursor,9216);
});

test('slot backup reads and verifies the entire record', async () => {
  const context={crypto:webcrypto,TextEncoder,TextDecoder,bridgeMidiReady:true,setTimeout,clearTimeout};
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/js/user-ir.js'), 'utf8'), context);
  const a=new Float32Array(1024),b=new Float32Array(1024); a[0]=0.25; b[0]=0.5;
  const original=await context.userIrRecord([a,b], 1, 'Test');
  context.userIrRequest=async (command,payload) => {
    assert.equal(command,0x66); assert.equal(payload[0],1);
    const chunk=payload[1]*128+payload[2];
    return [payload[1],payload[2],...context.userIrPack(original.slice(chunk*112,Math.min(original.length,(chunk+1)*112)))];
  };
  assert.deepEqual(Array.from(await context.userIrRead(1)),Array.from(original));
  original[1000] ^= 1;
  await assert.rejects(context.userIrRead(1), /checksum/);
});

test('erase requires a successful slot completion event', async () => {
  const context={setTimeout,clearTimeout,bridgeMidiReady:true,document:{getElementById:()=>null}};
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/js/user-ir.js'), 'utf8'), context);
  context.userIrInfo={build:153};
  context.userIrRequest=async (command,payload) => {
    assert.equal(command,0x67); assert.equal(payload[0],2);
    context.handleUserIrMessage([0xf0,0x13,0x0b,0,2,0x79,0x6a,2,0,0,0xf7]);
    return [];
  };
  await context.userIrErase(2);
});

test('older or absent User IR protocol keeps stock cabinet and mic controls', () => {
  const cab={dataset:{value:'15'},value:'15'}, option={hidden:false,disabled:false};
  const label={title:'old',removeAttribute(){this.title='';}};
  const micOptions=Array.from({length:8},()=>({textContent:'slot',disabled:true}));
  const mic={querySelector(selector){const match=selector.match(/value="(\d+)"/); return match ? micOptions[Number(match[1])] : null;}};
  const micLabel={textContent:'IR slot'}, button={hidden:false}, row={hidden:false};
  const context={CAB_V0_TO_INDEX:{63:14},MIC_TYPE_NAMES:['Dynamic 7','Dynamic 57','Dynamic 409','Dynamic 421','Condenser 67','Condenser 87','Condenser 414','Ribbon 121'],document:{getElementById(id){
    if (id==='cab-type-select') return cab;
    if (id==='user-ir-cab-option') return option;
    if (id==='midi-label') return label;
    if (id==='mic-type-select') return mic;
    if (id==='mic-type-label') return micLabel;
    if (id==='user-ir-manage') return button;
    if (id==='user-ir-row') return row;
    return null;
  }}};
  button.addEventListener=()=>{};
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/js/user-ir.js'), 'utf8'), context);
  assert.equal(context.userIrSupported(),false);
  assert.equal(context.userIrCabIndex(63),14);
  assert.equal(context.userIrActive(),false);
  context.userIrInfo={build:153,uuid:'previous'};
  context.handleUserIrMessage([0xf0,0x13,0x0b,0,0x12,0x79,0x60,0,1,1,21,3,1,0,0,0xf7]);
  assert.equal(context.userIrInfo,null);
  assert.equal(option.hidden,true);
  assert.equal(option.disabled,true);
  assert.equal(label.title,'');
  assert.equal(button.hidden,true);
  assert.equal(row.hidden,true);
  assert.equal(micLabel.textContent,'Mic');
  assert.equal(micOptions[7].textContent,'Ribbon 121');
  assert.equal(micOptions.every(item=>!item.disabled),true);
  assert.equal(context.userIrCabIndex(63),14);
});

test('split MIDI SysEx is assembled and real-time bytes are ignored', () => {
  const source=fs.readFileSync(path.join(__dirname, '../src/js/transport.js'),'utf8');
  const from=source.indexOf('var midiSysExParts = []');
  const until=source.indexOf('\n}', source.indexOf('function collectMidiSysEx',from))+2;
  const context={}; vm.createContext(context); vm.runInContext(source.slice(from,until),context);
  assert.equal(context.collectMidiSysEx([0xf0,0x13,0x0b,0]).length,0);
  const result=context.collectMidiSysEx([0xf8,0x12,0x79,0x60,0xf7]);
  assert.deepEqual(Array.from(result[0]),[0xf0,0x13,0x0b,0,0x12,0x79,0x60,0xf7]);
});
