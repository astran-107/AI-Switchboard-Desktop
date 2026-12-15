const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { BUILTIN_PROVIDERS } = require('../dist-electron/electron/catalog');
const main = require.resolve('../dist-electron/electron/main');

// Exercise the compiled IPC transactions and actual filesystem without a GUI.
// Chromium storage semantics are tested separately in test-electron-runtime.
async function start(root) {
  const handlers = new Map(),
    sessions = new Map();
  const events = [];
  let sender, current, startupError;
  class Contents extends EventEmitter {
    navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    setWindowOpenHandler() {}
    send(...args) {
      events.push(args);
      if (args[0] === 'confirm:show')
        queueMicrotask(() => handlers.get('confirm:answer')({ sender, senderFrame: sender.mainFrame }, electron.approve));
    }
    focus() {}
    isDestroyed() {
      return !!this.closed;
    }
    getURL() { return this.url; }
    isLoading() {
      return false;
    }
    isCrashed() {
      return false;
    }
    close() {
      this.closed = true;
      this.emit('destroyed');
    }
    reload() { this.reloaded = this.url; }
    async loadURL(url) {
      this.url = url;
    }
  }
  class Window extends EventEmitter {
    webContents = (sender = new Contents());
    contentView = {
      addChildView(view) {
        current = view.webContents;
      },
      removeChildView() {}
    };
    setBackgroundColor() {}
    setMenu() {}
    getContentSize() {
      return [1200, 900];
    }
    isDestroyed() {
      return false;
    }
    async loadURL(url) {
      sender.mainFrame = { url };
    }
  }
  class View {
    webContents = new Contents();
    constructor(options) {
      if (options.webPreferences.session.failView) throw new Error('View failure');
      this.webContents.session = options.webPreferences.session;
    }
    setBackgroundColor() {}
    setVisible(value) { this.webContents.visible = value; }
    setBounds() {}
  }
  function fromPath(dir) {
    if (!sessions.has(dir)) {
      const session = new EventEmitter();
      session.calls = [];
      session.flushStorageData = () => {};
      session.cookies = { get: async () => [] };
      session.setDownloadPath = () => {};
      for (const method of ['clearCache', 'clearStorageData', 'clearData', 'clearAuthCache']) {
        session[method] = async () => {
          session.calls.push(method);
        };
      }
      sessions.set(dir, session);
    }
    return sessions.get(dir);
  }
  const app = Object.assign(new EventEmitter(), {
    getAppPath: () => root,
    getVersion: () => 'test',
    setPath() {},
    quit() {},
    requestSingleInstanceLock: () => true,
    whenReady: async () => {}
  });
  const electron = {
    app,
    BrowserWindow: Window,
    WebContentsView: View,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    session: {
      fromPath,
      defaultSession: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }
    },
    approve: false,
    dialog: {
      showErrorBox: (_, error) => {
        startupError = error;
      }
    }
  };
  require.cache[require.resolve('electron')] = { exports: electron };
  require.cache[require.resolve('../dist-electron/electron/protection')] = {
    exports: {
      ProtectionManager: class {
        shouldAutoUpdate() {
          return false;
        }
        registerSession() {}
        unregisterSession() {}
        setSettings() {}
        setProviderAllowlist() {}
        getStatus() {
          return {};
        }
      }
    }
  };
  const icons = require('../dist-electron/electron/websiteIcons');
  icons.WebsiteIconManager = class {
    request() {}
    configure() {}
  };
  process.env.AI_SWITCHBOARD_PORTABLE_ROOT = root;
  delete require.cache[main];
  require(main);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ifError(startupError);
  const call = (name, ...args) => handlers.get(name)({ sender, senderFrame: sender.mainFrame }, ...args);
  const state = () => structuredClone(call('app:get-state'));
  return {
    state,
    call,
    handlers,
    current: () => current,
    events,
    sessions,
    electron,
    stop: () => app.emit('before-quit')
  };
}
test('shared session, safe IPC, background downloads, view eviction and global confirmation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { state, call, handlers, current, events, sessions, electron, stop } = await start(root);
  const select = (id) => call('provider:select', id);
  const save = (patch) => call('settings:save', { ...state().settings, ...patch });
  assert.equal(state().settings.providers.length, BUILTIN_PROVIDERS.length);
  select('chatgpt');
  const first = current();
  first.url = 'https://chatgpt.com/c/123';
  call('navigation:refresh');
  assert.equal(first.reloaded, 'https://chatgpt.com/c/123');
  call('navigation:home');
  assert.equal(first.url, 'https://chatgpt.com/');
  assert.throws(() => handlers.get('navigation:home')({ sender: first }), /only available/);
  assert.throws(
    () => handlers.get('app:get-state')({ sender: first, senderFrame: first.mainFrame }),
    /only available/
  );
  first.getZoomFactor = () => 1;
  const failUrl = 'https://chatgpt.com/c/failed';
  first.emit('did-start-navigation', { isMainFrame: true, url: failUrl });
  first.emit('did-fail-load', {}, -105, 'DNS', failUrl, true);
  first.emit('did-stop-loading');
  first.emit('did-finish-load');
  assert.equal(state().navigation.phase, 'error');
  assert.equal(first.visible, false);
  call('navigation:retry');
  assert.equal(first.url, failUrl);
  first.emit('did-start-navigation', { isMainFrame: true, url: 'https://chatgpt.com/' });
  first.emit('did-fail-load', {}, -105, 'DNS', failUrl, true);
  first.url = 'https://chatgpt.com/';
  first.emit('did-navigate', {}, 'https://chatgpt.com/', 200);
  first.emit('did-finish-load');
  assert.equal(state().navigation.phase, 'ready');
  assert.equal(first.visible, true);
  const exported = path.join(root, 'backup.json');
  electron.dialog.showSaveDialog = async () => ({ filePath: exported });
  electron.dialog.showOpenDialog = async () => ({ filePaths: [exported] });
  await call('settings:backup', 'export');
  const backup = JSON.parse(fs.readFileSync(exported, 'utf8'));
  assert.deepEqual(backup.lastUrls, {});
  assert.equal(backup.providers, undefined);
  fs.writeFileSync(exported, JSON.stringify({ ...backup, maxKeepAlive: -1 }));
  await assert.rejects(call('settings:backup', 'import'));
  assert.equal(state().settings.maxKeepAlive, 3);
  first.setZoomFactor = () => {};
  fs.writeFileSync(exported, JSON.stringify({ ...backup, theme: 'light' }));
  electron.approve = true;
  await call('settings:backup', 'import');
  assert.equal(state().settings.theme, 'light');
  electron.approve = false;
  const stale = state().settings;
  save({ askWhereToSave: false });
  assert.throws(() => call('settings:save', stale));
  select('gemini');
  const second = current();
  second.url = 'https://gemini.google.com/app/deep';
  call('navigation:home');
  assert.equal(second.url, 'https://gemini.google.com/');
  assert.equal(first.session, second.session);
  assert.equal(sessions.size, 1);
  assert.equal(first.session.listenerCount('will-download'), 1);
  function transfer(source) {
    const item = Object.assign(new EventEmitter(), {
      getFilename: () => 'file.txt',
      setSavePath: (p) => (item.path = p),
      getSavePath: () => item.path
    });
    first.session.emit('will-download', {}, item, source);
    return item;
  }
  const a = transfer(first),
    b = transfer(second);
  assert.notEqual(a.path, b.path);
  a.emit('done', {}, 'completed');
  b.emit('done', {}, 'interrupted');
  assert.equal(b.listenerCount('updated'), 0);
  assert.equal(events.filter(([name]) => name === 'download:event').at(-1)[1].state, 'interrupted');
  assert.deepEqual(
    events.filter(([name]) => name === 'download:event').map(([, d]) => d.providerId),
    ['chatgpt', 'gemini', 'chatgpt', 'gemini']
  );
  select('claude');
  select('chatgpt');
  select('grok');
  assert.equal(second.isDestroyed(), true);
  assert.equal(first.isDestroyed(), false);
  save({ maxKeepAlive: 1 });
  assert.equal(first.isDestroyed(), true);
  assert.equal(current().isDestroyed(), false);
  select('chatgpt');
  assert.notEqual(current(), first);
  assert.equal(current().session, first.session);
  save({ enabled: ['gemini'], favorites: ['chatgpt'] });
  assert.equal(state().activeProviderId, 'gemini');
  assert.throws(() => select('chatgpt'));
  await call('storage:clear', 'all');
  assert.deepEqual(first.session.calls, []);
  electron.approve = true;
  await call('storage:clear', 'cache');
  await call('storage:clear', 'all');
  assert.deepEqual(first.session.calls, ['clearCache', 'clearData', 'clearAuthCache']);
  save({ enabled: [] });
  assert.equal(state().activeProviderId, '');
  stop();
  const file = path.join(root, 'data/settings/settings.json');
  fs.writeFileSync(file, 'broken');
  const restarted = await start(root);
  assert.deepEqual(restarted.state().settings.favorites, ['chatgpt']);
  assert.deepEqual(restarted.state().settings.enabled, []);
  restarted.stop();
});
