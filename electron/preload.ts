import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppBridge,
  Confirmation,
  AppSettings,
  DownloadEvent,
  NavigationState,
  ProtectionStatus,
  WebsiteIconEvent
} from '../src/lib/types';

const bridge: AppBridge = {
  getState: () => ipcRenderer.invoke('app:get-state'),
  selectProvider: (providerId) => ipcRenderer.invoke('provider:select', providerId),
  navigateBack: () => ipcRenderer.invoke('navigation:back'),
  navigateForward: () => ipcRenderer.invoke('navigation:forward'),
  onConfirm: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, request: Confirmation) => callback(request);
    ipcRenderer.on('confirm:show', listener);
    return () => ipcRenderer.removeListener('confirm:show', listener);
  },
  answerConfirm: approved => ipcRenderer.invoke('confirm:answer', approved),
  retryNavigation: () => ipcRenderer.invoke('navigation:retry'),
  navigateHome: () => ipcRenderer.invoke('navigation:home'),
  refreshActive: () => ipcRenderer.invoke('navigation:refresh'),
  zoomProvider: (providerId, action) => ipcRenderer.invoke('provider:zoom', providerId, action),
  saveSettings: (settings: AppSettings) => ipcRenderer.invoke('settings:save', settings),
  openSettingsOverlay: (page) => ipcRenderer.invoke('settings:open-overlay', page),
  closeSettingsOverlay: () => ipcRenderer.invoke('settings:close-overlay'),
  onSettingsCloseRequested: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('settings:request-close', listener);
    return () => ipcRenderer.removeListener('settings:request-close', listener);
  },
  onSettingsRefresh: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('settings:refresh', listener);
    return () => ipcRenderer.removeListener('settings:refresh', listener);
  },
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('window:toggle-maximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  openDataFolder: () => ipcRenderer.invoke('storage:open-folder'),
  refreshCatalog: () => ipcRenderer.invoke('catalog:refresh'),
  clearData: (scope, id) => ipcRenderer.invoke('storage:clear', scope, id),
  backup: (action) => ipcRenderer.invoke('settings:backup', action),
  getWebsiteIcons: () => ipcRenderer.invoke('icons:get'),
  requestIcons: (ids) => ipcRenderer.invoke('icons:request', ids),
  onWebsiteIcons: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, update: WebsiteIconEvent) => callback(update);
    ipcRenderer.on('icons:update', listener);
    return () => ipcRenderer.removeListener('icons:update', listener);
  },
  updateProtectionLists: () => ipcRenderer.invoke('protection:update-lists'),
  onNavigationState: (callback: (state: NavigationState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: NavigationState) => callback(state);
    ipcRenderer.on('navigation:state', listener);
    return () => ipcRenderer.removeListener('navigation:state', listener);
  },
  onDownloadEvent: (callback: (event: DownloadEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: DownloadEvent) => callback(payload);
    ipcRenderer.on('download:event', listener);
    return () => ipcRenderer.removeListener('download:event', listener);
  },
  onProviderStatus: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { providerId: string; state: string; message?: string }
    ) => callback(payload);
    ipcRenderer.on('provider:status', listener);
    return () => ipcRenderer.removeListener('provider:status', listener);
  },
  onProtectionStatus: (callback: (status: ProtectionStatus) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: ProtectionStatus) => callback(status);
    ipcRenderer.on('protection:status', listener);
    return () => ipcRenderer.removeListener('protection:status', listener);
  }
};

contextBridge.exposeInMainWorld('aiSwitchboard', bridge);
