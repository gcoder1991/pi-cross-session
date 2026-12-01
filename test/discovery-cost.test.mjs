// Discovery cost: @-autocomplete reuses one live-peer discovery while typing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

// Count registry scans (each livePeers() call reads the registry directory once) before the
// product module is first loaded in this test process.
const originalReaddir = fsp.readdir; let scans = 0;
fsp.readdir = async (...args) => { if (String(args[0]).endsWith('/peers')) scans++; return originalReaddir(...args); };
syncBuiltinESMExports();
const { component } = await import('./support/component.mjs');

test('component: @-autocomplete discovers peers once per typing burst', async () => {
  let provider;
  const fallback = { getSuggestions: async () => null, applyCompletion: () => ({}), shouldTriggerFileCompletion: () => true };
  const configure = ctx => { ctx.mode = 'tui'; ctx.ui.addAutocompleteProvider = factory => { provider = factory(fallback); }; };
  const a = await component('suggest-peer-alpha'), b = await component('suggest-host', { configure });
  try {
    assert.ok(provider, 'TUI provider registered');
    const signal = new AbortController().signal;
    const ask = text => provider.getSuggestions([text], 0, text.length, { signal });
    await new Promise(resolve => setTimeout(resolve, 50)); // startup discovery settles
    const before = scans;
    const results = [await ask('@s'), await ask('@su'), await ask('@sug')];
    for (const result of results) assert.ok(result?.items.some(item => item.value.startsWith('@suggest-peer-alpha [')), 'peer suggested');
    assert.equal(scans - before, 1, 'one discovery per burst');
    const now = Date.now; Date.now = () => now() + 2_500;
    try { await ask('@sugg'); } finally { Date.now = now; }
    assert.equal(scans - before, 2, 'the cache expires');
  } finally { await b.close(); await a.close(); fsp.readdir = originalReaddir; syncBuiltinESMExports(); }
});
