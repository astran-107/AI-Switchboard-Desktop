import fs from 'node:fs';
import path from 'node:path';
import type { Session } from 'electron';

// A dot cannot occur in a legacy profile ID.
export function sharedDirectory(root: string) {
  const target = path.resolve(root, 'shared.v2');
  for (const dir of [path.resolve(root), target]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir)
      throw Error('Browser profile path is redirected');
  }
  return target;
}
export class SharedBrowser {
  private instance?: Session;
  open(root: string, create: (path: string) => Session, setup: (s: Session) => void) {
    if (!this.instance) {
      const session = create(sharedDirectory(root));
      setup(session);
      this.instance = session;
    }
    return this.instance;
  }
  get session() {
    if (!this.instance) throw Error('Browser has not started');
    return this.instance;
  }
}
export class ViewRegistry<T> extends Map<string, T> {
  trim(active: string, limit: number, close: (id: string) => void) {
    const current = this.get(active);
    if (current) {
      this.delete(active);
      this.set(active, current);
    }
    if (!limit) return;
    for (const id of this.keys()) {
      if (this.size <= limit) break;
      if (id !== active) close(id);
    }
  }
}
export async function clearBrowser(session: Session, scope: 'site-cache' | 'site' | 'all' | 'cache', origin?: string) {
  if (scope === 'cache') return session.clearCache();
  if (scope === 'all') {
    await session.clearData();
    await session.clearAuthCache();
    return;
  }
  if ((scope !== 'site' && scope !== 'site-cache') || !origin || new URL(origin).origin !== origin || !origin.startsWith('https://'))
    throw Error('Missing website origin');
  await session.clearData({
    origins: [origin],
    originMatchingMode: 'origin-in-all-contexts',
    dataTypes: ['cache']
  });
  await session.clearStorageData({ origin, storages: ['cachestorage'] });
  if (scope === 'site-cache') return;
  await session.clearData({
    origins: [origin],
    originMatchingMode: 'origin-in-all-contexts',
    dataTypes: ['localStorage', 'indexedDB', 'fileSystems', 'serviceWorkers', 'webSQL', 'backgroundFetch']
  });
  // Chromium expands cookie deletion to a registrable domain. Keep parent-domain cookies intact.
  const host = new URL(origin).hostname;
  for (const cookie of await session.cookies.get({ domain: host })) {
    if (cookie.domain?.replace(/^\./, '') === host)
      await session.cookies.remove(origin + (cookie.path || '/'), cookie.name);
  }
}
