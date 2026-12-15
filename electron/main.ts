import {
  app,
  BrowserWindow,
  WebContentsView,
  session,
  ipcMain,
  shell,
  dialog,
  Menu,
  clipboard
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_PROVIDER_ZOOM, RECENT_PROVIDER_LIMIT } from '../src/lib/types';
import type { AppSettings, AppState, DownloadEvent, NavigationState, ProviderConfig } from '../src/lib/types';
import { ProtectionManager } from './protection';
import { WebsiteIconManager } from './websiteIcons';
import { DownloadPathAllocator, sanitizeDownloadFilename } from './downloadPaths';
import {
  isInternalProviderUrl,
  isPrimaryProviderUrl,
  isSafeHttpUrl,
  isSafeMediaUrl,
  isSameAppPageUrl
} from './urlPolicy';
import { surface } from '../src/lib/theme';
import type { Confirmation } from '../src/lib/types';
import { Catalog } from './catalog';
import { discardRemovedCustomSettings, loadSettings, restore, snapshot, startup, stepProviderZoom } from './settings';
import { SharedBrowser, ViewRegistry, clearBrowser } from './resources';

// Some AppImage launchers add a fallback flag on systems without user namespaces.
// Never open remote provider content without Chromium sandbox support.
if (app.isPackaged && process.platform === 'linux') {
  if (app.commandLine.hasSwitch('no-sandbox')) {
    dialog.showErrorBox('Sandbox unavailable', 'AI Switchboard requires Linux support for Chromium sandboxing. The app will close.');
    app.exit(1);
  }
  app.enableSandbox();
}

const browser = new SharedBrowser();
let catalog: Catalog;
const providerViews = new ViewRegistry<WebContentsView>();
const owners = new WeakMap<Electron.WebContents, string>();
const TOOLBAR_HEIGHT = 48;
const DEFAULT_WIDTH = 1480;
const DEFAULT_HEIGHT = 940;

function resolvePortableRoot(): string {
  const override = process.env.AI_SWITCHBOARD_PORTABLE_ROOT;
  if (override) return path.resolve(override);
  // An AppImage mounts its executable in a temporary read-only filesystem.
  if (app.isPackaged && process.platform === 'linux') return path.join(app.getPath('appData'), 'AI Switchboard');
  if (app.isPackaged) return path.dirname(app.getPath('exe'));
  // Keep the existing source-run profile available to users upgrading in place.
  if (fs.existsSync(path.join(app.getAppPath(), 'data'))) return app.getAppPath();
  return path.join(app.getPath('appData'), 'AI Switchboard Development');
}

const portableRoot = resolvePortableRoot();
const dataRoot = path.join(portableRoot, 'data');
const browserRoot = path.join(dataRoot, 'browser-profiles');
const browserRuntimeRoot = path.join(dataRoot, 'browser-runtime');
const appDataRoot = path.join(dataRoot, 'app');
const settingsRoot = path.join(dataRoot, 'settings');
const downloadsRoot = path.join(dataRoot, 'downloads');
const logsRoot = path.join(dataRoot, 'logs');
const crashDumpsRoot = path.join(dataRoot, 'crash-dumps');
const filterListsRoot = path.join(dataRoot, 'filter-lists');
const websiteIconsRoot = path.join(dataRoot, 'app-icons');

let portableSetupError: string | null = null;
try {
  for (const directory of [
    dataRoot,
    browserRoot,
    browserRuntimeRoot,
    appDataRoot,
    settingsRoot,
    downloadsRoot,
    logsRoot,
    crashDumpsRoot,
    filterListsRoot
  ]) {
    fs.mkdirSync(directory, { recursive: true });
  }

  // Override Electron's default per-user locations before app.ready.
  app.setPath('userData', appDataRoot);
  app.setPath('sessionData', browserRuntimeRoot);
  app.setPath('downloads', downloadsRoot);
  app.setPath('logs', logsRoot);
  app.setPath('crashDumps', crashDumpsRoot);
} catch (error) {
  portableSetupError = `AI Switchboard cannot create or write its portable data folder. Check write access to ${dataRoot} and try again.\n\n${String(error)}`;
}

const gotSingleInstanceLock = portableSetupError ? true : app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();

let mainWindow: BrowserWindow | null = null;
let settingsOverlayView: WebContentsView | null = null;
let activeProviderId = '';
const downloadListeners = new WeakMap<Electron.Session, (...args: any[]) => void>();
const downloadPathAllocator = new DownloadPathAllocator();
let pendingSettingsSaveTimer: ReturnType<typeof setTimeout> | null = null;
let activeViewAttached = false;
let appSettings: AppSettings;
let protectionManager: ProtectionManager;
let websiteIcons: WebsiteIconManager;

const settingsFile = path.join(settingsRoot, 'settings.json');

const backupFile = settingsFile + '.good';
let maintenance = false;
let mirroredRevision: number | undefined;

function getAppPageUrl(): string {
  if (!app.isPackaged && process.argv.includes('--switchboard-dev')) return 'http://127.0.0.1:5173/';
  return pathToFileURL(path.join(app.getAppPath(), 'dist-ui', 'index.html')).href;
}

function assertTrustedAppSender(event: Electron.IpcMainInvokeEvent, allowSettingsOverlay = true): void {
  const sender = event.sender;
  const isMainRenderer = Boolean(
    mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents
  );
  const isSettingsRenderer = Boolean(
    allowSettingsOverlay &&
      settingsOverlayView &&
      !settingsOverlayView.webContents.isDestroyed() &&
      sender === settingsOverlayView.webContents
  );
  if (!isMainRenderer && !isSettingsRenderer) {
    throw new Error('This operation is only available to an AI Switchboard renderer.');
  }

  const frame = event.senderFrame;
  if (!frame || frame !== sender.mainFrame || !isSameAppPageUrl(frame.url, getAppPageUrl())) {
    throw new Error('The IPC sender is not on the trusted AI Switchboard application page.');
  }
}

async function openExternalSafely(value: string, sourceProviderId = activeProviderId): Promise<void> {
  if (!isSafeHttpUrl(value)) return;
  try {
    await shell.openExternal(value);
  } catch (error) {
    sendProviderStatus(
      sourceProviderId,
      'error',
      `Could not open link in your default browser: ${String(error)}`
    );
  }
}

