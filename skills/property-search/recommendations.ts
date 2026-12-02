import { query } from "./db.ts";
import {
  EMBEDDING_MODEL,
  EMBEDDING_TABLE,
  cosineSimilarity,
  ensureListingIndexed,
} from "./semantic.ts";
import { clampInt } from "./listings.ts";
import type { ListingRow } from "./listings.ts";

type Numeric = number | string | null;

export interface SimilarityFeatures {
  price: Numeric;
  beds: Numeric;
  L_City: string | null;
  sqft: Numeric;
}

interface IndexedListing extends ListingRow, SimilarityFeatures {
  id: number;
  embedding: string;
}

interface CompAggregate {
  recommendation_id: number;
  avg_ppsf: Numeric;
  comp_count: Numeric;
}

export interface PriceAssessment {
  compPrice: number | null;
  listPrice: number | null;
  compCount: number;
  deltaPct: number | null;
}

export interface RecommendedListing extends ListingRow {
  score: number;
  semanticSimilarity: number;
  priceAssessment: PriceAssessment;
}

function numeric(value: Numeric): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseEmbedding(value: string, listingId: number): number[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`Invalid stored embedding for listing ${listingId}.`);
  }
  if (!Array.isArray(parsed) || !parsed.length
      || !parsed.every((item): item is number =>
        typeof item === "number" && Number.isFinite(item))) {
    throw new Error(`Invalid stored embedding for listing ${listingId}.`);
  }
  return parsed;
}

function listingScore(target: SimilarityFeatures, candidate: SimilarityFeatures): number {
  let score = 0;
  const targetPrice = numeric(target.price);
  const candidatePrice = numeric(candidate.price);
  if (targetPrice != null && candidatePrice != null) {
    const priceDiff = Math.abs(targetPrice - candidatePrice);
    if (priceDiff < 50_000) score += 20;
    else if (priceDiff < 150_000) score += 12;
    else if (priceDiff < 300_000) score += 5;
  }

  const targetBeds = numeric(target.beds);
  const candidateBeds = numeric(candidate.beds);
  if (targetBeds != null && targetBeds === candidateBeds) score += 15;
  if (target.L_City?.trim().toLocaleLowerCase()
      === candidate.L_City?.trim().toLocaleLowerCase()
      && target.L_City?.trim()) score += 15;

  const targetSqft = numeric(target.sqft);
  const candidateSqft = numeric(candidate.sqft);
  if (targetSqft != null && candidateSqft != null) {
    const sqftDiff = Math.abs(targetSqft - candidateSqft);
    if (sqftDiff < 300) score += 10;
    else if (sqftDiff < 700) score += 5;
  }
  return score;
}

export function calculateSimilarityScore(
  target: SimilarityFeatures,
  candidate: SimilarityFeatures,
  targetEmbedding: number[],
  candidateEmbedding: number[],
): number {
  return Number((
    listingScore(target, candidate)
    + cosineSimilarity(targetEmbedding, candidateEmbedding) * 40
  ).toFixed(2));
}

export function calculatePriceAssessment(
  listPrice: Numeric,
  sqft: Numeric,
  avgPpsf: Numeric,
  count: Numeric,
): PriceAssessment {
  const price = numeric(listPrice);
  const area = numeric(sqft);
  const average = numeric(avgPpsf);
  const compCount = Math.max(0, Math.trunc(numeric(count) ?? 0));
  if (!compCount || area == null || area <= 0 || average == null || average <= 0) {
    return { compPrice: null, listPrice: price, compCount, deltaPct: null };
  }
  const estimated = average * area;
  return {
    compPrice: Math.round(estimated),
    listPrice: price,
    compCount,
    deltaPct: price == null ? null : Number((((price - estimated) / estimated) * 100).toFixed(1)),
  };
}

async function validatePrices(
  listings: Array<{ id: number; L_City: string | null; sqft: Numeric; price: Numeric }>,
  asOf: string,
): Promise<Map<number, PriceAssessment>> {
  const assessmentById = new Map<number, PriceAssessment>();
  const valid = listings.filter(listing =>
    Boolean(listing.L_City?.trim()) && (numeric(listing.sqft) ?? 0) > 0);
  for (const listing of listings) {
    assessmentById.set(
      listing.id,
      calculatePriceAssessment(listing.price, listing.sqft, null, 0),
    );
  }
  if (!valid.length) return assessmentById;

  const params: (string | number)[] = [];
  const values = valid.map((listing, index) => {
    const area = numeric(listing.sqft)!;
    const prefix = index === 0 ? "SELECT" : "UNION ALL SELECT";
    params.push(listing.id, listing.L_City!.trim(), area * 0.8, area * 1.2);
    return `${prefix} ? AS recommendation_id, ? AS city, ? AS min_area, ? AS max_area`;
  }).join("\n");
  params.push(asOf, asOf);

  const aggregates = await query<CompAggregate>(
    `SELECT recommended.recommendation_id,
            AVG(sold.ClosePrice / NULLIF(sold.LivingArea, 0)) AS avg_ppsf,
            COUNT(sold.ClosePrice) AS comp_count
     FROM (${values}) AS recommended
     LEFT JOIN california_sold AS sold
       ON sold.City = recommended.city
       AND sold.PropertyType = 'Residential'
       AND sold.CloseDate REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       AND sold.CloseDate >= DATE_FORMAT(DATE_SUB(?, INTERVAL 6 MONTH), '%Y-%m-%d')
       AND sold.CloseDate <= ?
       AND sold.LivingArea BETWEEN recommended.min_area AND recommended.max_area
       AND sold.LivingArea > 0
       AND sold.ClosePrice > 0
     GROUP BY recommended.recommendation_id`,
    params,
  );
  for (const row of aggregates) {
    const listing = valid.find(item => item.id === Number(row.recommendation_id));
    if (!listing) continue;
    assessmentById.set(
      listing.id,
      calculatePriceAssessment(listing.price, listing.sqft, row.avg_ppsf, row.comp_count),
    );
  }
  return assessmentById;
}

