const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const sharp = require('sharp');
const { BUILTIN_PROVIDERS } = require('../dist-electron/electron/catalog.js');
const { createIconRequest, discoverIconUrls, makeIconPng, publicAddress, safeIconUrl } = require('../dist-electron/electron/iconDiscovery.js');
const { WebsiteIconManager, websiteIconCacheFile } = require('../dist-electron/electron/websiteIcons.js');

const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#6134aa"/></svg>');
const signal = () => new AbortController().signal;
const custom = { id: 'my-custom-ai', name: 'My Custom AI', url: 'https://custom.example.com/chat', category: 'custom' };

function response(url, body, type, status = 200, headers = {}) {
  return { url, status, headers: { 'content-type': type, ...headers }, bytes: Buffer.from(body) };
}

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-icons-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { root, directory: path.join(root, 'app-icons') };
}

async function until(probe) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await probe();
    if (result) return result;
    await delay(20);
  }
  throw new Error('Timed out waiting for an icon update.');
}

test('discovers and scores relative, shortcut, touch, and CDN icons', () => {
  const html = '<head><base href="/assets/"><link rel="shortcut icon" href="icon.ico"><link sizes="16x16" rel="icon" href="tiny.png">' +
    '<link rel="apple-touch-icon" sizes="180x180" href="//cdn.example.com/touch.png">' +
    '<link rel="icon" type="image/svg+xml" href="https://cdn.example.com/logo?version=1&amp;size=64">' +
    '<link rel="icon" href="javascript:invalid"><link rel="mask-icon" href="/different.svg"></head>';
  assert.deepEqual(discoverIconUrls(html, 'https://provider.example.com/chat'), [
    'https://cdn.example.com/logo?version=1&size=64',
    'https://cdn.example.com/touch.png',
    'https://provider.example.com/assets/icon.ico',
    'https://provider.example.com/assets/tiny.png'
  ]);
  assert.deepEqual(discoverIconUrls('<link rel=icon href=logo.png>', 'https://example.com/nested/page'), ['https://example.com/nested/logo.png']);
});

test('rejects unsafe URLs, addresses, redirects and icon cache IDs', async (t) => {
  for (const url of ['http://example.com', 'file:///a', 'javascript:void(0)', 'https://name:pw@example.com', 'https://127.1', 'https://[::1]', 'https://site.local']) {
    assert.equal(safeIconUrl(url), undefined, url);
  }
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.1.1', '::ffff:192.168.1.1', 'fc00::1', '0.0.0.0']) assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress('8.8.8.8'), true);
  assert.equal(publicAddress('2606:4700:4700::1111'), true);
  for (const id of ['../settings', '..\\settings', '/abc', 'a/b', 'a'.repeat(41)]) {
    assert.throws(() => websiteIconCacheFile('app-icons', id));
  }
  assert.equal(path.basename(websiteIconCacheFile('app-icons', 'con')), 'provider-con.json');
  t.mock.method(require('node:dns/promises'), 'lookup', async (host) => [
    { address: host === 'private.example.com' ? '192.168.1.10' : '8.8.8.8', family: 4 }
  ]);
  const visited = [];
  t.mock.method(require('node:https'), 'get', (target, options, done) => {
    visited.push({ url: target.href, headers: options.headers });
    const request = new EventEmitter();
    queueMicrotask(() => {
      const stream = Readable.from([]);
      stream.statusCode = target.pathname === '/limit' ? 429 : target.pathname === '/final' ? 304 : 302;
      stream.headers = target.pathname === '/limit'
        ? { 'retry-after': '120' }
        : target.pathname === '/bad' ? { location: 'https://127.0.0.1/secret' }
          : { location: 'https://cdn.example.com/final' };
      done(stream);
    });
    return request;
  });
  const download = createIconRequest();
  await assert.rejects(download('https://example.com/bad', 'icon', signal()), /unsafe/);
  await assert.rejects(download('https://private.example.com/', 'icon', signal()), /no public address/);
  const answer = await download('https://example.com/redirect', 'icon', signal(), {
    url: 'https://cdn.example.com/final', etag: '"v1"', lastModified: 'Thu, 03 Dec 2026 10:00:00 GMT'
  });
  assert.equal(answer.status, 304);
  assert.equal(visited.at(-2).headers['If-None-Match'], undefined);
  assert.equal(visited.at(-1).headers['If-None-Match'], '"v1"');
  assert.ok(visited.at(-1).headers['If-Modified-Since']);
  await assert.rejects(download('https://example.com/limit', 'icon', signal()), /rate-limiting/);
  const before = visited.length;
  await assert.rejects(download('https://example.com/other', 'icon', signal()), /rate-limiting/);
  assert.equal(visited.length, before, 'Rate limiting applies to the whole origin.');
});

