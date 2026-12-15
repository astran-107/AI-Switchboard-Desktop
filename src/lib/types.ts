export const RECENT_PROVIDER_LIMIT = 5;
export const DEFAULT_PROVIDER_ZOOM = 100;
export const MIN_PROVIDER_ZOOM = 50;
export const MAX_PROVIDER_ZOOM = 200;
export const PROVIDER_ZOOM_STEP = 10;

export type ProviderZoomAction = 'in' | 'out' | 'reset';

export interface ProviderConfig {
  id: string;
  name: string;
  url: string;
  website: string;
  bestFor: string[];
  pricing?: string;
  privacy?: string;
  loginRequired?: boolean;
  internalHosts: string[];
  isBuiltin: boolean;
  category: string;
  iconUrl?: string;
  primaryHosts?: string[];
  description?: string;
  exactHosts?: boolean;
}

export interface ProtectionSettings {
  enabled: boolean;
  adguardEnabled: boolean;
  peterLoweEnabled: boolean;
}

export interface ProtectionStatus {
  adguardRules: number;
  peterLoweDomains: number;
  blockedRequests: number;
  lastUpdated: string | null;
  updating: boolean;
  lastError: string | null;
  engineAvailable: boolean;
}

export interface Filters {
  category: string;
  pricing: string;
  privacy: string;
  login: string;
}
export interface AppSettings {
  schema: 2;
  revision: number;
  enabled: string[];
  favorites: string[];
  known: string[];
  recentProviderIds: string[];
  home: string;
  last: string;
  rememberLastVisitedProvider: boolean;
  maxKeepAlive: number;
  updateDays: number;
  enableNew: boolean;
  preferred: Filters;
  css: string;
  theme: 'dark' | 'light';
  providers: ProviderConfig[];
  askWhereToSave: boolean;
  lastSaveDirectory: string;
  lastUrls: Record<string, string>;
  providerZoom: Record<string, number>;
  protection: ProtectionSettings;
}

export interface WebsiteIcon {
  src?: string;
  updatedAt?: string;
  refreshing?: boolean;
  error?: string;
}

export interface WebsiteIconSnapshot {
  icons: Record<string, WebsiteIcon | undefined>;
}

export interface WebsiteIconEvent {
  id: string;
  icon: WebsiteIcon | null;
}

export interface Confirmation {
  title: string;
  detail: string;
  action: string;
}

export interface NavigationState {
  phase: 'idle' | 'loading' | 'ready' | 'error' | 'crashed';
  message?: string;
  providerId: string | null;
  zoomPercent: number;
  canGoBack: boolean;
  canGoForward: boolean;
  isLoading: boolean;
}

export interface AppState {
  settings: AppSettings;
  dataDirectory: string;
  activeProviderId: string;
  navigation: NavigationState;
  version: string;
  catalog: { version: number; checked: number; message: string };
  protection: ProtectionStatus;
}

export interface DownloadEvent {
  state: 'started' | 'progress' | 'completed' | 'cancelled' | 'interrupted';
  providerId: string;
  filename: string;
  savePath?: string;
  receivedBytes?: number;
  totalBytes?: number;
}

export interface AppBridge {
  getState(): Promise<AppState>;
  selectProvider(providerId: string): Promise<NavigationState>;
  navigateBack(): Promise<NavigationState>;
  navigateForward(): Promise<NavigationState>;
  onConfirm(callback: (request: Confirmation) => void): () => void;
  answerConfirm(approved: boolean): Promise<void>;
  retryNavigation(): Promise<NavigationState>;
  navigateHome(): Promise<NavigationState>;
  refreshActive(): Promise<NavigationState>;
  zoomProvider(providerId: string, action: ProviderZoomAction): Promise<NavigationState>;
  saveSettings(settings: AppSettings): Promise<AppState>;
  openSettingsOverlay(page?: 'library' | 'settings'): Promise<void>;
  closeSettingsOverlay(): Promise<void>;
  onSettingsCloseRequested(callback: () => void): () => void;
  onSettingsRefresh(callback: () => void): () => void;
  minimizeWindow(): Promise<void>;
  toggleMaximizeWindow(): Promise<boolean>;
  closeWindow(): Promise<void>;
  openDataFolder(): Promise<void>;
  refreshCatalog(): Promise<AppState>;
  clearData(scope: 'site-cache' | 'cache' | 'all' | 'site', id?: string): Promise<AppState>;
  backup(action: 'export' | 'import'): Promise<AppState>;
  getWebsiteIcons(): Promise<WebsiteIconSnapshot>;
  requestIcons(ids: string[]): Promise<void>;
  onWebsiteIcons(callback: (event: WebsiteIconEvent) => void): () => void;
  updateProtectionLists(): Promise<ProtectionStatus>;
  onNavigationState(callback: (state: NavigationState) => void): () => void;
  onDownloadEvent(callback: (event: DownloadEvent) => void): () => void;
  onProviderStatus(
    callback: (status: { providerId: string; state: string; message?: string }) => void
  ): () => void;
  onProtectionStatus(callback: (status: ProtectionStatus) => void): () => void;
}

declare global {
  interface Window {
    aiSwitchboard: AppBridge;
  }
}
