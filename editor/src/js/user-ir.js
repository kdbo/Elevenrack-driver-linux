/* User IR discovery uses the same Rig MIDI connection as the editor. */
var userIrInfo = null;
var userIrPending = null;
var userIrSlots = Array(8).fill(null);
var userIrGeneration = 0;
var userIrStoreEvent = null;
var userIrTransferActive = false;

// The custom User IR INFO protocol is documented for firmware 2.0.2,
// builds 150 onward. Identity build numbers are not ordered by release:
// stock 2.0.1 identifies as 0157 and custom 2.0.2 as 0153.
function userIrSupported() {
  return !!userIrInfo && userIrInfo.build >= 150;
}

function userIrPack(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 7) {
    const group = Array.from(bytes).slice(i, i + 7);
    out.push(group.reduce((m, b, j) => m | ((b >> 7) << j), 0));
    out.push(...group.map(b => b & 127));
  }
  return out;
}

function userIrUnpack(bytes) {
  const out=[];
  for (let i=0; i<bytes.length;) {
    const mask=bytes[i++];
    for (let bit=0; bit<7 && i<bytes.length; bit++) out.push(bytes[i++] | ((mask >> bit & 1) << 7));
  }
  return out;
}

function userIrRequest(command, payload = []) {
  if (!bridgeMidiReady || userIrPending) return Promise.reject(new Error('MIDI connection busy or unavailable'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { userIrPending = null; reject(new Error('User IR request timed out')); }, 3000);
    userIrPending = { command, resolve, reject, timer };
    const frame = [0xf0, 0x13, 0x0b, 0, 1, 0x79, command, ...userIrPack(payload), 0xf7];
    if (!sendHex(frame.map(b => b.toString(16).padStart(2, '0')).join(' '))) {
      clearTimeout(timer); userIrPending = null; reject(new Error('MIDI connection unavailable'));
    }
  });
}

async function userIrList() {
  if (!userIrSupported() || !userIrInfo.ready) throw new Error('User IR slots are not ready yet');
  const generation = userIrGeneration;
  const slots = [];
  for (let slot = 1; slot <= 8; slot++) {
    const body = await userIrRequest(0x61, [slot]);
    if (generation !== userIrGeneration || body.length < 7 || body[0] !== slot || body[6] > body.length - 7)
      throw new Error('Invalid slot reply or device changed');
    slots.push(body[1] ? String.fromCharCode(...body.slice(7, 7 + body[6])) : null);
  }
  userIrSlots = slots;
  userIrInfo.present = slots.reduce((mask, name, i) => mask | (name !== null ? 1<<i : 0), 0);
  userIrUpdateControls();
  return slots;
}

