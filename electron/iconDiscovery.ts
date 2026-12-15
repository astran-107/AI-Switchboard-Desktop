import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { get } from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import ipaddr from 'ipaddr.js';
import { parse, parseFragment, serializeOuter } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import decodeIco = require('decode-ico');

const HOME_LIMIT = 1024 * 1024;
const IMAGE_LIMIT = 512 * 1024;
const MAX_PIXELS = 1024 * 1024;
const ICON_EDGE = 64;
const DEADLINE_MS = 9000;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
type HtmlNode = DefaultTreeAdapterTypes.Node;

export interface IconResponse {
  url: string;
  status: number;
  headers: IncomingHttpHeaders;
  bytes: Buffer;
}

export type IconRequest = (url: string, kind: 'page' | 'icon', signal: AbortSignal,
  conditional?: { url: string; etag?: string; lastModified?: string }) => Promise<IconResponse>;

export class IconRateLimit extends Error {
  constructor(readonly retryAt: number) {
    super('The website is rate-limiting icon requests.');
  }
}

export function safeIconUrl(value: string, base?: string): string | undefined {
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'https:' || url.username || url.password || url.href.length > 4096) return;
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    if (!host.includes('.') && !host.includes(':')) return;
    if (/\.(local|localhost|internal|onion|home\.arpa)$/.test(host)) return;
    if ((/^[\d.]+$/.test(host) || host.includes(':')) && !publicAddress(host)) return;
    url.hash = '';
    return url.href;
  } catch {
    return;
  }
}

export function publicAddress(address: string): boolean {
  try { return ipaddr.process(address).range() === 'unicast'; } catch { return false; }
}

export function contentType(headers: IncomingHttpHeaders): string {
  return headers['content-type']?.split(';', 1)[0].trim().toLowerCase() ?? '';
}

function boundedLookup(host: string, signal: AbortSignal) {
  return new Promise<LookupAddress | undefined>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    void lookup(host, { all: true })
      .then((answers) => {
        const reachable = answers.filter(({ address }) => publicAddress(address));
        resolve(reachable.find(({ family }) => family === 4) ?? reachable[0]);
      }, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createIconRequest(): IconRequest {
  const retryByOrigin = new Map<string, number>();
  return async (value, kind, stopped, conditional) => {
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(DEADLINE_MS)]);
    let url = safeIconUrl(value);
    const limit = kind === 'page' ? HOME_LIMIT : IMAGE_LIMIT;
    for (let hop = 0; hop <= 4 && url; hop++) {
      const target = new URL(url);
      const retryAt = retryByOrigin.get(target.origin) ?? 0;
      if (retryAt > Date.now()) throw new IconRateLimit(retryAt);
      retryByOrigin.delete(target.origin);
      const host = target.hostname.replace(/^\[|\]$/g, '');
      const answer = await boundedLookup(host, signal);
      if (!answer) throw new Error('The icon host has no public address.');
      const headers: Record<string, string> = {
        Accept: kind === 'page' ? 'text/html, application/xhtml+xml' : 'image/svg+xml, image/png, image/webp, image/x-icon, image/*;q=0.8',
        'Accept-Encoding': 'identity',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 AI-Switchboard'
      };
      if (url === conditional?.url) {
        if (conditional.etag) headers['If-None-Match'] = conditional.etag;
        if (conditional.lastModified) headers['If-Modified-Since'] = conditional.lastModified;
      }
      const response = await new Promise<IconResponse>((resolve, reject) => {
        const request = get(target, {
          agent: false, signal, headers, family: answer.family, maxHeaderSize: 64 * 1024,
          lookup: (_host, _options, callback) => callback(null, answer.address, answer.family)
        }, (stream) => {
          const status = stream.statusCode ?? 0;
          const result = { url: target.href, status, headers: stream.headers, bytes: Buffer.alloc(0) };
          if (status !== 200 || (kind === 'icon' && Number(stream.headers['content-length']) > limit)) {
            stream.destroy();
            if (status === 200) reject(new Error('The response exceeded the size limit.'));
            else resolve(result);
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          stream.on('error', reject);
          stream.on('data', (chunk: Buffer) => {
            if (kind === 'page' && size + chunk.length >= limit) {
              chunks.push(chunk.subarray(0, limit - size));
              resolve({ ...result, bytes: Buffer.concat(chunks, limit) });
              stream.destroy();
            } else if (size + chunk.length > limit) {
              stream.destroy(new Error('The response exceeded the size limit.'));
            } else {
              size += chunk.length;
              chunks.push(chunk);
            }
          });
          stream.once('end', () => resolve({ ...result, bytes: Buffer.concat(chunks, size) }));
        });
        request.once('error', reject);
      });
      if (response.status === 429 || (response.status === 503 && response.headers['retry-after'])) {
        const header = response.headers['retry-after'] ?? '';
        const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
        const until = Date.now() + Math.min(7 * 86400000, Math.max(60000, Number.isFinite(delay) ? delay : 3600000));
        if (retryByOrigin.size >= 256) retryByOrigin.delete(retryByOrigin.keys().next().value!);
        retryByOrigin.set(target.origin, until);
        throw new IconRateLimit(until);
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        url = response.headers.location ? safeIconUrl(response.headers.location, url) : undefined;
      } else {
        if (response.status !== 200 && response.status !== 304) throw new Error('The website returned HTTP ' + response.status + '.');
        return response;
      }
    }
    throw new Error('The website redirected to an unsafe address or redirected too many times.');
  };
}

function* nodes(root: HtmlNode): Generator<HtmlNode> {
  const queue = [root];
  while (queue.length) {
    const node = queue.pop()!;
    yield node;
    if ('childNodes' in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index--) queue.push(node.childNodes[index]);
    }
  }
}

