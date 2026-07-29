// Runs the exact same Chemist Warehouse check as the Netlify scheduled
// function did — this file exists only because it's running somewhere
// different (GitHub's servers instead of Netlify's), which have a
// different outbound IP range and may not be blocked the way Netlify's is.
//
// It writes results into the SAME Netlify Blobs data store ("anpha-data")
// your site already reads from, using Netlify's "manual configuration"
// mode for Blobs (for use from outside Netlify's own servers) — so your
// dashboard, "Run check now" button, etc. all keep working exactly as
// before. Nothing about the site itself changes; only *where* the hourly
// check actually runs.
import { getStore } from "@netlify/blobs";
import { runCheck } from "../netlify/functions/lib/checker.mjs";

const siteID = process.env.NETLIFY_SITE_ID;
const token = process.env.NETLIFY_API_TOKEN;

if (!siteID || !token) {
  throw new Error(
    "NETLIFY_SITE_ID and NETLIFY_API_TOKEN must be set as GitHub Actions " +
    "secrets — see README.md for where to find/create them."
  );
}

const store = getStore({ name: "anpha-data", siteID, token });

const result = await runCheck(store, { fullScan: false });
console.log("[anpha][github-actions] check result:", JSON.stringify(result, null, 2));