function userIrDecodeWav(buffer, channel) {
  const v = new DataView(buffer), tag = (p, n) => String.fromCharCode(...new Uint8Array(buffer, p, n));
  if (v.byteLength < 12 || tag(0, 4) !== 'RIFF' || tag(8, 4) !== 'WAVE') throw new Error('Choose a WAV file');
  let fmt = null, start = -1, size = 0;
  for (let p = 12; p + 8 <= v.byteLength;) {
    const type = tag(p, 4), n = v.getUint32(p + 4, true), end = p + 8 + n;
    if (end > v.byteLength) throw new Error('Truncated WAV file');
    if (type === 'fmt ' && n >= 16) {
      let format=v.getUint16(p+8,true);
      if (format === 0xfffe && n >= 40) format=v.getUint16(p+32,true);
      fmt = {format, channels:v.getUint16(p+10,true), rate:v.getUint32(p+12,true), align:v.getUint16(p+20,true), bits:v.getUint16(p+22,true)};
    }
    if (type === 'data') { start = p + 8; size = n; }
    p = end + (n & 1);
  }
  if (!fmt || start < 0 || ![1,2].includes(fmt.channels) || fmt.rate < 8000 || fmt.rate > 384000 ||
      ![1,3].includes(fmt.format) || ![16,24,32,64].includes(fmt.bits) ||
      (fmt.format === 1 && fmt.bits === 64) || (fmt.format === 3 && ![32,64].includes(fmt.bits)) ||
      fmt.align !== fmt.channels * fmt.bits / 8 || size % fmt.align) throw new Error('Unsupported WAV format');
  const samples = [], count = size / fmt.align, width = fmt.bits / 8;
  if (fmt.channels > 1 && !['left','right','mix'].includes(channel)) throw new Error('Choose a stereo channel');
  function read(pos) {
    if (fmt.format === 3) return fmt.bits === 32 ? v.getFloat32(pos,true) : v.getFloat64(pos,true);
    if (fmt.bits === 16) return v.getInt16(pos,true) / 32768;
    if (fmt.bits === 32) return v.getInt32(pos,true) / 2147483648;
    let x = v.getUint8(pos) | v.getUint8(pos+1)<<8 | v.getUint8(pos+2)<<16;
    if (x & 0x800000) x -= 0x1000000;
    return x / 8388608;
  }
  for (let i=0; i<count; i++) {
    const pos = start + i * fmt.align;
    const x = read(pos), y = fmt.channels > 1 ? read(pos + width) : x;
    const value = channel === 'right' ? y : channel === 'mix' ? (x+y)/2 : x;
    if (!Number.isFinite(value)) throw new Error('WAV contains non-finite samples');
    samples.push(value);
  }
  return {samples, rate:fmt.rate};
}

function userIrBessel(x) {
  let sum = 1, term = 1, k = 1;
  while (term > 1e-12 * sum) { term *= (x / (2*k)) ** 2; sum += term; k++; }
  return sum;
}

function userIrPrepare(samples, rate, keepLevel) {
  if (!samples.length || samples.some(x => !Number.isFinite(x))) throw new Error('Invalid or empty IR');
  const versions = [44100,48000].map(target => {
    const out = new Float64Array(1024), step = rate / target, cutoff = Math.min(target/rate, 1)*0.95;
    const half = 32/cutoff, norm = userIrBessel(9);
    for (let n=0; n<1024; n++) {
      if (target === rate) out[n] = samples[n] || 0;
      else if (n*step < samples.length) {
        const t=n*step, first=Math.max(0,Math.ceil(t-half)), last=Math.min(samples.length-1,Math.floor(t+half));
        for (let k=first; k<=last; k++) {
          const d=t-k, r=d/half; if (Math.abs(r)>=1) continue;
          const a=Math.PI*cutoff*d, sinc=Math.abs(a)<1e-12 ? 1 : Math.sin(a)/a;
          out[n] += samples[k]*cutoff*sinc*userIrBessel(9*Math.sqrt(1-r*r))/norm;
        }
        out[n] *= step;
      }
      if (n>=960) out[n] *= 0.5*(1+Math.cos(Math.PI*(n-959)/64));
    }
    const energy=out.reduce((sum,x)=>sum+x*x,0);
    if (!(energy>0) || !Number.isFinite(energy)) throw new Error('IR is silent or invalid in its first 1024 taps');
    return {out, energy};
  });
  const gain = keepLevel ? 1 : Math.pow(versions[0].energy * versions[1].energy, -0.25);
  const result=versions.map(v => Float32Array.from(v.out, x => x*gain));
  if (result.some(v => v.some(x => !Number.isFinite(x)) || !v.some(x => x !== 0))) throw new Error('IR is out of range after conversion');
  return result;
}

async function userIrRecord(versions, slot, name) {
  if (!/^[\x20-\x7e]{1,31}$/.test(name) || slot<1 || slot>8) throw new Error('Name must contain 1–31 printable ASCII characters');
  const record = new Uint8Array(9216); record.fill(255);
  const view = new DataView(record.buffer), bytes = s => new TextEncoder().encode(s);
  record.set(bytes('ERIRN001'),0); record[8]=slot;
  view.setBigUint64(9,1n,true); record.fill(0,17,49); record.set(bytes(name),17);
  for (let i=0; i<2; i++) {
    for (let n=0; n<1024; n++) { if (!Number.isFinite(versions[i][n])) throw new Error('Invalid converted IR'); view.setFloat32(512+i*4096+n*4,versions[i][n],true); }
    record.set(new Uint8Array(await crypto.subtle.digest('SHA-256',record.slice(512+i*4096,4608+i*4096))),49+i*32);
  }
  record.set(bytes('ERIRNC01'),8704);
  record.set(new Uint8Array(await crypto.subtle.digest('SHA-256',record.slice(0,512))),8712);
  return record;
}