function quality(url: string, sizes = '', type = ''): number {
  if (type === 'image/svg+xml' || new URL(url).pathname.toLowerCase().endsWith('.svg')) return 100;
  let best = 0;
  for (const size of sizes.slice(0, 2048).matchAll(/\b(\d{1,5})x(\d{1,5})\b/gi)) {
    best = Math.max(best, Math.min(+size[1], +size[2]));
  }
  return best >= ICON_EDGE ? 80 + ICON_EDGE / best : best || 24;
}

export function rankIconUrls(values: readonly string[], page: string): string[] {
  const urls = values.slice(0, 24).flatMap((value) => safeIconUrl(value, page) ?? []);
  return [...new Set(urls)].sort((a, b) => quality(b) - quality(a));
}

export function discoverIconUrls(html: string, responseUrl: string): string[] {
  const elements = [...nodes(parse(html))].filter((node): node is DefaultTreeAdapterTypes.Element => 'tagName' in node);
  const baseElement = elements.find((element) => element.tagName === 'base' && element.attrs.some(({ name }) => name === 'href'));
  const declaredBase = baseElement?.attrs.find(({ name }) => name === 'href')?.value;
  let base = responseUrl;
  try { if (declaredBase) base = new URL(declaredBase, responseUrl).href; } catch { /* Use the response URL for an invalid base. */ }
  const candidates = new Map<string, number>();
  for (const element of elements) {
    if (element.tagName !== 'link') continue;
    const values = Object.fromEntries(element.attrs.map(({ name, value }) => [name, value]));
    const rel = (values.rel ?? '').toLowerCase().split(/\s+/);
    const touch = rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed');
    if ((!rel.includes('icon') && !touch) || !values.href) continue;
    const url = safeIconUrl(values.href, base);
    if (!url) continue;
    const score = quality(url, values.sizes, values.type?.toLowerCase()) - (touch ? 5 : 0);
    candidates.set(url, Math.max(score, candidates.get(url) ?? 0));
  }
  return [...candidates].sort((a, b) => b[1] - a[1]).map(([url]) => url);
}

