import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import {
  RECENT_PROVIDER_LIMIT,
  DEFAULT_PROVIDER_ZOOM,
  MAX_PROVIDER_ZOOM,
  MIN_PROVIDER_ZOOM,
  PROVIDER_ZOOM_STEP
} from '../src/lib/types';
import type { AppSettings, ProviderConfig, ProviderZoomAction } from '../src/lib/types';
import { emptyFilters, matches } from '../src/lib/filter';
import { provider, validId } from './catalog';
import { isPrimaryProviderUrl, isSafeProviderUrl } from './urlPolicy';

export function stepProviderZoom(percent: number, action: ProviderZoomAction) {
  if (action === 'reset') return DEFAULT_PROVIDER_ZOOM;
  return Math.min(
    MAX_PROVIDER_ZOOM,
    Math.max(MIN_PROVIDER_ZOOM, percent + (action === 'in' ? 1 : -1) * PROVIDER_ZOOM_STEP)
  );
}
export function defaults(rows: ProviderConfig[]): AppSettings {
  const initial = rows.slice(0, 7).map((p) => p.id);
  return {
    schema: 2,
    revision: 0,
    providers: rows,
    known: rows.map((p) => p.id),
    enabled: initial,
    favorites: [],
    home: initial[0] ?? '',
    last: '',
    recentProviderIds: [],
    rememberLastVisitedProvider: true,
    lastUrls: {},
    providerZoom: {},
    theme: 'dark',
    maxKeepAlive: 3,
    css: '',
    updateDays: 3,
    enableNew: false,
    preferred: { ...emptyFilters },
    askWhereToSave: true,
    lastSaveDirectory: '',
    protection: { enabled: true, adguardEnabled: true, peterLoweEnabled: true }
  };
}
export function snapshot(s: AppSettings) {
  const { providers, ...rest } = s;
  return { ...rest, custom: providers.filter((p) => !p.isBuiltin) };
}
function check(value: unknown): asserts value {
  if (!value) throw Error('Invalid settings. No changes were saved.');
}
function ids(input: unknown): string[] {
  check(Array.isArray(input) && input.every(validId));
  return [...new Set<string>(input)];
}
function record(value: unknown) {
  check(value && typeof value === 'object' && !Array.isArray(value));
}
export function restore(raw: any, rows: ProviderConfig[]): AppSettings {
  check(
    raw.schema === 2 && Number.isSafeInteger(raw.revision) && raw.revision >= 0 && Array.isArray(raw.custom)
  );
  const custom: ProviderConfig[] = raw.custom.map((p: any) => provider(p, true));
  const providers = [...rows, ...custom];
  const byId = new Map(providers.map(p => [p.id, p]));
  check(byId.size === providers.length);
  check([1, 2, 3, 5, 10, 0].includes(raw.maxKeepAlive) && [0, 1, 3, 7, 30].includes(raw.updateDays));
  check(['dark', 'light'].includes(raw.theme) && typeof raw.css === 'string' && raw.css.length <= 50000);
  check(
    [
      raw.enableNew,
      raw.rememberLastVisitedProvider,
      raw.askWhereToSave,
      raw.protection.enabled,
      raw.protection.adguardEnabled,
      raw.protection.peterLoweEnabled
    ].every((v) => typeof v === 'boolean')
  );
  check(typeof raw.lastSaveDirectory === 'string');
  check(
    Object.keys(emptyFilters).every((k) => typeof raw.preferred[k] === 'string') &&
      ['', 'true', 'false'].includes(raw.preferred.login)
  );
  check([raw.home, raw.last].every((id) => id === '' || validId(id)));
  const known = new Set(ids(raw.known));
  const enabled = ids(raw.enabled);
  for (const p of rows) {
    if (!known.has(p.id) && raw.enableNew && matches(p, raw.preferred) && !enabled.includes(p.id))
      enabled.push(p.id);
    known.add(p.id);
  }
  record(raw.lastUrls);
  record(raw.providerZoom);
  const lastUrls: Record<string, string> = {},
    providerZoom: Record<string, number> = {};
  for (const [id, url] of Object.entries(raw.lastUrls)) {
    check(validId(id) && typeof url === 'string' && isSafeProviderUrl(url));
    const p = byId.get(id);
    if (!p || isPrimaryProviderUrl(url, p)) lastUrls[id] = url;
  }
  for (const [id, z] of Object.entries(raw.providerZoom)) {
    check(validId(id) && typeof z === 'number' && Number.isInteger(z) && z >= 50 && z <= 200);
    providerZoom[id] = z;
  }
  const s = defaults(rows);
  for (const k of Object.keys(s) as (keyof AppSettings)[]) {
    if (Object.hasOwn(raw, k)) Object.assign(s, { [k]: raw[k] });
  }
  return {
    ...s,
    providers,
    known: [...known],
    enabled,
    favorites: ids(raw.favorites),
    recentProviderIds: ids(raw.recentProviderIds).slice(0, RECENT_PROVIDER_LIMIT),
    lastUrls,
    providerZoom
  };
}
// Only explicit custom removals should discard saved preferences. Catalog rows may return.
export function discardRemovedCustomSettings(previous: AppSettings, next: AppSettings) {
  const remaining = new Set(next.providers.map(p => p.id));
  const removed = new Set(previous.providers.filter(p => !p.isBuiltin && !remaining.has(p.id)).map(p => p.id));
  if (!removed.size) return next;
  for (const id of removed) {
    delete next.lastUrls[id];
    delete next.providerZoom[id];
  }
  if (removed.has(next.home)) next.home = '';
  if (removed.has(next.last)) next.last = '';
  next.recentProviderIds = next.recentProviderIds.filter(id => !removed.has(id));
  return next;
}