// Slot backups contain already-prepared taps. Validate before offering them
// for upload, and rebuild the header for the chosen destination slot.
async function userIrParseRecord(record, expectedSlot) {
  if (!(record instanceof Uint8Array) || record.length !== 9216 ||
      new TextDecoder().decode(record.slice(0,8)) !== 'ERIRN001' ||
      record[8] < 1 || record[8] > 8 || (expectedSlot != null && record[8] !== expectedSlot) ||
      new TextDecoder().decode(record.slice(8704,8712)) !== 'ERIRNC01')
    throw new Error('Not a valid User IR backup');
  for (const [start,end,hashAt] of [[512,4608,49],[4608,8704,81],[0,512,8712]]) {
    const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',record.slice(start,end)));
    if (digest.some((byte,i) => byte !== record[hashAt+i])) throw new Error('User IR backup checksum failed');
  }
  const field=record.slice(17,49), zero=field.indexOf(0), nameBytes=field.slice(0,zero < 0 ? field.length : zero);
  const name=String.fromCharCode(...nameBytes);
  if (!/^[\x20-\x7e]{1,31}$/.test(name)) throw new Error('Invalid name in User IR backup');
  const view=new DataView(record.buffer,record.byteOffset,record.byteLength);
  const versions=[0,1].map(version => {
    const taps=new Float32Array(1024);
    for (let i=0; i<taps.length; i++) taps[i]=view.getFloat32(512+version*4096+i*4,true);
    if (taps.some(value => !Number.isFinite(value)) || !taps.some(value => value !== 0))
      throw new Error('Invalid audio data in User IR backup');
    return taps;
  });
  return {name, versions, slot:record[8]};
}

async function userIrStore(slot, record) {
  const generation = userIrGeneration;
  userIrStoreEvent = null;
  userIrTransferActive = true;
  try {
  await userIrRequest(0x62);
  for (let chunk=0; chunk<83; chunk++) {
    if (generation !== userIrGeneration) throw new Error('Device changed during upload');
    const body = await userIrRequest(0x63, [chunk >> 7, chunk & 127, ...record.slice(chunk*112, Math.min(record.length,(chunk+1)*112))]);
    if (body.length < 2 || (body[0]*128 + body[1]) !== Math.min(record.length, (chunk+1)*112)) throw new Error('Unexpected upload cursor');
  }
  await userIrRequest(0x64, [slot]);
  await userIrWaitForSlot(slot, generation);
  } finally { userIrTransferActive = false; }
}

async function userIrWaitForSlot(slot, generation) {
  const until = Date.now()+60000;
  while (Date.now() < until) {
    if (generation !== userIrGeneration) throw new Error('Device changed during storage');
    if (userIrStoreEvent && userIrStoreEvent.slot === slot) {
      if (userIrStoreEvent.result !== 0) throw new Error('Store failed (detail ' + userIrStoreEvent.detail + ')');
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 750));
    if (userIrStoreEvent && userIrStoreEvent.slot === slot) continue;
    const status = await userIrRequest(0x65);
    if (status.length < 3 || status[2] !== slot) continue;
    if (status[0] === 2) return;
    if (status[0] === 3 || status[0] === 4) throw new Error('Store failed (detail ' + status[1] + ')');
  }
  throw new Error('Store confirmation timed out; refresh the slot list before retrying');
}

async function userIrErase(slot) {
  const generation=userIrGeneration;
  userIrTransferActive=true; userIrStoreEvent=null;
  try { await userIrRequest(0x67,[slot]); await userIrWaitForSlot(slot,generation); }
  finally { userIrTransferActive=false; }
}

