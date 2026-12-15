const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  Catalog,
  CATALOG_URL,
  parseCatalog,
  changes,
  BUILTIN_PROVIDERS: rows
} = require('../dist-electron/electron/catalog');
const { discardRemovedCustomSettings, defaults, restore, snapshot, loadSettings, startup } = require('../dist-electron/electron/settings');
const { ViewRegistry, SharedBrowser, clearBrowser } = require('../dist-electron/electron/resources');
const { isInternalProviderUrl } = require('../dist-electron/electron/urlPolicy');
const { createSearch, matches, emptyFilters } = require('../dist-electron/src/lib/filter');
const source = 'https://owner.example.com/catalog.json';
const first = { name: 'Service', id: 'service', category: 'Chat', website: 'https://chat.example.com/' };
const doc = (version = 2, row = first) => ({ version, providers: [row] });
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'catalog.json');
}
test('legacy import uses canonical identity and distinct paths, including existing desktop IDs', () => {
  const entry = {
    name: first.name,
    website: first.website,
    login_required: false,
    pricing: 'free',
    privacy: 'friendly',
    best_for: ['coding']
  };
  const old = parseCatalog({ Chat: [entry] }).providers[0];
  const renamed = parseCatalog({ Other: [{ ...entry, name: 'Updated' }] }).providers[0];
  assert.equal(renamed.id, old.id);
  assert.equal(old.loginRequired, false);
  const known = parseCatalog({
    Chat: [
      { ...entry, website: 'https://chatgpt.com' },
      { ...entry, website: 'https://chatgpt.com/translate' }
    ]
  });
  assert.deepEqual(
    known.providers.map((p) => p.id),
    ['chatgpt', 'chatgpt-translate']
  );
  assert.throws(() => parseCatalog({ Chat: [{ ...entry, best_for: null }] }));
  assert.ok(
    matches(old, { category: 'Chat', pricing: 'free', privacy: 'friendly', login: 'false' }) && createSearch()('CODING example')(old)
  );
  for (const key of Object.keys(emptyFilters))
    assert.ok(!matches(old, { ...emptyFilters, [key]: 'unknown' }));
});
test('modern catalog validates whole documents and never accepts arbitrary authentication hosts', () => {
  assert.equal(new Set(rows.map((p) => p.id)).size, rows.length);
  for (const invalid of [
    {},
    [],
    doc(0),
    { version: 1, providers: [] },
    { version: 1, providers: [first, { ...first, id: 'other' }] },
    { version: 1, providers: [first, { ...first, website: 'https://other.example.com/' }] }
  ])
    assert.throws(() => parseCatalog(invalid));
  for (const patch of [
    { id: '../file' },
    { name: '' },
    { category: null },
    { loginRequired: 'true' },
    { bestFor: [false] },
    { primaryHosts: ['com'] },
    { internalHosts: ['example.org'] },
    { iconUrl: 'javascript:alert(1)' },
    ...[
      'http://a.example.com',
      'file:///c:/',
      'https://a:b@example.com',
      'https://127.0.0.1',
      'https://localhost',
      'https://co.uk',
      'https://[::1]'
    ].map((website) => ({ website }))
  ])
    assert.throws(() => parseCatalog(doc(1, { ...first, ...patch })), JSON.stringify(patch));
  const service = parseCatalog(doc(1, { ...first, js: 'bad', customJs: 'bad' })).providers[0];
  assert.equal(service.js, undefined);
  assert.equal(service.customJs, undefined);
  assert.equal(isInternalProviderUrl('https://other.chat.example.com', service), false);
  assert.equal(
    isInternalProviderUrl(
      'https://accounts.google.com/',
      rows.find((p) => p.id === 'gemini')
    ),
    true
  );
  for (const patch of [
    { name: 'New' },
    { category: 'New' },
    { pricing: 'free' },
    { website: 'https://updated.example.com/' }
  ])
    assert.equal(
      changes([service], parseCatalog(doc(2, { ...first, ...patch })).providers).updated.length,
      1
    );
});
test('conditional GET, 304, missing tags, offline restart, version rollback and invalid response protection', async (t) => {
  const file = temp(t);
  assert.ok(CATALOG_URL.startsWith('https://raw.githubusercontent.com/'));
  let reply, headers;
  const manager = new Catalog(file, source, async (url, options) => {
    assert.equal(url.href, source);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    headers = options.headers;
    return reply();
  });
  reply = () => Response.json(doc(), { headers: { etag: '"v2"' } });
  const diff = await manager.refresh();
  assert.equal(diff.added.length, 1);
  assert.equal(diff.removed.length, rows.length);
  assert.deepEqual(headers, {});
  reply = () => new Response(null, { status: 304 });
  await manager.refresh();
  assert.equal(headers['If-None-Match'], '"v2"');
  reply = () => Response.json(doc(3, { ...first, name: 'Renamed' }));
  assert.equal((await manager.refresh()).updated.length, 1);
  await manager.refresh();
  assert.deepEqual(headers, {});
  const saved = fs.readFileSync(file, 'utf8');
  for (const bad of [
    () => new Response('bad'),
    () => Response.json(doc(4, { ...first, website: 'http://evil.test' })),
    () => new Response(null, { status: 304 }),
    () => new Response(null, { status: 302 }),
    () => new Response('x'.repeat(2000001)),
    () => Response.json(doc(2)),
    () => Response.json(doc(3)),
    () => {
      throw Error('offline');
    }
  ]) {
    reply = bad;
    await assert.rejects(manager.refresh());
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
    assert.equal(manager.current.providers[0].name, 'Renamed');
  }
  const offline = new Catalog(file, source, async () => {
    throw Error('offline');
  });
  await assert.rejects(offline.refresh());
  assert.equal(offline.current.version, 3);
  assert.equal(new Catalog(file, source + 'x').current.version, 1);
  await assert.rejects(new Catalog(file, 'http://example.com').refresh());
  fs.writeFileSync(file, 'broken');
  assert.equal(new Catalog(file, source).current.providers.length, rows.length);
});
test('failed atomic rename and custom conflicts leave good cache unchanged', async (t) => {
  const file = temp(t);
  let version = 2;
  const catalog = new Catalog(file, source, async () => Response.json(doc(version)));
  await catalog.refresh();
  const bytes = fs.readFileSync(file);
  version++;
  await assert.rejects(
    catalog.refresh(() => {
      throw Error('conflict');
    })
  );
  t.mock.method(fs, 'renameSync', () => {
    throw Error('disk busy');
  });
  await assert.rejects(catalog.refresh(), /disk busy/);
  assert.equal(catalog.current.version, 2);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['catalog.json']);
});
test('migration keeps custom entries, ordering, safe pages and zoom, preserves legacy files and backs up before rewrite', (t) => {
  const file = temp(t),
    root = path.dirname(file);
  const raw = {
    selectedMode: 'roleplay',
    selectedProviderId: 'mine',
    favorites: ['gemini'],
    maxKeepAlive: 5,
    providers: [
      { ...rows[0], pinned: true },
      { ...rows[1], pinned: false },
      { id: 'mine', name: 'Mine', url: 'https://mine.example.com/', pinned: true }
    ],
    providerOrder: { general: ['chatgpt'], roleplay: ['mine'] },
    homeProviderIds: { roleplay: 'chatgpt' },
    lastUrls: { mine: 'https://mine.example.com/work', chatgpt: 'https://attacker.example.com' },
    providerZoom: { mine: 120, chatgpt: 70 },
    pendingProfileDeletes: ['mine']
  };
  fs.writeFileSync(file, JSON.stringify(raw));
  fs.mkdirSync(path.join(root, 'mine'));
  fs.writeFileSync(path.join(root, 'mine', 'sentinel'), 'keep');
  const s = loadSettings(file, rows);
  assert.equal(
    fs.readFileSync(
      path.join(
        root,
        fs.readdirSync(root).find((f) => f.includes('pre-v2'))
      ),
      'utf8'
    ),
    JSON.stringify(raw)
  );
  assert.deepEqual(s.enabled, ['mine', 'chatgpt']);
  assert.deepEqual(s.favorites, ['gemini']);
  assert.equal(s.maxKeepAlive, 5);
  assert.equal(s.providers.at(-1).name, 'Mine');
  assert.equal(s.lastUrls.chatgpt, undefined);
  assert.equal(s.lastUrls.mine, raw.lastUrls.mine);
  assert.deepEqual(s.providerZoom, raw.providerZoom);
  assert.equal(startup(s), 'mine');
  s.rememberLastVisitedProvider = false;
  assert.equal(startup(s), 'chatgpt');
  fs.writeFileSync(file, JSON.stringify(snapshot(s)));
  assert.deepEqual(loadSettings(file, rows), s);
  assert.equal(fs.readFileSync(path.join(root, 'mine', 'sentinel'), 'utf8'), 'keep');
  const conflict = {
    ...raw,
    providers: [{ ...raw.providers[2], id: 'chatgpt' }],
    selectedProviderId: 'chatgpt',
    lastUrls: { chatgpt: 'https://mine.example.com/login' }
  };
  fs.writeFileSync(file, JSON.stringify(conflict));
  const moved = loadSettings(file, rows);
  assert.match(moved.last, /^custom-/);
  assert.equal(moved.lastUrls[moved.last], conflict.lastUrls.chatgpt);
  assert.equal(moved.providerZoom.chatgpt, undefined);
  assert.equal(loadSettings(file, rows).last, moved.last);
  for (const patch of [
    { schema: 1 },
    { enabled: null },
    { providerZoom: { mine: 900 } },
    { custom: [{ id: 'bad' }] },
    { lastUrls: { mine: 'file:///bad' } }
  ])
    assert.throws(() => restore({ ...snapshot(s), ...patch }, rows));
});
test('absent services retain preferences and returning services are not re-enabled by discovery', () => {
  const s = defaults(rows.slice(0, 12));
  s.enabled = rows
    .slice(0, 11)
    .map((p) => p.id)
    .reverse();
  s.favorites = [rows[11].id];
  s.enableNew = true;
  s.preferred.pricing = 'free';
  const next = restore(snapshot(s), rows.slice(1, 11));
  assert.deepEqual(next.enabled, s.enabled);
  assert.deepEqual(next.favorites, s.favorites);
  const more = restore(snapshot(next), [
    ...rows.slice(0, 12),
    ...parseCatalog(doc(1, { ...first, pricing: 'free' })).providers,
    ...parseCatalog(doc(1, { ...first, id: 'paid', pricing: 'paid' })).providers
  ]);
  assert.deepEqual(more.enabled, [...s.enabled, 'service']);
  assert.equal(more.favorites[0], rows[11].id);
});
test('search handles whitespace, all terms and refreshed catalog entries', () => {
  const search = createSearch();
  const p = rows[0];
  assert.ok(search('   ')(p));
  const query = search('  EXAMPLE   other ');
  const item = { ...p, name: 'Example', bestFor: ['Other'] };
  assert.ok(query(item));
  assert.ok(!query({ ...item, bestFor: [], description: '', category: '', website: '' }));
});
test('failed setup cannot expose a partially initialized session', t => {
  const browser = new SharedBrowser();
  const root = path.dirname(temp(t));
  assert.throws(() => browser.open(root, () => ({}), () => { throw Error('setup'); }), /setup/);
  assert.throws(() => browser.session, /not started/);
  const ready = {};
  assert.equal(browser.open(root, () => ready, () => {}), ready);
});
test('shared profile opened once, all retention limits protect active view, scoped clearing never calls global clearing', async (t) => {
  const root = path.dirname(temp(t)),
    browser = new SharedBrowser();
  let created = 0,
    registered = 0;
  const open = () =>
    browser.open(
      root,
      (path) => {
        created++;
        return { path };
      },
      () => registered++
    );
  assert.equal(open(), open());
  assert.equal(created, 1);
  assert.equal(registered, 1);
  for (const limit of [0, 1, 2, 3, 5, 10]) {
    const map = new ViewRegistry();
    for (let i = 0; i < 15; i++) map.set(String(i), { session: browser.session });
    map.trim('0', limit, (id) => map.delete(id));
    assert.equal(map.size, limit || 15);
    assert.equal(map.get('0').session, browser.session);
    if (limit) assert.equal(map.has('1'), false);
  }
  const calls = [];
  const session = {
    clearData: async (opts) => calls.push(opts),
    clearStorageData: async opts => calls.push(opts),
    cookies: {
      get: async () => [
        { domain: '.example.com', name: 'other' },
        { domain: 'chat.example.com', name: 'mine' }
      ],
      remove: async (...v) => calls.push(v)
    }
  };
  await assert.rejects(clearBrowser(session, 'site'));
  await assert.rejects(clearBrowser(session, 'site-cache', 'https://chat.example.com/path'));
  await clearBrowser(session, 'site-cache', 'https://chat.example.com');
  assert.deepEqual(calls, [{ origins: ['https://chat.example.com'], originMatchingMode: 'origin-in-all-contexts', dataTypes: ['cache'] },
    { origin: 'https://chat.example.com', storages: ['cachestorage'] }]);
  calls.length = 0;
  await clearBrowser(session, 'site', 'https://chat.example.com');
  assert.deepEqual(calls[0].origins, ['https://chat.example.com']);
  assert.equal(calls[0].dataTypes.includes('cookies'), false);
  assert.deepEqual(calls[1].storages, ['cachestorage']);
  assert.deepEqual(calls.slice(3), [['https://chat.example.com/', 'mine']]);
});