function providerById(id: string): ProviderConfig | undefined {
  return appSettings.providers.find((provider) => provider.id === id);
}

function writeSettingsSnapshot(settings: AppSettings): void {
  const temporary = `${settingsFile}.${process.pid}.tmp`;
  fs.mkdirSync(settingsRoot, { recursive: true });
  try {
    fs.writeFileSync(temporary, JSON.stringify(snapshot(settings), null, 2), 'utf8');
    fs.renameSync(temporary, settingsFile);
    // Do not copy the full settings file again for each debounced SPA navigation.
    if (mirroredRevision === settings.revision) return;
    // Mirror committed state only. Never promote a failed candidate on recovery.
    try {
      fs.copyFileSync(settingsFile, backupFile + '.tmp');
      fs.renameSync(backupFile + '.tmp', backupFile);
      mirroredRevision = settings.revision;
    } catch (error) {
      console.warn('Settings backup unavailable', error);
    }
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* preserve the original write error */
    }
    throw error;
  }
}

function saveSettingsToDisk(snapshot: AppSettings = appSettings): void {
  // Only cancel the debounced URL save after the replacement snapshot is safely
  // on disk. If the write fails, the pending retry remains scheduled.
  writeSettingsSnapshot(snapshot);
  if (pendingSettingsSaveTimer) {
    clearTimeout(pendingSettingsSaveTimer);
    pendingSettingsSaveTimer = null;
  }
}

// Coalesce provider selection and SPA URL changes into one write per burst.
function scheduleSettingsSaveToDisk(): void {
  if (pendingSettingsSaveTimer) return;
  pendingSettingsSaveTimer = setTimeout(() => {
    pendingSettingsSaveTimer = null;
    try {
      writeSettingsSnapshot(appSettings);
    } catch (error) {
      console.error('Could not persist the last provider selection or page.', error);
      sendProviderStatus(
        activeProviderId,
        'error',
        `Could not save the last provider selection or page: ${String(error)}`
      );
    }
  }, 400);
  pendingSettingsSaveTimer.unref?.();
}

function flushPendingSettingsSave(): void {
  if (!pendingSettingsSaveTimer) return;
  clearTimeout(pendingSettingsSaveTimer);
  pendingSettingsSaveTimer = null;
  try {
    writeSettingsSnapshot(appSettings);
  } catch (error) {
    console.error('Could not save settings before exit.', error);
  }
}

function getProviderZoom(providerId: string): number {
  const zoom = appSettings.providerZoom;
  return Object.hasOwn(zoom, providerId) ? zoom[providerId] : DEFAULT_PROVIDER_ZOOM;
}

type Page = { phase: NavigationState['phase']; target: string; message?: string };
const pages = new WeakMap<WebContentsView, Page>();

function getNavigationState(): NavigationState {
  const view = providerViews.get(activeProviderId);
  const page = view && pages.get(view);
  const contents = view?.webContents;
  const live = contents && !contents.isDestroyed() && !contents.isCrashed() ? contents : undefined;
  return {
    providerId: activeProviderId,
    zoomPercent: getProviderZoom(activeProviderId),
    canGoBack: live?.navigationHistory.canGoBack() ?? false,
    canGoForward: live?.navigationHistory.canGoForward() ?? false,
    phase: page?.phase ?? (activeProviderId ? 'loading' : 'idle'),
    message: page?.message,
    isLoading: page?.phase === 'loading'
  };
}

function sendNavigationState(): NavigationState {
  const navigation = getNavigationState();
  mainWindow?.webContents.send('navigation:state', navigation);
  return navigation;
}

function sendProviderStatus(providerId: string, state: string, message?: string): void {
  mainWindow?.webContents.send('provider:status', { providerId, state, message });
}

function emitDownload(payload: DownloadEvent): void {
  mainWindow?.webContents.send('download:event', payload);
}

function ensureWritableDirectory(candidate: string): string {
  fs.mkdirSync(candidate, { recursive: true });
  if (!fs.statSync(candidate).isDirectory()) throw new Error(`Not a directory: ${candidate}`);
  fs.accessSync(candidate, fs.constants.W_OK);
  return candidate;
}

function getPreferredDownloadDirectory(): string {
  const requested =
    appSettings.lastSaveDirectory && path.isAbsolute(appSettings.lastSaveDirectory)
      ? appSettings.lastSaveDirectory
      : downloadsRoot;
  try {
    return ensureWritableDirectory(requested);
  } catch (preferredError) {
    if (path.resolve(requested) === path.resolve(downloadsRoot)) throw preferredError;
    try {
      ensureWritableDirectory(downloadsRoot);
      appSettings.lastSaveDirectory = downloadsRoot;
      try {
        saveSettingsToDisk();
      } catch (error) {
        console.error('Could not reset the unavailable download folder.', error);
      }
      return downloadsRoot;
    } catch (portableError) {
      throw new Error(
        `Neither the selected download folder nor the portable downloads folder is writable. ${String(portableError || preferredError)}`
      );
    }
  }
}

