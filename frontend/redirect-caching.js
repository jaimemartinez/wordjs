/**
 * How long a browser keeps a page's PERMANENT redirect (301/308).
 *
 * Next sends a cached page's redirect with `s-maxage` only, which browsers do not read, and a permanent
 * redirect without a lifetime of its own may be kept for good. An address can come back (a page is renamed
 * and renamed back, a redirect is deleted): a browser that kept `/a → /b` while the site answers `/b → /a`
 * would go round in circles until its cache is cleared. So the browser asks each time; shared caches keep
 * the `s-maxage` Next gave them. `stale-while-revalidate` goes, because browsers do honour that one.
 */
function browserSafe(cacheControl) {
    const value = typeof cacheControl === 'string' ? cacheControl : '';
    if (/\b(?:no-store|private|max-age)\b/i.test(value.replace(/s-maxage/gi, ''))) return value;
    const shared = /\bs-maxage=(\d+)/i.exec(value);
    return `public, max-age=0, must-revalidate${shared ? `, s-maxage=${shared[1]}` : ''}`;
}

/** Amend the header of one response just before its head is written (see installMediaCsp for the two ways it is set). */
function installRedirectCaching(res) {
    const originalWriteHead = res.writeHead;
    if (typeof originalWriteHead !== 'function' || originalWriteHead.__wordjsRedirectCaching) return res;
    const patched = function writeHead(statusCode, ...rest) {
        if (statusCode === 301 || statusCode === 308) {
            try {
                const headers = rest.find((a) => a && typeof a === 'object' && !Array.isArray(a));
                const key = headers && Object.keys(headers).find((k) => k.toLowerCase() === 'cache-control');
                if (key) headers[key] = browserSafe(headers[key]);
                else res.setHeader('Cache-Control', browserSafe(res.getHeader('Cache-Control')));
            } catch { /* never break a response over its caching */ }
        }
        return originalWriteHead.call(this, statusCode, ...rest);
    };
    patched.__wordjsRedirectCaching = true;
    // Keep installMediaCsp's own "already installed" mark visible, whichever goes first.
    if (originalWriteHead.__wordjsMediaCsp) patched.__wordjsMediaCsp = true;
    res.writeHead = patched;
    return res;
}

module.exports = { installRedirectCaching, browserSafe };
