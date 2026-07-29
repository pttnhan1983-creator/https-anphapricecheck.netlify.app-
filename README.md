# Anpha

Uploads your weekly price list, checks it daily, and shows alerts **in the app** when:

- 🔴 **Loss alert** — your sell price (inc. GST) is below your cost price
- 🟡 **Undercut alert** — your sell price is below Chemist Warehouse's **private (non-PBS) price**, and only for
  items where CW sells that private price at **$25.01 or more**. Cheaper private items, and anything only found at
  a PBS-subsidised price, are out of scope by design — not tracked here.

### Matching rule

For every product, the search sent to Chemist Warehouse is just the drug/brand name (plus a form word like "Fastab" or "Kwikpen" when the product has one) — dose and pack-size numbers, and manufacturer/brand names (APO, Sandoz, Viatris, Wagner, Teva, Arrow, Chemmart, etc.), are stripped out first. For example "Mounjaro Kwikpen 2.5mg 4 Dose" searches CW for just "Mounjaro"; "Zoton Fastab 15mg" searches for "Zoton Fastab". Whichever CW result mentions the same strength you're looking for is the match — e.g. search "Mounjaro", then narrow down to the "2.5mg" result. If your line item doesn't specify a dose at all, CW's own top search result is used directly. The filler word list lives in `FILLER_WORDS` in `netlify/functions/lib/checker.mjs` — add more manufacturer names there if you spot one still causing a mismatch.

## How it's built (all inside Netlify — no Firebase needed)

- **Netlify Scheduled Functions** — runs the daily check on a cron, no external scheduler.
- **Netlify Blobs** — stores your uploaded price list, one-off link overrides, and the last run's results. Free,
  built into Netlify, no separate database.
- **Chemist Warehouse price lookup, name search — free, no Apify.** CW doesn't have a public price API, and its own
  `/search` page renders results client-side (a plain server fetch of it comes back empty), so it can't be scraped
  directly. Instead the app searches `site:chemistwarehouse.com.au/buy <product name>` on DuckDuckGo's plain-HTML
  results page (no JS, no API key, no cost) to find candidate CW product-page URLs, then fetches each candidate
  directly (same technique as the one-off-link path below) to read its real name/price and narrow down to the dose
  being looked for. Matching is by **name**, as you chose — it's convenient but can occasionally mismatch on generic
  product names.
- **Spread evenly across the day, not one big daily spike.** The scheduled check runs hourly, and each run only
  checks about 1/24th of the list — sized automatically so the whole list still cycles through exactly once every
  24 hours. This keeps outbound requests to DuckDuckGo/Chemist Warehouse steady through the day instead of hitting
  it all at once (kinder to both, and less likely to get rate-limited), and keeps each run comfortably inside the
  function's time limit even with ~2,000 products. Results persist between runs, so the status page always shows
  the latest known result for every product, not just whatever this hour's slice covered. Hitting "Run check now"
  still checks the *entire* list immediately in one go, for when you want a full check on demand. Tune the pace via
  `CW_RUNS_PER_DAY` (default `24`, matching the hourly cron) — raise it (with a more frequent cron schedule) to
  cycle faster, lower it to spread it out more.
- **Background functions for the checks.** `daily-check` and `run-now` are Netlify background functions, giving
  them up to 15 minutes to run instead of the ~10 second limit on normal functions. The "Run check now" button
  in the UI starts the check and polls for it to finish rather than waiting on one long request.
- **Automatic fallback for gated prices.** Chemist Warehouse hides the price on search-results listings for some
  products (commonly prescription injectables like Mounjaro) until you're logged in — even though the product's
  own page shows it fine. When name search finds a confident match but no price, the app automatically fetches
  that product's page directly to read the real price, the same way a manual one-off link works. You only need to
  add a manual link for the rare product this still can't resolve.
- **One-off links for anything that won't match by name.** Whenever a product in a run's batch can't be matched, it
  shows up in the app with a box to paste the exact `chemistwarehouse.com.au/buy/...` page. Once saved, that product
  is checked by fetching that exact page directly (no more name search, no more batch waiting) on every future run.

## Deploy steps

1. **Push this folder to a GitHub repo.**
2. **Netlify → Add new site → Import from Git**, pick the repo. Build settings are already set via `netlify.toml`
   (publish = `public`, functions = `netlify/functions`) — no build command needed.
3. **Site settings → Environment variables** (all optional — sensible defaults if you skip this entirely):
   - `CW_CONCURRENCY` — optional, defaults to `8`. How many Chemist Warehouse lookups run in parallel per check.
     Raise it to finish faster; lower it if DuckDuckGo starts rate-limiting/blocking requests (see below).
   - `CW_SEARCH_MAX_ITEMS` — optional, defaults to `5`. How many candidate CW product pages to consider per
     search before giving up on a dose match.