function registerDownloadHandling(providerSession: Electron.Session): void {
  if (downloadListeners.has(providerSession)) return;
  providerSession.setDownloadPath(downloadsRoot);

  const listener = (event: Electron.Event, item: Electron.DownloadItem, source: Electron.WebContents) => {
    const providerId = owners.get(source) ?? 'unknown';
    const filename = sanitizeDownloadFilename(item.getFilename());
    const askWhereToSave = appSettings.askWhereToSave;
    let preferredDirectory: string;
    try {
      preferredDirectory = askWhereToSave
        ? getPreferredDownloadDirectory()
        : ensureWritableDirectory(downloadsRoot);
    } catch (error) {
      event.preventDefault();
      sendProviderStatus(providerId, 'error', `The download folder is unavailable: ${String(error)}`);
      emitDownload({ state: 'interrupted', providerId, filename });
      return;
    }

    let reservedPath: string | null = null;
    try {
      if (askWhereToSave) {
        // Electron's built-in download dialog is retained; customize its title and starting folder.
        item.setSaveDialogOptions({
          title: 'Save file from AI Switchboard',
          buttonLabel: 'Save',
          defaultPath: path.join(preferredDirectory, filename),
          properties: ['createDirectory', 'showOverwriteConfirmation']
        });
      } else {
        reservedPath = downloadPathAllocator.reserve(path.join(downloadsRoot, filename));
        item.setSavePath(reservedPath);
      }
    } catch (error) {
      if (reservedPath) downloadPathAllocator.release(reservedPath);
      event.preventDefault();
      sendProviderStatus(providerId, 'error', `Could not start download: ${String(error)}`);
      emitDownload({ state: 'interrupted', providerId, filename });
      return;
    }

    emitDownload({ state: 'started', providerId, filename });
    let lastPercent: number | undefined;
    const onUpdated = (_updateEvent: Electron.Event, state: string) => {
      if (state === 'progressing') {
        const receivedBytes = item.getReceivedBytes();
        const totalBytes = item.getTotalBytes();
        const percent = totalBytes > 0 ? Math.round((receivedBytes / totalBytes) * 100) : -1;
        if (percent === lastPercent) return;
        lastPercent = percent;
        emitDownload({
          state: 'progress',
          providerId,
          filename,
          receivedBytes,
          totalBytes
        });
      } else if (state === 'interrupted') {
        emitDownload({ state: 'interrupted', providerId, filename });
      }
    };
    item.on('updated', onUpdated);

    item.once('done', (_doneEvent, state) => {
      item.removeListener('updated', onUpdated);
      if (reservedPath) downloadPathAllocator.release(reservedPath);
      const savePath = item.getSavePath();
      if (state === 'completed') {
        if (savePath && askWhereToSave) {
          appSettings.lastSaveDirectory = path.dirname(savePath);
          try {
            saveSettingsToDisk();
          } catch (error) {
            console.error('Could not save last download directory.', error);
          }
        }
        emitDownload({ state: 'completed', providerId, filename, savePath });
      } else {
        emitDownload({ state: state === 'cancelled' ? 'cancelled' : 'interrupted', providerId, filename });
      }
    });
  };

  providerSession.on('will-download', listener);
  downloadListeners.set(providerSession, listener);
}

function unregisterDownloadHandling(providerSession: Electron.Session): void {
  const listener = downloadListeners.get(providerSession);
  if (!listener) return;
  downloadListeners.delete(providerSession);
  try {
    providerSession.removeListener('will-download', listener as (...args: any[]) => void);
  } catch (error) {
    console.warn('Could not detach a provider download listener cleanly.', error);
  }
}

function showProviderContextMenu(
  contents: Electron.WebContents,
  providerId: string,
  params: Electron.ContextMenuParams
): void {
  const template: Electron.MenuItemConstructorOptions[] = [];
  const linkURL = isSafeHttpUrl(params.linkURL) ? params.linkURL : '';
  const imageURL = isSafeMediaUrl(params.srcURL) ? params.srcURL : '';

  if (linkURL) {
    template.push({
      label: 'Open link in default browser',
      click: () => {
        void openExternalSafely(linkURL, providerId);
      }
    });
    template.push({
      label: 'Copy link address',
      click: () => clipboard.writeText(linkURL)
    });
    template.push({
      label: 'Save link as…',
      click: () => {
        if (!contents.isDestroyed()) contents.downloadURL(linkURL);
      }
    });
  }

  if (imageURL) {
    if (template.length) template.push({ type: 'separator' });
    template.push({
      label: 'Save image as…',
      click: () => {
        if (!contents.isDestroyed()) contents.downloadURL(imageURL);
      }
    });
    template.push({
      label: 'Copy image address',
      click: () => clipboard.writeText(imageURL)
    });
  }

  if (params.isEditable) {
    if (template.length) template.push({ type: 'separator' });
    template.push({ label: 'Undo', role: 'undo' });
    template.push({ label: 'Redo', role: 'redo' });
    template.push({ type: 'separator' });
    template.push({ label: 'Cut', role: 'cut', enabled: Boolean(params.editFlags?.canCut) });
    template.push({ label: 'Copy', role: 'copy', enabled: Boolean(params.editFlags?.canCopy) });
    template.push({ label: 'Paste', role: 'paste', enabled: Boolean(params.editFlags?.canPaste) });
    template.push({
      label: 'Select all',
      role: 'selectAll',
      enabled: Boolean(params.editFlags?.canSelectAll)
    });
  } else if (params.selectionText?.trim()) {
    if (template.length) template.push({ type: 'separator' });
    template.push({ label: 'Copy selection', role: 'copy' });
  }

  if (!template.length) {
    template.push({
      label: 'Back',
      enabled: contents.navigationHistory.canGoBack(),
      click: () => contents.navigationHistory.goBack()
    });
    template.push({
      label: 'Forward',
      enabled: contents.navigationHistory.canGoForward(),
      click: () => contents.navigationHistory.goForward()
    });
    template.push({ label: 'Reload', click: () => contents.reload() });
    template.push({ type: 'separator' });
    template.push({ label: 'Select all', role: 'selectAll' });
    template.push({ label: 'Copy', role: 'copy', enabled: Boolean(params.selectionText) });
  }

  const menu = Menu.buildFromTemplate(template);
  if (mainWindow && !mainWindow.isDestroyed()) menu.popup({ window: mainWindow });
}

