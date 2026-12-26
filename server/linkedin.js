// LinkedIn enrichment provider abstraction.
//
// Layered on top of the AI/derived data in enrich.js to fill a blank photo,
// job title, or company from LinkedIn PUBLIC profile data. Provider-agnostic:
// add another adapter to PROVIDERS and select it with LINKEDIN_PROVIDER.
//
// Currently implemented: "brightdata" (https://brightdata.com) — a public-data
// scraper. It needs no LinkedIn credentials, collects only logged-out public
// data, and has won the landmark public-scraping cases (Meta, X). Note those
// wins were not against LinkedIn itself, so some residual ToS risk remains as
// the customer feeding it URLs. Your API key stays server-side.
import {
  LINKEDIN_PROVIDER, LINKEDIN_CONFIGURED, LINKEDIN_CACHE_DAYS,
  BRIGHTDATA_API_KEY, BRIGHTDATA_DATASET_ID, BRIGHTDATA_DISCOVER, BRIGHTDATA_DISCOVER_DATASET_ID,
  BRIGHTDATA_TIMEOUT_MS, BRIGHTDATA_POLL_MS,
} from "./config.js";
import { getLinkedinCache, setLinkedinCache } from "./db.js";

const BD = "https://api.brightdata.com/datasets/v3";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function authHeaders() {
  return { "Content-Type": "application/json", Authorization: "Bearer " + BRIGHTDATA_API_KEY };
}

