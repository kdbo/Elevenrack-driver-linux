const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const readScript = name => fs.readFileSync(path.join(__dirname, '../src/js', name), 'utf8');
const state = readScript('state.js');
const sysex = readScript('sysex-handler.js');
const transport = readScript('transport.js');
const startup = transport.slice(transport.indexOf('function checkInitialPopulateReady()'),
  transport.indexOf('function sendIdentityRequest()'));

test('MIDI identity accepts stock 2.0.1 and the custom firmware series without an upper build limit', async () => {
  for (const [build, accepted] of [
    ['0157', true], ['0150', true], ['0153', true], ['0154', true],
    ['0158', true], ['9999', true], ['0149', false], ['15a4', false]
  ]) {
    let revealed = false;
    let blocked = false;
    const context = vm.createContext({
      window: { electronAPI: { appReady() { revealed = true; } } },
      document: { getElementById: () => ({ addEventListener() {} }) },
      appLog() {},
      clearTimeout() {},
      splashSetProgress() {},
      showFirmwareGate() { blocked = true; }
    });
    vm.runInContext(state, context);
    vm.runInContext(sysex, context);
    vm.runInContext(startup, context);
    vm.runInContext('initialChainMapDone = initialNavPullDone = true;', context);

    const reply = [0xf0, 0x7e, 0x0f, 0x06, 0x02, 0x13, 0x0b, 0x00, 0x01, 0x00,
      ...Buffer.from(build, 'ascii'), 0xf7];
    await context.parseSysEx(reply);

    assert.equal(revealed, accepted, `startup reveal for build ${build}`);
    assert.equal(blocked, !accepted, `firmware gate for build ${build}`);
  }
});
