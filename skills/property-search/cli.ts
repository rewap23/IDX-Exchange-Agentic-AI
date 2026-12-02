import "../../lib/env.ts"; // must stay first: loads .env before other modules read it
import { parsePropertyQuery } from "./parser.ts";
import type { PropertyFilters } from "./parser.ts";
import { searchActiveListings, getSoldComps } from "./listings.ts";
import { getMarketReport } from "./market.ts";
import { indexActiveListings, searchSimilarListings } from "./semantic.ts";
import { recommendSimilarListings } from "./recommendations.ts";
import { handlePropertySearchMessage } from "./conversation.ts";
import { formatMarketReport, listingCard, recommendationCard, soldCard, usd } from "./cards.ts";
import { loadSession, saveSession, updateSession } from "./sessions.ts";
import { closePool } from "./db.ts";

const [cmd, ...args] = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

function describe(f: PropertyFilters): string {
  return [
    f.city, f.type,
    f.maxPrice != null ? `up to ${usd(f.maxPrice)}` : null,
    f.beds != null ? `${f.beds}+ bd` : null,
    f.baths != null ? `${f.baths}+ ba` : null,
    f.sqft != null ? `${f.sqft}+ sqft` : null,
    f.pool === "True" ? "pool" : f.pool === "False" ? "no pool" : null,
    f.hasView ? "view" : null,
    f.maxHoa != null ? (f.maxHoa === 0 ? "no HOA" : `HOA up to ${usd(f.maxHoa)}`) : null,
  ].filter(Boolean).join(" · ");
}

async function main() {
  if (cmd === "parse") {
    console.log(JSON.stringify(parsePropertyQuery(await readStdin())));
  } else if (cmd === "chat") {
    const userId = flag("user") ?? process.env.OPENCLAW_SESSION_ID;
    if (!userId) throw new Error("Pass a stable OpenClaw session ID with --user.");
    const response = await handlePropertySearchMessage(userId, await readStdin());
    console.log(response.message);
  } else if (cmd === "search") {
    const filters = parsePropertyQuery(await readStdin());
    const summary = describe(filters);
    if (!summary) {
      console.log("No search filters found. Ask the user for a city, price, bedrooms, or property type.");
      return;
    }
    const res = await searchActiveListings(filters, Number(flag("page") ?? 1), Number(flag("limit") ?? 5));
    if (args.includes("--json")) { console.log(JSON.stringify({ filters, ...res })); return; }
    if (res.total === 0) { console.log(`No active listings match: ${summary}.`); return; }
    if (res.rows.length === 0) { console.log(`No more results (${res.total} total).`); return; }

    const first = (res.page - 1) * res.limit + 1;
    const last = first + res.rows.length - 1;
    console.log(`Filters: ${summary}\nShowing ${first}-${last} of ${res.total}\n`);
    console.log(res.rows.map(listingCard).join("\n\n"));
    if (last < res.total) console.log(`\nMore available: use page ${res.page + 1}.`);
  } else if (cmd === "comps") {
    const city = (await readStdin()).replace(/\s+/g, " ").trim();
    if (!city) { console.log("Need a city name."); return; }
    const months = Number(flag("months") ?? 12);
    const rows = await getSoldComps(city, months, flag("as-of"));
    if (rows.length === 0) { console.log(`No sold comps found for ${city} in that window.`); return; }
    console.log(`Sold comps in ${city} (last ${months} months, max 50): ${rows.length} shown\n`);
    console.log(rows.map(soldCard).join("\n\n"));
  } else if (cmd === "market") {
    const city = (await readStdin()).replace(/\s+/g, " ").trim();
    const filters = {
      city: city || undefined,
      zip: flag("zip"),
      propertyType: flag("type"),
    };
    const report = await getMarketReport(filters, flag("as-of"));
    console.log(formatMarketReport(report));
  } else if (cmd === "semantic-index") {
    const cities = flag("cities")?.split(",").map(city => city.trim()).filter(Boolean);
    const limit = flag("limit") != null ? Number(flag("limit")) : undefined;
    const result = await indexActiveListings({ cities, limit, dryRun: args.includes("--dry-run") });
    const cost = `~${result.estimatedTokens.toLocaleString("en-US")} tokens, est. $${result.estimatedCostUsd.toFixed(4)}`;
    console.log(result.dryRun
      ? `Dry run: ${result.indexed} listings would be embedded (${cost}); ${result.unchanged} already current.`
      : `Semantic index updated: ${result.indexed} listings embedded (${cost}), ${result.unchanged} unchanged.`);
  } else if (cmd === "semantic-search") {
    const description = await readStdin();
    const results = await searchSimilarListings(description);
    if (!results.length) {
      console.log("No active listings have been indexed. Run semantic-index and try again.");
      return;
    }
    const userId = flag("user");
    if (userId) {
      // Remember results so a follow-up like "show me similar to #2" can recommend from them.
      await loadSession(userId);
      updateSession(userId, { lastResults: results });
      await saveSession(userId);
    }
    console.log(`Top ${results.length} active listings by semantic similarity:\n`);
    console.log(results.map(row =>
      `${listingCard(row)}\nSimilarity: ${(row.similarity * 100).toFixed(1)}%`,
    ).join("\n\n"));
  } else if (cmd === "recommend") {
    let listingId = flag("listing");
    const userId = flag("user");
    if (!listingId && userId) {
      const pick = Math.max(1, Number(flag("pick") ?? 1));
      const last = (await loadSession(userId)).lastResults ?? [];
      listingId = last[pick - 1]?.L_ListingID ?? undefined;
      if (!listingId) {
        console.log(last.length
          ? `There are only ${last.length} results in this conversation; pick 1-${last.length}.`
          : "There are no earlier results in this conversation. Search first, or give an MLS listing ID.");
        return;
      }
    }
    listingId ??= await readStdin();
    const results = await recommendSimilarListings(listingId, 5, flag("as-of"));
    if (!results.length) {
      console.log("No similar active listings are available in the semantic index.");
      return;
    }
    console.log(`Top ${results.length} active listings similar to ${listingId.trim()}:`);
    console.log(results.map(recommendationCard).join("\n\n"));
  } else {
    console.error("usage: node cli.ts parse | chat --user SESSION_ID | search [--page N] [--limit N] [--json] | comps [--months N] [--as-of YYYY-MM-DD] | market [--zip ZIP] [--type PROPERTY_SUBTYPE] [--as-of YYYY-MM-DD] | semantic-index [--cities 'A,B'] [--limit N] [--dry-run] | semantic-search [--user SESSION_ID] | recommend (--listing MLS_ID | --user SESSION_ID [--pick N]) [--as-of YYYY-MM-DD]  (input on stdin)");
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    const err = e as { code?: string; message?: string };
    console.error(`IDX operation failed: ${err.code ?? err.message ?? "unknown error"}.`);
    if (process.env.IDX_DEBUG) console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => closePool());