function registerProviderWebContents(view: WebContentsView, provider: ProviderConfig): void {
  const contents = view.webContents;
  owners.set(contents, provider.id);
  contents.on('dom-ready', () => {
    if (appSettings.css && isPrimaryProviderUrl(contents.getURL(), provider))
      void contents
        .insertCSS(appSettings.css)
        .catch((error) => sendProviderStatus(provider.id, 'error', String(error)));
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isInternalProviderUrl(url, provider)) {
      // Keep provider/auth popups in the single active provider surface.
      setTimeout(() => {
        if (!contents.isDestroyed()) void contents.loadURL(url).catch(() => undefined);
      }, 0);
    } else {
      void openExternalSafely(url, provider.id);
    }
    return { action: 'deny' };
  });

  contents.on('will-navigate', (event) => {
    if (isInternalProviderUrl(event.url, provider)) return;
    event.preventDefault();
    void openExternalSafely(event.url, provider.id);
  });

  contents.on('will-redirect', (event) => {
    if (!event.isMainFrame || isInternalProviderUrl(event.url, provider)) return;
    event.preventDefault();
    void openExternalSafely(event.url, provider.id);
  });

  contents.on('context-menu', (_event, params) => showProviderContextMenu(contents, provider.id, params));
  contents.on('page-favicon-updated', (_event, urls) => {
    const url = contents.getURL();
    if (isPrimaryProviderUrl(url, provider)) websiteIcons.observe(provider.id, url, urls);
  });

  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = input.key.toLowerCase();
    if (input.alt && key === 'arrowleft') {
      event.preventDefault();
      if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    } else if (input.alt && key === 'arrowright') {
      event.preventDefault();
      if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    } else if (input.control && key === 'r') {
      event.preventDefault();
      contents.reload();
    }
  });

  const finishNavigation = (url: string) => {
    if (providerViews.get(provider.id) !== view || !providerById(provider.id)) return;
    if (isPrimaryProviderUrl(url, provider) && appSettings.lastUrls[provider.id] !== url) {
      appSettings.lastUrls[provider.id] = url;
      scheduleSettingsSaveToDisk();
    }
    if (activeProviderId === provider.id) sendNavigationState();
  };

  const page: Page = { phase: 'loading', target: provider.url };
  pages.set(view, page);
  const current = () => providerViews.get(provider.id) === view;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  contents.once('destroyed', () => clearTimeout(deadline));
  function show(phase: Page['phase'], message?: string) {
    if (!current() || contents.isDestroyed()) return;
    clearTimeout(deadline);
    if (phase === 'loading') {
      deadline = setTimeout(() => {
        if (current() && page.phase === 'loading') {
          show('error', 'The website took too long to respond. Please retry.');
          contents.stop();
        }
      }, 45000);
      deadline.unref();
    }
    page.phase = phase;
    page.message = message;
    view.setVisible(phase === 'ready');
    if (activeProviderId === provider.id) {
      sendNavigationState();
      if (phase === 'ready' && !settingsOverlayView && activeViewAttached) contents.focus();
    }
  }
  contents.on('did-start-navigation', details => {
    if (!details.isMainFrame || details.isSameDocument || !current()) return;
    page.target = details.url;
    show('loading');
  });
  contents.on('did-redirect-navigation', details => {
    if (details.isMainFrame && current()) page.target = details.url;
  });
  contents.on('did-navigate', (_event, url, statusCode) => {
    if (!current()) return;
    page.target = url;
    const zoomFactor = getProviderZoom(provider.id) / 100;
    if (Math.abs(contents.getZoomFactor() - zoomFactor) > 0.001) contents.setZoomFactor(zoomFactor);
    if (statusCode >= 400) {
      show('error', statusCode === 429 ? 'Too many requests. Wait a little before trying again (HTTP 429).'
        : 'The website returned HTTP ' + statusCode + '. Try again later.');
      return;
    }
    finishNavigation(url);
  });
  contents.on('did-navigate-in-page', (_event, url, main) => {
    if (main && current() && (page.phase === 'ready' || page.phase === 'loading')) {
      page.target = url;
      finishNavigation(url);
    }
  });
  contents.on('did-finish-load', () => {
    if (page.phase === 'loading' && !contents.isCrashed() && contents.getURL() === page.target) show('ready');
  });
  contents.on('did-fail-load', (_event, code, _description, url, main) => {
    if (!main || !current() || page.phase === 'crashed' || (url && url !== page.target)) return;
    if (code === -3) {
      if (!contents.isLoadingMainFrame() && contents.getURL() && page.phase === 'loading') {
        page.target = contents.getURL();
        show('ready');
      }
      return;
    }
    const reason = code === -106 ? 'Your device appears to be offline.' :
      code === -105 ? 'The website address could not be resolved.' :
      code === -7 || code === -118 ? 'The connection timed out.' :
      code <= -200 && code >= -299 ? 'The secure connection could not be verified.' :
      'The website could not be reached.';
    show('error', reason + ' (' + code + ')');
  });
  contents.on('render-process-gone', () => {
    show('crashed', 'The page stopped responding. Reopen it to continue.');
  });
  contents.once('destroyed', () => {
    if (providerViews.get(provider.id) !== view) return;
    closeProviderView(provider.id);
  });
}

function createProviderView(provider: ProviderConfig, home: boolean, retry?: string): WebContentsView {
  const providerSession = browser.session;
  let view: WebContentsView | null = null;
  try {
    view = new WebContentsView({
      webPreferences: {
        session: providerSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: true,
        backgroundThrottling: true,
        zoomMode: 'isolated',
        zoomFactor: getProviderZoom(provider.id) / 100,
        autoplayPolicy: 'document-user-activation-required'
      }
    });
    if (view.webContents.session !== providerSession) {
      throw new Error(`The ${provider.name} page was not created with its assigned browser profile.`);
    }
    view.setBackgroundColor(surface[appSettings.theme]);
    view.setVisible(false);
    registerProviderWebContents(view, provider);
    providerViews.set(provider.id, view);

    const lastUrl = appSettings.lastUrls[provider.id];
    const startUrl = retry ?? (!home && lastUrl && isPrimaryProviderUrl(lastUrl, provider) ? lastUrl : provider.url);
    pages.get(view)!.target = startUrl;
    // The did-fail-load handler owns navigation errors. In particular,
    // an ordinary navigation cancellation should not show an error toast.
    void view.webContents.loadURL(startUrl).catch(() => undefined);
    return view;
  } catch (error) {
    if (view && !view.webContents.isDestroyed()) {
      try {
        view.webContents.close();
      } catch {
        /* preserve the creation error */
      }
    }
    if (providerViews.get(provider.id) === view) providerViews.delete(provider.id);
    throw error;
  }
}

