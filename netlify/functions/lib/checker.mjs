import * as cheerio from "cheerio";

// Some requests to DuckDuckGo/Chemist Warehouse don't fail fast with a
// clean 403 — under load they can just hang with no response at all. A
// handful of stuck requests like that, with only CW_CONCURRENCY workers
// running, can stall almost an entire run. This caps how long any single
// request is allowed to hang before being treated as a failure so one bad
// request can't block everything behind it.
const FETCH_TIMEOUT_MS = 8000;
async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error(`Timed out after ${FETCH_TIMEOUT_MS / 1000}s: ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Every product gets a fresh Chemist Warehouse check every run (no more
// rotating subset) so the whole list is covered within 24 hours. To keep
// this inside the function's time limit, CW lookups run in parallel
// batches of this size rather than strictly one at a time.
//
// Kept low on purpose: DuckDuckGo's and Chemist Warehouse's own rate
// limiting/bot protection is more sensitive to how many requests arrive
// *at once* from the same IP than to the total number over a run, so a
// smaller number of workers running steadily beats a large number of
// workers hammering both sites in bursts.
const CW_CONCURRENCY = parseInt(process.env.CW_CONCURRENCY || "3", 10);

export function normalizeName(name) {
  return String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// --- Chemist Warehouse lookup: name search (free, no Apify) -------------
//
// Chemist Warehouse's own search-results page (chemistwarehouse.com.au/search)
// renders its product grid client-side after the page loads — a plain
// server-side fetch() of that URL comes back with an empty results shell
// and no product data in it, so (unlike individual product pages, which
// fetchCwPriceFromUrl below reads directly) it can't be scraped the same
// simple way.
//
// Instead this asks DuckDuckGo's plain-HTML results page (no JS, no API
// key, no cost) to search Chemist Warehouse's site for the product name,
// and treats the resulting chemistwarehouse.com.au/buy/... URLs as
// candidates. Each candidate is then fetched directly with
// fetchCwPriceFromUrl (see below) to read its real name/price and check it
// matches the dose being looked for — same "search by name, narrow by
// dose" approach as before, DuckDuckGo just stands in for CW's own
// (client-rendered, unscrapeable) search box.
const CW_SEARCH_MAX_ITEMS = parseInt(process.env.CW_SEARCH_MAX_ITEMS || "5", 10);

export async function searchChemistWarehouseUrls(keyword, maxItems = CW_SEARCH_MAX_ITEMS, { retries = 3 } = {}) {
  const q = `site:chemistwarehouse.com.au/buy ${keyword}`;
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
  let res;
  for (let attempt = 0; attempt <= retries; attempt++) {
    res = await fetchWithTimeout(url, { headers: BROWSER_HEADERS });
    if (res.ok) break;
    // 403/429 here usually means DuckDuckGo's rate limiting kicked in for
    // this run (see CW_CONCURRENCY above), not that this specific query is
    // blocked — back off with a bit of randomness (jitter) so many workers
    // retrying at once don't all land on the same next attempt in lockstep,
    // then try again before giving up. Anything else fails immediately.
    if ((res.status === 403 || res.status === 429) && attempt < retries) {
      const backoff = 800 * (attempt + 1) + Math.random() * 500;
      await new Promise((r) => setTimeout(r, backoff));
      continue;
    }
    break;
  }
  if (!res.ok) {
    throw new Error(`DuckDuckGo search failed (${res.status}) for "${keyword}"`);
  }
  const html = await res.text();
  const $ = cheerio.load(html);
  const urls = [];
  $("a.result__a").each((_, el) => {
    let href = $(el).attr("href") || "";
    // DuckDuckGo's HTML results wrap the real destination in a redirect
    // link like "//duckduckgo.com/l/?uddg=<encoded-real-url>&...". Unwrap it.
    try {
      const wrapped = new URL(href, "https://duckduckgo.com");
      const real = wrapped.searchParams.get("uddg");
      if (real) href = decodeURIComponent(real);
    } catch {
      // href was already a plain/relative URL that didn't parse as a
      // redirect wrapper — use it as-is.
    }
    if (/chemistwarehouse\.com\.au\/buy\//i.test(href) && !urls.includes(href)) {
      urls.push(href);
    }
  });
  return urls.slice(0, maxItems);
}

// Fetches each candidate CW product page (in order) until one both loads
// successfully and matches the dose being searched for (if the product
// names a dose at all). Returns the matched page's already-fetched
// price/name data plus its URL, or a reason if nothing confidently matched.
export async function findCwMatch(productName, candidateUrls) {
  if (candidateUrls.length === 0) return { match: null, reason: "no_results" };

  const productDoses = extractDoseTokens(productName);

  for (const url of candidateUrls) {
    let page;
    try {
      page = await fetchCwPriceFromUrl(url);
    } catch {
      continue; // this candidate 404'd or errored — try the next one
    }
    if (!page) continue;

    if (productDoses.length === 0) {
      // No dose to narrow down by — first fetchable candidate wins.
      return { match: { ...page, url }, reason: null };
    }
    const pageDoses = extractDoseTokens(page.name || url);
    if (productDoses.some((d) => pageDoses.includes(d))) {
      return { match: { ...page, url }, reason: null };
    }
  }

  return {
    match: null,
    reason: productDoses.length > 0 ? "dose_not_in_results" : "no_results",
  };
}

// Pull out dose/strength tokens like "2.5mg", "5 mg", "50mcg", "1000iu" so
// multi-strength products (Mounjaro 2.5mg / 5mg / 7.5mg / ...) can be
// matched precisely rather than just on the drug name.
function extractDoseTokens(text) {
  const matches = String(text || "").toLowerCase().matchAll(/(\d+(?:\.\d+)?)\s?(mg|mcg|g|ml|iu)\b/g);
  return [...matches].map((m) => `${m[1]}${m[2]}`);
}

// Packaging/administration filler that routinely differs in wording between
// our list and CW's listing (e.g. our "KWIKPEN" vs CW's "Pre-filled Pen"),
// plus bare pack-size numbers (the "4" in "... 4 DOSE"). These shouldn't
// count against a match — they inflate the required-word-overlap denominator
// without being reliable signal, which is what was causing confident matches
// (like Mounjaro pens) to be discarded as "no match" before a price was ever
// checked.
//
// Also includes generic-brand/manufacturer names (APO, Sandoz, Viatris,
// Wagner, etc.) — for generic medicines, a match is about active ingredient
// + strength + pack size only. Our dispensary system's brand may say "APO"
// while CW lists the same generic under "Sandoz" or no brand at all; that's
// still the same product and shouldn't block or penalise a match.
const FILLER_WORDS = new Set([
  // packaging / administration
  "kwikpen", "pen", "prefilled", "pre-filled", "pre", "filled", "injection",
  "inj", "soln", "solution", "tab", "tabs", "tablet", "tablets", "cap",
  "caps", "capsule", "capsules", "dose", "doses", "pack", "ea", "each",
  "syringe", "vial",
  // generic-brand / manufacturer names — common in AU dispensary naming
  "apo", "apo-", "apx", "sandoz", "viatris", "mylan", "wagner", "gh",
  "generichealth", "arrow", "arrotex", "amneal", "alphapharm", "teva",
  "actavis", "chemmart", "terrywhite", "genrx", "rbx", "dbl", "aft",
  "ascent", "phebra", "medis", "pharmacor", "aspen", "juno", "hexal",
  "drla", "aurobindo", "cipla", "ranbaxy", "wockhardt", "novartis",
  "pharmacy", "choice", "healthsave", "ausbat", "generichealth",
]);

function significantWords(name) {
  const normalized = String(name || "")
    .toLowerCase()
    .replace(/-/g, " ")
    // Collapse a space between a dose number and its unit ("250 mg" ->
    // "250mg") before splitting into words. Otherwise the number and unit
    // become separate tokens, the bare number gets filtered out as pure
    // digits, and the dose is lost as a matchable word entirely -- even
    // though extractDoseTokens() already tolerates this same spacing.
    .replace(/(\d+(?:\.\d+)?)\s+(mg|mcg|g|ml|iu)\b/g, "$1$2");
  return normalized
    .split(/\s+/)
    .filter((w) => w && !FILLER_WORDS.has(w) && !/^\d+$/.test(w));
}

// What we actually send to CW's search box: just the drug/brand name (+
// form word like "fastab", "kwikpen") with dose and packaging/manufacturer
// filler stripped out — e.g. "Mounjaro Kwikpen 2.5mg 4 Dose" -> "mounjaro",
// "Zoton Fastab 15mg" -> "zoton fastab". Dose is deliberately left out of
// the search itself and checked afterwards against the results instead:
// search by name, then narrow down to the right strength.
function buildSearchQuery(productName) {
  const doseRe = /\d+(?:\.\d+)?\s?(?:mg|mcg|g|ml|iu)\b/gi;
  const withoutDose = productName.replace(doseRe, " ");
  const cleaned = significantWords(withoutDose).join(" ");
  return cleaned || productName;
}

// Scores how closely two product names match for override resolution.
// Deliberately stricter than the CW-search matching rule (findCwMatch),
// because THIS runs against the entire product list with no narrowing
// search query first -- pickBestMatch's "dose agrees + ~1 word overlaps"
// rule is only safe there because the candidate pool is already narrowed
// by a name-based search. Applied here unnarrowed, it would let two
// unrelated products that merely share a strength (e.g. two different
// drugs both "250mg") wrongly claim the same saved override link -- which
// is exactly what happened when this first shipped. So: require dose
// agreement (if either name has one) AND at least one overlapping word
// that ISN'T just the dose AND most of the shorter name's significant
// words to overlap overall. Returns -1 for "not a match", otherwise an
// overlap count used to pick the best of several candidates.
function isDoseWord(word) {
  return /^\d+(?:\.\d+)?(mg|mcg|g|ml|iu)$/.test(word);
}

function scoreNameMatch(nameA, nameB) {
  const wordsA = significantWords(nameA);
  const wordsB = significantWords(nameB);
  if (wordsA.length === 0 || wordsB.length === 0) return -1;

  const dosesA = extractDoseTokens(nameA);
  const dosesB = extractDoseTokens(nameB);
  if ((dosesA.length > 0 || dosesB.length > 0) && !dosesA.some((d) => dosesB.includes(d))) {
    return -1;
  }

  const setB = new Set(wordsB);
  const overlapWords = wordsA.filter((w) => setB.has(w));
  const nonDoseOverlap = overlapWords.filter((w) => !isDoseWord(w));
  if (nonDoseOverlap.length === 0) return -1; // dose alone isn't enough -- need the actual name to line up too

  const minLen = Math.min(wordsA.length, wordsB.length);
  const requiredOverlap = Math.max(1, Math.ceil(minLen * 0.7));
  return overlapWords.length >= requiredOverlap ? overlapWords.length : -1;
}

// Finds the saved one-off link for a product, if any. Tries an exact
// normalized-name match first (fast, and works for every override saved so
// far). Falls back to a fuzzy word-overlap match — same rule used for CW
// search matching — against overrides that have a stored original product
// name, so a link saved against last week's list still applies after this
// week's list is re-uploaded with slightly different naming (reordered
// words, extra spacing, a different export format, etc.). Overrides saved
// before this fuzzy fallback existed are plain strings with no stored name
// and can only be found via the exact-match path until re-saved.
export function resolveOverride(productName, overrides) {
  const exact = overrides[normalizeName(productName)];
  if (exact) return typeof exact === "string" ? exact : exact.url;

  let bestUrl = null;
  let bestScore = -1;
  for (const entry of Object.values(overrides)) {
    if (typeof entry === "string" || !entry.productName) continue;
    const score = scoreNameMatch(productName, entry.productName);
    if (score > bestScore) {
      bestScore = score;
      bestUrl = entry.url;
    }
  }
  return bestUrl;
}

// --- Chemist Warehouse lookup: direct URL (one-off links you supply) ---

// Looks for "$xx.xxPBS" / "$xx.xxPrivate" style price+label pairs (CW shows
// the dollar figure immediately followed by the tier name — "Private",
// "PBS", "Concession", "Safety Net" — for PBS-listed medicines). Allows for
// a bit of intervening markup/whitespace between the price and the label
// since the real DOM may wrap the price in its own tag.
function extractLabeledPrice(html, label) {
  const re = new RegExp(`\\$\\s?(\\d+(?:\\.\\d{2})?)(?:\\s|<[^>]{0,30}>){0,5}${label}`, "i");
  const m = html.match(re);
  return m ? parseFloat(m[1]) : null;
}

// Realistic browser-like headers. The previous "AnphaPriceBot/1.0" User-Agent
// was self-identifying as a bot to CW's server, which is very likely what
// was causing systematic 403s — most sites with any bot protection reject
// traffic that announces itself this way. This looks like a normal desktop
// Chrome request instead.
const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
  "Accept-Language": "en-AU,en;q=0.9",
};

export async function fetchCwPriceFromUrl(url, { retries = 2 } = {}) {
  let res;
  for (let attempt = 0; attempt <= retries; attempt++) {
    res = await fetchWithTimeout(url, { headers: BROWSER_HEADERS });
    if (res.ok) break;
    // 403/429 can be a transient rate-limit-style block rather than a
    // permanent one — back off briefly and retry before giving up.
    // Anything else (404, etc.) is permanent — fail immediately.
    if ((res.status === 403 || res.status === 429) && attempt < retries) {
      const backoff = 800 * (attempt + 1) + Math.random() * 500;
      await new Promise((r) => setTimeout(r, backoff));
      continue;
    }
    break;
  }
  if (!res.ok) throw new Error(`Failed to fetch ${url} (${res.status})`);
  const html = await res.text();

  // PBS / private price labels can appear on the page independent of which
  // extraction strategy below finds the "main" price, so check for them first.
  const pbsPrice = extractLabeledPrice(html, "PBS");
  const privatePriceLabeled = extractLabeledPrice(html, "Private");

  let fallbackPrice = null;
  let fallbackName = null;
  let source = null;

  // Strategy 1: schema.org JSON-LD Product/offers block (most reliable if present)
  const ldMatches = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)];
  outer: for (const m of ldMatches) {
    try {
      const json = JSON.parse(m[1]);
      const candidates = Array.isArray(json) ? json : [json];
      for (const c of candidates) {
        if (c["@type"] === "Product" && c.offers) {
          const offer = Array.isArray(c.offers) ? c.offers[0] : c.offers;
          if (offer && offer.price) {
            fallbackPrice = parseFloat(offer.price);
            fallbackName = c.name || null;
            source = "json-ld";
            break outer;
          }
        }
      }
    } catch {
      // malformed/partial JSON-LD, ignore and try the next strategy
    }
  }

  // Strategy 2: DOM heuristics via cheerio
  const $ = cheerio.load(html);
  if (fallbackPrice === null) {
    const selectors = ['[itemprop="price"]', '[data-testid*="price" i]', ".price", ".product-price"];
    for (const sel of selectors) {
      const text = $(sel).first().text();
      const match = text && text.match(/(\d+(?:\.\d{2})?)/);
      if (match) {
        fallbackPrice = parseFloat(match[1]);
        fallbackName = $("h1").first().text().trim() || null;
        source = "dom";
        break;
      }
    }
  }

  // Strategy 3: last-resort — first "$xx.xx" on the page that isn't an RRP figure
  if (fallbackPrice === null) {
    const priceRegex = /\$\s?(\d+\.\d{2})/g;
    let m;
    while ((m = priceRegex.exec(html)) !== null) {
      const context = html.slice(Math.max(0, m.index - 25), m.index);
      if (!/RRP/i.test(context)) {
        fallbackPrice = parseFloat(m[1]);
        source = "regex-fallback";
        break;
      }
    }
  }

  // Private price: prefer the explicitly labeled figure; fall back to
  // whatever the general-purpose strategies found (older non-PBS pages
  // don't use the "Private Price" label at all — the one price on the
  // page IS the private price in that case).
  const privatePrice = privatePriceLabeled !== null ? privatePriceLabeled : fallbackPrice;

  if (privatePrice === null && pbsPrice === null) return null;

  return {
    price: privatePrice, // kept for backwards compatibility with older callers
    pbsPrice,
    privatePrice,
    name: fallbackName,
    source: source || "labeled",
  };
}

// --- Undercut rule ---------------------------------------------------------
// Scope, as requested: only compare against Chemist Warehouse's PRIVATE
// (non-PBS-subsidised) price, and only when that private price is $25.01 or
// higher. Anything CW sells as a private item under that, or where we only
// found a PBS-subsidised price, is out of scope — the PBS patient
// contribution is regulated separately and isn't a meaningful price
// comparison for margin purposes, and low-value private items aren't worth
// tracking here.
const CW_PRIVATE_SCOPE_MIN = 25.01;

function buildUndercutAlert(product, { privatePrice, cwName, cwUrl }) {
  if (typeof privatePrice !== "number" || Number.isNaN(privatePrice)) return null;
  if (privatePrice < CW_PRIVATE_SCOPE_MIN) return null; // out of scope, not a "no alert" finding

  if (product.sellPriceIncGst >= privatePrice) return null; // not undercutting, nothing to flag

  return {
    ...product,
    cwName,
    cwUrl,
    cwPrivatePrice: privatePrice,
    cwPrice: privatePrice, // backwards-compatible single figure
    comparisons: [{ type: "Private", cwPrice: privatePrice }],
  };
}

// --- Main run ------------------------------------------------------------
//
// Two modes:
//  - fullScan (default, used by the manual "Run check now" button): checks
//    every product against Chemist Warehouse in this one run.
//  - scheduled (fullScan: false, used by the hourly cron): checks only a
//    slice of the list each run, sized so the whole list cycles through
//    exactly once every 24 hours (CW_RUNS_PER_DAY runs/day). This spreads
//    the CW lookup load out evenly instead of one big daily spike, and keeps
//    each run's execution time small and predictable.
//
// Either way, per-product CW results persist in the "cw-state" blob between
// runs, so a scheduled run only touching 1/24th of the list doesn't lose
// yesterday's still-valid results for everyone else — the status page
// always reflects the latest known result for every product.

const CW_RUNS_PER_DAY = parseInt(process.env.CW_RUNS_PER_DAY || "24", 10);

export async function runCheck(store, { fullScan = true } = {}) {
  const data = await store.get("price-list", { type: "json" });
  if (!data || !Array.isArray(data.products) || data.products.length === 0) {
    return { ok: false, reason: "No price list uploaded yet." };
  }

  const overrides = (await store.get("url-overrides", { type: "json" })) || {};
  const ignored = (await store.get("ignored-products", { type: "json" })) || {};
  const allProducts = data.products;
  // Ignored products (marked "not stocked here" from the unmatched list)
  // are dropped before any CW work happens at all — no CW lookup spent,
  // no chance of showing up as unmatched again. Loss-alerts still apply to
  // them though (that check is free and doesn't depend on CW at all).
  const products = allProducts.filter((p) => !ignored[normalizeName(p.name)]);
  const ignoredCount = allProducts.length - products.length;

  // --- 1. Cost-vs-sell check runs on EVERY product, every time (no external calls) ---
  const lossAlerts = allProducts.filter((p) => p.sellPriceIncGst < p.costPrice);

  // --- 2. Chemist Warehouse check ---
  const overrideIndices = [];
  const overrideUrlByIndex = new Map();
  const searchIndices = [];
  products.forEach((p, i) => {
    const url = resolveOverride(p.name, overrides);
    if (url) {
      overrideIndices.push(i);
      overrideUrlByIndex.set(i, url);
    } else {
      searchIndices.push(i);
    }
  });

  // Decide which products get a fresh CW check this run.
  let searchBatch = searchIndices;
  let cwQueueRemaining = 0;
  let newCursorIndex = null;
  if (!fullScan) {
    const n = searchIndices.length;
    const batchSize = n > 0 ? Math.max(1, Math.ceil(n / CW_RUNS_PER_DAY)) : 0;
    const cursor = (await store.get("cw-cursor", { type: "json" })) || { index: 0 };
    const start = n > 0 ? cursor.index % n : 0;
    searchBatch = [];
    for (let k = 0; k < Math.min(batchSize, n); k++) {
      searchBatch.push(searchIndices[(start + k) % n]);
    }
    cwQueueRemaining = Math.max(0, n - searchBatch.length);
    newCursorIndex = n > 0 ? (start + batchSize) % n : 0;
  }
  // Products with a saved one-off link are cheap (one direct fetch) so they
  // get checked every run regardless of scan mode.
  const toCheck = [...overrideIndices, ...searchBatch];

  // Persistent per-product CW state, keyed by normalized product name, so
  // results from products NOT in this run's batch are still available.
  const cwState = (await store.get("cw-state", { type: "json" })) || {};
  const errors = [];
  let cwCheckedCount = 0;

  // Simple concurrency pool: run `worker` over `items` with at most
  // CW_CONCURRENCY in flight at once.
  async function runPool(items, worker) {
    let next = 0;
    async function runNext() {
      while (next < items.length) {
        const idx = next++;
        await worker(items[idx]);
      }
    }
    const workers = Array.from({ length: Math.min(CW_CONCURRENCY, items.length) }, runNext);
    await Promise.all(workers);
  }

  // Products with a saved one-off link — direct page fetch, cheap and fast.
  await runPool(overrideIndices, async (i) => {
    const product = products[i];
    const key = normalizeName(product.name);
    const url = overrideUrlByIndex.get(i);
    try {
      const result = await fetchCwPriceFromUrl(url);
      cwCheckedCount++;
      if (result) {
        const alert = buildUndercutAlert(product, {
          privatePrice: result.privatePrice,
          cwName: result.name || product.name,
          cwUrl: url,
        });
        cwState[key] = alert
          ? { checkedAt: new Date().toISOString(), status: "undercut", alert }
          : { checkedAt: new Date().toISOString(), status: "ok" };
      } else {
        cwState[key] = {
          checkedAt: new Date().toISOString(),
          status: "unmatched",
          reason: "Saved link found but price couldn't be read from the page",
        };
      }
    } catch (err) {
      errors.push({ product: product.name, reason: err.message });
    }
  });

  // This run's batch of name-search products, run with bounded concurrency.
  // Find candidate CW product-page URLs via DuckDuckGo (free), then fetch
  // each candidate directly to read its real name/price and narrow down to
  // the dose being looked for — no paid search API involved.
  await runPool(searchBatch, async (i) => {
    const product = products[i];
    const key = normalizeName(product.name);
    const query = buildSearchQuery(product.name);
    try {
      const candidateUrls = await searchChemistWarehouseUrls(query);
      cwCheckedCount++;
      const { match, reason } = await findCwMatch(product.name, candidateUrls);

      if (!match) {
        const reasonText = {
          no_results: `Search for "${query}" found no usable Chemist Warehouse product page`,
          dose_not_in_results: `Found ${candidateUrls.length} Chemist Warehouse page(s) for "${query}" but none mentioned the dose "${extractDoseTokens(product.name).join(", ")}"`,
        }[reason] || `No confident Chemist Warehouse match for "${query}"`;
        cwState[key] = {
          checkedAt: new Date().toISOString(),
          status: "unmatched",
          reason: reasonText,
        };
        return;
      }

      const alert = buildUndercutAlert(product, {
        privatePrice: match.privatePrice,
        cwName: match.name || product.name,
        cwUrl: match.url,
      });
      cwState[key] = alert
        ? { checkedAt: new Date().toISOString(), status: "undercut", alert }
        : { checkedAt: new Date().toISOString(), status: "ok" };
    } catch (err) {
      errors.push({ product: product.name, reason: err.message });
    }
  });

  if (!fullScan) {
    await store.setJSON("cw-cursor", { index: newCursorIndex });
  }
  await store.setJSON("cw-state", cwState);

  // Build the combined view from persisted state — includes today's fresh
  // results plus still-valid results from earlier runs for everyone else.
  const undercutAlerts = [];
  const unmatched = [];
  let neverChecked = 0;
  for (const p of products) {
    const s = cwState[normalizeName(p.name)];
    if (!s) {
      neverChecked++;
      continue;
    }
    if (s.status === "undercut" && s.alert) undercutAlerts.push(s.alert);
    else if (s.status === "unmatched") unmatched.push({ name: p.name, reason: s.reason, sellPriceIncGst: p.sellPriceIncGst });
  }

  const summary = {
    ranAt: new Date().toISOString(),
    checked: products.length,
    ignoredCount,
    cwCheckedCount,
    cwQueueRemaining,
    neverChecked,
    scanMode: fullScan ? "full" : "rotating",
    lossAlerts,
    undercutAlerts,
    unmatched,
    errors,
  };

  await store.setJSON("last-run", summary);

  // Alerts are in-app only (status page reads "last-run" above) — no email is sent.
  const emailResult = { sent: false, reason: "Email alerts disabled — in-app only" };

  return { ok: true, summary, emailResult };
}