export function migrate(raw: any, rows: ProviderConfig[]) {
  check(raw.schema === undefined && Array.isArray(raw.providers));
  const s = defaults(rows);
  // A new public ID can collide with a name-based custom ID from an older release.
  const occupied = new Set(rows.map((p) => p.id));
  const remap = new Map<string, string>();
  for (const p of raw.providers) {
    if (p.isBuiltin) continue;
    if (occupied.has(p.id) || !validId(p.id)) {
      const replacement =
        'custom-' +
        createHash('sha256')
          .update(p.id + '\n' + p.url)
          .digest('hex')
          .slice(0, 32);
      remap.set(p.id, replacement);
    }
  }
  const mapped = (id: string) => remap.get(id) ?? id;
  const selected = raw.selectedMode ?? Object.keys(raw.providerOrder ?? {})[0];
  const flatten = (map: any) =>
    Array.isArray(map) ? map : [
      ...(map?.[selected] ?? []),
      ...Object.entries(map ?? {}).filter(([key]) => key !== selected).flatMap(([, ids]) => Array.isArray(ids) ? ids : [])
    ];
  const pinned = new Set<string>(raw.providers.filter((p: any) => p.pinned !== false).map((p: any) => p.id));
  s.enabled = [
    ...new Set<string>(
      [...flatten(raw.providerOrder), ...pinned].filter((id) => pinned.has(id)).map(mapped)
    )
  ];
  if (Array.isArray(raw.enabled)) s.enabled = raw.enabled.filter(validId).map(mapped);
  s.favorites = [
    ...(Array.isArray(raw.favorites) ? raw.favorites.filter(validId) : []),
    ...raw.providers.filter((p: any) => p.favorite === true).map((p: any) => p.id)
  ].map(mapped);
  if ([0, 1, 2, 3, 5, 10].includes(raw.maxKeepAlive)) s.maxKeepAlive = raw.maxKeepAlive;
  s.home = mapped(raw.homeProviderIds?.[selected] ?? raw.homeProviderId ?? s.enabled[0] ?? '');
  s.last = mapped(raw.selectedProviderId ?? raw.lastSelectedProviderIds?.[selected] ?? '');
  s.recentProviderIds = flatten(raw.recentProviderIds).map(mapped);
  s.providers = [
    ...rows,
    ...raw.providers
      .filter((p: any) => !p.isBuiltin)
      .map((p: any) =>
        provider(
          {
            id: mapped(p.id),
            name: p.name,
            website: p.url,
            category: 'Custom',
            description: p.description || undefined,
            iconUrl: p.iconUrl && isSafeProviderUrl(p.iconUrl) ? p.iconUrl : undefined
          },
          true
        )
      )
  ];
  s.theme = raw.theme === 'light' ? 'light' : 'dark';
  s.askWhereToSave = raw.askWhereToSave !== false;
  s.lastSaveDirectory = raw.lastSaveDirectory ?? '';
  s.rememberLastVisitedProvider = raw.rememberLastVisitedProvider !== false;
  Object.assign(s.protection, raw.protection);
  for (const old of raw.providers) {
    const p = s.providers.find((item) => item.id === mapped(old.id));
    if (!p) continue;
    const z = raw.providerZoom?.[old.id],
      url = raw.lastUrls?.[old.id];
    if (Number.isInteger(z) && z >= 50 && z <= 200) s.providerZoom[p.id] = z;
    if (url && isPrimaryProviderUrl(url, p)) s.lastUrls[p.id] = url;
  }
  return restore(snapshot(s), rows);
}
export function loadSettings(file: string, rows: ProviderConfig[]) {
  const files = [file, file + '.good'].filter((f) => fs.existsSync(f));
  if (!files.length) return defaults(rows);
  for (const source of files) {
    let raw, settings;
    try {
      raw = JSON.parse(fs.readFileSync(source, 'utf8'));
      settings = raw.schema === 2 ? restore(raw, rows) : migrate(raw, rows);
    } catch (error) {
      console.warn('Cannot use settings', source, error);
      continue;
    }
    // A backup failure must abort migration instead of falling back to an older generation.
    if (source !== file && fs.existsSync(file))
      fs.copyFileSync(file, file + '.corrupt-' + randomUUID(), fs.constants.COPYFILE_EXCL);
    if (raw.schema !== 2)
      fs.copyFileSync(source, file + '.pre-v2-' + randomUUID(), fs.constants.COPYFILE_EXCL);
    return settings;
  }
  throw Error('Cannot read settings or recovery copy. Original files retained.');
}
export function startup(s: AppSettings) {
  return (
    [s.rememberLastVisitedProvider ? s.last : '', s.home, ...s.enabled].find(
      (id) => s.enabled.includes(id) && s.providers.some((p) => p.id === id)
    ) ?? ''
  );
}