function closeProviderView(providerId: string): void {
  const view = providerViews.get(providerId);
  if (!view) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.contentView.removeChildView(view);
    } catch {
      /* the view may already be detached */
    }
  }
  const wasActive = providerId === activeProviderId && activeViewAttached;
  if (wasActive) activeViewAttached = false;
  providerViews.delete(providerId);
  if (!view.webContents.isDestroyed()) {
    try {
      view.webContents.close();
    } catch (error) {
      console.warn(`Could not close the ${providerId} page cleanly.`, error);
    }
  }
  if (wasActive) sendNavigationState();
}

function updateActiveViewBounds(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [width, height] = mainWindow.getContentSize();

  // The settings layer sits above the provider view and covers the complete
  // client area. Keep it aligned with the window whenever the window resizes.
  if (settingsOverlayView && !settingsOverlayView.webContents.isDestroyed()) {
    settingsOverlayView.setBounds({ x: 0, y: 0, width: Math.max(0, width), height: Math.max(0, height) });
  }

  const view = providerViews.get(activeProviderId);
  if (!view || !activeViewAttached) return;
  view.setBounds({
    x: 0,
    y: TOOLBAR_HEIGHT,
    width: Math.max(0, width),
    height: Math.max(0, height - TOOLBAR_HEIGHT)
  });
}

function selectProvider(providerId: string, home = false, retry?: string): NavigationState {
  const provider = providerById(providerId);
  if (!provider) throw new Error(`Unknown AI provider: ${providerId}`);
  if (!appSettings.enabled.includes(providerId))
    throw new Error(`${provider.name} must be enabled before it can be opened from the toolbar.`);
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('The main window is not available.');

  // Prepare the destination before detaching the current provider so a view
  // creation failure leaves the current page visible.
  let view = providerViews.get(providerId);
  if (view && (view.webContents.isDestroyed() || view.webContents.isCrashed())) {
    closeProviderView(providerId);
    view = undefined;
  }
  if (view && providerId === activeProviderId && activeViewAttached) return getNavigationState();
  const createdView = !view;
  if (!view) view = createProviderView(provider, home, retry);

  const nextSettings: AppSettings = {
    ...appSettings,
    last: providerId,
    recentProviderIds: [providerId, ...appSettings.recentProviderIds.filter((id) => id !== providerId)].slice(
      0,
      RECENT_PROVIDER_LIMIT
    )
  };

  const previousSettings = appSettings;
  const previousProviderId = activeProviderId;
  const previousView = providerViews.get(previousProviderId);

  try {
    appSettings = nextSettings;
    if (previousView && activeViewAttached) {
      mainWindow.contentView.removeChildView(previousView);
      activeViewAttached = false;
    }

    activeProviderId = providerId;
    mainWindow.contentView.addChildView(view);
    activeViewAttached = true;
    if (settingsOverlayView && !settingsOverlayView.webContents.isDestroyed()) {
      // addChildView moves an existing child to the top of the view stack.
      mainWindow.contentView.addChildView(settingsOverlayView);
    }
    updateActiveViewBounds();
    if (settingsOverlayView && !settingsOverlayView.webContents.isDestroyed()) {
      settingsOverlayView.webContents.focus();
    } else {
      view.webContents.focus();
    }
  } catch (error) {
    try {
      mainWindow.contentView.removeChildView(view);
    } catch {
      /* it may never have been attached */
    }
    activeProviderId = previousProviderId;
    appSettings = previousSettings;
    activeViewAttached = false;
    if (previousView && !previousView.webContents.isDestroyed() && !previousView.webContents.isCrashed()) {
      try {
        mainWindow.contentView.addChildView(previousView);
        activeViewAttached = true;
        updateActiveViewBounds();
        if (settingsOverlayView && !settingsOverlayView.webContents.isDestroyed()) {
          mainWindow.contentView.addChildView(settingsOverlayView);
        }
      } catch (restoreError) {
        console.error('Could not restore the previous provider view after a failed switch.', restoreError);
      }
    }
    if (createdView) closeProviderView(providerId);
    throw error;
  }

  providerViews.trim(providerId, appSettings.maxKeepAlive, closeProviderView);
  if (previousProviderId !== providerId || previousSettings.recentProviderIds[0] !== providerId) {
    scheduleSettingsSaveToDisk();
  }
  return sendNavigationState();
}

function getAppState(): AppState {
  return {
    catalog: {
      version: catalog.current.version,
      checked: catalog.checked,
      message: catalog.message
    },
    settings: appSettings,
    dataDirectory: dataRoot,
    activeProviderId,
    navigation: getNavigationState(),
    version: app.getVersion(),
    protection: protectionManager.getStatus()
  };
}

function closeSettingsOverlay(): void {
  const overlay = settingsOverlayView;
  if (!overlay) return;

  // Clear the shared reference first so destroy events cannot re-enter cleanup.
  settingsOverlayView = null;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.contentView.removeChildView(overlay);
    } catch {
      // The parent may already be closing or the view may already be detached.
    }
  }
  if (!overlay.webContents.isDestroyed()) {
    overlay.webContents.close();
  }

  const activeView = providerViews.get(activeProviderId);
  if (activeView && !activeView.webContents.isDestroyed()) activeView.webContents.focus();
  else if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.focus();

  // The settings layer has its own renderer. Refresh the toolbar renderer after
  // closing so toolbar order, theme and active service stay in sync.
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('settings:refresh');
  }
}

