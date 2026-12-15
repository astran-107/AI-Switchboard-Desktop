const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ProtectionManager } = require('../dist-electron/electron/protection.js');

test('paused protection releases its request hook and restores it on enable', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-protection-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await fs.writeFile(path.join(dir, 'adguard-dns-filter.txt'), '||tracker.example^');
  const prefs = { enabled: false, adguardEnabled: true, peterLoweEnabled: false };
  const manager = new ProtectionManager(dir, prefs, [], () => {});
  const listeners = [];
  const fakeSession = { webRequest: { onBeforeRequest: (_filter, listener) => listeners.push(listener) } };
  manager.registerSession(fakeSession);
  assert.equal(manager.shouldAutoUpdate(), false);
  assert.equal(listeners.length, 0);
  manager.setSettings({ ...prefs, enabled: true });
  assert.equal(typeof listeners.at(-1), 'function');
  manager.setSettings({ ...prefs, enabled: true });
  assert.equal(listeners.length, 1);
  manager.setSettings(prefs);
  assert.equal(listeners.at(-1), null);
});

test('filter downloader rejects a non-HTTPS redirect before requesting it', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-protection-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(url.href);
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: 'http://example.test/filters' } });
  });
  const manager = new ProtectionManager(
    dir,
    { enabled: true, adguardEnabled: true, peterLoweEnabled: true },
    [],
    () => {}
  );
  const state = await manager.updateLists();
  assert.equal(requests.length, 2);
  assert.ok(requests.every((url) => url.startsWith('https:')));
  assert.match(state.lastError, /unsafe address/);
});

test('filter updates retry transient gateway failures and stop when a source requests a pause', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-protection-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const requests = new Map();
  t.mock.method(globalThis, 'fetch', async (url) => {
    const attempt = (requests.get(url.host) ?? 0) + 1;
    requests.set(url.host, attempt);
    if (url.host === 'adguardteam.github.io') return new Response(null, { status: 429 });
    return new Response(null, {
      status: attempt === 1 ? 502 : 503,
      headers: attempt === 1 ? {} : { 'retry-after': '60' }
    });
  });
  const manager = new ProtectionManager(
    dir,
    { enabled: true, adguardEnabled: true, peterLoweEnabled: true },
    [],
    () => {}
  );
  const state = await manager.updateLists();
  assert.equal(requests.get('adguardteam.github.io'), 1);
  assert.equal(requests.get('pgl.yoyo.org'), 2);
  assert.equal(state.updating, false);
  assert.match(state.lastError, /requested a pause/);
});

test('closing the filter manager cancels in-flight downloads', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-protection-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const signals = [];
  t.mock.method(
    globalThis,
    'fetch',
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
  );
  const manager = new ProtectionManager(
    dir,
    { enabled: true, adguardEnabled: true, peterLoweEnabled: true },
    [],
    () => {}
  );
  const pending = manager.updateLists();
  manager.close();
  const state = await pending;
  assert.equal(signals.length, 2);
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal(state.updating, false);
  assert.deepEqual(await fs.readdir(dir), []);
});
test('one shared filter handles both sources and live allowlist changes', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-protection-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'adguard-dns-filter.txt'), '||adguard.example.com^');
  await fs.writeFile(path.join(dir, 'peter-lowe-hosts.txt'), '127.0.0.1 lowe.example.net');
  const manager = new ProtectionManager(
    dir,
    { enabled: true, adguardEnabled: true, peterLoweEnabled: true },
    [],
    () => {}
  );
  const listeners = [];
  const shared = { webRequest: { onBeforeRequest: (_, listener) => listeners.push(listener) } };
  manager.registerSession(shared);
  manager.registerSession(shared);
  const check = (host) => {
    let blocked;
    listeners.at(-1)(
      { id: 42, url: 'https://' + host + '/ad.js', resourceType: 'script', referrer: 'https://site.test/' },
      (r) => (blocked = !!r.cancel)
    );
    return blocked;
  };
  assert.equal(check('adguard.example.com'), true);
  assert.equal(check('lowe.example.net'), true);
  manager.setProviderAllowlist(['lowe.example.net']);
  assert.equal(check('lowe.example.net'), false);
  manager.setProviderAllowlist([]);
  assert.equal(check('lowe.example.net'), true);
  assert.equal(listeners.length, 1);
  manager.close();
});
