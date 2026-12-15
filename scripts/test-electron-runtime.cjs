const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const origin = 'https://switchboard-fixture.invalid';
const otherOrigin='https://other.invalid';
const fixture = '<a href="/second">Next</a><a href="/download" download>Download</a><input type="file"><textarea></textarea>';
const fixtureIcon = (color) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="${color}"/></svg>`);
const toolbarUrl = pathToFileURL(path.join(root, 'dist-ui', 'index.html')).href;

async function waitFor(probe, description) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const result = await probe();
    if (result) return result;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function runInElectron() {
  const { app, BrowserWindow, webContents } = require('electron');
  app.setAppPath(root);
  const started = Date.now();
  let requests = 0, iconRequests = 0, catalogRequests = 0;
  global.fetch = async () => { catalogRequests++; throw Error('Offline catalog fixture'); };
  function sample(label) {
    const metrics = app.getAppMetrics();
    const memory = list => Math.round(list.reduce((sum,p) => sum + p.memory.workingSetSize, 0) / 1024);
    console.log(JSON.stringify({ label, elapsed: Date.now()-started, main: memory(metrics.filter(p=>p.type==='Browser')),
      renderers: memory(metrics.filter(p=>p.type==='Tab')), total: memory(metrics),
      cpu: +metrics.reduce((sum,p)=>sum+p.cpu.percentCPUUsage,0).toFixed(2), requests, iconRequests, catalogRequests }));
  }
  const portable = process.env.AI_SWITCHBOARD_PORTABLE_ROOT;
  const discovery = require('../dist-electron/electron/iconDiscovery.js');
  discovery.createIconRequest = () => async (url, kind) => {
    iconRequests++;
    const target = new URL(url);
    if (target.origin !== origin || process.env.AI_SWITCHBOARD_TEST_PHASE === 'restart') throw new Error('Offline icon fixture.');
    const body = kind === 'page' ? Buffer.from('<link rel=icon href=/fixture.svg>')
      : fixtureIcon(target.pathname === '/changed.svg' ? '#1e5080' : '#349883');
    return { url, status: 200, headers: { 'content-type': kind === 'page' ? 'text/html' : 'image/svg+xml' }, bytes: body };
  };
  app.on('session-created', (providerSession) => {
    if (!providerSession.storagePath?.includes(`${path.sep}browser-profiles${path.sep}`)) return;
    providerSession.protocol.handle('https', (request) => {
      requests++;
      const url = new URL(request.url);
      if (url.origin !== origin && url.origin !== otherOrigin) return new Response('Unexpected provider request', { status: 404 });
      if (url.pathname === '/rate-limited') {
        return new Response('Try again later', { status: 429, headers: { 'content-type': 'text/html' } });
      }
      if (url.pathname === '/download') {
        return new Response('fixture file', { headers: { 'content-disposition': 'attachment; filename="fixture.txt"' } });
      }
      if (url.pathname.endsWith('.svg')) return new Response(fixtureIcon('#1e5080'), { headers: { 'content-type': 'image/svg+xml' } });
      return new Response(fixture, { headers: { 'content-type': 'text/html' } });
    });
  });
  require('../dist-electron/electron/main.js');
  const toolbar = await waitFor(() => {
    const contents = BrowserWindow.getAllWindows()[0]?.webContents;
    return contents?.getURL() === toolbarUrl && !contents.isLoading() && contents;
  }, 'the application toolbar');
  const toolbarEval = (code) => toolbar.executeJavaScript(code);
  const state = () => toolbarEval('window.aiSwitchboard.getState()');
  const providerPage = (route) => waitFor(() => webContents.getAllWebContents()
    .find((contents) => contents.getURL() === origin + route && !contents.isLoading()), route);
  const expectZoom = (contents, factor) => assert.ok(
    Math.abs(contents.getZoomFactor() - factor) < 0.001,
    `Expected ${contents.getURL()} zoom ${factor}, got ${contents.getZoomFactor()}`
  );
  const zoom = (id, action) => toolbarEval(`window.aiSwitchboard.zoomProvider(${JSON.stringify(id)}, ${JSON.stringify(action)})`);
  const select = (id) => toolbarEval(`window.aiSwitchboard.selectProvider(${JSON.stringify(id)})`);
  const toolbarIcon = () => toolbarEval('document.querySelector(".provider-tab.active .provider-icon img")?.src');

  const modify = patch=>toolbarEval('(async()=>{const {settings}=await window.aiSwitchboard.getState();return window.aiSwitchboard.saveSettings(Object.assign(settings,'+JSON.stringify(patch)+'))})()');
  const confirmClear = async (scope, id, approve = true) => {
    await toolbarEval('window.aiSwitchboard.openSettingsOverlay("settings")');
    const overlay = await waitFor(() => webContents.getAllWebContents().find(w => w.getURL().endsWith('?overlay=settings') && !w.isLoading()), 'settings overlay');
    const evaluate = code => overlay.executeJavaScript(code);
    await waitFor(() => evaluate('!!document.querySelector(".preferences")'), 'preferences');
    const task = evaluate('window.aiSwitchboard.clearData('+JSON.stringify(scope)+','+JSON.stringify(id)+')');
    await waitFor(() => evaluate('document.querySelector("dialog[open]") && document.activeElement.textContent==="Cancel"'), 'safe default');
    await evaluate(approve ? 'document.querySelector("dialog .danger").click()' : 'document.querySelector("dialog button").click()');
    await task;
    await toolbarEval('window.aiSwitchboard.closeSettingsOverlay()');
    await waitFor(() => overlay.isDestroyed(), 'closed overlay');
  };
  if(process.env.AI_SWITCHBOARD_TEST_PHASE==='restart'){
    const page=await providerPage('/alpha');
    sample('warm');
    expectZoom(page,1.2);
    assert.equal((await page.session.cookies.get({name:'profile'}))[0].value,'alpha');
    assert.equal(await page.executeJavaScript('localStorage.getItem("login-fixture")'),'preserved');
    assert.ok(await waitFor(toolbarIcon,'offline icon'));
    await confirmClear('all', undefined, false);
    await page.executeJavaScript('caches.open("site-resources").then(()=>true)');
    await page.executeJavaScript('new Promise((resolve,reject)=>{const r=indexedDB.open("keep");r.onsuccess=()=>{r.result.close();resolve(true)};r.onerror=reject})');
    assert.equal(await page.executeJavaScript('caches.has("site-resources")'),true);
    await confirmClear('site-cache','test-alpha');
    assert.equal(await page.executeJavaScript('caches.has("site-resources")'),false);
    assert.equal(await page.executeJavaScript('indexedDB.databases().then(d=>d.some(x=>x.name==="keep"))'),true);
    assert.equal(await page.executeJavaScript('localStorage.getItem("login-fixture")'),'preserved');
    assert.equal((await page.session.cookies.get({name:'profile'})).length,1);
    await confirmClear('cache');
    assert.equal(await page.executeJavaScript('localStorage.getItem("login-fixture")'),'preserved');
    assert.equal((await page.session.cookies.get({name:'profile'})).length,1);
    const shared=page.session;
    await select('test-other');
    const before = await waitFor(()=>webContents.getAllWebContents().find(w=>w.getURL()===otherOrigin+'/'&&!w.isLoading()),'other site before clear');
    assert.equal(await before.executeJavaScript('caches.has("remove")'),true);
    assert.equal(await before.executeJavaScript('localStorage.getItem("login-fixture")'),'other');
    await confirmClear('site','test-other');
    assert.equal((await shared.cookies.get({name:'profile'})).length,1);
    await select('test-other');
    const other=await waitFor(()=>webContents.getAllWebContents().find(w=>w.getURL()===otherOrigin+'/'&&!w.isLoading()),'other site');
    assert.equal(await other.executeJavaScript('localStorage.getItem("login-fixture")'),null);
    assert.equal(await other.executeJavaScript('caches.has("remove")'),false);
    await confirmClear('all');
    assert.deepEqual(await shared.cookies.get({name:'profile'}),[]);
    return;
  }
  const alpha = await providerPage('/alpha');
  sample('cold');
  expectZoom(alpha, 1);
  assert.equal((await state()).protection.engineAvailable, true);
  await alpha.executeJavaScript('fetch("https://ads.example.com/ad.js").catch(() => null)');
  await waitFor(async () => (await state()).protection.blockedRequests > 0, 'ad filter');
  await alpha.loadURL(origin + '/rate-limited');
  assert.equal((await state()).settings.lastUrls['test-alpha'], origin + '/alpha');
  for (let i=0; i<3; i++) {
    assert.equal((await state()).navigation.phase, 'error');
    assert.match((await state()).navigation.message, /429/);
    const complete = new Promise(resolve => alpha.once('did-finish-load', resolve));
    await toolbarEval('window.aiSwitchboard.retryNavigation()');
    await complete;
    assert.equal(alpha.getURL(), origin + '/rate-limited');
  }
  await alpha.loadURL(origin + '/alpha');
  await waitFor(() => toolbarEval(`document.querySelector("button[title='Zoom in']")?.disabled === false`), 'the zoom controls to enable');
  await toolbarEval(`document.querySelector("button[title='Zoom in']").click()`);
  await waitFor(async () => (await state()).navigation.zoomPercent === 110, 'zoom-in IPC from the toolbar');
  assert.equal((await zoom('test-alpha', 'in')).zoomPercent, 120);
  expectZoom(alpha, 1.2);
  expectZoom(toolbar, 1);

  await alpha.executeJavaScript('document.querySelector("textarea").value = "draft"');
  await alpha.session.cookies.set({ url: origin, name: 'profile', value: 'alpha', expirationDate: Date.now() / 1000 + 3600 });
  await alpha.executeJavaScript('localStorage.setItem("login-fixture", "preserved")');
  const firstIcon = await waitFor(toolbarIcon, 'toolbar favicon after automatic discovery');

  assert.match(firstIcon, /^data:image\/png/);
  const win = BrowserWindow.getAllWindows()[0];
  win.setContentSize(1120, 750);
  await waitFor(() => win.contentView.children.some(v => v.webContents === alpha && v.getBounds().height === win.getContentSize()[1] - 48), 'view resize');
  await toolbarEval('window.aiSwitchboard.openSettingsOverlay("library")');
  const overlay=await waitFor(()=>webContents.getAllWebContents().find(w=>w.getURL().endsWith('?overlay=library')&&!w.isLoading()),'library');
  await waitFor(()=>overlay.executeJavaScript('document.querySelectorAll("article").length>100'),'library cards');
  await overlay.executeJavaScript('const search=document.querySelector("input[type=search]");search.value="fixture";search.dispatchEvent(new Event("input",{bubbles:true}))');
  await waitFor(()=>overlay.executeJavaScript('document.querySelectorAll("article").length===3'),'library search');
  await waitFor(() => overlay.executeJavaScript('document.querySelectorAll("article .provider-icon img").length === 2'), 'library icons');
  assert.equal(await overlay.executeJavaScript('document.querySelectorAll("article .provider-icon svg").length'), 1);
  assert.equal(await overlay.executeJavaScript('Array.from(document.querySelectorAll("article .provider-icon")).every(el => !el.textContent.trim())'), true);
  await overlay.executeJavaScript('document.querySelector("article button[title=Favorite]").click()');
  await waitFor(async()=>(await state()).settings.favorites.length===1,'favorite');
  await toolbarEval('window.aiSwitchboard.closeSettingsOverlay()');
  await select('test-beta');
  const beta=await providerPage('/beta');
  assert.equal(beta.session,alpha.session);
  assert.equal(alpha.session.listenerCount('will-download'),1);
  assert.equal(await beta.executeJavaScript('localStorage.getItem("login-fixture")'),'preserved');
  await zoom('test-beta','out');
  expectZoom(beta,0.9);
  expectZoom(alpha,1.2);
  await toolbarEval('window.transfers=[];window.aiSwitchboard.onDownloadEvent(e=>window.transfers.push(e));true');
  await select('test-alpha');
  assert.equal((await providerPage('/alpha')).id, alpha.id);
  assert.equal(await alpha.executeJavaScript('document.querySelector("textarea").value'), 'draft');
  await alpha.executeJavaScript('document.querySelector("a").click()', true);
  await providerPage('/second');
  assert.equal((await state()).navigation.canGoBack, true);
  expectZoom(alpha, 1.2);
  const loaded = new Promise(resolve => alpha.once('did-finish-load', resolve));
  await toolbarEval('document.querySelector("[aria-label=Refresh]").click()');
  await loaded;
  assert.equal(alpha.getURL(), origin + '/second');
  await toolbarEval('document.querySelector("[aria-label=Home]").click()');
  await providerPage('/alpha');
  assert.equal((await alpha.session.cookies.get({name:'profile'}))[0].value,'alpha');
  assert.equal(await alpha.executeJavaScript('localStorage.getItem("login-fixture")'),'preserved');
  await alpha.loadURL(origin + '/second');
  await toolbarEval('window.aiSwitchboard.navigateBack()');
  await providerPage('/alpha');
  await toolbarEval('window.aiSwitchboard.navigateForward()');
  await providerPage('/second');
  await toolbarEval('window.aiSwitchboard.navigateBack()');
  await providerPage('/alpha');
  expectZoom(alpha, 1.2);

  await alpha.executeJavaScript(`new Promise((resolve) => {
    const frame = document.createElement('iframe');
    frame.src = '/frame';
    frame.onload = () => { frame.contentWindow.history.pushState({}, '', '/frame#local'); resolve(); };
    document.body.append(frame);
  })`);
  assert.equal((await state()).settings.lastUrls['test-alpha'], origin + '/alpha');

  await alpha.executeJavaScript('document.querySelector("[download]").click()', true);
  const downloaded = path.join(portable, 'data', 'downloads', 'fixture.txt');
  await waitFor(async () => (await fs.readFile(downloaded, 'utf8').catch(() => '')) === 'fixture file', 'the portable download');
  alpha.debugger.attach('1.3');
  try {
    const { root: document } = await alpha.debugger.sendCommand('DOM.getDocument');
    const { nodeId } = await alpha.debugger.sendCommand('DOM.querySelector', { nodeId: document.nodeId, selector: 'input' });
    await alpha.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [downloaded] });
    assert.equal(await alpha.executeJavaScript('document.querySelector("input").files[0].text()'), 'fixture file');
  } finally {
    alpha.debugger.detach();
  }

  await waitFor(()=>toolbarEval('window.transfers.some(e=>e.providerId==="test-alpha"&&e.state==="completed")'),'download attribution');
  await beta.executeJavaScript('document.querySelector("[download]").click()',true);
  await waitFor(()=>toolbarEval('window.transfers.some(e=>e.providerId==="test-beta"&&e.state==="completed")'),'background download');
  const shared=alpha.session;
  await modify({maxKeepAlive:1,css:'body { --switchboard-test: applied; }'});

  await waitFor(()=>beta.isDestroyed(),'inactive page closed');
  assert.equal(webContents.getAllWebContents().filter(w => w.session === shared).length, 1);
  await select('test-other');
  const other=await waitFor(()=>webContents.getAllWebContents().find(w=>w.getURL()===otherOrigin+'/'&&!w.isLoading()),'other site');
  assert.equal(other.session,shared);
  assert.equal(await other.executeJavaScript('localStorage.getItem("login-fixture")'),null);
  await other.executeJavaScript('caches.open("remove").then(()=>true)');
  await other.executeJavaScript('localStorage.setItem("login-fixture","other")');
  await select('test-alpha');
  const reopened=await providerPage('/alpha');
  assert.equal(alpha.isDestroyed(),true);
  assert.equal(reopened.session,shared);
  await waitFor(async()=>await reopened.executeJavaScript('getComputedStyle(document.body).getPropertyValue("--switchboard-test").trim()')==='applied','local CSS after page recreation');
  assert.equal(await reopened.executeJavaScript('typeof process'), 'undefined');
  assert.equal(await reopened.executeJavaScript('localStorage.getItem("login-fixture")'),'preserved');
  await modify({enabled:['test-alpha','test-other']});
  assert.equal((await shared.cookies.get({name:'profile'})).length,1);
  assert.equal(shared.listenerCount('will-download'), 1);
  assert.equal(webContents.getAllWebContents().filter(w => w.session === shared).length, 1);
  console.log('Main RSS MiB', Math.round(process.memoryUsage().rss / 1048576), 'renderers', app.getAppMetrics().filter(p => p.type === 'Tab').length);
  await modify({theme:'light'});
  await confirmClear('all',undefined,false);
  await modify({theme:'dark'});
  reopened.forcefullyCrashRenderer();
  await waitFor(async () => (await state()).navigation.phase === 'crashed','crash screen');
  await toolbarEval('window.aiSwitchboard.retryNavigation()');
  const recovered=await providerPage('/alpha');
  assert.equal(recovered.session,shared);
  assert.notEqual(recovered.id,reopened.id);
  for(let batch=0;batch<3;batch++){
    for(let i=0;i<8;i++) await select(i%2?'test-alpha':'test-other');
    await providerPage('/alpha');
    await delay(350);
    assert.equal(webContents.getAllWebContents().filter(w=>w.session===shared).length,1);
    sample('switch-'+(batch+1));
  }
  if (process.env.SWITCHBOARD_SOAK === '1') {
    for(let i=0;i<6;i++) {
      await confirmClear('cache',undefined,false);
      for(let j=0;j<10;j++) await select(j%2?'test-alpha':'test-other');
      await providerPage('/alpha');
      await delay(10000);
      assert.equal(webContents.getAllWebContents().filter(w=>w.session===shared).length,1);
      sample('soak-'+i);
    }
  }
  await delay(1600);
  sample('idle');
  assert.equal(shared.listenerCount('will-download'),1);
  await shared.cookies.flushStore();
  shared.flushStorageData();
}

async function run() {
  const portable = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-runtime-'));
  const settingsDir = path.join(portable, 'data', 'settings');
  const settingsFile = path.join(settingsDir, 'settings.json');
  await fs.mkdir(settingsDir, { recursive: true });
  const lists = path.join(portable, 'data', 'filter-lists');
  await fs.mkdir(lists, { recursive: true });
  await fs.writeFile(path.join(lists,'adguard-dns-filter.txt'), '||ads.example.com^');
  await fs.writeFile(path.join(lists,'peter-lowe-hosts.txt'), '127.0.0.1 tracker.example.net');
  await fs.writeFile(path.join(lists,'metadata.json'), JSON.stringify({ lastUpdated: new Date().toISOString() }));
  await fs.writeFile(settingsFile, JSON.stringify({
    providers: [
      {id:'test-other',name:'Fixture Other',url:otherOrigin+'/'},
      { id: 'test-alpha', name: 'Fixture Alpha', url: origin + '/alpha', category: 'alpha' },
      { id: 'test-beta', name: 'Fixture Beta', url: origin + '/beta', category: 'beta' }
    ],
    providerOrder: { general: ['test-alpha'], roleplay: ['test-beta'] },
    homeProviderIds: { general: 'test-alpha', roleplay: 'test-beta' },
    recentProviderIds: { roleplay: ['test-beta'] },
    selectedProviderId: 'test-alpha',
    askWhereToSave: false,
    protection: { enabled: true }
  }));
  try {
    for (const phase of ['initial', 'restart']) {
      await new Promise((resolve, reject) => {
        const child = spawn(require('electron'), [...process.argv.slice(2), __filename], {
          cwd: root,
          env: { ...process.env, AI_SWITCHBOARD_PORTABLE_ROOT: portable, AI_SWITCHBOARD_TEST_PHASE: phase },
          stdio: 'inherit'
        });
        const timeout = setTimeout(() => child.kill(), process.env.SWITCHBOARD_SOAK === '1' ? 150000 : 60000);
        child.once('error', (error) => { clearTimeout(timeout); reject(error); });
        child.once('exit', (code) => {
          clearTimeout(timeout);
          if (code === 0) resolve();
          else reject(new Error(`Electron runtime test (${phase}) exited with code ${code}`));
        });
      });
      if (phase === 'initial') {
        const saved = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
        assert.deepEqual(saved.providerZoom, { 'test-alpha': 120, 'test-beta': 90 });
      }
    }
    const saved = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
    assert.ok(saved.favorites.length);
    console.log('Electron runtime checks OK: shared session, toolbar, search, favorites, zoom, transfers, eviction, site data and restart.');
  } finally {
    await fs.rm(portable, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

if (process.versions.electron) {
  const { app } = require('electron');
  runInElectron().then(() => app.quit(), (error) => { console.error(error); app.exit(1); });
} else {
  run().catch((error) => { console.error(error); process.exitCode = 1; });
}
