import { createHash } from "node:crypto";
import { query } from "./db.ts";
import { clampInt, MAX_ROWS } from "./listings.ts";
import type { ListingRow } from "./listings.ts";
import {
  EMBEDDING_MODEL,
  PRICE_PER_MILLION,
  cosineSimilarity,
  embedTexts,
  estimateTokens,
} from "../../lib/gemini.ts";

export { EMBEDDING_MODEL, cosineSimilarity };
export const EMBEDDING_TABLE = "idx_property_embeddings";
// Small batches keep each Gemini request well under tier-1 rate limits.
const INDEX_BATCH_SIZE = 20;

interface IndexRow {
  id: number;
  L_ListingID: string | null;
  L_DisplayId: string | null;
  L_Address: string | null;
  L_City: string | null;
  L_Zip: string | null;
  L_Type_: string | null;
  L_Keyword2: number | null;
  LM_Dec_3: number | string | null;
  LM_Int2_3: number | null;
  L_SystemPrice: number | null;
  YearBuilt: number | null;
  L_Remarks: string | null;
  content_hash: string | null;
  embedding_model: string | null;
}

export interface SemanticListing extends ListingRow {
  similarity: number;
}

export interface SemanticIndexOptions {
  /** Only index active listings in these cities (exact match on L_City). */
  cities?: string[];
  /** Stop after embedding this many new/changed listings (cost cap). */
  limit?: number;
  /** Count what would be embedded and estimate the cost without calling Gemini. */
  dryRun?: boolean;
}

export interface SemanticIndexResult {
  indexed: number;
  unchanged: number;
  estimatedTokens: number;
  estimatedCostUsd: number;
  dryRun: boolean;
}

