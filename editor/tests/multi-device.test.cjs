const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../src/js/transport.js'),'utf8');
const context={};vm.createContext(context);
vm.runInContext(source.slice(source.indexOf('function linuxRackPairs('),source.indexOf('function populateLinuxRacks(')),context);
const port=(id,kind,index)=>({deviceId:id,kind,index,name:'Eleven Rack:Eleven Rack Rig '+index+':0',desc:id});
test('two identical names group by physical identity, independent of port order',()=>{
 const pairs=context.linuxRackPairs([port('b','out',4),port('a','in',1),port('b','in',3),port('a','out',2)]);
 assert.equal(pairs.length,2);
 assert.equal(pairs.find(p=>p.id==='a').outs[0].index,2);
 assert.equal(pairs.find(p=>p.id==='b').ins[0].index,3);
});
test('UUID labels use enough characters to distinguish similar prefixes',()=>{
 context.rackUuidByDevice={a:'12345678-1000-4000-8000-000000000001',b:'12345678-2000-4000-8000-000000000002'};
 const pairs=context.linuxRackPairs([port('a','in',1),port('a','out',2),port('b','in',3),port('b','out',4)]);
 assert.match(pairs[0].label,/12345678-1/);
 assert.match(pairs[1].label,/12345678-2/);
 assert.match(pairs[0].fullLabel,/12345678-1000-4000-8000-000000000001/);
 delete context.rackUuidByDevice;
});
test('incomplete, ambiguous and external pairs cannot be selected',()=>{
 assert.equal(context.linuxRackPairs([port('a','in',1),port('b','out',2)]).length,0);
 assert.equal(context.linuxRackPairs([port('a','in',1),port('a','in',2),port('a','out',3)]).length,0);
 assert.equal(context.linuxRackPairs([{...port('a','in',1),name:'Eleven Rack External'},port('a','out',2)]).length,0);
});
test('device selector is hidden with one Rack and shown with two',()=>{
 const picker={style:{},appendChild(){}};
 const sandbox={document:{getElementById:()=>picker,createElement:()=>({})},bridgeInIdx:null,bridgeMidiReady:false,
   window:{electronAPI:{getSavedPorts:()=>new Promise(()=>{})}},clearTimeout(){},startupGateTimer:null};
 vm.createContext(sandbox);
 vm.runInContext(source.slice(source.indexOf('var rackPickerPending'),source.indexOf('async function switchLinuxRack')),sandbox);
 sandbox.populateLinuxRacks([port('a','in',1),port('a','out',2)]);
 assert.equal(picker.style.display,'none');
 sandbox.populateLinuxRacks([port('a','in',1),port('a','out',2),port('b','in',3),port('b','out',4)]);
 assert.equal(picker.style.display,'');
});
test('startup migrates a saved one-Rack pair without waiting for a device dialog',async()=>{
 const picker={style:{},appendChild(){}};
 const ports=[port('a','in',1),port('b','in',3),port('b','out',4),port('a','out',2)];
 let connected=null,dialogs=0;
 const sandbox={document:{getElementById:()=>picker,createElement:()=>({})},bridgeInIdx:null,bridgeMidiReady:false,
   bridgePorts:ports,hasCompletedInitialConnect:false,
   window:{electronAPI:{getSavedPorts:async()=>({inName:ports[0].name,outName:ports[3].name}),chooseRack:async()=>{dialogs++;return null;}}},
   clearTimeout(){},startupGateTimer:null,setStatus(){},finishPortSelection:(i,o)=>{connected=[i,o];}};
 vm.createContext(sandbox);
 vm.runInContext(source.slice(source.indexOf('var rackPickerPending'),source.indexOf('async function switchLinuxRack')),sandbox);
 sandbox.populateLinuxRacks(ports);
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(connected,[1,2]);assert.equal(dialogs,0);
});
test('saved UUID follows its Rack when USB locations are exchanged', async()=>{
 const picker={style:{},appendChild(){}}, ports=[port('usb:a','in',1),port('usb:a','out',2),port('usb:b','in',3),port('usb:b','out',4)];
 let connected=null,dialogs=0;
 const sandbox={document:{getElementById:()=>picker,createElement:()=>({})},bridgeInIdx:null,bridgeMidiReady:false,
   bridgePorts:ports,hasCompletedInitialConnect:false,
   window:{electronAPI:{getSavedPorts:async()=>({deviceId:'usb:a',deviceUuid:'uuid-b'}),
     probeRackUuid:async input=>({deviceId:input===1?'usb:a':'usb:b',uuid:input===1?'uuid-a':'uuid-b'}),
     chooseRack:async()=>{dialogs++;return null;}}},clearTimeout(){},startupGateTimer:null,setStatus(){},
   finishPortSelection:(i,o)=>{connected=[i,o];}};
 vm.createContext(sandbox);
 vm.runInContext(source.slice(source.indexOf('var rackPickerPending'),source.indexOf('async function switchLinuxRack')),sandbox);
 sandbox.populateLinuxRacks(ports);
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.deepEqual(connected,[3,4]); assert.equal(dialogs,0);
});
test('duplicate UUIDs do not silently select a Rack', async()=>{
 const picker={style:{},appendChild(){}}, ports=[port('a','in',1),port('a','out',2),port('b','in',3),port('b','out',4)];
 let connected=null, choices=null;
 const sandbox={document:{getElementById:()=>picker,createElement:()=>({})},bridgeInIdx:null,bridgeMidiReady:false,
   bridgePorts:ports,hasCompletedInitialConnect:false,
   window:{electronAPI:{getSavedPorts:async()=>({deviceId:'a',deviceUuid:'same'}),
     probeRackUuid:async input=>({deviceId:input===1?'a':'b',uuid:'same'}),
     chooseRack:async items=>{choices=items;return null;}}},clearTimeout(){},startupGateTimer:null,setStatus(){},
   finishPortSelection:(i,o)=>{connected=[i,o];}};
 vm.createContext(sandbox);
 vm.runInContext(source.slice(source.indexOf('var rackPickerPending'),source.indexOf('async function switchLinuxRack')),sandbox);
 sandbox.populateLinuxRacks(ports);
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(connected,null); assert.equal(choices.length,2);
});
