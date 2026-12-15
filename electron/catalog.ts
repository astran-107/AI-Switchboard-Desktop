import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { getDomain } from 'tldts-experimental';
import seed from '../src/lib/catalog.json';
import rules from './trustedHosts.json';
import type { ProviderConfig } from '../src/lib/types';
import { isSafeProviderUrl } from './urlPolicy';

export const CATALOG_URL = 'https://raw.githubusercontent.com/astran-107/AI-Switchboard-Data/main/ais.json';
const LIMIT = 2_000_000;
export function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(id) && !(id in Object.prototype);
}
function field(value: unknown, max = 120): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value))
    throw Error('Invalid catalog field');
  return value.trim();
}
function address(value: unknown): URL {
  const raw = field(value, 2048);
  if (!/^https:\/\/[^/]/i.test(raw) || /[\\\s]/.test(raw) || !isSafeProviderUrl(raw))
    throw Error('Use an HTTPS address without credentials');
  const url = new URL(raw);
  if (
    !getDomain(url.hostname, { allowPrivateDomains: true }) ||
    url.hostname.endsWith('.') ||
    /\.(local|localhost|internal|home|lan)$/.test(url.hostname)
  )
    throw Error('Invalid website domain');
  return url;
}
export function provider(row: any, custom = false): ProviderConfig {
  if (!validId(row.id)) throw Error('Invalid service ID');
  const url = address(row.website);
  const host = url.hostname;
  const trusted = !custom && Object.hasOwn(rules, host) ? rules[host as keyof typeof rules] : undefined;
  const primaryHosts = trusted?.primary ?? [host];
  const internalHosts =
    trusted?.internal ??
    (['notebooklm.google.com', 'aistudio.google.com'].includes(host)
      ? [host, 'accounts.google.com']
      : [host]);
  // The feed may repeat reviewed rules but cannot grant itself navigation exceptions.
  for (const [key, allowed] of Object.entries({ primaryHosts, internalHosts })) {
    if (
      row[key] !== undefined &&
      (!Array.isArray(row[key]) || row[key].some((h: string) => !allowed.includes(h)))
    )
      throw Error('Unapproved navigation host');
  }
  if (row.loginRequired !== undefined && typeof row.loginRequired !== 'boolean')
    throw Error('Invalid login flag');
  if (row.bestFor !== undefined && (!Array.isArray(row.bestFor) || row.bestFor.length > 50))
    throw Error('Invalid keywords');
  return {
    id: row.id,
    name: field(row.name),
    website: url.href,
    url: url.href,
    category: field(row.category),
    primaryHosts,
    internalHosts,
    exactHosts: !trusted,
    isBuiltin: !custom,
    description: row.description === undefined ? undefined : field(row.description, 1000),
    iconUrl: row.iconUrl === undefined ? undefined : address(row.iconUrl).href,
    pricing: row.pricing === undefined ? undefined : field(row.pricing),
    privacy: row.privacy === undefined ? undefined : field(row.privacy),
    bestFor: (row.bestFor ?? []).map((s: unknown) => field(s)),
    loginRequired: row.loginRequired
  };
}
function legacyKey(url: URL) {
  return url.hostname.replace(/^www\./, '') + url.pathname.replace(/\/$/, '');
}
// Match established Switchboard IDs even when the first update uses the Android format.
const aliases = new Map(seed.providers.map((p) => [legacyKey(new URL(p.website)), p.id]));
aliases.set('gemini.google.com/app', 'gemini');
aliases.set('claude.ai', 'claude');
aliases.set('perchance.org/ai-chat', 'perchance');
function legacy(data: Record<string, any>) {
  return Object.entries(data).flatMap(([category, group]) => {
    if (!Array.isArray(group)) throw Error('Invalid AI Hub category');
    return group.map((row) => {
      const url = address(row.website);
      const key = legacyKey(url);
      const id = aliases.get(key) ?? 'web-' + createHash('sha256').update(key).digest('hex').slice(0, 20);
      if (!['free','freemium','paid'].includes(row.pricing) || !['friendly','neutral','avoid'].includes(row.privacy))
        throw Error('Invalid pricing or privacy label');
      if (typeof row.login_required !== 'boolean' || !Array.isArray(row.best_for))
        throw Error('Incomplete AI Hub service');
      return {
        id,
        category,
        website: url.href,
        name: row.name,
        pricing: field(row.pricing),
        privacy: field(row.privacy),
        loginRequired: row.login_required,
        description: row.description,
        iconUrl: row.iconUrl,
        primaryHosts: row.primaryHosts,
        internalHosts: row.internalHosts,
        bestFor: row.best_for
      };
    });
  });
}
export function parseCatalog(data: any) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid catalog');
  const modern = 'providers' in data || 'version' in data;
  if (modern && (!Number.isSafeInteger(data.version) || data.version < 1)) throw Error('Invalid version');
  const rows = modern ? data.providers : legacy(data);
  if (!Array.isArray(rows) || !rows.length || rows.length > 3000) throw Error('Invalid catalog length');
  const ids = new Set(),
    urls = new Set();
  const providers = rows.map((row) => {
    const p = provider(row);
    if (ids.has(p.id) || urls.has(p.url)) throw Error('Duplicate service ' + p.name);
    ids.add(p.id);
    urls.add(p.url);
    return p;
  });
  return { version: modern ? Number(data.version) : 0, providers };
}
const bundled = parseCatalog(seed);
export const BUILTIN_PROVIDERS = bundled.providers;
export function changes(before: ProviderConfig[], after: ProviderConfig[]) {
  const old = new Map(before.map((p) => [p.id, p]));
  const next = new Set(after.map((p) => p.id));
  return {
    added: after.filter((p) => !old.has(p.id)),
    removed: before.filter((p) => !next.has(p.id)),
    updated: after.filter((p) => old.has(p.id) && JSON.stringify(old.get(p.id)) !== JSON.stringify(p))
  };
}
async function download(response: Response) {
  if (!response.body || Number(response.headers.get('content-length')) > LIMIT)
    throw Error('Invalid catalog size');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > LIMIT) {
      await reader.cancel();
      throw Error('Catalog too large');
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}
export class Catalog {
  private parse(data: unknown) {
    const next = parseCatalog(data);
    if (this.source !== CATALOG_URL) return next;
    const metadata = new Map(seed.providers.map(row => [row.id, row]));
    for (const p of next.providers) {
      const row = metadata.get(p.id);
      if (row && row.website === p.url) {
        p.iconUrl ??= row.iconUrl;
        p.description ??= row.description;
      }
    }
    const ids = new Set(next.providers.map(p => p.id));
    const sites = new Set(next.providers.map(p => legacyKey(new URL(p.url))));
    for (const row of seed.providers) {
      if (row.desktopOnly && !ids.has(row.id) && !sites.has(legacyKey(new URL(row.website))))
        next.providers.push(provider(row));
    }
    return next;
  }
  private data: unknown = seed;
  current = bundled;
  private etag = '';
  checked = 0;
  message = 'Using bundled library';
  busy = false;
  constructor(
    private file: string,
    readonly source = CATALOG_URL,
    private request = fetch
  ) {
    if (!source || !fs.existsSync(file)) return;
    try {
      if (fs.statSync(file).size > LIMIT * 2) throw Error("Oversized cache");
      const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cache.source !== source) return;
      this.current = this.parse(cache.data);
      this.data = cache.data;
      this.etag = typeof cache.etag === 'string' ? cache.etag : '';
      this.checked = Number.isSafeInteger(cache.checked) ? cache.checked : 0;
      this.message = 'Using saved library';
    } catch {
      this.message = 'Cache unreadable. Using bundled library';
    }
  }
  async refresh(validate: (rows: ProviderConfig[]) => void = () => {}) {
    if (this.busy) throw Error('Update in progress');
    this.busy = true;
    try {
      const url = address(this.source);
      const response = await this.request(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: this.etag ? { 'If-None-Match': this.etag } : {}
      });
      const same = response.status === 304 && !!this.etag;
      if (!same && response.status !== 200) throw Error('Catalog HTTP ' + response.status);
      const data = same ? this.data : await download(response);
      const next = same ? this.current : this.parse(data);
      if (
        (this.checked && this.current.version && !next.version) ||
        (next.version && next.version < this.current.version)
      )
        throw Error('Older catalog version');
      validate(next.providers);
      const diff = changes(this.current.providers, next.providers);
      const etag = same ? this.etag : (response.headers.get('etag') ?? '');
      if (
        this.checked &&
        next.version &&
        next.version === this.current.version &&
        (diff.added.length || diff.removed.length || diff.updated.length)
      )
        throw Error('Publish catalog changes with a higher version');
      const checked = Date.now();
      const temp = this.file + '.' + randomUUID() + '.tmp';
      try {
        fs.writeFileSync(temp, JSON.stringify({ source: this.source, data, etag, checked }), {
          flag: 'wx',
          flush: true
        });
        fs.renameSync(temp, this.file);
      } finally {
        fs.rmSync(temp, { force: true });
      }
      this.data = data;
      this.current = next;
      this.etag = etag;
      this.checked = checked;
      this.message = same
        ? 'Up to date'
        : diff.added.length +
          ' new · ' +
          diff.updated.length +
          ' updated · ' +
          diff.removed.length +
          ' removed';
      return diff;
    } catch (error) {
      this.message = 'Update failed. ' + String(error);
      throw error;
    } finally {
      this.busy = false;
    }
  }
}