test('normalizes SVG, PNG, ICO and WebP to bounded PNG and rejects invalid data', async () => {
  const image = sharp({ create: { width: 96, height: 80, channels: 4, background: '#308080' } });
  const png = await image.clone().png().toBuffer();
  const webp = await image.clone().webp().toBuffer();
  const directory = Buffer.alloc(22);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(1, 4);
  directory[6] = 96;
  directory[7] = 80;
  directory.writeUInt32LE(png.length, 14);
  directory.writeUInt32LE(22, 18);
  for (const [data, mime] of [[svg, 'image/svg+xml'], [png, 'image/png'], [webp, 'image/webp'], [Buffer.concat([directory, png]), 'image/x-icon']]) {
    const result = await sharp(await makeIconPng(data, mime)).metadata();
    assert.equal(result.format, 'png');
    assert.equal(result.width, 64);
    assert.ok(result.height <= 64);
  }
  await assert.rejects(makeIconPng(Buffer.from('<html>not an icon</html>'), 'image/png'));
  await assert.rejects(makeIconPng(svg, 'text/html'));
  await assert.rejects(makeIconPng(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://elsewhere.example/a.png"/></svg>'), 'image/svg+xml'));
  await assert.rejects(makeIconPng(Buffer.alloc(512 * 1024 + 1), 'image/png'));
});

test('checks every built-in provider and a custom website asynchronously', async (t) => {
  const { directory } = await workspace(t);
  const providers = [...BUILTIN_PROVIDERS, custom];
  const pages = new Map(providers.map((provider) => [new URL(provider.url).origin, provider.id]));
  const updates = [];
  const icons = new WebsiteIconManager(directory, providers, (event) => updates.push(event), async (url, kind) => {
    if (kind === 'page') {
      const id = pages.get(new URL(url).origin);
      assert.ok(id);
      return response(url, '<link rel="icon" href="https://cdn.example.com/' + id + '.svg">', 'text/html');
    }
    return response(url, svg, 'image/svg+xml');
  });
  t.after(() => icons.close());
  icons.request(providers.map(p => p.id));
  await icons.refreshDue();
  const state = await icons.snapshot();
  assert.equal(updates.length, providers.length);
  for (const { id } of providers) assert.match(state.icons[id].src, /^data:image\/png;base64,/);
});

test('revalidates cached icons, deduplicates jobs, and recovers from corrupt and missing files', async (t) => {
  const { directory } = await workspace(t);
  let mode = 'online';
  const calls = [];
  const events = [];
  const provider = BUILTIN_PROVIDERS[0];
  const request = async (url, kind, _signal, conditional) => {
    calls.push({ url, kind, conditional });
    if (mode === 'offline') throw new Error('offline');
    if (kind === 'page') return response(url, '<link rel=icon href=/favicon.svg>', 'text/html');
    await delay(3);
    if (mode === 'invalid') return response(url, 'broken data', 'image/png');
    if (conditional && mode === 'online') return response(url, '', '', 304);
    return response(url, mode === 'dynamic' ? svg.toString().replace('#6134aa', '#10aa55') : svg,
      'image/svg+xml', 200, { etag: '"v1"', 'last-modified': 'Thu, 03 Dec 2026 10:00:00 GMT' });
  };
  const icons = new WebsiteIconManager(directory, [provider], (event) => events.push(event), request);
  t.after(() => icons.close());
  assert.deepEqual(await Promise.all([icons.refreshProvider(provider.id), icons.refreshProvider(provider.id)]), [true, true]);
  assert.equal(calls.filter(({ kind }) => kind === 'icon').length, 1);
  const original = (await icons.snapshot()).icons[provider.id].src;
  assert.equal(await icons.refreshProvider(provider.id), true);
  assert.deepEqual(calls.at(-1).conditional, { url: 'https://chatgpt.com/favicon.svg', etag: '"v1"', lastModified: 'Thu, 03 Dec 2026 10:00:00 GMT' });
  mode = 'invalid';
  assert.equal(await icons.refreshProvider(provider.id), false);
  assert.equal((await icons.snapshot()).icons[provider.id].src, original);
  assert.ok((await icons.snapshot()).icons[provider.id].error);

  mode = 'offline';
  const before = calls.length;
  const offline = new WebsiteIconManager(directory, [provider], () => {}, request);
  t.after(() => offline.close());
  assert.equal((await offline.snapshot()).icons[provider.id].src, original);
  assert.equal(calls.length, before, 'Loading an existing cache must not use the network.');
  assert.equal(await offline.refreshProvider(provider.id), false);
  assert.equal((await offline.snapshot()).icons[provider.id].src, original);
  offline.close();

  // Use a fresh manager so the failed-download backoff from the previous request does not mask the native event.
  const dynamic = new WebsiteIconManager(directory, [provider], () => {}, request);
  t.after(() => dynamic.close());
  mode = 'dynamic';
  await dynamic.snapshot();
  dynamic.observe(provider.id, provider.url, ['https://cdn.example.com/new.svg']);
  await until(async () => (await dynamic.snapshot()).icons[provider.id].src !== original);
  assert.equal(calls.at(-1).url, 'https://cdn.example.com/new.svg');
  assert.ok(await fs.readFile(websiteIconCacheFile(directory, provider.id), 'utf8'));
  dynamic.close();

  const file = websiteIconCacheFile(directory, provider.id);
  const cached = JSON.parse(await fs.readFile(file, 'utf8'));
  cached.png = Buffer.from('not PNG').toString('base64');
  await fs.writeFile(file, JSON.stringify(cached));
  const recovered = new WebsiteIconManager(directory, [provider], () => {}, request);
  t.after(() => recovered.close());
  assert.equal(Object.keys((await recovered.snapshot()).icons).length, 0);
  assert.equal(await recovered.refreshProvider(provider.id), true);
  assert.equal(Object.keys((await recovered.snapshot()).icons).length, 1);
  await fs.unlink(file);
  const missing = new WebsiteIconManager(directory, [provider], () => {}, request);
  t.after(() => missing.close());
  assert.equal(Object.keys((await missing.snapshot()).icons).length, 0);
});

test('catalog hints, root fallback, on-demand requests and stale restart', async t => {
  const { directory } = await workspace(t);
  const hinted = { ...custom, id: 'hint', isBuiltin: true, iconUrl: 'https://cdn.example.com/logo.svg' };
  const calls = [];
  const transport = async (url, kind) => {
    calls.push(url);
    return kind === 'page' ? response(url, '<html></html>', 'text/html') : response(url, svg, 'image/svg+xml');
  };
  const icons = new WebsiteIconManager(directory, [hinted, custom], () => {}, transport);
  t.after(() => icons.close());
  icons.request(['hint', 'hint']);
  await until(() => calls.length > 0);
  await icons.refreshDue();
  assert.deepEqual(calls, [hinted.iconUrl]);
  icons.request([custom.id]);
  await icons.refreshDue();
  assert.equal(calls.at(-1), 'https://custom.example.com/favicon.ico');
  const count = calls.length;
  await icons.refreshDue();
  assert.equal(calls.length, count);
  icons.close();
  const file = websiteIconCacheFile(directory, 'hint');
  const old = JSON.parse(await fs.readFile(file));
  old.updatedAt = new Date(Date.now() - 8 * 86400000).toISOString();
  await fs.writeFile(file, JSON.stringify(old));
  const next = new WebsiteIconManager(directory, [hinted, custom], () => {}, transport);
  t.after(() => next.close());
  next.request(['hint', custom.id]);
  await next.refreshDue();
  assert.deepEqual(calls.slice(count), [hinted.iconUrl]);
});

test('shutdown aborts outstanding icon work without writing partial files', async t => {
  const { directory } = await workspace(t);
  let started = false;
  const icons = new WebsiteIconManager(directory, [custom], () => {}, async (url, kind, signal) => {
    started = true;
    await delay(5000, undefined, { signal });
    return response(url, svg, 'image/svg+xml');
  });
  icons.request([custom.id]);
  const pending = icons.refreshDue();
  await until(() => started);
  icons.close();
  await pending;
  assert.deepEqual(await fs.readdir(directory), []);
});

test('an in-flight response cannot replace a changed catalog icon', async t => {
  const { directory } = await workspace(t);
  const old = { ...custom, isBuiltin: true, iconUrl: 'https://cdn.example.com/old.svg' };
  const next = { ...old, iconUrl: 'https://cdn.example.com/new.svg' };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started = false;
  const icons = new WebsiteIconManager(directory, [old], () => {}, async url => {
    started = true;
    await gate;
    return response(url, svg, 'image/svg+xml');
  });
  t.after(() => icons.close());
  const job = icons.refreshProvider(old.id);
  await until(() => started);
  icons.configure([next]);
  release();
  assert.equal(await job, false);
  assert.equal(await icons.refreshProvider(next.id), true);
  const entry = JSON.parse(await fs.readFile(websiteIconCacheFile(directory, old.id)));
  assert.equal(entry.sourceUrl, next.iconUrl);
});