export async function recommendSimilarListings(
  listingIdentifier: string,
  topK = 5,
  asOf = new Date().toISOString().slice(0, 10),
): Promise<RecommendedListing[]> {
  const identifier = listingIdentifier.trim();
  if (!identifier) throw new Error("Provide the MLS listing ID to recommend similar homes.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error("asOf must be YYYY-MM-DD");
  const limit = clampInt(topK, 1, 5);
  const findTarget = async () => (await query<IndexedListing>(
    `SELECT p.id, p.L_ListingID, p.L_DisplayId, p.L_Address, p.L_City, p.L_Zip,
            p.L_SystemPrice AS price, p.L_Keyword2 AS beds, p.LM_Dec_3 AS baths,
            p.LM_Int2_3 AS sqft, p.L_Type_ AS type, p.L_Status AS status,
            p.LMD_MP_Latitude AS lat, p.LMD_MP_Longitude AS lng,
            p.YearBuilt, p.AssociationFee, p.DaysOnMarket, p.PoolPrivateYN,
            p.ViewYN, p.FireplaceYN, p.PhotoCount,
            p.LA1_UserFirstName, p.LA1_UserLastName, p.LO1_OrganizationName,
            e.embedding
     FROM rets_property AS p
     INNER JOIN ${EMBEDDING_TABLE} AS e ON e.listing_id = p.id
     WHERE p.L_Status = 'Active' AND e.model = ?
       AND (p.L_ListingID = ? OR p.L_DisplayId = ?)
     ORDER BY CASE WHEN p.L_ListingID = ? THEN 0 ELSE 1 END, p.id
     LIMIT 1`,
    [EMBEDDING_MODEL, identifier, identifier, identifier],
  ))[0];
  let target = await findTarget();
  // A liked listing from a normal search may not be indexed yet: embed just that one.
  if (!target && await ensureListingIndexed(identifier)) target = await findTarget();
  if (!target) {
    throw new Error(`No active listing found for MLS ID "${identifier}".`);
  }

  const targetEmbedding = parseEmbedding(target.embedding, target.id);
  let recommendations: Array<{
    id: number;
    listing: ListingRow;
    semanticSimilarity: number;
    score: number;
  }> = [];
  let cursor = 0;
  while (true) {
    const rows = await query<IndexedListing>(
      `SELECT p.id, p.L_ListingID, p.L_DisplayId, p.L_Address, p.L_City, p.L_Zip,
              p.L_SystemPrice AS price, p.L_Keyword2 AS beds, p.LM_Dec_3 AS baths,
              p.LM_Int2_3 AS sqft, p.L_Type_ AS type, p.L_Status AS status,
              p.LMD_MP_Latitude AS lat, p.LMD_MP_Longitude AS lng,
              p.YearBuilt, p.AssociationFee, p.DaysOnMarket, p.PoolPrivateYN,
              p.ViewYN, p.FireplaceYN, p.PhotoCount,
              p.LA1_UserFirstName, p.LA1_UserLastName, p.LO1_OrganizationName,
              e.embedding
       FROM ${EMBEDDING_TABLE} AS e
       INNER JOIN rets_property AS p ON p.id = e.listing_id
       WHERE p.L_Status = 'Active' AND e.model = ? AND e.listing_id > ?
       ORDER BY e.listing_id LIMIT ?`,
      [EMBEDDING_MODEL, cursor, 500],
    );
    if (!rows.length) break;
    cursor = rows.at(-1)!.id;

    const batch: typeof recommendations = [];
    for (const row of rows) {
      if (row.id === target.id) continue;
      const { embedding: storedEmbedding, ...listing } = row;
      const vector = parseEmbedding(storedEmbedding, row.id);
      batch.push({
        id: row.id,
        listing,
        semanticSimilarity: cosineSimilarity(targetEmbedding, vector),
        score: calculateSimilarityScore(target, row, targetEmbedding, vector),
      });
    }
    recommendations = [...recommendations, ...batch]
      .sort((a, b) => b.score - a.score || a.id - b.id)
      .slice(0, limit);
  }

  const top = recommendations;
  const assessments = await validatePrices(
    top.map(({ id, listing }) => ({
      id,
      L_City: listing.L_City,
      sqft: listing.sqft,
      price: listing.price,
    })),
    asOf,
  );
  return top.map(({ id, listing, semanticSimilarity, score }) => ({
    ...listing,
    score,
    semanticSimilarity,
    priceAssessment: assessments.get(id)
      ?? calculatePriceAssessment(listing.price, listing.sqft, null, 0),
  }));
}

