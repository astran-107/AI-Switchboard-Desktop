import type { ProviderConfig } from '../src/lib/types';

/** URLs allowed to leave the app through the operating system's default browser. */
export function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

/** Provider entry points, persisted provider URLs and internal navigation must use HTTPS. */
export function isSafeProviderUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function isSafeMediaUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'blob:') return true;
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function isSameAppPageUrl(value: string, appPageUrl: string): boolean {
  try {
    const actual = new URL(value);
    const expected = new URL(appPageUrl);
    if (actual.protocol !== expected.protocol) return false;
    if (expected.protocol === 'file:')
      return actual.host === expected.host && actual.pathname === expected.pathname;
    return actual.origin === expected.origin && actual.pathname === expected.pathname;
  } catch {
    return false;
  }
}

export function hostMatches(host: string, allowed: string): boolean {
  const normalizedHost = host.toLowerCase().replace(/\.$/, '');
  const normalizedAllowed = allowed.replace(/^\./, '').toLowerCase().replace(/\.$/, '');
  return normalizedHost === normalizedAllowed || normalizedHost.endsWith(`.${normalizedAllowed}`);
}

export function isInternalProviderUrl(value: string, provider: ProviderConfig): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) return false;
    const host = parsed.hostname.toLowerCase();

    // X is also a destination linked from Grok answers. Keep its known login
    // routes embedded, but send ordinary X posts/profiles to the OS browser.
    if (
      provider.internalHosts.includes('grok.com') &&
      (host === 'x.com' || host === 'www.x.com' || host === 'twitter.com' || host === 'www.twitter.com')
    ) {
      return /^\/(i\/flow|login|oauth|account)(\/|$)/i.test(parsed.pathname);
    }

    if (provider.exactHosts) return provider.internalHosts.includes(host);
    return provider.internalHosts.some((allowedHost) => hostMatches(host, allowedHost));
  } catch {
    return false;
  }
}

export function isPrimaryProviderUrl(value: string, provider: ProviderConfig): boolean {
  try {
    const parsed = new URL(value);
    const primaryHosts = provider.primaryHosts?.length
      ? provider.primaryHosts
      : [new URL(provider.url).hostname];
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      primaryHosts.some((host) =>
        provider.exactHosts ? parsed.hostname === host : hostMatches(parsed.hostname, host)
      )
    );
  } catch {
    return false;
  }
}
