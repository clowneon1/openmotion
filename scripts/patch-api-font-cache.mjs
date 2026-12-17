// The 0.9.7 embedder always persists CSS and WOFF2, even with a custom fetch.
// Keep its parsing, retries and embedding intact. Patch only the API image until
// upstream exposes a diskless option. Fail the build on any upstream drift.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const file = path.join(process.argv[2] ?? 'node_modules/@hyperframes/core', 'dist/fonts/deterministicFonts.js');
let source = await readFile(file, 'utf8');
if (createHash('sha256').update(source).digest('hex') !== '997cd0c80c5820e02b9b685314e03da8a838e8c7f5d4f11393afaa8c5af455c3') {
  throw new Error('Review the API font cache patch for the installed @hyperframes/core');
}

function replaceSection(start, end, replacement) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error('Missing font cache boundary ' + start);
  source = source.slice(0, from) + replacement + '\n' + source.slice(to);
}

// Keys include family, style, weight and URL subset. Limit both bytes and entry count.
replaceSection('function fontCacheDir(slug)', '// A short, stable discriminator', `
const fontBytes = new Map();
let retainedBytes = 0;
const fontLimit = 16 * 1024 * 1024;
function fontCacheDir(slug) { return slug; }
function rememberFont(key, bytes) {
    if (bytes.length > fontLimit || fontBytes.has(key)) return;
    while (fontBytes.size >= 4096 || retainedBytes + bytes.length > fontLimit) {
        const oldest = fontBytes.keys().next().value;
        retainedBytes -= fontBytes.get(oldest).length;
        fontBytes.delete(oldest);
    }
    fontBytes.set(key, bytes);
    retainedBytes += bytes.length;
}`);
replaceSection('    tally.total += 1;\n    try {\n        const cached = `data:font/woff2', '    const woff2What', `
    tally.total += 1;
    const cached = fontBytes.get(cachePath);
    if (cached) {
        fontBytes.delete(cachePath);
        fontBytes.set(cachePath, cached);
        return "data:font/woff2;base64," + cached.toString("base64");
    }`);
replaceSection('        // wx = O_CREAT|O_EXCL', '    catch (err)', `
        const bytes = Buffer.from(fontResult.body);
        rememberFont(cachePath, bytes);
        tally.fetchedOk += 1;
        return "data:font/woff2;base64," + bytes.toString("base64");
    }`);
replaceSection('        if (err.code === "EEXIST")', 'const googleFontCssCache =', `
        if (options.failClosedFontFetch) throw fontFetchError(familyName, woff2Url, woff2What, { error: err });
        return null;
    }
}`);
// Retain in-flight coalescing. The API already has a Redis stylesheet cache.
replaceSection('const GOOGLE_FONT_CSS_CACHE_DIR', '/** Rejects with', `
export function _clearGoogleFontCssCacheForTests() { googleFontCssCache.clear(); }`);
replaceSection('    const cached = shared ? null', '    attempt.cssCache', '');
source = source.replace('writeCachedGoogleFontCss(url, result.body, result.response.status);', '')
  .replace('shared.catch(() => googleFontCssCache.delete(key));',
    'shared.then(() => googleFontCssCache.delete(key), () => googleFontCssCache.delete(key));')
  .replace(' (cached to ${fontCacheDir(slug)})', '');
await writeFile(file, source);
