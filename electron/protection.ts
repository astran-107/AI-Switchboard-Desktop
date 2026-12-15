import fs from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { Session } from 'electron';
import type { FiltersEngine } from '@ghostery/adblocker';

import type { ProtectionSettings, ProtectionStatus } from '../src/lib/types';

interface FilterMetadata {
  lastUpdated?: string;
  adguardUpdated?: string;
  peterLoweUpdated?: string;
  engineKey?: string;
}

const ADGUARD_URL = 'https://adguardteam.github.io/AdGuardSDNSFilter/Filters/filter.txt';
const PETER_LOWE_URL = 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=hosts&showintro=0&mimetype=plaintext';
const AUTO_UPDATE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FILTER_BYTES = 20 * 1024 * 1024;
const MIN_VALID_DOMAINS = 100;
const ENGINE_CACHE_VERSION = 'ghostery-network-engine-v1';

function normalizeDomain(value: string): string | null {
  const candidate = value.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  if (!candidate || candidate.length > 253 || candidate.includes('/') || candidate.includes(' ')) return null;
  try {
    const hostname = new URL(`http://${candidate}`).hostname.toLowerCase().replace(/\.$/, '');
    if (!hostname.includes('.') || isIP(hostname)) return null;
    const labels = hostname.split('.');
    if (labels.some((label) => !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) return null;
    return hostname;
  } catch {
    return null;
  }
}

/** Parse Peter Lowe's hosts-format list and convert it to standard ABP domain rules. */
export function parsePeterLoweDomains(contents: string): Set<string> {
  const domains = new Set<string>();
  for (const rawLine of contents.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 2 || !isIP(fields[0])) continue;
    for (const field of fields.slice(1)) {
      const domain = normalizeDomain(field);
      if (domain) domains.add(domain);
    }
  }
  return domains;
}

function countAdGuardRules(contents: string): number {
  return contents.replace(/^\uFEFF/, '').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('!') && !line.startsWith('#') && !line.startsWith('[')).length;
}

async function fetchFilter(url: URL, signal: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      redirect: 'manual', signal,
      headers: { 'User-Agent': 'AI-Switchboard-Filter-Updater/0.7.0' }
    });
    if (attempt === 2 || ![502, 503, 504].includes(response.status) || response.headers.has('retry-after')) {
      return response;
    }
    await response.body?.cancel();
    await wait(500 * 2 ** attempt, undefined, { signal });
  }
}

async function downloadText(url: string, shutdown: AbortSignal): Promise<string> {
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(45_000)]);
  let target = new URL(url);
  let response: Response;
  for (let hop = 0; ; hop++) {
    if (target.protocol !== 'https:' || target.username || target.password) {
      throw new Error('The filter source redirected to an unsafe address.');
    }
    response = await fetchFilter(target, signal);
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
    await response.body?.cancel();
    if (hop >= 4) throw new Error('The filter source redirected too many times.');
    target = new URL(location, target);
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 429 || (response.status === 503 && response.headers.has('retry-after'))) {
      throw new Error('The filter source requested a pause. Try again later.');
    }
    throw new Error(`Download failed (${response.status} ${response.statusText})`);
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > MAX_FILTER_BYTES) {
    await response.body?.cancel();
    throw new Error('The filter file is unexpectedly large.');
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  if (response.body) {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_FILTER_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('The filter file is unexpectedly large.');
      }
      chunks.push(value);
    }
  } else {
    const bytes = new Uint8Array(await response.arrayBuffer());
    totalBytes = bytes.byteLength;
    if (totalBytes > MAX_FILTER_BYTES) throw new Error('The filter file is unexpectedly large.');
    chunks.push(bytes);
  }

  const contents = Buffer.concat(chunks, totalBytes).toString('utf8');
  if (contents.trim().length < 500 || /<html[\s>]/i.test(contents.slice(0, 1000))) {
    throw new Error('The server did not return a valid filter-list text file.');
  }
  return contents;
}

function writeAtomically(filename: string, contents: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, contents);
    fs.renameSync(temporary, filename);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the original write error */ }
    throw error;
  }
}

function writeTextAtomically(filename: string, contents: string): void {
  writeAtomically(filename, contents);
}

function writeBufferAtomically(filename: string, contents: Uint8Array): void {
  writeAtomically(filename, contents);
}

export class ProtectionManager {
  private readonly adguardFile: string;
  private readonly peterLoweFile: string;
  private readonly metadataFile: string;
  private readonly engineCacheFile: string;
  private readonly sessions = new Set<Session>();
  private readonly filteredSessions = new Set<Session>();
  private readonly providerAllowlist = new Set<string>();
  private adguardText = '';
  private peterLoweText = '';
  private settings: ProtectionSettings;
  private blocker: FiltersEngine | null = null;
  private lastStatusEmit = 0;
  private status: ProtectionStatus = {
    adguardRules: 0,
    peterLoweDomains: 0,
    blockedRequests: 0,
    lastUpdated: null,
    updating: false,
    lastError: null,
    engineAvailable: false
  };
  private updatePromise: Promise<ProtectionStatus> | null = null;
  private readonly shutdown = new AbortController();

