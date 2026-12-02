
import type { ListingRow, SoldRow } from "./listings.ts";
import type { RecommendedListing } from "./recommendations.ts";
import type { MarketReport, MonthlyMarketRow } from "./market.ts";

const num = (v: unknown) => (v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));
const fmt = (n: number) => n.toLocaleString("en-US");
export const usd = (v: unknown) => { const n = num(v); return n == null ? "n/a" : "$" + fmt(Math.round(n)); };

export function listingCard(r: ListingRow): string {
  const addr = [r.L_Address, r.L_City, r.L_Zip].filter(Boolean).join(", ");
  const beds = num(r.beds), baths = num(r.baths), sqft = num(r.sqft);
  const stats = [
    usd(r.price),
    beds != null ? `${beds} bd` : null,
    baths != null ? `${baths} ba` : null,
    sqft ? `${fmt(sqft)} sqft` : null,
    num(r.PhotoCount) != null ? `${num(r.PhotoCount)} photos` : null,
  ].filter(Boolean).join(" · ");
  const meta = [
    r.type,
    num(r.YearBuilt) ? `built ${num(r.YearBuilt)}` : null,
    num(r.DaysOnMarket) != null ? `${num(r.DaysOnMarket)} days on market` : null,
  ].filter(Boolean).join(" · ");
  const features = [
    num(r.AssociationFee) ? `HOA ${usd(r.AssociationFee)}/mo` : null,
    r.PoolPrivateYN === "True" ? "Pool" : null,
    r.ViewYN === "True" ? "View" : null,
    r.FireplaceYN === "True" ? "Fireplace" : null,
  ].filter(Boolean).join(" · ");
  const agent = [
    [r.LA1_UserFirstName, r.LA1_UserLastName].filter(Boolean).join(" "),
    r.LO1_OrganizationName,
  ].filter(Boolean).join(", ");

  return [
    `*${addr || "Address n/a"}*`, stats, meta, features,
    agent ? `Listed by ${agent}` : null,
    r.L_DisplayId ? `MLS# ${r.L_DisplayId}` : null,
  ].filter(Boolean).join("\n");
}

export function soldCard(r: SoldRow): string {
  const close = num(r.ClosePrice), orig = num(r.OriginalListPrice), area = num(r.LivingArea);
  const beds = num(r.BedroomsTotal), baths = num(r.BathroomsTotalInteger), dom = num(r.DaysOnMarket);
  const stats = [
    usd(close),
    beds != null ? `${beds} bd` : null,
    baths != null ? `${baths} ba` : null,
    area ? `${fmt(area)} sqft` : null,
  ].filter(Boolean).join(" · ");
  const deal = [
    r.CloseDate ? `closed ${r.CloseDate}` : null,
    close && orig ? `${((close / orig) * 100).toFixed(1)}% of original list` : null,
    close && area ? `${usd(close / area)}/sqft` : null,
    dom != null ? `${dom} days on market` : null,
  ].filter(Boolean).join(" · ");

  return [`*${r.UnparsedAddress ?? "Address n/a"}*`, stats, deal, r.PropertySubType].filter(Boolean).join("\n");
}

export function recommendationCard(r: RecommendedListing): string {
  const assessment = r.priceAssessment;
  const pricing = assessment.compPrice == null
    ? `Price check: insufficient recent sold comps (${assessment.compCount} found)`
    : `Price check: ${usd(assessment.listPrice)} list · ${usd(assessment.compPrice)} comp estimate`
      + ` (${assessment.deltaPct == null
        ? "list price unavailable"
        : `${assessment.deltaPct > 0 ? "+" : ""}${assessment.deltaPct.toFixed(1)}% vs. comps`}; `
      + `${assessment.compCount} sales in the last 6 months)`;

  return [
    listingCard(r),
    `Hybrid match: ${r.score.toFixed(2)}/100 · semantic ${(r.semanticSimilarity * 100).toFixed(1)}%`,
    pricing,
  ].join("\n");
}

export interface MarketFormatOptions {
  /** Show only the most recent N months of the trend (WhatsApp-friendly). */
  trendMonths?: number;
}

/** Plain-language direction of prices, based on YoY (preferred) or 3-month vs prior-3-month averages. */
export function priceDirection(report: MarketReport): string {
  const trend = report.monthlyTrend.filter(month => month.averagePrice != null);
  let change = report.yearOverYearChangePct;
  let basis = "year over year";
  if (change == null && trend.length >= 6) {
    const avg = (rows: MonthlyMarketRow[]) =>
      rows.reduce((sum, row) => sum + row.averagePrice!, 0) / rows.length;
    const recent = avg(trend.slice(-3));
    const prior = avg(trend.slice(-6, -3));
    change = prior ? ((recent - prior) / prior) * 100 : null;
    basis = "last 3 months vs. the prior 3";
  }
  if (change == null) return "Price direction: not enough monthly sales to tell.";
  const verb = change > 2 ? "rising" : change < -2 ? "falling" : "roughly flat";
  return `Price direction: ${verb} (${change > 0 ? "+" : ""}${change.toFixed(1)}% average close price, ${basis}).`;
}

export function formatMarketReport(report: MarketReport, options: MarketFormatOptions = {}): string {
  const { filters, summary } = report;
  const location = [filters.city, filters.zip ? `ZIP ${filters.zip}` : null]
    .filter(Boolean).join(" ") || "California";
  const subject = [location, filters.propertyType].filter(Boolean).join(" · ");
  const metric = (value: number | null, format: (n: number) => string) =>
    value == null ? "n/a" : format(value);
  const lines = [
    `Market snapshot: ${subject} · trailing 12 months through ${report.asOf}`,
    `Closed sales: ${summary.soldCount}`,
    `Average close price: ${metric(summary.averageClosePrice, usd)}`,
    `Median close price: ${metric(summary.medianClosePrice, usd)}`,
    `Average price/sq ft: ${metric(summary.averagePricePerSqft, usd)}`,
    `Average days on market: ${metric(summary.averageDaysOnMarket, n => `${n} days`)}`,
    `List-to-close: ${metric(summary.listToClosePct, n => `${n}%`)}`,
    `Active listings: ${report.activeListingCount} (${location === "California" ? "statewide, all types" : "location-wide"})`,
  ];
  const months = options.trendMonths
    ? report.monthlyTrend.slice(-options.trendMonths) : report.monthlyTrend;
  lines.push(options.trendMonths
    ? `Monthly trend (last ${months.length} months):`
    : "Monthly trend (most recent 24 months available):");
  if (!months.length) {
    lines.push("No monthly sales found in this period.");
  } else {
    for (const month of months) {
      lines.push([
        month.month,
        `${month.sales} sales`,
        `${metric(month.averagePrice, usd)} avg`,
        `${metric(month.averagePricePerSqft, usd)}/sq ft`,
        `${metric(month.averageDaysOnMarket, n => `${n} days`)} DOM`,
        `${metric(month.listToClosePct, n => `${n}%`)} list-to-close`,
      ].join(" · "));
    }
    lines.push(`Latest month-over-month average price: ${metric(report.monthOverMonthChangePct, n => `${n.toFixed(1)}%`)}`);
    lines.push(`Latest year-over-year average price: ${metric(report.yearOverYearChangePct, n => `${n.toFixed(1)}%`)}`);
  }
  lines.push(priceDirection(report));
  return lines.join("\n");
}
