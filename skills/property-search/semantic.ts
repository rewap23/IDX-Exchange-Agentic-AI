import { createHash } from "node:crypto";
import { query } from "./db.ts";
import { clampInt, MAX_ROWS } from "./listings.ts";
import type { ListingRow } from "./listings.ts";

export const EMBEDDING_MODEL = "gemini-embedding-001";
export const EMBEDDING_TABLE = "idx_property_embeddings";
const INDEX_BATCH_SIZE = 50;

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

function isEmbeddingItem(value: unknown): value is { values: number[] } {
  if (!value || typeof value !== "object" || !("values" in value)) {
    return false;
  }
  const item = value as { values: unknown };
  return Array.isArray(item.values) && item.values.length > 0
    && item.values.every((number: unknown) =>
      typeof number === "number" && Number.isFinite(number));
}

export interface SemanticListing extends ListingRow {
  similarity: number;
}

export interface SemanticIndexResult {
  indexed: number;
  unchanged: number;
}

function apiKey(): string {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is required for semantic property search.");
  return key;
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

async function createEmbeddings(inputs: string[]): Promise<number[][]> {
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL}:batchEmbedContents`,
    {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        requests: inputs.map(text => ({
          model: `models/${EMBEDDING_MODEL}`,
          content: { parts: [{ text }] },
        })),
      }),
    },
  );
  if (!response.ok) {
    throw new Error(`Gemini embeddings request failed with HTTP ${response.status}.`);
  }

  const payload: unknown = await response.json();
  if (!payload || typeof payload !== "object" || !("embeddings" in payload)
      || !Array.isArray(payload.embeddings)) {
    throw new Error("Gemini returned an invalid embeddings response.");
  }
  const data = (payload.embeddings as unknown[]).filter(isEmbeddingItem);
  if (data.length !== inputs.length) {
    throw new Error("Gemini returned an incomplete or invalid embeddings response.");
  }
  return data.map(item => item.values);
}

export async function indexActiveListings(): Promise<SemanticIndexResult> {
  let cursor = 0;
  let indexed = 0;
  let unchanged = 0;

  while (true) {
    const rows = await query<IndexRow>(
      `SELECT p.id, p.L_ListingID, p.L_DisplayId, p.L_Address, p.L_City, p.L_Zip,
              p.L_Type_, p.L_Keyword2, p.LM_Dec_3, p.LM_Int2_3, p.L_SystemPrice,
              p.YearBuilt, p.L_Remarks, e.content_hash, e.model AS embedding_model
       FROM rets_property AS p
       LEFT JOIN ${EMBEDDING_TABLE} AS e ON e.listing_id = p.id
       WHERE p.L_Status = 'Active' AND p.L_ListingID IS NOT NULL AND p.id > ?
       ORDER BY p.id LIMIT ?`,
      [cursor, INDEX_BATCH_SIZE],
    );
    if (!rows.length) break;
    cursor = rows.at(-1)!.id;

    const changed = rows.map(row => {
      const text = buildListingText(row);
      return { row, text, hash: hashText(text) };
    }).filter(item =>
      item.hash !== item.row.content_hash || item.row.embedding_model !== EMBEDDING_MODEL);
    unchanged += rows.length - changed.length;
    if (!changed.length) continue;

    const embeddings = await createEmbeddings(changed.map(item => item.text));
    const values: (string | number)[] = [];
    for (let i = 0; i < changed.length; i++) {
      const item = changed[i]!;
      values.push(item.row.id, item.row.L_ListingID!, item.hash, EMBEDDING_MODEL,
        JSON.stringify(embeddings[i]));
    }
    const placeholders = changed.map(() => "(?, ?, ?, ?, ?)").join(", ");
    await query(
      `INSERT INTO ${EMBEDDING_TABLE}
         (listing_id, source_listing_id, content_hash, model, embedding)
       VALUES ${placeholders}
       ON DUPLICATE KEY UPDATE source_listing_id = VALUES(source_listing_id),
         content_hash = VALUES(content_hash), model = VALUES(model),
         embedding = VALUES(embedding)`,
      values,
    );
    indexed += changed.length;
  }
  return { indexed, unchanged };
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) {
    throw new Error("Embedding vectors must have the same non-zero dimension.");
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (!Number.isFinite(left) || !Number.isFinite(right)) {
      throw new Error("Embedding vectors must contain only finite numbers.");
    }
    dot += left * right;
    normA += left * left;
    normB += right * right;
  }
  if (normA === 0 || normB === 0) throw new Error("Embedding vectors cannot be zero vectors.");
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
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
  const queryEmbedding = (await createEmbeddings([input]))[0]!;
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