  constructor(
    directory: string,
    settings: ProtectionSettings,
    initialInternalHosts: string[],
    private readonly onStatus: (status: ProtectionStatus) => void
  ) {
    this.settings = { ...settings };
    for (const host of initialInternalHosts) {
      const normalized = normalizeDomain(host);
      if (normalized) this.providerAllowlist.add(normalized);
    }
    this.adguardFile = path.join(directory, 'adguard-dns-filter.txt');
    this.peterLoweFile = path.join(directory, 'peter-lowe-hosts.txt');
    this.metadataFile = path.join(directory, 'metadata.json');
    this.engineCacheFile = path.join(directory, 'network-engine.bin');
    fs.mkdirSync(directory, { recursive: true });
    this.loadFromDisk();
    this.rebuildBlocker();
  }

  getStatus(): ProtectionStatus {
    return { ...this.status };
  }

  setSettings(settings: ProtectionSettings): void {
    const wasEnabled = this.settings.enabled;
    const sourceSelectionChanged = settings.adguardEnabled !== this.settings.adguardEnabled
      || settings.peterLoweEnabled !== this.settings.peterLoweEnabled;
    this.settings = { ...settings };
    if (sourceSelectionChanged) this.rebuildBlocker();
    else {
      if (settings.enabled !== wasEnabled) this.syncSessionFilters();
      this.emitStatus();
    }
  }

  setProviderAllowlist(hosts: string[]): void {
    const next = new Set(hosts.map(normalizeDomain).filter((host): host is string => Boolean(host)));
    if (next.size === this.providerAllowlist.size && [...next].every((host) => this.providerAllowlist.has(host))) return;
    this.providerAllowlist.clear();
    for (const host of next) this.providerAllowlist.add(host);
    this.rebuildBlocker();
  }

  shouldAutoUpdate(): boolean {
    if (!this.settings.enabled || (!this.settings.adguardEnabled && !this.settings.peterLoweEnabled)) return false;
    if (this.status.adguardRules === 0 || this.status.peterLoweDomains === 0 || !this.status.lastUpdated) return true;
    const lastUpdated = Date.parse(this.status.lastUpdated);
    return !Number.isFinite(lastUpdated) || Date.now() - lastUpdated >= AUTO_UPDATE_INTERVAL_MS;
  }

  registerSession(providerSession: Session): void {
    if (this.sessions.has(providerSession)) return;
    this.sessions.add(providerSession);
    this.syncSessionFilter(providerSession);
  }