async function userIrRead(slot, progress) {
  const generation=userIrGeneration, output=new Uint8Array(9216), deadline=Date.now()+30000;
  userIrTransferActive=true;
  try {
    for (let chunk=0; chunk<83; chunk++) {
      let body;
      for (;;) {
        if (generation !== userIrGeneration) throw new Error('Device changed during read');
        try { body=await userIrRequest(0x66,[slot,chunk >> 7,chunk & 127]); break; }
        catch (error) {
          if (chunk !== 0 || error.status !== 1 || Date.now() >= deadline) throw error;
          await new Promise(resolve => setTimeout(resolve,200));
        }
      }
      const bytes=userIrUnpack(body.slice(2)), expected=Math.min(112,9216-chunk*112);
      if (body.length<2 || body[0]*128+body[1] !== chunk || bytes.length < expected) throw new Error('Invalid slot readback');
      output.set(bytes.slice(0,expected),chunk*112);
      if (progress) progress(chunk+1,83);
    }
    await userIrParseRecord(output,slot);
    return output;
  } finally { userIrTransferActive=false; }
}

function userIrDialog() {
  if (!userIrSupported()) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'user-ir-dialog';
  dialog.innerHTML = '<form method="dialog" class="ir-manager">' +
    '<header class="ir-header"><div><span class="ir-eyebrow">ELEVEN RACK · CABINET</span><h2>User IR library</h2><p id="ir-device"></p></div><button class="ir-close" value="close" aria-label="Close">×</button></header>' +
    '<div class="ir-table-wrap"><table class="ir-table"><thead><tr><th>Slot</th><th>Impulse response</th><th>Actions</th></tr></thead><tbody id="ir-rows"></tbody></table></div>' +
    '<section class="ir-upload-panel" id="ir-upload-panel" hidden><div class="ir-upload-heading"><strong id="ir-upload-title"></strong><button type="button" id="ir-cancel-upload">Cancel</button></div>' +
    '<div class="ir-upload-fields"><label>WAV or BIN file<input id="ir-file" type="file" accept=".wav,.bin,audio/wav,application/octet-stream"></label><label>Name<input id="ir-name" maxlength="31" placeholder="IR name"></label>' +
    '<label>Stereo channel<select id="ir-channel"><option value="mix">Mix L + R</option><option value="left">Left</option><option value="right">Right</option></select></label>' +
    '<label class="ir-check"><input id="ir-level" type="checkbox"> No normalization</label><button type="button" id="ir-upload" class="ir-primary">Upload to Rack</button></div></section>' +
    '<footer class="ir-footer"><div><p>Rigs remember a slot, so replacing its IR changes every rig that uses it.</p><span id="ir-status" role="status">Reading slots…</span></div><button type="button" id="ir-refresh">Refresh</button></footer></form>';
  document.body.append(dialog);
  const get = id => dialog.querySelector('#'+id), upload=get('ir-upload'), status=get('ir-status'), rows=get('ir-rows');
  const deviceGeneration=userIrGeneration;
  let chosenSlot=0, busy=false, slots=Array(8).fill(null), slotsLoaded=false, backup=null, fileGeneration=0;
  get('ir-device').textContent = userIrInfo.uuid ? 'Device ' + userIrInfo.uuid : 'Connected Eleven Rack';
  function setBusy(value) {
    busy=value; get('ir-refresh').disabled=value; dialog.querySelector('.ir-close').disabled=value;
    dialog.querySelectorAll('.ir-action, #ir-upload, #ir-cancel-upload').forEach(button => { button.disabled=value || !slotsLoaded || !!button.dataset.unavailable; });
  }
  function renderRows() {
    rows.replaceChildren();
    slots.forEach((name,i) => {
      const tr=document.createElement('tr'), number=document.createElement('td'), title=document.createElement('td'), actions=document.createElement('td');
      number.className='ir-number'; number.textContent=String(i+1).padStart(2,'0');
      title.className=name ? 'ir-slot-name' : 'ir-slot-empty'; title.textContent=name || (slotsLoaded ? 'Empty' : '—');
      actions.className='ir-actions';
      for (const [label,action,unavailable] of [['Upload…','upload',false],['Save…','save',!name || !window.electronAPI || typeof window.electronAPI.saveUserIr !== 'function'],['Remove','remove',!name]]) {
        const button=document.createElement('button'); button.type='button'; button.className='ir-action'; button.textContent=label;
        button.dataset.slot=String(i+1); button.dataset.action=action; if (unavailable) button.dataset.unavailable='1';
        button.disabled=busy || !slotsLoaded || unavailable; actions.append(button);
      }
      tr.append(number,title,actions); rows.append(tr);
    });
  }
  get('ir-file').onchange = async () => {
    const file=get('ir-file').files[0], generation=++fileGeneration;
    backup=null;
    const isBin=!!file && /\.bin$/i.test(file.name);
    get('ir-channel').disabled=isBin; get('ir-level').disabled=isBin;
    if (!file) return;
    get('ir-name').value=file.name.replace(/\.(wav|bin)$/i,'').replace(/[^\x20-\x7e]/g,'').slice(0,31) || 'User IR';
    if (!isBin) { status.textContent='WAV will be converted for both sample rates.'; return; }
    status.textContent='Checking User IR backup…';
    try {
      const parsed=await userIrParseRecord(new Uint8Array(await file.arrayBuffer()));
      if (generation !== fileGeneration) return;
      backup={file,parsed}; get('ir-name').value=parsed.name;
      status.textContent='Backup verified; its existing IR data will be preserved.';
    } catch (error) { if (generation === fileGeneration) status.textContent=error.message; }
  };
  async function refresh() {
    slots=await userIrList(); slotsLoaded=true; renderRows(); status.textContent='Ready';
  }
  async function runOperation(work) {
    setBusy(true);
    try { await work(); }
    catch (error) { status.textContent=error.message; }
    finally { setBusy(false); }
  }
  renderRows();
  get('ir-refresh').onclick = () => runOperation(refresh);
  get('ir-cancel-upload').onclick = () => { get('ir-upload-panel').hidden=true; chosenSlot=0; };
  rows.addEventListener('click', event => {
    const button=event.target.closest('button.ir-action'); if (!button || busy) return;
    const number=Number(button.dataset.slot), action=button.dataset.action, name=slots[number-1];
    if (action === 'upload') {
      chosenSlot=number; get('ir-upload-title').textContent='Upload to slot '+number;
      get('ir-file').value=''; get('ir-name').value=''; backup=null; fileGeneration++;
      get('ir-channel').disabled=false; get('ir-level').disabled=false;
      get('ir-upload-panel').hidden=false; return;
    }
    if (action === 'remove') {
      if (!confirm('Remove “'+name+'” from slot '+number+'? Rigs using this slot will change.')) return;
      runOperation(async () => { status.textContent='Removing slot '+number+'…'; await userIrErase(number); await refresh(); });
    }
    if (action === 'save') runOperation(async () => {
      status.textContent='Reading slot '+number+'…';
      const record=await userIrRead(number,(done,total)=>{ status.textContent='Reading slot '+number+' · '+Math.round(done*100/total)+'%'; });
      if (deviceGeneration !== userIrGeneration) throw new Error('Device changed during read');
      const result=await window.electronAPI.saveUserIr(name,Array.from(record));
      if (!result || (!result.ok && !result.canceled)) throw new Error(result && result.error || 'Could not save the slot');
      status.textContent=result.canceled ? 'Save cancelled' : 'Backup saved';
    });
  });
  upload.onclick = async () => {
    const file=get('ir-file').files[0], number=chosenSlot, name=get('ir-name').value.trim();
    if (!file) { status.textContent='Choose a WAV or BIN file.'; return; }
    const isBin=/\.bin$/i.test(file.name);
    if (isBin && (!backup || backup.file !== file)) { status.textContent='Choose a valid User IR backup and wait for verification.'; return; }
    if (!isBin && !/\.wav$/i.test(file.name)) { status.textContent='Choose a WAV or BIN file.'; return; }
    if (!confirm('Store “'+name+'” in slot '+number+'? Every rig using this slot will change.')) return;
    const generation=userIrGeneration;
    runOperation(async () => {
      status.textContent='Preparing IR…';
      let versions;
      if (isBin) versions=backup.parsed.versions;
      else {
        const wav=userIrDecodeWav(await file.arrayBuffer(),get('ir-channel').value);
        versions=userIrPrepare(wav.samples,wav.rate,get('ir-level').checked);
      }
      const record=await userIrRecord(versions,number,name);
      if (generation !== userIrGeneration) throw new Error('Device changed; choose the file and confirm again');
      status.textContent='Uploading…';
      await userIrStore(number,record);
      get('ir-upload-panel').hidden=true; await refresh(); status.textContent='Stored in slot '+number;
    });
  };
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();
  runOperation(refresh);
}