function normalizeUrl(u) {
  if (!u) return "";
  let s = String(u).trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = "https://" + s.replace(/^\/+/, "");
  return s.replace(/[#?].*$/, "").replace(/\/+$/, "");
}

const firstNonEmpty = (...vals) => {
  for (const v of vals) {
    if (v == null) continue;
    const s = typeof v === "string" ? v.trim() : v;
    if (s) return s;
  }
  return null;
};

// LinkedIn's default/ghost avatar is served from static*.licdn.com (a UI-asset host);
// real profile photos come from media*.licdn.com. Treat the placeholder as "no photo"
// so it neither gets stored nor blocks a real photo from the by-URL scrape.
export function isPlaceholderPhoto(u) {
  return typeof u === "string" && /static[\w.-]*\.licdn\.com/i.test(u);
}

// Map a Bright Data LinkedIn person record to our enrichment shape. Field names
// are matched defensively so a schema tweak doesn't silently drop the photo.
function mapProfile(rec) {
  if (!rec || typeof rec !== "object") return null;
  const cc = rec.current_company && typeof rec.current_company === "object" ? rec.current_company : {};
  const loc = firstNonEmpty(
    rec.location,
    [rec.city, rec.state, rec.country_code].filter(Boolean).join(", ") || null,
  );
  const photoRaw = firstNonEmpty(rec.avatar, rec.profile_pic_url, rec.profile_image_url, rec.photo);
  const photo = photoRaw && !isPlaceholderPhoto(photoRaw) ? photoRaw : null;
  const title = firstNonEmpty(rec.position, cc.title, rec.headline);
  const company = firstNonEmpty(cc.name, rec.company, rec.current_company_name);
  const url = firstNonEmpty(rec.url, rec.input_url, rec.linkedin_url);
  const summary = firstNonEmpty(rec.about, rec.headline);
  const fullName = firstNonEmpty(rec.name, [rec.first_name, rec.last_name].filter(Boolean).join(" ") || null);
  if (!photo && !title && !company && !url) return null; // nothing useful
  return {
    fullName: fullName || null,
    jobTitle: title || null,
    company: company || null,
    location: loc || null,
    linkedinUrl: url ? normalizeUrl(url) : null,
    summary: summary ? String(summary).slice(0, 240) : null,
    photo: photo || null,
  };
}

async function bdFetch(url, opts, signal) {
  const r = await fetch(url, { ...opts, signal });
  const text = await r.text();
  if (!r.ok) throw new Error(`brightdata ${r.status} ${text.slice(0, 200)}`);
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

// Trigger an async collection, then poll until the rows are ready.
async function brightdataCollect(inputs, { datasetId } = {}, deadline) {
  const params = new URLSearchParams({
    dataset_id: datasetId || BRIGHTDATA_DATASET_ID, format: "json", include_errors: "true",
  });

  const timed = () => {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), Math.max(1, deadline - Date.now()));
    return { signal: c.signal, clear: () => clearTimeout(t) };
  };

  // Kick off the job.
  let s = timed();
  let trig;
  try {
    trig = await bdFetch(`${BD}/trigger?${params}`,
      { method: "POST", headers: authHeaders(), body: JSON.stringify(inputs) }, s.signal);
  } finally { s.clear(); }

  if (Array.isArray(trig)) return trig;                 // already returned rows
  const snapshotId = trig && (trig.snapshot_id || trig.snapshotId);
  if (!snapshotId) return null;

  // Poll progress until ready or out of time.
  let ready = false;
  while (Date.now() < deadline) {
    await sleep(BRIGHTDATA_POLL_MS);
    s = timed();
    let prog;
    try { prog = await bdFetch(`${BD}/progress/${snapshotId}`, { headers: authHeaders() }, s.signal); }
    finally { s.clear(); }
    const status = prog && prog.status;
    if (status === "ready") { ready = true; break; }
    if (status === "failed" || status === "error") throw new Error("brightdata collection failed");
  }
  if (!ready) throw new Error("brightdata timed out");

  s = timed();
  try {
    const rows = await bdFetch(`${BD}/snapshot/${snapshotId}?format=json`, { headers: authHeaders() }, s.signal);
    return Array.isArray(rows) ? rows : (rows ? [rows] : null);
  } finally { s.clear(); }
}

function norm(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
// Common words that must NOT, on their own, make two strings "match" — otherwise
// "New Jersey" corroborates "New York" on the shared word "new".
const STOP = new Set([
  // generic / geographic
  "new", "the", "and", "for", "of", "at", "united", "states", "america", "usa",
  "area", "city", "region", "greater", "metropolitan", "county", "district",
  // common company-type words (so two unrelated "... Investors" don't corroborate;
  // only a distinctive token like "Fidelis" should)
  "inc", "llc", "ltd", "corp", "corporation", "limited", "incorporated", "co",
  "company", "group", "holdings", "holding", "partners", "partner", "associates",
  "investors", "investor", "investment", "investments", "capital", "equity",
  "ventures", "venture", "fund", "funds", "advisors", "advisers", "advisory",
  "management", "consulting", "consultants", "financial", "finance", "solutions",
  "services", "service", "international", "global", "enterprises", "systems",
  "technologies", "realty", "properties", "property", "agency", "trust",
  // finance / real-estate industry words (namesakes cluster here)
  "funding", "lending", "loans", "loan", "mortgage", "bank", "banking", "insurance",
  "brokerage", "broker", "brokers", "real", "estate", "realestate", "homes",
]);
// Loose match: one string contains the other (needle ≥ 4 chars), or they share a
// meaningful (non-stopword) token.
function looseMatch(a, b) {
  a = norm(a); b = norm(b);
  if (!a || !b) return false;
  if ((b.length >= 4 && a.includes(b)) || (a.length >= 4 && b.includes(a))) return true;
  const toks = (s) => s.split(" ").filter((w) => w.length > 2 && !STOP.has(w));
  const ta = new Set(toks(a));
  return toks(b).some((w) => ta.has(w));
}
// A name-discovered profile is trusted only when the contact's company or location
// corroborates it. Names collide, so without this a common name pulls a stranger's
// photo. With no company and no location to check against, we can't reject.
function corroborated(profile, { company, location }) {
  if (!company && !location) return true;
  if (company && profile.company && looseMatch(profile.company, company)) return true;
  if (location && profile.location && looseMatch(profile.location, location)) return true;
  return false;
}

// Map rows → profiles and pick the best candidate (company, then location, then first).
function pickBest(rows, { company, location } = {}) {
  const mapped = (Array.isArray(rows) ? rows : []).map(mapProfile).filter(Boolean);
  if (!mapped.length) return null;
  if (company) {
    const hit = mapped.find((m) => m.company && looseMatch(m.company, company));
    if (hit) return hit;
  }
  if (location) {
    const hit = mapped.find((m) => m.location && looseMatch(m.location, location));
    if (hit) return hit;
  }
  return mapped[0];
}

async function brightdata({ linkedinUrl, name, company, location }) {
  const deadline = Date.now() + BRIGHTDATA_TIMEOUT_MS;
  const hint = { company, location };

  // 1) If we have a URL, scrape it first. But the URL is often an AI guess that
  //    can point at a DIFFERENT person with the same name (e.g. a uk.linkedin.com
  //    namesake), so we only accept it when the contact's company/location
  //    corroborates it. If it doesn't, fall through to name discovery.
  if (linkedinUrl) {
    const byUrl = pickBest(await brightdataCollect([{ url: normalizeUrl(linkedinUrl) }], {}, deadline), hint);
    if (byUrl && corroborated(byUrl, hint)) return byUrl;
  }

  // 2) Discover by name (its OWN dataset, default gd_m8d03he47z8nwb5xc; input is
  //    {url, first_name, last_name} with the literal LinkedIn home URL).
  if (!(BRIGHTDATA_DISCOVER && BRIGHTDATA_DISCOVER_DATASET_ID && name && Date.now() < deadline)) return null;
  const parts = String(name).trim().split(/\s+/);
  const first_name = parts.shift() || "";
  const last_name = parts.join(" ");
  if (!(first_name && last_name)) return null;

  const hit = pickBest(
    await brightdataCollect(
      [{ url: "https://www.linkedin.com", first_name, last_name }],
      { datasetId: BRIGHTDATA_DISCOVER_DATASET_ID },
      deadline,
    ),
    hint,
  );
  if (!hit) return null;

  // Discovery returns a thin record with LinkedIn's placeholder avatar. Follow up
  // with a by-URL scrape of the matched profile to get the real photo + full fields.
  if (hit.linkedinUrl && Date.now() < deadline) {
    try {
      const full = pickBest(await brightdataCollect([{ url: hit.linkedinUrl }], {}, deadline), hint);
      if (full) for (const k of Object.keys(full)) if (full[k]) hit[k] = full[k];
    } catch { /* keep the discovery record if the follow-up fails */ }
  }

  // Trust the match only when the contact's company or location corroborates it —
  // both a name search and an AI-guessed URL can resolve to a same-name stranger.
  // Otherwise drop it: keep the (correct) AI/derived data and show initials.
  if (!corroborated(hit, hint)) return null;
  return hit;
}

const PROVIDERS = { brightdata };

/** Look up LinkedIn public data for one person. Returns the mapped profile,
 *  or null (no provider / no match). Throws only on a provider/network error. */
export async function fetchLinkedIn({ linkedinUrl = "", name = "", company = "", location = "" }) {
  if (!LINKEDIN_CONFIGURED) return null;

  const url = normalizeUrl(linkedinUrl);
  const key = url
    ? `u:${url.toLowerCase()}`
    : (name ? `n:${name.toLowerCase().trim()}|${(company || "").toLowerCase().trim()}` : "");
  if (!key) return null;

  const cached = getLinkedinCache(key, LINKEDIN_CACHE_DAYS * 86400_000);
  if (cached) return cached.data;                        // hit (data may be null)

  const fn = PROVIDERS[LINKEDIN_PROVIDER];
  if (!fn) return null;

  const result = await fn({ linkedinUrl: url, name, company, location });
  setLinkedinCache(key, result || null);                 // cache misses too
  return result;
}

/** PASS 1 — find candidate LinkedIn profiles for a contact by name (discovery).
 *  Returns up to `max` lightweight candidates (no scrape) for review:
 *  { fullName, headline, location, education, linkedinUrl, confident }. */
export async function discoverCandidates({ name = "", company = "", location = "", max = 3 }) {
  if (!LINKEDIN_CONFIGURED || LINKEDIN_PROVIDER !== "brightdata" || !BRIGHTDATA_DISCOVER_DATASET_ID) return [];
  const parts = String(name).trim().split(/\s+/);
  const first_name = parts.shift() || "";
  const last_name = parts.join(" ");
  if (!first_name || !last_name) return [];

  const key = `cand:${name.toLowerCase().trim()}|${(company || "").toLowerCase().trim()}|${(location || "").toLowerCase().trim()}`;
  const cached = getLinkedinCache(key, LINKEDIN_CACHE_DAYS * 86400_000);
  if (cached) return cached.data || [];

  const deadline = Date.now() + BRIGHTDATA_TIMEOUT_MS;
  const rows = await brightdataCollect(
    [{ url: "https://www.linkedin.com", first_name, last_name }],
    { datasetId: BRIGHTDATA_DISCOVER_DATASET_ID },
    deadline,
  );

  const seen = new Set();
  let out = [];
  for (const rec of (Array.isArray(rows) ? rows : [])) {
    const rawUrl = firstNonEmpty(rec.url, rec.input_url, rec.linkedin_url);
    if (!rawUrl) continue;
    const u = normalizeUrl(rawUrl);
    if (seen.has(u.toLowerCase())) continue;
    seen.add(u.toLowerCase());
    const headline = firstNonEmpty(rec.subtitle, rec.position, rec.headline);
    const loc = firstNonEmpty(rec.location, [rec.city, rec.country_code].filter(Boolean).join(", ") || null);
    const byCompany = company && headline && looseMatch(headline, company);
    const byLocation = location && loc && looseMatch(loc, location);
    out.push({
      fullName: firstNonEmpty(rec.name, name),
      headline: headline || null,
      location: loc || null,
      education: firstNonEmpty(rec.education, null),
      linkedinUrl: u,
      confident: Boolean(byCompany || byLocation),
    });
  }
  out.sort((a, b) => (b.confident ? 1 : 0) - (a.confident ? 1 : 0));
  out = out.slice(0, max);
  setLinkedinCache(key, out);
  return out;
}

/** PASS 2 — scrape a CONFIRMED profile URL (full data + real photo). The URL was
 *  chosen/approved, so it's trusted (no corroboration gate). */
export async function pullProfile({ linkedinUrl = "", company = "", location = "" }) {
  if (!LINKEDIN_CONFIGURED) return null;
  const url = normalizeUrl(linkedinUrl);
  if (!url) return null;
  const key = `pull:${url.toLowerCase()}`;
  const cached = getLinkedinCache(key, LINKEDIN_CACHE_DAYS * 86400_000);
  if (cached) return cached.data;
  const deadline = Date.now() + BRIGHTDATA_TIMEOUT_MS;
  const hit = pickBest(await brightdataCollect([{ url }], {}, deadline), { company, location });
  setLinkedinCache(key, hit || null);
  return hit;
}

export function linkedinStatus() {
  return {
    provider: LINKEDIN_PROVIDER || null,
    configured: LINKEDIN_CONFIGURED,
    discover: LINKEDIN_PROVIDER === "brightdata" && BRIGHTDATA_DISCOVER && Boolean(BRIGHTDATA_DISCOVER_DATASET_ID),
  };
}