function safeSvg(bytes: Buffer): Buffer {
  const xml = bytes.toString('utf8');
  if (bytes.length > 128 * 1024 || /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(xml)) throw new Error('Unsafe SVG declaration.');
  const fragment = parseFragment(xml);
  const root = fragment.childNodes.find((node): node is DefaultTreeAdapterTypes.Element => 'tagName' in node && node.tagName === 'svg');
  if (!root || fragment.childNodes.some((node) => 'tagName' in node && node !== root)) throw new Error('Invalid SVG document.');
  const safeCss = (value: string) => !/\\|@import/i.test(value)
    && [...value.matchAll(/url\s*\(\s*([^)]*)\)/gi)].every((match) => /^['"]?#[\w.:-]+['"]?$/.test(match[1].trim()));
  for (const node of nodes(root)) {
    if (!('tagName' in node)) continue;
    if (['script', 'foreignobject', 'image', 'feimage', 'iframe', 'object', 'embed'].includes(node.tagName.toLowerCase())
      || node.attrs.some(({ name, value }) => /^on/i.test(name) || name === 'base'
        || (name === 'href' && !value.startsWith('#')) || !safeCss(value))
      || (node.tagName === 'style' && node.childNodes.some((child) => 'value' in child && !safeCss(child.value)))) {
      throw new Error('The SVG references executable or external content.');
    }
  }
  return Buffer.from(serializeOuter(root));
}

function isPng(bytes: Buffer): boolean {
  return bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE);
}

function icoFrames(bytes: Buffer) {
  const count = bytes.readUInt16LE(4);
  if (!count || count > 32 || 6 + count * 16 > bytes.length) throw new Error('Invalid ICO directory.');
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16;
    const size = bytes.readUInt32LE(entry + 8);
    const offset = bytes.readUInt32LE(entry + 12);
    if (offset < 6 + count * 16 || size < 12 || offset + size > bytes.length) throw new Error('Invalid ICO frame.');
    if (!isPng(bytes.subarray(offset, offset + size))) {
      if (size < 40 || bytes.readUInt32LE(offset) < 40 || bytes.readInt32LE(offset + 4) < 1
        || bytes.readInt32LE(offset + 4) > 256 || Math.abs(bytes.readInt32LE(offset + 8)) > 512) {
        throw new Error('Invalid ICO bitmap dimensions.');
      }
    }
  }
  return decodeIco(bytes).sort((a, b) => b.width * b.height - a.width * a.height);
}

export async function makeIconPng(bytes: Buffer, mime: string): Promise<Buffer> {
  if (!bytes.length || bytes.length > IMAGE_LIMIT) throw new Error('Missing or oversized icon.');
  const png = isPng(bytes);
  const webp = bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  const ico = bytes.length >= 22 && bytes.readUInt32LE(0) === 0x00010000;
  const format = png ? 'png' : webp ? 'webp' : ico ? 'ico' : 'svg';
  const allowedTypes: Record<string, string[]> = {
    png: ['image/png', 'image/x-png', 'image/x-icon', 'image/vnd.microsoft.icon'],
    webp: ['image/webp'], ico: ['image/x-icon', 'image/vnd.microsoft.icon', 'image/ico', 'image/icon'], svg: ['image/svg+xml']
  };
  if (!allowedTypes[format].includes(mime) && mime !== 'application/octet-stream' && mime !== 'binary/octet-stream') {
    throw new Error('The server did not return a supported image content type.');
  }
  const options = { limitInputPixels: MAX_PIXELS, failOn: 'warning' as const };
  const { default: sharp } = await import('sharp');
  const frames = ico ? icoFrames(bytes) : [];
  const images = ico ? frames.map((frame) => () => frame.type === 'png'
    ? sharp(frame.data, options)
    : sharp(frame.data, { ...options, raw: { width: frame.width, height: frame.height, channels: 4 } }))
    : [() => sharp(format === 'svg' ? safeSvg(bytes) : bytes, options)];
  for (const createImage of images) {
    try {
      const image = createImage();
      const { width, height, format: decoded } = await image.metadata();
      if (!width || !height || width > 1024 || height > 1024 || (!ico && decoded !== format)) continue;
      return await image.resize(ICON_EDGE, ICON_EDGE, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    } catch { /* Try a smaller ICO frame, if available. */ }
  }
  throw new Error('The website returned an invalid or unsupported icon.');
}

export async function isCachedIcon(bytes: Buffer): Promise<boolean> {
  if (!isPng(bytes) || bytes.length > 32 * 1024 || bytes.readUInt32BE(16) > ICON_EDGE || bytes.readUInt32BE(20) > ICON_EDGE) return false;
  try {
    const { default: sharp } = await import('sharp');
    await sharp(bytes, { limitInputPixels: ICON_EDGE ** 2, failOn: 'warning' }).raw().toBuffer();
    return true;
  } catch { return false; }
}