export function buildListingText(row: Pick<
  IndexRow,
  | "L_Type_"
  | "L_City"
  | "L_Keyword2"
  | "LM_Dec_3"
  | "LM_Int2_3"
  | "YearBuilt"
  | "L_SystemPrice"
  | "L_Remarks"
>): string {
  const details = [
    `${row.L_Type_ ?? "Property"} in ${row.L_City ?? "California"}, CA.`,
    row.L_Keyword2 != null ? `${row.L_Keyword2} beds.` : null,
    row.LM_Dec_3 != null ? `${row.LM_Dec_3} baths.` : null,
    row.LM_Int2_3 != null ? `${row.LM_Int2_3} sq ft.` : null,
    row.YearBuilt != null ? `Built ${row.YearBuilt}.` : null,
    row.L_SystemPrice != null ? `Price: $${row.L_SystemPrice}.` : null,
    row.L_Remarks?.replace(/\s+/g, " ").trim().slice(0, 8_000) || null,
  ].filter(Boolean);
  return details.join("\n");
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const INDEX_COLUMNS = `p.id, p.L_ListingID, p.L_DisplayId, p.L_Address, p.L_City, p.L_Zip,
       p.L_Type_, p.L_Keyword2, p.LM_Dec_3, p.LM_Int2_3, p.L_SystemPrice,
       p.YearBuilt, p.L_Remarks, e.content_hash, e.model AS embedding_model`;

async function upsertEmbeddings(
  items: Array<{ row: IndexRow; hash: string }>,
  embeddings: number[][],
): Promise<void> {
  const values: (string | number)[] = [];
  items.forEach((item, i) => {
    values.push(item.row.id, item.row.L_ListingID!, item.hash, EMBEDDING_MODEL,
      JSON.stringify(embeddings[i]));
  });
  const placeholders = items.map(() => "(?, ?, ?, ?, ?)").join(", ");
  await query(
    `INSERT INTO ${EMBEDDING_TABLE}
       (listing_id, source_listing_id, content_hash, model, embedding)
     VALUES ${placeholders}
     ON DUPLICATE KEY UPDATE source_listing_id = VALUES(source_listing_id),
       content_hash = VALUES(content_hash), model = VALUES(model),
       embedding = VALUES(embedding)`,
    values,
  );
}

export async function indexActiveListings(
  options: SemanticIndexOptions = {},
): Promise<SemanticIndexResult> {
  const cities = (options.cities ?? []).map(city => city.trim()).filter(Boolean);
  const limit = options.limit != null ? Math.max(0, Math.trunc(options.limit)) : Infinity;
  const cityClause = cities.length
    ? ` AND p.L_City IN (${cities.map(() => "?").join(", ")})` : "";
  let cursor = 0;
  let indexed = 0;
  let unchanged = 0;
  let estimatedTokens = 0;

  while (indexed < limit) {
    const rows = await query<IndexRow>(
      `SELECT ${INDEX_COLUMNS}
       FROM rets_property AS p
       LEFT JOIN ${EMBEDDING_TABLE} AS e ON e.listing_id = p.id
       WHERE p.L_Status = 'Active' AND p.L_ListingID IS NOT NULL AND p.id > ?${cityClause}
       ORDER BY p.id LIMIT ?`,
      [cursor, ...cities, INDEX_BATCH_SIZE],
    );
    if (!rows.length) break;
    cursor = rows.at(-1)!.id;

    const changed = rows.map(row => {
      const text = buildListingText(row);
      return { row, text, hash: hashText(text) };
    }).filter(item =>
      item.hash !== item.row.content_hash || item.row.embedding_model !== EMBEDDING_MODEL);
    unchanged += rows.length - changed.length;
    const batch = changed.slice(0, Math.max(0, limit - indexed));
    if (!batch.length) continue;

    estimatedTokens += batch.reduce((sum, item) => sum + estimateTokens(item.text), 0);
    if (!options.dryRun) {
      const embeddings = await embedTexts(batch.map(item => item.text));
      await upsertEmbeddings(batch, embeddings);
    }
    indexed += batch.length;
  }
  return {
    indexed,
    unchanged,
    estimatedTokens,
    estimatedCostUsd: Number(
      ((estimatedTokens / 1_000_000) * PRICE_PER_MILLION.embeddingInput).toFixed(4)),
    dryRun: Boolean(options.dryRun),
  };
}

/**
 * Ensure one active listing is in the semantic index, embedding it on demand
 * (one small Gemini call). Lets recommendations start from any search result.
 */
export async function ensureListingIndexed(identifier: string): Promise<boolean> {
  const [row] = await query<IndexRow>(
    `SELECT ${INDEX_COLUMNS}
     FROM rets_property AS p
     LEFT JOIN ${EMBEDDING_TABLE} AS e ON e.listing_id = p.id
     WHERE p.L_Status = 'Active' AND p.L_ListingID IS NOT NULL
       AND (p.L_ListingID = ? OR p.L_DisplayId = ?)
     ORDER BY CASE WHEN p.L_ListingID = ? THEN 0 ELSE 1 END, p.id
     LIMIT 1`,
    [identifier, identifier, identifier],
  );
  if (!row) return false;
  const text = buildListingText(row);
  const hash = hashText(text);
  if (hash === row.content_hash && row.embedding_model === EMBEDDING_MODEL) return true;
  const embeddings = await embedTexts([text]);
  await upsertEmbeddings([{ row, hash }], embeddings);
  return true;
}

export function rankSimilarListings<T extends { id: number; embedding: number[] }>(
  candidates: T[],
  queryEmbedding: number[],
  topK = 5,
): Array<T & { similarity: number }> {
  const limit = clampInt(topK, 1, MAX_ROWS);
  return candidates.map(candidate => ({
    ...candidate,
    similarity: cosineSimilarity(queryEmbedding, candidate.embedding),
  })).sort((a, b) => b.similarity - a.similarity || a.id - b.id).slice(0, limit);
}

export async function searchSimilarListings(
  text: string,
  topK = 5,
): Promise<SemanticListing[]> {
  const input = text.trim().replace(/\s+/g, " ").slice(0, 8_000);
  if (!input) throw new Error("Describe the kind of property you want to find.");
  const queryEmbedding = (await embedTexts([input]))[0]!;
  const limit = clampInt(topK, 1, 5);
  let results: Array<{ id: number; listing: SemanticListing }> = [];
  let cursor = 0;

  while (true) {
    const rows = await query<{
      listing_id: number;
      embedding: string;
      L_ListingID: string | null;
      L_DisplayId: string | null;
      L_Address: string | null;
      L_City: string | null;
      L_Zip: string | null;
      price: number | null;
      beds: number | null;
      baths: number | string | null;
      sqft: number | null;
      type: string | null;
      status: string | null;
      lat: number | string | null;
      lng: number | string | null;
      YearBuilt: number | null;
      AssociationFee: number | null;
      DaysOnMarket: number | null;
      PoolPrivateYN: string | null;
      ViewYN: string | null;
      FireplaceYN: string | null;
      PhotoCount: number | null;
      LA1_UserFirstName: string | null;
      LA1_UserLastName: string | null;
      LO1_OrganizationName: string | null;
    }>(
      `SELECT e.listing_id, e.embedding,
              p.L_ListingID, p.L_DisplayId, p.L_Address, p.L_City, p.L_Zip,
              p.L_SystemPrice AS price, p.L_Keyword2 AS beds, p.LM_Dec_3 AS baths,
              p.LM_Int2_3 AS sqft, p.L_Type_ AS type, p.L_Status AS status,
              p.LMD_MP_Latitude AS lat, p.LMD_MP_Longitude AS lng,
              p.YearBuilt, p.AssociationFee, p.DaysOnMarket, p.PoolPrivateYN,
              p.ViewYN, p.FireplaceYN, p.PhotoCount,
              p.LA1_UserFirstName, p.LA1_UserLastName, p.LO1_OrganizationName
       FROM ${EMBEDDING_TABLE} AS e
       INNER JOIN rets_property AS p ON p.id = e.listing_id
       WHERE p.L_Status = 'Active' AND e.model = ? AND e.listing_id > ?
       ORDER BY e.listing_id LIMIT ?`,
      [EMBEDDING_MODEL, cursor, 500],
    );
    if (!rows.length) break;
    cursor = rows.at(-1)!.listing_id;
    const ranked: Array<{ id: number; listing: SemanticListing }> = [];
    for (const row of rows) {
      const embedding: unknown = JSON.parse(row.embedding);
      if (!Array.isArray(embedding) || !embedding.every((value): value is number =>
        typeof value === "number" && Number.isFinite(value))) {
        throw new Error(`Invalid stored embedding for listing ${row.listing_id}.`);
      }
      const { listing_id: id, embedding: _stored, ...listing } = row;
      ranked.push({
        id,
        listing: {
          ...listing,
          similarity: cosineSimilarity(queryEmbedding, embedding),
        },
      });
    }
    results = [...results, ...ranked]
      .sort((a, b) => b.listing.similarity - a.listing.similarity || a.id - b.id)
      .slice(0, limit);
  }
  return results.map(result => result.listing);
}