async function openSettingsOverlay(page = 'library'): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error('The main window is not available.');
  }

  if (settingsOverlayView && !settingsOverlayView.webContents.isDestroyed()) {
    mainWindow.contentView.addChildView(settingsOverlayView);
    updateActiveViewBounds();
    settingsOverlayView.webContents.focus();
    return;
  }

  if (settingsOverlayView) {
    const staleOverlay = settingsOverlayView;
    settingsOverlayView = null;
    try {
      mainWindow.contentView.removeChildView(staleOverlay);
    } catch {
      /* already detached */
    }
    if (!staleOverlay.webContents.isDestroyed()) staleOverlay.webContents.close();
  }

  const overlay = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  });

  // WebContentsView defaults to an opaque white surface. Transparent alpha is
  // required so the dimmed provider page remains visible beneath the dialog.
  overlay.setBackgroundColor('#00000000');
  settingsOverlayView = overlay;
  mainWindow.contentView.addChildView(overlay);
  updateActiveViewBounds();

  overlay.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalSafely(url);
    return { action: 'deny' };
  });

  const appPageUrl = getAppPageUrl();
  overlay.webContents.on('will-navigate', (event) => {
    if (isSameAppPageUrl(event.url, appPageUrl)) return;
    event.preventDefault();
    void openExternalSafely(event.url);
  });

  overlay.webContents.on('will-redirect', (event) => {
    if (!event.isMainFrame || isSameAppPageUrl(event.url, appPageUrl)) return;
    event.preventDefault();
    void openExternalSafely(event.url);
  });

  overlay.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') {
      event.preventDefault();
      overlay.webContents.send('settings:request-close');
    }
  });

  overlay.webContents.once('render-process-gone', () => {
    if (settingsOverlayView === overlay) closeSettingsOverlay();
  });

  const settingsUrl = `${appPageUrl}?overlay=${page}`;
  try {
    await overlay.webContents.loadURL(settingsUrl);
    if (settingsOverlayView === overlay && !overlay.webContents.isDestroyed()) {
      updateActiveViewBounds();
      overlay.webContents.focus();
    }
  } catch (error) {
    if (settingsOverlayView === overlay) closeSettingsOverlay();
    throw error;
  }
}

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    minWidth: 1020,
    minHeight: 680,
    frame: false,
    show: false,
    backgroundColor: surface[appSettings.theme],
    autoHideMenuBar: true,
    title: 'AI Switchboard',
    icon: path.join(app.getAppPath(), 'assets', process.platform === 'linux' ? 'icon.png' : 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  });
  mainWindow.setMenu(null);
  const appPageUrl = getAppPageUrl();
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalSafely(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event) => {
    if (isSameAppPageUrl(event.url, appPageUrl)) return;
    event.preventDefault();
    void openExternalSafely(event.url);
  });
  mainWindow.webContents.on('will-redirect', (event) => {
    if (!event.isMainFrame || isSameAppPageUrl(event.url, appPageUrl)) return;
    event.preventDefault();
    void openExternalSafely(event.url);
  });
  mainWindow.on('resize', updateActiveViewBounds);
  mainWindow.on('closed', () => {
    const overlay = settingsOverlayView;
    settingsOverlayView = null;
    if (overlay && !overlay.webContents.isDestroyed()) overlay.webContents.close();
    mainWindow = null;
    activeViewAttached = false;
    for (const id of providerViews.keys()) closeProviderView(id);
  });

  const window = mainWindow;
  void window.loadURL(appPageUrl).catch((error) => {
    if (window.isDestroyed()) return;
    dialog.showErrorBox('AI Switchboard could not load its interface', String(error));
    app.exit(1);
  });
  if (!app.isPackaged && process.env.AI_SWITCHBOARD_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });
}

function ensureAvailable() {
  if (maintenance) throw new Error('Provider maintenance is in progress. Please retry.');
}

function enabledHosts(enabled = new Set(appSettings.enabled)) {
  return appSettings.providers
    .filter((p) => enabled.has(p.id))
    .flatMap((p) => p.internalHosts);
}
function commit(next: AppSettings) {
  const prior = appSettings;
  next.revision = prior.revision + 1;
  saveSettingsToDisk(next);
  appSettings = next;
  if (next.theme !== prior.theme) {
    mainWindow?.setBackgroundColor(surface[next.theme]);
    for (const view of providerViews.values()) view.setBackgroundColor(surface[next.theme]);
  }
  protectionManager.setSettings(next.protection);
  const enabled = new Set(next.enabled);
  protectionManager.setProviderAllowlist(enabledHosts(enabled));
  websiteIcons.configure(next.providers);
  websiteIcons.request(next.enabled);
  for (const id of providerViews.keys()) {
    const current = providerById(id);
    if (
      !current ||
      !enabled.has(id) ||
      current.url !== prior.providers.find((p) => p.id === id)?.url
    )
      closeProviderView(id);
  }
  if (!providerViews.has(activeProviderId)) {
    activeProviderId = startup(next);
    if (activeProviderId) selectProvider(activeProviderId);
    else sendNavigationState();
  }
  providerViews.trim(activeProviderId, next.maxKeepAlive, closeProviderView);
  mainWindow?.webContents.send('settings:refresh');
  return getAppState();
}
async function refreshCatalog() {
  ensureAvailable();
  const diff = await catalog.refresh((rows) => {
    ensureAvailable();
    restore(snapshot(appSettings), rows);
  });
  if (!diff.added.length && !diff.removed.length && !diff.updated.length) return getAppState();
  return commit(restore(snapshot(appSettings), catalog.current.providers));
}
function autoUpdate() {
  if (!appSettings.updateDays || prompt || maintenance || catalog.busy || settingsOverlayView)
    return;
  if (Date.now() - catalog.checked >= appSettings.updateDays * 86400000)
    void refreshCatalog().catch((error) => console.warn('Catalog check failed', error));
}

let prompt: { owner: Electron.WebContents; answer: (value: boolean) => void } | undefined;

