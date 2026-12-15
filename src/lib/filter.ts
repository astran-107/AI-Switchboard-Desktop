import type { Filters, ProviderConfig } from './types';
export function matches(p: ProviderConfig, f: Filters) {
  return (
    (!f.category || p.category === f.category) &&
    (!f.pricing || p.pricing === f.pricing) &&
    (!f.privacy || p.privacy === f.privacy) &&
    (!f.login || String(p.loginRequired) === f.login)
  );
}

// Keep the index local to one catalog snapshot and build entries only on demand.
export function createSearch() {
  const index = new WeakMap<ProviderConfig, string>();
  return (query: string) => {
    const normalized = query.trim().toLowerCase();
    const words = normalized ? normalized.split(/\s+/) : [];
    return (p: ProviderConfig) => {
      if (!words.length) return true;
      let text = index.get(p);
      if (text === undefined) {
        text = [p.name, p.category, p.website, p.description, ...p.bestFor].join(' ').toLowerCase();
        index.set(p, text);
      }
      return words.every(word => text.includes(word));
    };
  };
}

export const emptyFilters: Filters = { category: '', pricing: '', privacy: '', login: '' };
