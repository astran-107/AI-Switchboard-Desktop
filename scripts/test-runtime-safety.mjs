import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');
const require = createRequire(path.join(projectRoot, 'package.json'));
const ts = require('typescript');

function loadTypeScriptModule(relativePath) {
  const source = fs.readFileSync(path.join(projectRoot, relativePath), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module,
    exports: module.exports,
    require,
    URL,
    process
  });
  return module.exports;
}

const urlPolicy = loadTypeScriptModule('electron/urlPolicy.ts');
assert.equal(urlPolicy.isSafeHttpUrl('http://example.com/path'), true, 'External HTTP links remain allowed.');
assert.equal(urlPolicy.isSafeHttpUrl('https://user:pass@example.com/'), false, 'Credential-bearing external URLs are rejected.');
assert.equal(urlPolicy.isSafeMediaUrl('https://example.com/image.png'), true);
assert.equal(urlPolicy.isSafeMediaUrl('https://user:pass@example.com/image.png'), false, 'Credential-bearing media URLs are rejected.');
assert.equal(urlPolicy.isSafeMediaUrl('blob:https://example.com/asset-id'), true, 'Blob-backed images remain saveable.');
assert.equal(urlPolicy.isSameAppPageUrl('file:///C:/app/index.html?overlay=settings', 'file:///C:/app/index.html'), true);
assert.equal(urlPolicy.isSameAppPageUrl('file:///C:/app/index.html.evil', 'file:///C:/app/index.html'), false, 'A file URL prefix must not be mistaken for the trusted app page.');
assert.equal(urlPolicy.isSameAppPageUrl('file://evil/C:/app/index.html', 'file:///C:/app/index.html'), false, 'A file URL with a different host must not be treated as the trusted app page.');
assert.equal(urlPolicy.isSameAppPageUrl('http://127.0.0.1:5173.evil.example/', 'http://127.0.0.1:5173/'), false, 'A lookalike development host must not be treated as the app renderer.');
assert.equal(urlPolicy.isSafeProviderUrl('https://example.com/chat'), true);
assert.equal(urlPolicy.isSafeProviderUrl('HTTP://example.com/chat'), false, 'Uppercase HTTP schemes must not bypass provider HTTPS validation.');
assert.equal(urlPolicy.isSafeProviderUrl('https://user:pass@example.com/'), false);
assert.equal(urlPolicy.isInternalProviderUrl('http://chatgpt.com/', {
  id: 'chatgpt', internalHosts: ['chatgpt.com']
}), false, 'Provider pages must not remain embedded over HTTP.');
assert.equal(urlPolicy.isInternalProviderUrl('https://sub.chatgpt.com/', {
  id: 'chatgpt', internalHosts: ['chatgpt.com']
}), true, 'HTTPS subdomains explicitly covered by the provider allowlist remain internal.');
assert.equal(urlPolicy.hostMatches('notchatgpt.com', 'chatgpt.com'), false, 'Host suffix matching must respect label boundaries.');
assert.equal(urlPolicy.hostMatches('chatgpt.com.', 'chatgpt.com'), true, 'A trailing DNS root dot must not break provider host matching.');
assert.equal(urlPolicy.isPrimaryProviderUrl('http://chatgpt.com/', {
  id: 'chatgpt', url: 'https://chatgpt.com/', primaryHosts: ['chatgpt.com']
}), false, 'HTTP pages must not be persisted as provider resume URLs.');
assert.equal(urlPolicy.isInternalProviderUrl('https://x.com/i/flow/login', {
  id: 'grok', internalHosts: ['grok.com']
}), true, 'Grok authentication routes on X remain embedded.');
assert.equal(urlPolicy.isInternalProviderUrl('https://x.com/some-post', {
  id: 'grok', internalHosts: ['grok.com']
}), false, 'Ordinary X links remain external.');

const { DownloadPathAllocator, sanitizeDownloadFilename } = loadTypeScriptModule('electron/downloadPaths.ts');
assert.equal(sanitizeDownloadFilename('C:\\private\\generated-image.png'), 'generated-image.png');
assert.equal(sanitizeDownloadFilename('../../secret.txt'), 'secret.txt');
assert.equal(sanitizeDownloadFilename('..', 123), 'download-123', 'Traversal-only names must be replaced with a safe filename.');
assert.equal(sanitizeDownloadFilename('CON.txt'), '_CON.txt', 'Windows reserved device names must be made safe.');
assert.equal(sanitizeDownloadFilename('report.pdf.'), 'report.pdf', 'Windows-invalid trailing dots must be removed.');
assert.ok(sanitizeDownloadFilename(`${'a'.repeat(240)}.txt`).length <= 180, 'Download filenames must be kept within a portable length.');
assert.equal(sanitizeDownloadFilename('report\x00\x1f.pdf'), 'report__.pdf');
assert.equal(sanitizeDownloadFilename('NUL.backup.txt'), '_NUL.backup.txt');
assert.equal(sanitizeDownloadFilename('COM¹.txt'), '_COM¹.txt');
assert.equal(sanitizeDownloadFilename('console.backup.txt'), 'console.backup.txt');
let filesystemChecks = 0;
const allocator = new DownloadPathAllocator(() => {
  filesystemChecks++;
  return false;
}, true);
const candidate = path.join(os.tmpdir(), 'aisb-download-reservation-test', 'generated-image.png');
const first = allocator.reserve(candidate);
const second = allocator.reserve(candidate);
assert.equal(first, candidate);
assert.equal(second, path.join(path.dirname(candidate), 'generated-image (2).png'));
assert.equal(filesystemChecks, 2, 'In-memory reservations need no filesystem check.');
allocator.release(first);
assert.equal(allocator.reserve(candidate), candidate, 'Released reservations should be reusable.');

console.log('Runtime safety checks OK: HTTPS provider policy, app-page origin checks, external URL policy, host boundaries and concurrent download filename reservations.');
