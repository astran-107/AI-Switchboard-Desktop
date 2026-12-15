import fs from 'node:fs/promises';
import { realpath as realpathCallback } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { contentType, createIconRequest, discoverIconUrls, IconRateLimit, isCachedIcon, makeIconPng, rankIconUrls, safeIconUrl } from './iconDiscovery';
import type { IconRequest, IconResponse } from './iconDiscovery';
import type { ProviderConfig, WebsiteIcon, WebsiteIconEvent, WebsiteIconSnapshot } from '../src/lib/types';

const DAY = 24 * 60 * 60 * 1000;
const RETRY_DELAY = DAY / 4;
const CACHE_VERSION = 1;
const MAX_ENTRY_BYTES = 64 * 1024;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,39}$/;
const realpath = promisify(realpathCallback);

interface CacheEntry {
  version: number;
  providerUrl: string;
  candidateUrl: string;
  sourceUrl: string;
  updatedAt: string;
  etag?: string;
  lastModified?: string;
  png: string;
}

export function websiteIconCacheFile(directory: string, id: string): string {
  if (!PROVIDER_ID.test(id)) throw new Error('Invalid provider ID for the icon cache.');
  return path.join(directory, 'provider-' + id + '.json');
}

export class WebsiteIconManager {
  private providers = new Map<string, ProviderConfig>();
  private readonly wanted = new Set<string>();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly events = new Map<string, string[]>();
  private readonly errors = new Map<string, string>();
  private readonly retryAfter = new Map<string, number>();
  private readonly jobs = new Map<string, Promise<boolean>>();
  private readonly requests = new Map<string, Promise<IconResponse>>();
  private readonly queue: Array<() => void> = [];
  private workers = 0;
  private readonly controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly ready: Promise<void>;

  constructor(
    private readonly directory: string,
    providers: ProviderConfig[],
    private readonly emit: (event: WebsiteIconEvent) => void,
    private readonly transport: IconRequest = createIconRequest()
  ) {
    this.providers = new Map(providers.map((provider) => [provider.id, provider]));
    this.ready = this.load();
  }

  async snapshot(): Promise<WebsiteIconSnapshot> {
    await this.ready;
    const ids = new Set([...this.cache.keys(), ...this.jobs.keys(), ...this.errors.keys()]);
    return { icons: Object.fromEntries([...ids].map((id) => [id, this.icon(id)])) };
  }

  private isCurrent(provider: ProviderConfig): boolean {
    const current = this.providers.get(provider.id);
    return current?.url === provider.url && current.iconUrl === provider.iconUrl;
  }