  private syncSessionFilter(providerSession: Session): void {
    if (!this.settings.enabled || !this.blocker) {
      this.detachSessionFilter(providerSession);
      return;
    }
    if (this.filteredSessions.has(providerSession)) return;
    const { Request } = require('@ghostery/adblocker') as typeof import('@ghostery/adblocker');
    providerSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      if (!this.settings.enabled || !this.blocker || details.resourceType === 'mainFrame') {
        callback({});
        return;
      }

      try {
        const request = Request.fromRawDetails({
          _originalRequestDetails: details,
          requestId: `${details.id}`,
          sourceUrl: details.referrer,
          type: details.resourceType || 'other',
          url: details.url
        });
        if (request.type === 'other') request.guessTypeOfRequest();
        if (request.isMainFrame()) {
          callback({});
          return;
        }

        const { redirect, match } = this.blocker.match(request);
        if (redirect) {
          callback({ redirectURL: redirect.dataUrl });
        } else if (match) {
          this.status.blockedRequests += 1;
          if (Date.now() - this.lastStatusEmit > 900) this.emitStatus();
          callback({ cancel: true });
        } else {
          callback({});
        }
      } catch (error) {
        // A malformed or unsupported request should never break the AI page.
        console.warn('AI Switchboard could not evaluate a network request for blocking.', error);
        callback({});
      }
    });
    this.filteredSessions.add(providerSession);
  }

  private syncSessionFilters(): void {
    for (const providerSession of this.sessions) this.syncSessionFilter(providerSession);
  }

  unregisterSession(providerSession: Session): void {
    this.sessions.delete(providerSession);
    this.detachSessionFilter(providerSession);
  }

  private detachSessionFilter(providerSession: Session): void {
    if (!this.filteredSessions.delete(providerSession)) return;
    try {
      providerSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, null);
    } catch (error) {
      console.warn('Could not detach a provider network-filter listener cleanly.', error);
    }
  }

  updateLists(): Promise<ProtectionStatus> {
    if (this.shutdown.signal.aborted) return Promise.resolve(this.getStatus());
    if (this.updatePromise) return this.updatePromise;
    this.updatePromise = this.performUpdate().catch((error) => {
      this.status = { ...this.status, updating: false, lastError: String(error) };
      this.emitStatus();
      return this.getStatus();
    }).finally(() => {
      this.updatePromise = null;
    });
    return this.updatePromise;
  }

  close(): void {
    this.shutdown.abort();
  }

  private loadFromDisk(): void {
    let metadata: FilterMetadata = {};
    try {
      if (fs.existsSync(this.metadataFile)) metadata = JSON.parse(fs.readFileSync(this.metadataFile, 'utf8')) as FilterMetadata;
    } catch {
      metadata = {};
    }

    try { if (fs.existsSync(this.adguardFile)) this.adguardText = fs.readFileSync(this.adguardFile, 'utf8'); } catch { this.adguardText = ''; }
    try { if (fs.existsSync(this.peterLoweFile)) this.peterLoweText = fs.readFileSync(this.peterLoweFile, 'utf8'); } catch { this.peterLoweText = ''; }

    this.status = {
      ...this.status,
      adguardRules: this.adguardText ? countAdGuardRules(this.adguardText) : 0,
      peterLoweDomains: this.peterLoweText ? parsePeterLoweDomains(this.peterLoweText).size : 0,
      lastUpdated: typeof metadata.lastUpdated === 'string' && metadata.lastUpdated ? metadata.lastUpdated : null
    };
    this.emitStatus();
  }

  private buildBlocker(adguardText: string, peterLoweText: string): { blocker: FiltersEngine | null; cacheKey: string; fromCache?: boolean } {
    const parts: string[] = [];
    if (this.settings.adguardEnabled && adguardText.trim()) parts.push(adguardText);
    if (this.settings.peterLoweEnabled && peterLoweText.trim()) {
      const domains = parsePeterLoweDomains(peterLoweText);
      parts.push(Array.from(domains, (domain) => `||${domain}^`).join('\n'));
    }

    if (parts.length > 0 && this.providerAllowlist.size > 0) {
      parts.push(Array.from(this.providerAllowlist, (domain) => `@@||${domain}^`).join('\n'));
    }

    const combined = parts.join('\n');
    if (!combined.trim()) return { blocker: null, cacheKey: '' };
    const { FiltersEngine } = require('@ghostery/adblocker') as typeof import('@ghostery/adblocker');

    const cacheKey = createHash('sha256').update(ENGINE_CACHE_VERSION).update(combined).digest('hex');
    let blocker: FiltersEngine;

    try {
      const metadata = fs.existsSync(this.metadataFile)
        ? JSON.parse(fs.readFileSync(this.metadataFile, 'utf8')) as FilterMetadata
        : {};
      if (metadata.engineKey === cacheKey && fs.existsSync(this.engineCacheFile)) {
        blocker = FiltersEngine.deserialize(fs.readFileSync(this.engineCacheFile));
        return { blocker, cacheKey, fromCache: true };
      }
    } catch {
      // A stale or incompatible serialized engine is rebuilt from the text lists below.
    }

    blocker = FiltersEngine.parse(combined, {
      loadNetworkFilters: true,
      loadCosmeticFilters: false
    });
    return { blocker, cacheKey };
  }

  private rebuildBlocker(): void {
    try {
      const built = this.buildBlocker(this.adguardText, this.peterLoweText);
      // The parsed in-memory engine is the live protection mechanism. A cache
      // write failure must not discard a valid engine or silently disable
      // blocking; it only means the engine may need rebuilding next launch.
      this.blocker = built.blocker;
      this.status = { ...this.status, engineAvailable: Boolean(built.blocker) };
      let cacheWarning: string | null = null;
      if (built.blocker && built.cacheKey && !built.fromCache) {
        try {
          writeBufferAtomically(this.engineCacheFile, built.blocker.serialize());
          this.saveEngineKey(built.cacheKey);
        } catch (cacheError) {
          cacheWarning = `The filter engine is active, but its cache could not be saved: ${String(cacheError)}`;
          console.warn(cacheWarning);
        }
      }
      this.status = { ...this.status, lastError: cacheWarning };
    } catch (error) {
      this.blocker = null;
      this.status = {
        ...this.status,
        engineAvailable: false,
        lastError: `Could not build the filter engine: ${String(error)}`
      };
      console.error('Could not build the ad/tracker filter engine; protection is temporarily disabled.', error);
    }
    this.syncSessionFilters();
    this.emitStatus();
  }

  private saveEngineKey(engineKey: string): void {
    let metadata: FilterMetadata = {};
    try {
      if (fs.existsSync(this.metadataFile)) metadata = JSON.parse(fs.readFileSync(this.metadataFile, 'utf8')) as FilterMetadata;
    } catch {
      metadata = {};
    }
    metadata.engineKey = engineKey;
    writeTextAtomically(this.metadataFile, JSON.stringify(metadata, null, 2));
  }

  private async performUpdate(): Promise<ProtectionStatus> {
    this.status = { ...this.status, updating: true, lastError: null };
    this.emitStatus();

    const [adguardResult, peterLoweResult] = await Promise.allSettled([
      downloadText(ADGUARD_URL, this.shutdown.signal),
      downloadText(PETER_LOWE_URL, this.shutdown.signal)
    ]);
    if (this.shutdown.signal.aborted) {
      this.status = { ...this.status, updating: false };
      return this.getStatus();
    }

    const errors: string[] = [];
    let nextAdguard = this.adguardText;
    let nextPeterLowe = this.peterLoweText;
    let metadata: FilterMetadata = {};
    try {
      if (fs.existsSync(this.metadataFile)) metadata = JSON.parse(fs.readFileSync(this.metadataFile, 'utf8')) as FilterMetadata;
    } catch {
      metadata = {};
    }

    const now = new Date().toISOString();
    let adguardChanged = false;
    let peterLoweChanged = false;
    let cacheWarning: string | null = null;

    if (adguardResult.status === 'fulfilled') {
      const rules = countAdGuardRules(adguardResult.value);
      if (rules < MIN_VALID_DOMAINS) errors.push('AdGuard DNS filter returned too few filter entries; the previous copy was kept.');
      else { nextAdguard = adguardResult.value; adguardChanged = true; metadata.adguardUpdated = now; }
    } else errors.push(`AdGuard: ${String(adguardResult.reason)}`);

    if (peterLoweResult.status === 'fulfilled') {
      const domains = parsePeterLoweDomains(peterLoweResult.value);
      if (domains.size < MIN_VALID_DOMAINS) errors.push("Peter Lowe's list returned too few valid domains; the previous copy was kept.");
      else { nextPeterLowe = peterLoweResult.value; peterLoweChanged = true; metadata.peterLoweUpdated = now; }
    } else errors.push(`Peter Lowe: ${String(peterLoweResult.reason)}`);

    if (adguardChanged || peterLoweChanged) {
      // Parse the candidate engine before replacing cached files. If parsing
      // fails, the previous lists and live blocker remain untouched.
      const built = this.buildBlocker(nextAdguard, nextPeterLowe);
      if (adguardChanged) writeTextAtomically(this.adguardFile, nextAdguard);
      if (peterLoweChanged) writeTextAtomically(this.peterLoweFile, nextPeterLowe);
      this.adguardText = nextAdguard;
      this.peterLoweText = nextPeterLowe;
      this.blocker = built.blocker;
      this.syncSessionFilters();

      const adguardTime = metadata.adguardUpdated ? Date.parse(metadata.adguardUpdated) : NaN;
      const peterLoweTime = metadata.peterLoweUpdated ? Date.parse(metadata.peterLoweUpdated) : NaN;
      metadata.lastUpdated = Number.isFinite(adguardTime) && Number.isFinite(peterLoweTime)
        ? new Date(Math.min(adguardTime, peterLoweTime)).toISOString()
        : '';

      // Cache persistence is secondary to the live engine. A cache disk error
      // should be reported, but must not undo a successfully parsed update.
      try {
        if (built.blocker && built.cacheKey && !built.fromCache) {
          writeBufferAtomically(this.engineCacheFile, built.blocker.serialize());
          metadata.engineKey = built.cacheKey;
        }
        writeTextAtomically(this.metadataFile, JSON.stringify(metadata, null, 2));
      } catch (cacheError) {
        cacheWarning = `The updated filter engine is active, but its cache could not be saved: ${String(cacheError)}`;
        console.warn(cacheWarning);
      }
      this.status = {
        ...this.status,
        engineAvailable: Boolean(built.blocker),
        adguardRules: this.adguardText ? countAdGuardRules(this.adguardText) : 0,
        peterLoweDomains: this.peterLoweText ? parsePeterLoweDomains(this.peterLoweText).size : 0,
        lastUpdated: metadata.lastUpdated || null,
        lastError: cacheWarning
      };
    }

    this.status = {
      ...this.status,
      updating: false,
      lastError: [...errors, ...(cacheWarning ? [cacheWarning] : [])].join(' | ') || null
    };
    this.emitStatus();
    return this.getStatus();
  }

  private emitStatus(): void {
    this.lastStatusEmit = Date.now();
    this.onStatus(this.getStatus());
  }
}
