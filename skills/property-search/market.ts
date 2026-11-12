import { query } from "./db.ts";

export interface MarketFilters {
  city?: string;
  zip?: string;
  propertyType?: string;
}

interface NumericRow {
  sold_count: number | string;
  avg_close_price: number | string | null;
  avg_price_per_sqft: number | string | null;
  avg_dom: number | string | null;
  list_to_close_pct: number | string | null;
}

export interface MarketSummary {
  soldCount: number;
  averageClosePrice: number | null;
  medianClosePrice: number | null;
  averagePricePerSqft: number | null;
  averageDaysOnMarket: number | null;
  listToClosePct: number | null;
}

export interface MonthlyMarketRow {
  month: string;
  sales: number;
  averagePrice: number | null;
  averagePricePerSqft: number | null;
  averageDaysOnMarket: number | null;
  listToClosePct: number | null;
}

export interface MarketReport {
  filters: MarketFilters;
  asOf: string;
  summary: MarketSummary;
  activeListingCount: number;
  monthlyTrend: MonthlyMarketRow[];
  monthOverMonthChangePct: number | null;
  yearOverYearChangePct: number | null;
}

export function validateMarketFilters(filters: MarketFilters): void {
  if (!filters.city?.trim() && !filters.zip?.trim() && !filters.propertyType?.trim()) {
    throw new Error("Specify a California city, ZIP code, or property type.");
  }
  if (filters.zip && !/^\d{5}$/.test(filters.zip)) {
    throw new Error("ZIP code must contain five digits.");
  }
  if (filters.propertyType !== undefined && !filters.propertyType.trim()) {
    throw new Error("Property type cannot be blank.");
  }
}

function buildSoldWhere(filters: MarketFilters): { where: string; params: string[] } {
  const clauses = ["PropertyType = 'Residential'", "StateOrProvince = 'CA'"];
  const params: string[] = [];
  if (filters.city?.trim()) {
    clauses.push("City = ?");
    params.push(filters.city.trim());
  }
  if (filters.zip?.trim()) {
    clauses.push("PostalCode = ?");
    params.push(filters.zip.trim());
  }
  if (filters.propertyType?.trim()) {
    clauses.push("PropertySubType = ?");
    params.push(filters.propertyType.trim());
  }
  return { where: clauses.join(" AND "), params };
}

function percentageChange(current: number | null, previous: number | null): number | null {
  if (current == null || previous == null || previous === 0) return null;
  return ((current - previous) / previous) * 100;
}

