// Server-side photo cache/proxy.
//
// LinkedIn profile photos (media*.licdn.com) are signed, short-lived, and
// hotlink-protected, so a URL stored at enrichment time often 403s or expires
// by the time the browser loads it. We fetch the image once, while the URL is
// fresh, store the bytes in SQLite, and serve them from /api/photo/<hash> on our
// own origin. Stable hosts (Gravatar, Clearbit) are left as direct URLs.
import crypto from "node:crypto";
import { hasPhoto, putPhoto } from "./db.js";

const FETCH_MS = 12000;
const MAX_BYTES = 5 * 1024 * 1024;
// Hosts whose photo URLs expire or block hotlinking → worth caching locally.
const PROXY_HOST = /(^|\.)licdn\.com$/i;

export function photoHash(url) {
  return crypto.createHash("sha1").update(String(url)).digest("hex");
}

export function shouldProxy(url) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  try { return PROXY_HOST.test(new URL(url).hostname); } catch { return false; }
}

// Return a stable local path for a photo URL, caching the bytes if needed.
// Falls back to the original URL if it can't be fetched/cached, so behavior is
// never worse than before.
export async function cachePhoto(url) {
  if (!url) return url || null;
  if (!shouldProxy(url)) return url;            // leave stable hosts as direct URLs
  const hash = photoHash(url);
  if (hasPhoto(hash)) return `/api/photo/${hash}`;
  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), FETCH_MS);
    let r;
    try {
      r = await fetch(url, {
        signal: c.signal,
        headers: { "user-agent": "Mozilla/5.0", accept: "image/avif,image/webp,image/*,*/*" },
      });
    } finally { clearTimeout(t); }
    if (!r.ok) return url;
    const ctype = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!/^image\//.test(ctype)) return url;
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES) return url;
    putPhoto(hash, ctype, buf);
    return `/api/photo/${hash}`;
  } catch {
    return url;                                 // network/timeout → keep the direct URL
  }
}
