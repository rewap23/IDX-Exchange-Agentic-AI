import { parsePropertyQuery } from "./parser.ts";
import type { PropertyFilters } from "./parser.ts";
import { searchActiveListings, getSoldComps } from "./listings.ts";
import { getMarketReport } from "./market.ts";
import { indexActiveListings, searchSimilarListings } from "./semantic.ts";
import { recommendSimilarListings } from "./recommendations.ts";
import { handlePropertySearchMessage } from "./conversation.ts";
import { listingCard, recommendationCard, soldCard, usd } from "./cards.ts";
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
    const location = [
      filters.city,
      filters.zip ? `ZIP ${filters.zip}` : null,
    ].filter(Boolean).join(" ") || "California";
    const subject = [location, filters.propertyType].filter(Boolean).join(" · ");
    const metric = (value: number | null, format: (n: number) => string) =>
      value == null ? "n/a" : format(value);
    console.log(`Market snapshot: ${subject} · trailing 12 months through ${report.asOf}`);
    console.log(`Closed sales: ${report.summary.soldCount}`);
    console.log(`Average close price: ${metric(report.summary.averageClosePrice, usd)}`);
    console.log(`Median close price: ${metric(report.summary.medianClosePrice, usd)}`);
    console.log(`Average price/sq ft: ${metric(report.summary.averagePricePerSqft, usd)}`);
    console.log(`Average days on market: ${metric(report.summary.averageDaysOnMarket, n => `${n} days`)}`);
    console.log(`List-to-close: ${metric(report.summary.listToClosePct, n => `${n}%`)}`);
    console.log(`Active listings: ${report.activeListingCount} (${location === "California" ? "statewide, all types" : "location-wide"})`);
    console.log("Monthly trend (most recent 24 months available):");
    if (!report.monthlyTrend.length) {
      console.log("No monthly sales found in this period.");
    } else {
      for (const month of report.monthlyTrend) {
        console.log([
          month.month,
          `${month.sales} sales`,
          `${metric(month.averagePrice, usd)} avg`,
          `${metric(month.averagePricePerSqft, usd)}/sq ft`,
          `${metric(month.averageDaysOnMarket, n => `${n} days`)} DOM`,
          `${metric(month.listToClosePct, n => `${n}%`)} list-to-close`,
        ].join(" · "));
      }
      console.log(`Latest month-over-month average price: ${metric(report.monthOverMonthChangePct, n => `${n.toFixed(1)}%`)}`);
      console.log(`Latest year-over-year average price: ${metric(report.yearOverYearChangePct, n => `${n.toFixed(1)}%`)}`);
    }
  } else if (cmd === "semantic-index") {
    const result = await indexActiveListings();
    console.log(`Semantic index updated: ${result.indexed} listings embedded, ${result.unchanged} unchanged.`);
  } else if (cmd === "semantic-search") {
    const description = await readStdin();
    const results = await searchSimilarListings(description);
    if (!results.length) {
      console.log("No active listings have been indexed. Run semantic-index and try again.");
      return;
    }
    console.log(`Top ${results.length} active listings by semantic similarity:\n`);
    console.log(results.map(row =>
      `${listingCard(row)}\nSimilarity: ${(row.similarity * 100).toFixed(1)}%`,
    ).join("\n\n"));
  } else if (cmd === "recommend") {
    const listingId = flag("listing") ?? await readStdin();
    const results = await recommendSimilarListings(listingId, 5, flag("as-of"));
    if (!results.length) {
      console.log("No similar active listings are available in the semantic index.");
      return;
    }
    console.log(`Top ${results.length} active listings similar to ${listingId.trim()}:`);
    console.log(results.map(recommendationCard).join("\n\n"));
  } else {
    console.error("usage: node cli.ts parse | chat --user SESSION_ID | search [--page N] [--limit N] [--json] | comps [--months N] [--as-of YYYY-MM-DD] | market [--zip ZIP] [--type PROPERTY_SUBTYPE] [--as-of YYYY-MM-DD] | semantic-index | semantic-search | recommend --listing MLS_ID [--as-of YYYY-MM-DD]  (input on stdin)");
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