test('removing a custom service clears only its saved preferences', () => {
  const previous = defaults(rows);
  previous.providers = [...previous.providers, { ...rows[0], id: 'custom-test', isBuiltin: false }];
  const next = defaults(rows.slice(1));
  const keep = rows[0].id;
  next.home = next.last = 'custom-test';
  next.lastUrls = { 'custom-test': 'https://example.com/', [keep]: rows[0].url };
  next.providerZoom = { 'custom-test': 125, [keep]: 110 };
  next.recentProviderIds = ['custom-test', keep];
  discardRemovedCustomSettings(previous, next);
  assert.deepEqual(next.recentProviderIds, [keep]);
  assert.deepEqual(next.lastUrls, { [keep]: rows[0].url });
  assert.deepEqual(next.providerZoom, { [keep]: 110 });
  assert.equal(next.home, '');
  assert.equal(next.last, '');
});

test('retired preferences are discarded without resetting workspace settings', () => {
  const saved = snapshot(defaults(rows));
  const recovered = restore({ ...saved, theme: 'light', websiteIcons: { automatic: false } }, rows);
  assert.deepEqual(snapshot(recovered), { ...saved, theme: 'light' });
});

test('official category feed keeps desktop extras and rejects invalid metadata atomically', async t => {
  const file = temp(t);
  const service = {name:'Renamed',website:'https://chatgpt.com/',pricing:'free',privacy:'friendly',
    login_required:false,best_for:['writing'],iconUrl:'https://chatgpt.com/icon.png'};
  const manager = new Catalog(file, CATALOG_URL, async () => Response.json({chat:[service]}));
  await manager.refresh();
  assert.equal(manager.current.providers[0].id,'chatgpt');
  assert.equal(manager.current.providers[0].iconUrl,service.iconUrl);
  assert.ok(manager.current.providers.some(p=>p.id==='qwen'));
  const saved = fs.readFileSync(file,'utf8');
  service.privacy = 'unknown';
  await assert.rejects(manager.refresh());
  assert.equal(fs.readFileSync(file,'utf8'),saved);
  assert.equal(new Catalog(file).current.providers[0].name,'Renamed');
});