4. **Deploy.** Netlify Blobs works automatically, nothing to configure. No API keys or paid services needed —
   the Chemist Warehouse lookup is entirely free (DuckDuckGo search + direct page fetches).
5. Before deploying, it's worth running `node test/test-search.mjs "some product name"` locally once to confirm
   DuckDuckGo's HTML search still works the way this code expects (its markup could change over time, or it may
   occasionally rate-limit — if so, lower `CW_CONCURRENCY` and try again).
6. Open the deployed site → upload this week's Excel → click **"Run check now"** once to confirm it all works
   end-to-end before relying on the hourly schedule.

### A note on DuckDuckGo's search

There's no official free API for "search this specific site by name," so this scrapes DuckDuckGo's plain-HTML
results page the same way a browser without JavaScript would see it. It's a common, low-volume technique (this app
does at most a few thousand searches a day, spread out hourly) but isn't an official supported API, so it could
break if DuckDuckGo changes its result page markup, or start getting rate-limited under heavy use. If searches start
failing, the error will show up per-product in the "unmatched" list with a reason, same as any other lookup failure
— nothing fails silently. If DuckDuckGo ever becomes unreliable for this, the same pattern (site-restricted search →
direct page fetch) could be pointed at a different search engine's HTML results instead.

## Schedule — runs on GitHub Actions, not Netlify

The hourly check runs via **GitHub Actions** (`.github/workflows/check.yml`), not Netlify's own cron. This is
because Chemist Warehouse and DuckDuckGo started blocking requests from Netlify's servers outright (a datacenter-IP
block, not just rate-limiting) — GitHub's servers are a different IP range and aren't affected by that block.
Netlify still hosts the dashboard and handles uploads/manual actions exactly as before; only the automatic hourly
check itself moved.

**One-time setup**, so GitHub Actions can read/write the same data your Netlify site already uses:

1. **Get your Netlify Site ID:** on your site in Netlify → **Site configuration → General → Site details** → copy
   the "Site ID" value.
2. **Create a Netlify access token:** click your user icon (top right) → **User settings → OAuth Applications →
   Personal access tokens → New access token**. Give it any name (e.g. "anpha-github-actions") and copy the token
   — you won't be able to see it again after this.
3. **Add both as GitHub repo secrets:** on your GitHub repo → **Settings → Secrets and variables → Actions → New
   repository secret**, add:
   - `NETLIFY_SITE_ID` — the Site ID from step 1
   - `NETLIFY_API_TOKEN` — the access token from step 2
4. That's it — the workflow runs automatically on the hour from then on. You can also trigger it manually any time
   from the repo's **Actions** tab → "Chemist Warehouse price check" → **Run workflow**, to test it without waiting
   for the next hour.

Check the run's log under the **Actions** tab afterwards — it prints the same result summary
(checked/undercut/unmatched counts) that used to show up in Netlify's function logs.

Edit `cron: "0 * * * *"` in `.github/workflows/check.yml` (and `CW_RUNS_PER_DAY` in `checker.mjs`) together if you
want a different cadence — e.g. every 30 minutes with `CW_RUNS_PER_DAY=48`. Note GitHub's own scheduled-workflow
minimum interval is 5 minutes, and it can run a few minutes late during GitHub's busy periods — normal, nothing to
worry about.

The Netlify function this replaced (`netlify/functions/daily-check-background.mjs`) is still there and still works
(e.g. useful if you ever want to test something Netlify-side again), it just no longer runs on its own schedule.

## Excel format

Any column order/names are fine as long as headers roughly contain:
- a product name (e.g. `Product`, `Name`, `Description`)
- a cost price (e.g. `Cost`, `Cost Price`)
- a sell price that **already includes GST** (e.g. `Sell Price`, `Sell Price Inc GST`)

## Files

```
netlify.toml                                    Netlify build config
package.json                                     dependency: @netlify/blobs
public/index.html                                upload UI + status view (client-side Excel parsing via SheetJS)
netlify/functions/upload-list.mjs                stores your uploaded list
netlify/functions/daily-check-background.mjs     hourly rotating check, cycles full list every 24h (background function)
netlify/functions/run-now-background.mjs         manual "run check now" trigger (used by the UI button)
netlify/functions/get-status.mjs                 returns last run's results for the UI
netlify/functions/lib/checker.mjs                shared comparison + CW lookup + email logic
test/test-search.mjs                             standalone test of the free DuckDuckGo-based CW search
test/test-cw-fetch.mjs                           standalone test of fetching a known CW product page directly
.github/workflows/check.yml                      GitHub Actions workflow — runs the hourly check (see Schedule above)
scripts/github-check.mjs                         script that workflow runs; same runCheck() logic, run from GitHub
```