function userIrCabIndex(v0) {
  if (userIrSupported()) {
    for (let i = 0; i < 16; i++)
      if (((0x40 + Math.round(i * 127 / 15)) & 0x7f) === v0) return i;
    return undefined;
  }
  return CAB_V0_TO_INDEX[v0];
}

function userIrActive() {
  const cab = document.getElementById('cab-type-select');
  return userIrSupported() && cab && Number(cab.dataset.value || cab.value) === 15;
}
function userIrMicCount() {
  const mask = userIrInfo ? userIrInfo.present : 0;
  return mask ? Math.floor(Math.log2(mask))+1 : 0;
}
function userIrMicValue(index) {
  const count = userIrMicCount();
  if (!count || index < 0 || index >= count || !(userIrInfo.present & (1 << index))) return undefined;
  return (0x40 + (count === 1 ? 0 : Math.round(index * 127 / (count-1)))) & 127;
}
function userIrMicIndex(v0) {
  if (!userIrActive()) return MIC_V0_TO_INDEX[v0];
  const count=userIrMicCount();
  for (let i=0; i<count; i++)
    if (((0x40 + (count === 1 ? 0 : Math.round(i*127/(count-1)))) & 127) === v0) return i;
}
function userIrUpdateControls() {
  const active=userIrActive(), button=document.getElementById('user-ir-manage');
  if (button) button.hidden=!active;
  const row=document.getElementById('user-ir-row'); if (row) row.hidden=!active;
  const mic=document.getElementById('mic-type-select');
  if (!mic) return;
  const placeholder=mic.querySelector('option[value="-1"]');
  if (placeholder) placeholder.textContent=active ? '— IR slot —' : '— Mic —';
  for (let i=0; i<8; i++) {
    const option=mic.querySelector('option[value="'+i+'"]');
    if (!option) continue;
    option.textContent=active ? (String(i+1)+' · '+(userIrSlots[i] || ((userIrInfo.present & (1<<i)) ? 'User IR' : 'Empty'))) : MIC_TYPE_NAMES[i];
    option.disabled=active && !(userIrInfo.present & (1<<i));
  }
  const label=document.getElementById('mic-type-label');
  if (label) label.textContent=active ? 'IR slot' : 'Mic';
  const title=document.getElementById('amp-card-title');
  if (title) title.textContent=active ? 'Amp, cabinet & IR' : 'Amp, cabinet & mic';
}

