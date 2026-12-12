const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const readScript = name => fs.readFileSync(path.join(__dirname, '../src/js', name), 'utf8');
const readHex = hex => Array.from(Buffer.from(hex.replaceAll(' ', ''), 'hex'));
// Captured from the Rack's Rig MIDI port with the fixed-pitch b154 firmware.
const catalogue = readHex('F0 13 0B 0F 12 20 41 44 69 67 69 50 74 63 68 48 61 72 6D 00 00 00 01 00 00 48 61 72 6D 6F 6E 69 7A 65 72 00 F7');

function setup() {
  const writes = [];
  const select = {
    value: '',
    options: [],
    set innerHTML(_) { this.options = []; this.value = ''; },
    appendChild(option) { this.options.push(option); }
  };
  const context = vm.createContext({
    window: { addEventListener() {} },
    document: {
      getElementById: id => id === 'fxhost-model-select' ? select : { addEventListener() {} },
      createElement: () => ({})
    },
    appLog() {},
    sendPatchWrite(hex) { writes.push(readHex(hex)); return true; }
  });
  for (const name of ['state.js', 'protocol.js', 'sysex-handler.js', 'fx-transport.js']) {
    vm.runInContext(readScript(name), context, { filename: name });
  }
  const panels = readScript('fx-panels.js');
  vm.runInContext(panels.slice(panels.indexOf('function populateFxHostModelSelect('),
    panels.indexOf('function openFxHostPanel(')), context);
  vm.runInContext(`
    bridgeMidiReady = true;
    currentChainInput = { modelId: 0x37, handle: 12 };
    currentChain = Array.from({length: 10}, (_, slotId) => ({ slotId, modelId: 1, handle: slotId + 4 }));
  `, context);
  return { context, select, writes };
}

test('live catalogue reply enables Harmonizer only in MOD', async () => {
  const { context, select, writes } = setup();
  const options = slot => {
    context.populateFxHostModelSelect(slot);
    return select.options.map(option => option.value);
  };
  assert.ok(!options(4).includes('65'));
  assert.equal(context.sendFxHostModelChange(4, 65), false);
  const otherModel = catalogue.slice();
  otherModel[15] = 0x58;
  await context.parseSysEx(otherModel);
  assert.ok(!options(4).includes('65'));

  select.value = '1';
  await context.parseSysEx(catalogue);
  assert.ok(options(4).includes('65'));
  assert.equal(select.value, '1');
  for (const slot of [8, 9]) {
    assert.ok(!options(slot).includes('65'));
    assert.equal(context.sendFxHostModelChange(slot, 65), false);
  }
  assert.equal(context.sendFxHostModelChange(4, 65), true);
  assert.deepEqual(writes[0].slice(21, 24), [3, 0x41, 0]);
});

test('fixed-pitch controls use the four parameter positions on the active MOD handle', async () => {
  const { context, writes } = setup();
  await context.parseSysEx(catalogue);
  vm.runInContext('currentChain[4].modelId = HARMONIZER_MID', context);
  const model = vm.runInContext('FX1_MODEL_BY_MID[HARMONIZER_MID]', context);
  assert.deepEqual(Array.from(model.rows[0], cell => cell.label), ['Interval', 'Mix', 'Spread', 'Detune']);
  const [interval, , , detune] = model.rows[0];
  const names = ['Octave', 'Major Seventh', 'Minor Seventh', 'Major Sixth', 'Minor Sixth',
    'Perfect Fifth', 'Tritone', 'Perfect Fourth', 'Major Third', 'Minor Third', 'Major Second', 'Minor Second'];
  assert.deepEqual(Array.from(interval.options, option => option.label), [
    ...names.map(name => '− ' + name),
    'Unison',
    ...names.slice().reverse().map(name => '+ ' + name)
  ]);
  assert.deepEqual(Array.from(interval.options, option => option.v127),
    Array.from({length:25}, (_, step) => Math.round(step * 127 / 24)));
  assert.equal(detune.display(127), '12 ¢');

  const fifth = interval.options.find(option => option.label === '+ Perfect Fifth');
  assert.equal(context.sendFxHostParamWrite(4, 2, fifth.v127), true);
  assert.deepEqual(writes[0], readHex('F0 13 0B 0F 00 11 08 02 25 00 00 00 00 F7'));
  assert.equal(context.sendFxHostParamWrite(4, 6, 127), false);
  vm.runInContext('rackHasHarmonizer = false', context);
  assert.equal(context.sendFxHostParamWrite(4, 5, 127), false);
});

test('MOD parameter 1 readback drives the Harmonizer bypass button', async () => {
  const { context } = setup();
  let ledOn = false;
  const button = {
    attributes: {},
    parentElement: { classList: { toggle(name, active) {
      assert.equal(name, 'is-active');
      ledOn = active;
    } } },
    setAttribute(name, value) { this.attributes[name] = value; }
  };
  context.document.getElementById = id => id === 'harmonizer-bypass' ? button : null;
  const panels = readScript('fx-panels.js');
  vm.runInContext(panels.slice(panels.indexOf('function currentFxHostModel('),
    panels.indexOf('// Build the model dropdown')), context);
  vm.runInContext(panels.slice(panels.indexOf('function syncHarmonizerBypass('),
    panels.indexOf('function buildHarmonizerControls(')), context);
  vm.runInContext('currentChain[4].modelId = HARMONIZER_MID; openFxHostSlot = SLOT_MOD;', context);
  context.refreshBlockBypassDisplays = context.syncHarmonizerBypass;

  context.syncHarmonizerBypass();
  assert.equal(button.disabled, true);
  assert.equal(ledOn, false);
  await context.parseSysEx(readHex('F0 13 0B 0F 12 11 08 01 40 00 00 00 00 F7'));
  assert.equal(button.disabled, false);
  assert.equal(ledOn, true);
  assert.equal(button.attributes['aria-pressed'], 'false');
  await context.parseSysEx(readHex('F0 13 0B 0F 02 11 08 01 3F 00 00 00 00 F7'));
  assert.equal(ledOn, false);
  assert.equal(button.attributes['aria-pressed'], 'true');
});

test('the MOD Harmonizer uses a rack icon while other pitch effects keep their icon', () => {
  const studio = readScript('studio-ui.js');
  const context = vm.createContext({});
  vm.runInContext(studio.slice(studio.indexOf('const CAT_COLOR ='),
    studio.indexOf('// Signal-path thumbnails')), context);
  assert.equal(context.catFor('mod', 'Harmonizer'), 'harmonizer');
  assert.match(context.iconSvg('harmonizer'), /fill="#222126".*fill="#bb65f4"/);
  assert.equal(context.catFor('mod', 'Pitch Shifter'), 'pitch');
});
