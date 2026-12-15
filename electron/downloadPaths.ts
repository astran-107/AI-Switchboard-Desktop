import fs from 'node:fs';
import path from 'node:path';

/**
 * Convert a suggested download name into a safe, portable leaf filename.
 * Chromium suggestions can contain either Windows or POSIX path separators,
 * even when the app is running on the other platform.
 */
export function sanitizeDownloadFilename(filename: string, timestamp = Date.now()): string {
  const leaf = path.win32.basename(path.posix.basename(String(filename ?? '')));
  let cleaned = leaf
    // eslint-disable-next-line no-control-regex -- Windows forbids ASCII control characters in filenames.
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') return `download-${timestamp}`;

  // Windows treats the part before the first dot as a device name, even
  // when the filename has several extensions.
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(cleaned)) cleaned = `_${cleaned}`;
  if (cleaned.length > 180) {
    const safeExtension = path.extname(cleaned).slice(0, 20);
    const safeStem = path.basename(cleaned, path.extname(cleaned)).slice(0, 180 - safeExtension.length);
    cleaned = `${safeStem}${safeExtension}`;
  }
  return cleaned;
}

/**
 * Reserves unique destinations for downloads that bypass the Save As dialog.
 * Reservations prevent simultaneous downloads with identical suggested names
 * from selecting the same path before either file exists on disk.
 */
export class DownloadPathAllocator {
  private readonly reserved = new Set<string>();

  constructor(
    private readonly exists: (filename: string) => boolean = fs.existsSync,
    private readonly caseInsensitive = process.platform === 'win32'
  ) {}

  private key(filename: string): string {
    const resolved = path.resolve(filename);
    return this.caseInsensitive ? resolved.toLowerCase() : resolved;
  }

  reserve(candidate: string): string {
    const directory = path.dirname(candidate);
    const extension = path.extname(candidate);
    const stem = path.basename(candidate, extension);
    let index = 1;

    while (true) {
      const filename = index === 1
        ? candidate
        : path.join(directory, `${stem} (${index})${extension}`);
      const key = this.key(filename);
      if (!this.reserved.has(key) && !this.exists(filename)) {
        this.reserved.add(key);
        return filename;
      }
      index += 1;
    }
  }

  release(filename: string): void {
    this.reserved.delete(this.key(filename));
  }
}