  configure(providers: ProviderConfig[]): void {
    const previous = this.providers;
    this.providers = new Map(providers.map((provider) => [provider.id, provider]));
    for (const [id, provider] of previous) {
      if (this.isCurrent(provider)) continue;
      void this.safeDirectory().then(directory =>
        fs.unlink(websiteIconCacheFile(directory, id))
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') console.warn('Could not remove provider icon', error);
      });
      this.cache.delete(id);
      this.errors.delete(id);
      this.events.delete(id);
      this.retryAfter.delete(id);
      this.wanted.delete(id);
      this.emit({ id, icon: null });
    }
  }

  request(ids: string[]): void {
    if (this.closed) return;
    for (const id of ids) if (this.providers.has(id)) this.wanted.add(id);
    this.schedule(100);
  }

  private schedule(delay: number): void {
    this.stopTimer();
    this.timer = setTimeout(() => {
      void this.refreshDue().catch(error => console.warn('Icon refresh failed', error));
    }, delay);
    this.timer.unref();
  }

  async refreshDue(): Promise<void> {
    await this.ready;
    if (this.closed) return;
    const due = [...this.wanted].filter(id => this.isDue(id));
    await Promise.all(due.map(id => this.refreshProvider(id)));
    if (this.closed || !this.wanted.size) return;
    let next = Date.now() + 7 * DAY;
    for (const id of this.wanted) next = Math.min(next, this.dueAt(id));
    this.schedule(Math.max(100, next - Date.now()));
  }

  observe(id: string, pageUrl: string, values: readonly string[]): void {
    if (this.closed || !this.providers.has(id)) return;
    const urls = rankIconUrls(values, pageUrl).slice(0, 4);
    if (!urls.length) return;
    const previous = this.events.get(id);
    this.events.set(id, urls);
    this.wanted.add(id);
    const same = previous?.join('\n') === urls.join('\n');
    void this.ready.then(async () => {
      const pending = this.jobs.get(id);
      if (pending) await pending;
      if (this.events.get(id) !== urls || this.closed) return;
      const source = this.cache.get(id);
      const changed = !source || source.candidateUrl !== this.providers.get(id)?.iconUrl;
      const newEvent = changed && !same && (!source || (previous ? previous[0] !== urls[0] : !urls.includes(source.candidateUrl) && !urls.includes(source.sourceUrl)));
      const retriable = (this.retryAfter.get(id) ?? 0) <= Date.now();
      if (retriable && (newEvent || this.isDue(id))) await this.refresh(id, urls, true);
    }).catch((error) => console.warn('Could not process a website favicon.', error));
  }

  async refreshProvider(id: string): Promise<boolean> {
    await this.ready;
    if (this.closed) throw new Error('The website icon cache is unavailable.');
    if (!this.providers.has(id)) return false;
    return this.refresh(id, this.events.get(id));
  }

  close(): void {
    this.closed = true;
    this.stopTimer();
    this.controller.abort();
  }

  private stopTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private isDue(id: string): boolean {
    return this.dueAt(id) <= Date.now();
  }

  private dueAt(id: string): number {
    const updatedAt = Date.parse(this.cache.get(id)?.updatedAt ?? '1970-01-01');
    return Math.max(this.retryAfter.get(id) ?? 0, updatedAt + 7 * DAY);
  }

  private icon(id: string): WebsiteIcon {
    const entry = this.cache.get(id);
    return { src: entry && 'data:image/png;base64,' + entry.png, updatedAt: entry?.updatedAt, refreshing: this.jobs.has(id), error: this.errors.get(id) };
  }

  private async safeDirectory(): Promise<string> {
    const parent = await realpath(path.dirname(this.directory));
    const expected = path.join(parent, path.basename(this.directory));
    await fs.mkdir(expected, { recursive: true });
    const actual = await realpath(expected);
    if (path.relative(expected, actual) || !(await fs.lstat(expected)).isDirectory()) {
      throw new Error('The website icon cache must be a regular directory inside the portable data folder.');
    }
    return actual;
  }

  private async load(): Promise<void> {
    try {
      const dir = await this.safeDirectory();
      const names = new Set(await fs.readdir(dir));
      const entries = [...this.providers.values()].filter(p => names.has(path.basename(websiteIconCacheFile(dir, p.id))));
      // Check cached images in small groups to avoid an I/O burst on startup.
      for (let offset = 0; offset < entries.length; offset += 6) {
        await Promise.all(entries.slice(offset, offset + 6).map(async (provider) => {
          try {
            const file = websiteIconCacheFile(dir, provider.id);
            const info = await fs.lstat(file);
            if (!info.isFile() || info.size > MAX_ENTRY_BYTES) return;
            const entry = JSON.parse(await fs.readFile(file, 'utf8')) as CacheEntry;
            if (entry?.version !== CACHE_VERSION || entry.providerUrl !== provider.url
              || typeof entry.sourceUrl !== 'string' || !safeIconUrl(entry.sourceUrl)
              || typeof entry.candidateUrl !== 'string' || !safeIconUrl(entry.candidateUrl)
              || typeof entry.png !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(entry.png)
              || typeof entry.updatedAt !== 'string' || !Number.isFinite(Date.parse(entry.updatedAt))
              || Date.parse(entry.updatedAt) > Date.now() + DAY
              || !await isCachedIcon(Buffer.from(entry.png, 'base64'))) return;
            for (const key of ['etag', 'lastModified'] as const) {
              if (!validValidator(entry[key])) delete entry[key];
            }
            if (this.isCurrent(provider)) this.cache.set(provider.id, entry);
          } catch { /* Missing or corrupt entries will be discovered on demand. */ }
        }));
      }
    } catch (error) {
      console.warn('Could not open the website icon cache.', error);
    }
  }

  private refresh(id: string, observed: readonly string[] = [], nativeFirst = false): Promise<boolean> {
    const existing = this.jobs.get(id);
    if (existing) return existing;
    const provider = this.providers.get(id);
    if (!provider || this.closed) return Promise.resolve(false);
    const signal = this.controller.signal;
    this.errors.delete(id);
    const job = new Promise<boolean>((resolve) => {
      this.queue.push(() => {
        this.workers++;
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
        const download = this.closed || !this.isCurrent(provider)
          ? Promise.resolve(false)
          : this.update(provider, observed, nativeFirst, deadline).then(() => true, (error: unknown) => {
              if (!signal.aborted && this.isCurrent(provider)) {
                this.retryAfter.set(id, error instanceof IconRateLimit ? error.retryAt : Date.now() + RETRY_DELAY);
                this.errors.set(id, error instanceof Error ? error.message : 'The icon could not be refreshed.');
              }
              return false;
            });
        void download.then((success) => {
          this.workers--;
          this.jobs.delete(id);
          if (!this.closed && this.providers.has(id)) this.emit({ id, icon: this.icon(id) });
          this.pump();
          resolve(success);
        });
      });
    });
    this.jobs.set(id, job);
    this.pump();
    return job;
  }

  private pump(): void {
    while (this.workers < 3 && this.queue.length) this.queue.shift()!();
  }

  private fetchShared(...args: Parameters<IconRequest>): Promise<IconResponse> {
    const key = JSON.stringify([args[0], args[1], args[3]]);
    const existing = this.requests.get(key);
    if (existing) return existing;
    const active = this.transport(...args).finally(() => this.requests.delete(key));
    this.requests.set(key, active);
    return active;
  }

  private async update(provider: ProviderConfig, observed: readonly string[], nativeFirst: boolean, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const prior = this.cache.get(provider.id);
    const attempted = new Set<string>();
    let failure: unknown;
    const tryIcons = async (candidates: readonly string[]) => {
      for (const url of candidates.slice(0, 4)) {
        if (attempted.has(url)) continue;
        attempted.add(url);
        signal.throwIfAborted();
        try {
          const conditional = prior?.candidateUrl === url || prior?.sourceUrl === url
            ? { url: prior.sourceUrl, etag: prior.etag, lastModified: prior.lastModified } : undefined;
          const response = await this.fetchShared(url, 'icon', signal, conditional);
          const finalUrl = safeIconUrl(response.url);
          if (!finalUrl) throw new Error('The image address is unsafe.');
          const updatedAt = new Date().toISOString();
          if (response.status === 304 && prior && conditional?.url === finalUrl) {
            return {
              ...prior, updatedAt,
              etag: validValidator(response.headers.etag) ?? prior.etag,
              lastModified: validValidator(response.headers['last-modified']) ?? prior.lastModified
            };
          }
          if (response.status !== 200) throw new Error('The website did not return an image.');
          const png = await makeIconPng(response.bytes, contentType(response.headers));
          return {
            version: CACHE_VERSION, providerUrl: provider.url, candidateUrl: url, sourceUrl: finalUrl,
            etag: validValidator(response.headers.etag), lastModified: validValidator(response.headers['last-modified']),
            updatedAt, png: png.toString('base64')
          };
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof IconRateLimit) throw error;
          failure = error;
        }
      }
    };

    const providerUrl = safeIconUrl(provider.url);
    if (!providerUrl) throw new Error('The provider has no public HTTPS icon address.');
    const hint = provider.iconUrl && safeIconUrl(provider.iconUrl);
    const allowed = hint && (provider.isBuiltin || new URL(hint).origin === new URL(providerUrl).origin);
    let entry = allowed ? await tryIcons([hint]) : undefined;
    if (!entry && nativeFirst) entry = await tryIcons(observed);
    const fallbackUrl = new URL('/favicon.ico', providerUrl).href;
    for (const page of new Set([providerUrl, new URL('/', providerUrl).href])) {
      if (entry) break;
      try {
        const response = await this.fetchShared(page, 'page', signal);
        const responseUrl = safeIconUrl(response.url);
        if (response.status !== 200 || !responseUrl || !['text/html', 'application/xhtml+xml'].includes(contentType(response.headers))) {
          throw new Error('The website did not return a readable homepage.');
        }
        entry = await tryIcons(discoverIconUrls(response.bytes.toString('utf8'), responseUrl));
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof IconRateLimit) throw error;
        failure = error;
      }
    }
    if (!entry) entry = await tryIcons([fallbackUrl, ...(this.events.get(provider.id) ?? observed)]);
    if (!entry) throw failure ?? new Error('No usable website favicon was found.');
    signal.throwIfAborted();
    const directory = await this.safeDirectory();
    const filename = websiteIconCacheFile(directory, provider.id);
    const temporary = path.join(directory, '.' + provider.id + '.' + randomUUID() + '.tmp');
    const data = JSON.stringify(entry);
    try {
      await fs.writeFile(temporary, data, { encoding: 'utf8', flag: 'wx' });
      signal.throwIfAborted();
      if (!this.isCurrent(provider)) throw new Error('The provider changed during refresh.');
      await fs.rename(temporary, filename);
      if (this.isCurrent(provider)) {
        this.cache.set(provider.id, entry);
        this.retryAfter.delete(provider.id);
      } else {
        await fs.unlink(filename).catch(() => undefined);
      }
    } finally {
      await fs.unlink(temporary).catch(() => undefined);
    }
  }
}

function validValidator(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 512 && /^[\x20-\x7e]+$/.test(value) ? value : undefined;
}