function monthOffset(month: string, offset: number): string {
  const [year, value] = month.split("-").map(Number);
  const date = new Date(Date.UTC(year, value - 1 + offset, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function localDateString(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export async function getMarketReport(
  filters: MarketFilters,
  asOf = localDateString(new Date()),
): Promise<MarketReport> {
  validateMarketFilters(filters);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error("asOf must be YYYY-MM-DD");

  const { where, params } = buildSoldWhere(filters);
  const dateFilter = ` AND CloseDate >= DATE_FORMAT(DATE_SUB(?, INTERVAL 12 MONTH), '%Y-%m-%d')
                       AND CloseDate <= ?`;
  const dateParams = [asOf, asOf];
  const [summaryRow] = await query<NumericRow>(
    `SELECT COUNT(*) AS sold_count,
            ROUND(AVG(ClosePrice), 0) AS avg_close_price,
            ROUND(AVG(ClosePrice / NULLIF(LivingArea, 0)), 0) AS avg_price_per_sqft,
            ROUND(AVG(DaysOnMarket), 1) AS avg_dom,
            ROUND(AVG(ClosePrice / NULLIF(ListPrice, 0)) * 100, 1) AS list_to_close_pct
     FROM california_sold WHERE ${where}${dateFilter}
       AND LivingArea > 0`,
    [...params, ...dateParams],
  );
  const [medianRow] = await query<{ median_close_price: number | string | null }>(
    `SELECT AVG(ranked.ClosePrice) AS median_close_price
     FROM (
       SELECT ClosePrice,
              ROW_NUMBER() OVER (ORDER BY ClosePrice) AS row_num,
              COUNT(*) OVER () AS row_count
       FROM california_sold
       WHERE ${where}${dateFilter} AND ClosePrice IS NOT NULL AND LivingArea > 0
     ) AS ranked
     WHERE ranked.row_num IN (FLOOR((ranked.row_count + 1) / 2),
                              FLOOR((ranked.row_count + 2) / 2))`,
    [...params, ...dateParams],
  );

  const [cityParam, zipParam] = [filters.city?.trim() ?? "", filters.zip?.trim() ?? ""];
  const inventoryClauses = ["L_Status = 'Active'"];
  const inventoryParams: string[] = [];
  if (cityParam) {
    inventoryClauses.push("L_City = ?");
    inventoryParams.push(cityParam);
  }
  if (zipParam) {
    inventoryClauses.push("L_Zip = ?");
    inventoryParams.push(zipParam);
  }
  const [inventoryRow] = await query<{ active_count: number | string }>(
    `SELECT COUNT(*) AS active_count
     FROM rets_property WHERE ${inventoryClauses.join(" AND ")}`,
    inventoryParams,
  );

  interface TrendRow {
    month: string;
    sales: number | string;
    average_price: number | string | null;
    average_price_per_sqft: number | string | null;
    average_dom: number | string | null;
    list_to_close_pct: number | string | null;
  }
  const trendRows = await query<TrendRow>(
    `SELECT DATE_FORMAT(CloseDate, '%Y-%m') AS month,
            COUNT(*) AS sales,
            ROUND(AVG(ClosePrice), 0) AS average_price,
            ROUND(AVG(ClosePrice / NULLIF(LivingArea, 0)), 0) AS average_price_per_sqft,
            ROUND(AVG(DaysOnMarket), 1) AS average_dom,
            ROUND(AVG(ClosePrice / NULLIF(ListPrice, 0)) * 100, 1) AS list_to_close_pct
     FROM california_sold
     WHERE ${where}
       AND CloseDate >= DATE_FORMAT(DATE_SUB(?, INTERVAL 24 MONTH), '%Y-%m-%d')
       AND CloseDate <= ? AND LivingArea > 0
     GROUP BY DATE_FORMAT(CloseDate, '%Y-%m')
     ORDER BY month`,
    [...params, asOf, asOf],
  );
  const monthlyTrend: MonthlyMarketRow[] = trendRows.map(row => ({
    month: row.month,
    sales: Number(row.sales),
    averagePrice: row.average_price == null ? null : Number(row.average_price),
    averagePricePerSqft: row.average_price_per_sqft == null
      ? null
      : Number(row.average_price_per_sqft),
    averageDaysOnMarket: row.average_dom == null ? null : Number(row.average_dom),
    listToClosePct: row.list_to_close_pct == null ? null : Number(row.list_to_close_pct),
  }));
  const latest = monthlyTrend.at(-1);
  const byMonth = new Map(monthlyTrend.map(row => [row.month, row]));
  const previousMonth = latest ? byMonth.get(monthOffset(latest.month, -1)) : undefined;
  const previousYear = latest ? byMonth.get(monthOffset(latest.month, -12)) : undefined;

  return {
    filters,
    asOf,
    summary: {
      soldCount: Number(summaryRow?.sold_count ?? 0),
      averageClosePrice: summaryRow?.avg_close_price == null
        ? null
        : Number(summaryRow.avg_close_price),
      medianClosePrice: medianRow?.median_close_price == null
        ? null
        : Number(medianRow.median_close_price),
      averagePricePerSqft: summaryRow?.avg_price_per_sqft == null
        ? null
        : Number(summaryRow.avg_price_per_sqft),
      averageDaysOnMarket: summaryRow?.avg_dom == null ? null : Number(summaryRow.avg_dom),
      listToClosePct: summaryRow?.list_to_close_pct == null
        ? null
        : Number(summaryRow.list_to_close_pct),
    },
    activeListingCount: Number(inventoryRow?.active_count ?? 0),
    monthlyTrend,
    monthOverMonthChangePct: percentageChange(
      latest?.averagePrice ?? null,
      previousMonth?.averagePrice ?? null,
    ),
    yearOverYearChangePct: percentageChange(
      latest?.averagePrice ?? null,
      previousYear?.averagePrice ?? null,
    ),
  };
}