function resetUserIr() {
  userIrGeneration++;
  midiSysExParts = [];
  if (userIrPending) { clearTimeout(userIrPending.timer); userIrPending.reject(new Error('MIDI disconnected')); userIrPending = null; }
  userIrSlots = Array(8).fill(null);
  userIrInfo = null;
  const option = document.getElementById('user-ir-cab-option');
  if (option) { option.hidden = true; option.disabled = true; }
  const button = document.getElementById('user-ir-manage'); if (button) button.hidden = true;
  userIrUpdateControls();
  const label = document.getElementById('midi-label');
  if (label) label.removeAttribute('title');
}

function requestUserIrInfo() {
  if (bridgeMidiReady && !userIrPending) sendHex('F0 13 0B 00 01 79 60 F7');
}

function handleUserIrMessage(data) {
  if (userIrSupported() && data[4] === 0x02 && data[6] === 0x69 && data.length >= 10) {
    const slot=data[7], length=data[8];
    if (slot >= 1 && slot <= 8 && length <= data.length - 10) {
      userIrSlots[slot-1] = String.fromCharCode(...Array.from(data).slice(9,9+length));
      userIrUpdateControls();
      if (userIrActive()) updateMicTypeDisplay(slot-1);
    }
    return;
  }
  if (data[4] === 0x12 && userIrPending && data[6] === userIrPending.command && data.length >= 9) {
    const pending = userIrPending; userIrPending = null; clearTimeout(pending.timer);
    if (data[7] !== 0) { const error=new Error('User IR device status ' + data[7]); error.status=data[7]; pending.reject(error); }
    else pending.resolve(Array.from(data).slice(8, -1));
    return;
  }
  if (userIrSupported() && data[4] === 0x02 && data[6] === 0x6a) {
    if (data.length >= 11) userIrStoreEvent = {slot:data[7], result:data[8], detail:data[9]};
    userIrSlots = Array(8).fill(null);
    if (!userIrTransferActive) {
      const generation=userIrGeneration;
      setTimeout(() => { if (generation === userIrGeneration && !userIrPending && userIrInfo && userIrInfo.ready) userIrList().catch(() => {}); }, 100);
    }
    return;
  }
  if (data[4] !== 0x12 || data[6] !== 0x60 || data.length < 16 ||
      data[7] !== 0 || data[8] !== 1 || data[data.length - 1] !== 0xF7) return;
  if (data[9] * 128 + data[10] < 150) {
    resetUserIr();
    return;
  }
  const body = Array.from(data).slice(15, -1), decoded = [];
  for (let i = 0; i < body.length;) {
    const mask = body[i++];
    for (let bit = 0; bit < 7 && i < body.length; bit++) decoded.push(body[i++] | ((mask >> bit & 1) << 7));
  }
  let uuid = null;
  if (decoded.length === 16) {
    const hex = decoded.map(b => b.toString(16).padStart(2, '0')).join('');
    if (decoded[6] >> 4 === 4 && decoded[8] >> 6 === 2)
      uuid = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }
  userIrInfo = { build: data[9] * 128 + data[10], provisioning: data[11],
                 ready: data[12] === 1, present: data[13] * 128 + data[14], uuid: uuid };
  if (uuid && typeof rememberConnectedRackUuid === 'function') rememberConnectedRackUuid(uuid);
  const option = document.getElementById('user-ir-cab-option');
  if (option && userIrInfo.build >= 150) { option.hidden = false; option.disabled = false; }
  if (userIrInfo.build >= 150 && typeof currentParamHi === 'number' && currentParamHi >= 0)
    sendHex('F0 13 0B 0F 01 11 ' + currentParamHi.toString(16).padStart(2, '0') + ' 15 F7');
  if (userIrInfo.ready && userIrInfo.build >= 150) userIrList().catch(() => {});
  else if (!userIrInfo.ready && userIrInfo.build >= 150 && [0,1,2,8].includes(userIrInfo.provisioning)) {
    const generation=userIrGeneration;
    setTimeout(() => { if (generation === userIrGeneration) requestUserIrInfo(); }, 1000);
  }
  const label = document.getElementById('midi-label');
  if (label && uuid) label.title = 'Device UUID: ' + uuid;
}

const userIrButton = typeof document !== 'undefined' && document.getElementById('user-ir-manage');
if (userIrButton) userIrButton.addEventListener('click', function () {
  try { userIrDialog(); }
  catch (error) {
    appLog('User IR dialog error: ' + error.message);
    alert('Could not open User IR manager: ' + error.message);
  }
});