function confirmAction(owner: Electron.WebContents, request: Confirmation) {
  if (prompt) throw Error('Finish the open confirmation first.');
  return new Promise<boolean>((resolve) => {
    const covered = owner === mainWindow?.webContents ? providerViews.get(activeProviderId) : undefined;
    covered?.setVisible(false);
    const cancel = () => answer(false);
    function answer(value: boolean) {
      owner.removeListener('destroyed', cancel);
      owner.removeListener('render-process-gone', cancel);
      if (covered && covered === providerViews.get(activeProviderId) && pages.get(covered)?.phase === 'ready') {
        covered.setVisible(true);
        if (!settingsOverlayView) covered.webContents.focus();
      }
      prompt = undefined;
      resolve(value);
    }
    prompt = { owner, answer };
    owner.once('destroyed', cancel);
    owner.once('render-process-gone', cancel);
    owner.send('confirm:show', request);
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle('confirm:answer', (event, approved) => {
    assertTrustedAppSender(event);
    if (!prompt || prompt.owner !== event.sender || typeof approved !== 'boolean') throw Error('Invalid confirmation');
    prompt.answer(approved);
  });
  ipcMain.handle('app:get-state', (event) => {
    assertTrustedAppSender(event);
    return getAppState();
  });
  ipcMain.handle('provider:select', (event, providerId: unknown) => {
    assertTrustedAppSender(event);
    ensureAvailable();
    if (typeof providerId !== 'string') throw new Error('A valid provider ID is required.');
    return selectProvider(providerId);
  });
  ipcMain.handle('provider:zoom', (event, providerId: unknown, action: unknown) => {
    assertTrustedAppSender(event, false);
    ensureAvailable();
    if (providerId !== activeProviderId) throw new Error('The active provider changed.');
    if (action !== 'in' && action !== 'out' && action !== 'reset') throw new Error('Invalid zoom action.');
    const contents = providerViews.get(activeProviderId)?.webContents;
    if (!contents || contents.isDestroyed() || contents.isCrashed())
      throw new Error('The provider page is not available.');
    const previous = getProviderZoom(activeProviderId);
    const percent = stepProviderZoom(previous, action);
    if (percent === previous) return getNavigationState();

    const providerZoom = { ...appSettings.providerZoom, [activeProviderId]: percent };
    if (percent === DEFAULT_PROVIDER_ZOOM) delete providerZoom[activeProviderId];
    const nextSettings = { ...appSettings, providerZoom };
    contents.setZoomFactor(percent / 100);
    try {
      saveSettingsToDisk(nextSettings);
    } catch (error) {
      contents.setZoomFactor(previous / 100);
      throw error;
    }
    appSettings = nextSettings;
    return sendNavigationState();
  });
  ipcMain.handle('navigation:back', (event) => {
    assertTrustedAppSender(event, false);
    ensureAvailable();
    const view = providerViews.get(activeProviderId);
    if (view && !view.webContents.isDestroyed() && view.webContents.navigationHistory.canGoBack())
      view.webContents.navigationHistory.goBack();
    return sendNavigationState();
  });
  ipcMain.handle('navigation:forward', (event) => {
    assertTrustedAppSender(event, false);
    ensureAvailable();
    const view = providerViews.get(activeProviderId);
    if (view && !view.webContents.isDestroyed() && view.webContents.navigationHistory.canGoForward())
      view.webContents.navigationHistory.goForward();
    return sendNavigationState();
  });
  ipcMain.handle('navigation:retry', (event) => {
    assertTrustedAppSender(event, false);
    ensureAvailable();
    const provider = providerById(activeProviderId);
    const view = providerViews.get(activeProviderId);
    const page = view && pages.get(view);
    if (!provider || !view || !page || !isInternalProviderUrl(page.target, provider))
      throw Error('This address cannot be retried. Use Home.');
    if (view.webContents.isCrashed() || page.phase === 'crashed') {
      closeProviderView(activeProviderId);
      return selectProvider(activeProviderId, false, page.target);
    }
    void view.webContents.loadURL(page.target).catch(() => undefined);
    return sendNavigationState();
  });
  ipcMain.handle('navigation:home', (event) => {
    assertTrustedAppSender(event, false);
    ensureAvailable();
    const provider = providerById(activeProviderId);
    if (!provider || !isPrimaryProviderUrl(provider.url, provider) || !isInternalProviderUrl(provider.url, provider))
      throw Error('The service homepage is unavailable.');
    const contents = providerViews.get(activeProviderId)?.webContents;
    if (!contents || contents.isDestroyed() || contents.isCrashed()) return selectProvider(activeProviderId, true);
    // did-fail-load reports failures and ignores cancelled loads.
    void contents.loadURL(provider.url).catch(() => undefined);
    return sendNavigationState();
  });
  ipcMain.handle('navigation:refresh', (event) => {
    assertTrustedAppSender(event, false);
    ensureAvailable();
    const view = providerViews.get(activeProviderId);
    if (!view || view.webContents.isDestroyed() || view.webContents.isCrashed())
      return selectProvider(activeProviderId);
    view.webContents.reload();
    return sendNavigationState();
  });
  ipcMain.handle('settings:open-overlay', async (event, page) => {
    assertTrustedAppSender(event, false);
    await openSettingsOverlay(page === 'settings' ? 'settings' : 'library');
  });
  ipcMain.handle('settings:close-overlay', (event) => {
    assertTrustedAppSender(event);
    const overlay = settingsOverlayView;
    if (!overlay || maintenance || prompt) return;
    // Let invoke() resolve before destroying the overlay WebContents that sent it.
    setImmediate(() => {
      if (settingsOverlayView === overlay) closeSettingsOverlay();
    });
  });
  ipcMain.handle('catalog:refresh', (event) => {
    assertTrustedAppSender(event);
    return refreshCatalog();
  });
  ipcMain.handle('settings:save', (event, input: AppSettings) => {
    assertTrustedAppSender(event);
    ensureAvailable();
    if (input.revision !== appSettings.revision) throw Error('Settings changed. Please retry.');
    const next = restore(
      {
        ...snapshot(input),
        last: appSettings.last,
        lastUrls: appSettings.lastUrls,
        recentProviderIds: appSettings.recentProviderIds,
        providerZoom: appSettings.providerZoom,
        known: appSettings.known,
        lastSaveDirectory: appSettings.lastSaveDirectory
      },
      catalog.current.providers
    );
    return commit(discardRemovedCustomSettings(appSettings, next));
  });
  ipcMain.handle('settings:backup', async (event, action) => {
    assertTrustedAppSender(event);
    ensureAvailable();
    if (action === 'export') {
      const { filePath } = await dialog.showSaveDialog(mainWindow!, {
        defaultPath: 'switchboard-settings.json'
      });
      if (filePath)
        fs.writeFileSync(
          filePath,
          JSON.stringify({ ...snapshot(appSettings), lastUrls: {}, lastSaveDirectory: '' }, null, 2)
        );
    } else if (action === 'import') {
      const { filePaths } = await dialog.showOpenDialog(mainWindow!, {
        properties: ['openFile'],
        filters: [{ name: 'Settings', extensions: ['json'] }]
      });
      if (filePaths[0]) {
        if (fs.statSync(filePaths[0]).size > 4000000) throw Error('Backup too large');
        const raw = JSON.parse(fs.readFileSync(filePaths[0], 'utf8'));
        const next = restore(raw, catalog.current.providers);
        if (await confirmAction(event.sender, {
          title: 'Import settings?', action: 'Import',
          detail: 'This replaces preferences and custom services. Only import trusted backups. They can contain CSS and website addresses.'
        })) {
          ensureAvailable();
          next.lastSaveDirectory = appSettings.lastSaveDirectory;
          next.lastUrls = appSettings.lastUrls;
          const state = commit(next);
          for (const [id, v] of providerViews) v.webContents.setZoomFactor(getProviderZoom(id) / 100);
          return state;
        }
      }
    }
    return getAppState();
  });
  ipcMain.handle('storage:clear', async (event, scope, id) => {
    assertTrustedAppSender(event);
    ensureAvailable();
    if (!['cache', 'all', 'site', 'site-cache'].includes(scope)) throw Error('Invalid scope');
    const scoped = scope === 'site' || scope === 'site-cache';
    const p = scoped && typeof id === 'string' ? providerById(id) : undefined;
    if (scoped && !p) throw Error('Unknown website');
    const origin = p ? new URL(p.url).origin : undefined;
    const cacheOnly = scope === 'cache' || scope === 'site-cache';
    const target = origin ?? 'all websites';
    if (!await confirmAction(event.sender, {
      title: cacheOnly ? 'Clear cached files?' : 'Clear browser data?',
      action: cacheOnly ? 'Clear cache' : 'Clear data',
      detail: scope === 'site-cache'
        ? 'Remove cached resources, including offline Cache Storage, for ' + target + '. Cookies, local storage and IndexedDB will stay.'
        : cacheOnly ? 'Remove the HTTP cache for all sites. Cookies and saved logins will stay.'
        : 'Close affected pages and remove storage and cookies for ' + target +
          '. You may need to sign in again. Shared logins can affect other services. Downloads and workspace preferences will stay.'
    })) return getAppState();
    ensureAvailable();
    if (p && providerById(p.id)?.url !== p.url) throw Error('Service changed. Please retry.');
    maintenance = true;
    try {
      if (!cacheOnly) {
        for (const [key, view] of providerViews) {
          if (
            scope === 'all' ||
            new URL(providerById(key)!.url).origin === origin ||
            view.webContents.getURL().startsWith(origin + '/')
          )
            closeProviderView(key);
        }
        for (const key of Object.keys(appSettings.lastUrls)) {
          if (scope === 'all' || new URL(appSettings.lastUrls[key]).origin === origin)
            delete appSettings.lastUrls[key];
        }
        mirroredRevision = undefined;
        saveSettingsToDisk();
      }
      await clearBrowser(browser.session, scope, origin);
    } finally {
      maintenance = false;
      if (activeProviderId && !providerViews.has(activeProviderId)) selectProvider(activeProviderId);
    }
    return getAppState();
  });

  ipcMain.handle('window:minimize', (event) => {
    assertTrustedAppSender(event, false);
    return mainWindow?.minimize();
  });
  ipcMain.handle('window:toggle-maximize', (event) => {
    assertTrustedAppSender(event, false);
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('window:close', (event) => {
    assertTrustedAppSender(event, false);
    return mainWindow?.close();
  });
  ipcMain.handle('storage:open-folder', async (event) => {
    assertTrustedAppSender(event);
    const error = await shell.openPath(dataRoot);
    if (error) throw new Error(error);
  });
  ipcMain.handle('protection:update-lists', async (event) => {
    assertTrustedAppSender(event);
    return protectionManager.updateLists();
  });
  ipcMain.handle('icons:get', (event) => {
    assertTrustedAppSender(event);
    return websiteIcons.snapshot();
  });
  ipcMain.handle('icons:request', (event, ids: unknown) => {
    assertTrustedAppSender(event);
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw Error('Invalid icon request');
    websiteIcons.request(ids);
  });
}

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app
    .whenReady()
    .then(() => {
      if (portableSetupError) {
        dialog.showErrorBox('Portable folder is not writable', portableSetupError);
        app.quit();
        return;
      }
      catalog = new Catalog(path.join(settingsRoot, 'catalog.json'));
      appSettings = loadSettings(settingsFile, catalog.current.providers);
      saveSettingsToDisk();
      activeProviderId = startup(appSettings);
      session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
        callback(false)
      );
      session.defaultSession.setPermissionCheckHandler(() => false);
      app.on('before-quit', flushPendingSettingsSave);
      protectionManager = new ProtectionManager(
        filterListsRoot,
        appSettings.protection,
        enabledHosts(),
        (status) => {
          if (settingsOverlayView && !settingsOverlayView.webContents.isDestroyed()) {
            settingsOverlayView.webContents.send('protection:status', status);
          }
        }
      );
      websiteIcons = new WebsiteIconManager(
        websiteIconsRoot,
        appSettings.providers,
        (update) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('icons:update', update);
          }
          if (settingsOverlayView && !settingsOverlayView.webContents.isDestroyed())
            settingsOverlayView.webContents.send('icons:update', update);
        }
      );
      browser.open(
        browserRoot,
        (dir) => session.fromPath(dir),
        (shared) => {
          registerDownloadHandling(shared);
          protectionManager.registerSession(shared);
        }
      );
      app.on('before-quit', () => browser.session.flushStorageData());
      app.on('will-quit', () => {
        unregisterDownloadHandling(browser.session);
        protectionManager.unregisterSession(browser.session);
        websiteIcons.close();
        protectionManager.close();
      });
      registerIpcHandlers();
      createMainWindow();
      setTimeout(autoUpdate, 5000).unref();
      setInterval(autoUpdate, 3600000).unref();
      websiteIcons.request(appSettings.enabled);
      if (protectionManager.shouldAutoUpdate()) {
        // Do not delay the first window while filter lists download. Cached lists
        // remain active during updates and are retained if an update fails.
        setTimeout(() => {
          if (protectionManager.shouldAutoUpdate()) void protectionManager.updateLists();
        }, 2500).unref();
      }
      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
      });
    })
    .catch((error) => {
      console.error('AI Switchboard failed to initialize:', error);
      dialog.showErrorBox('AI Switchboard could not start', String(error));
      app.quit();
    });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
