import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const CHUNK_SIZE = 600;
export const CHUNK_OVERLAP = 100;
export const DEFAULT_TOP_K = 4;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = join(MODULE_DIR, "../..");
const SOURCE_DIR = join(MODULE_DIR, "sources");

export interface SourceDocument {
  title: string;
  source: string;
  content: string;
}

export interface IndexedChunk {
  title: string;
  source: string;
  chunk: number;
  content: string;
}

export interface RetrievedChunk extends IndexedChunk {
  score: number;
}

function indexPath(): string {
  return process.env.IDX_RAG_INDEX_PATH
    ?? join(homedir(), ".openclaw", "idx-intern", "rag-index.json");
}

export function chunkText(
  text: string,
  chunkSize = CHUNK_SIZE,
  overlap = CHUNK_OVERLAP,
): string[] {
  if (!Number.isInteger(chunkSize) || !Number.isInteger(overlap)
      || chunkSize <= 0 || overlap < 0 || overlap >= chunkSize) {
    throw new Error("Chunk size must be positive and overlap must be smaller than chunk size.");
  }
  const chunks: string[] = [];
  const stride = chunkSize - overlap;
  for (let start = 0; start < text.length; start += stride) {
    chunks.push(text.slice(start, start + chunkSize));
  }
  return chunks;
}

export function indexDocuments(documents: SourceDocument[]): IndexedChunk[] {
  return documents.flatMap(document =>
    chunkText(document.content).map((content, chunk) => ({
      title: document.title,
      source: document.source,
      chunk,
      content,
    })),
  );
}

function tokenize(text: string): string[] {
  return text.toLocaleLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function lexicalScore(
  queryTokens: string[],
  chunk: IndexedChunk,
  documentFrequency: Map<string, number>,
  totalChunks: number,
  averageLength: number,
): number {
  const terms = tokenize(chunk.content);
  const titleTerms = new Set(tokenize(chunk.title));
  const termFrequency = new Map<string, number>();
  for (const term of terms) termFrequency.set(term, (termFrequency.get(term) ?? 0) + 1);
  const k1 = 1.5;
  const b = 0.75;
  let score = 0;

  for (const term of new Set(queryTokens)) {
    const frequency = termFrequency.get(term) ?? 0;
    const titleMatch = titleTerms.has(term);
    if (!frequency && !titleMatch) continue;
    const docFrequency = documentFrequency.get(term) ?? 0;
    const inverseFrequency = Math.log(
      1 + (totalChunks - docFrequency + 0.5) / (docFrequency + 0.5),
    );
    if (frequency) {
      const lengthNormalization = 1 - b + b * terms.length / averageLength;
      score += inverseFrequency * (frequency * (k1 + 1))
        / (frequency + k1 * lengthNormalization);
    }
    if (titleMatch) score += inverseFrequency;
  }
  return score;
}

function wantsCompleteSchema(query: string, chunks: IndexedChunk[]): IndexedChunk[] | undefined {
  if (!/\b(columns?|fields?)\b/i.test(query)) return undefined;
  const schemaChunks = chunks.filter(chunk =>
    /\b(schema|table definition)\b/i.test(chunk.title)
    && tokenize(query).some(term => tokenize(chunk.title).includes(term)));
  return schemaChunks.length ? schemaChunks : undefined;
}

export function retrieveChunks(
  query: string,
  chunks: IndexedChunk[],
  topK = DEFAULT_TOP_K,
): RetrievedChunk[] {
  const queryTokens = tokenize(query);
  if (!queryTokens.length) throw new Error("Question must contain searchable text.");
  if (!Number.isInteger(topK) || topK < 1) throw new Error("topK must be a positive integer.");
  if (!chunks.length) return [];

  const completeSchema = wantsCompleteSchema(query, chunks);
  const candidates = completeSchema ?? chunks;
  const frequencies = new Map<string, number>();
  let totalLength = 0;
  for (const chunk of candidates) {
    const terms = new Set(tokenize(chunk.content));
    totalLength += tokenize(chunk.content).length;
    for (const term of terms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
  }
  const averageLength = totalLength / candidates.length || 1;
  const ranked = candidates.map(chunk => ({
    ...chunk,
    score: lexicalScore(
      queryTokens,
      chunk,
      frequencies,
      candidates.length,
      averageLength,
    ),
  })).filter(chunk => chunk.score > 0)
    .sort((a, b) => b.score - a.score
      || a.source.localeCompare(b.source)
      || a.chunk - b.chunk);

  return completeSchema ? ranked : ranked.slice(0, topK);
}

async function readTableSchema(
  table: string,
  sqlPath: string,
): Promise<SourceDocument> {
  const reader = createInterface({ input: createReadStream(sqlPath), crlfDelay: Infinity });
  let foundTable = false;
  const definitions: string[] = [];

  for await (const line of reader) {
    if (!foundTable) {
      if (line.trim() === `CREATE TABLE \`${table}\` (`) foundTable = true;
      continue;
    }
    if (/^\)\s+ENGINE=/i.test(line)) break;
    const definition = line.trim().replace(/,$/, "");
    if (definition) definitions.push(definition);
  }

  if (!foundTable || !definitions.length) {
    throw new Error(`Could not read the ${table} schema from ${relative(REPOSITORY_ROOT, sqlPath)}.`);
  }
  return {
    title: `${table} schema table definition`,
    source: relative(REPOSITORY_ROOT, sqlPath),
    content: `Columns in ${table}:\n${definitions.join("\n")}`,
  };
}

export async function loadSourceDocuments(): Promise<SourceDocument[]> {
  const entries = await readdir(SOURCE_DIR, { withFileTypes: true });
  const documents: SourceDocument[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !/\.(md|txt|csv)$/i.test(entry.name)) continue;
    const path = join(SOURCE_DIR, entry.name);
    documents.push({
      title: entry.name.replace(/\.[^.]+$/, ""),
      source: relative(REPOSITORY_ROOT, path),
      content: await readFile(path, "utf8"),
    });
  }

  documents.push(
    await readTableSchema("california_sold", join(REPOSITORY_ROOT, "sql", "california_sold.sql")),
    await readTableSchema("rets_property", join(REPOSITORY_ROOT, "sql", "rets_property.sql")),
  );
  return documents;
}

export async function saveIndex(chunks: IndexedChunk[]): Promise<void> {
  const path = indexPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(chunks)}\n`, "utf8");
}

export async function loadIndex(): Promise<IndexedChunk[]> {
  const path = indexPath();
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error
        && error.code === "ENOENT") {
      throw new Error(`RAG index not found at ${path}; run rag-index first.`);
    }
    throw error;
  }
  if (!Array.isArray(value) || !value.every(isIndexedChunk)) {
    throw new Error(`RAG index at ${path} has an invalid format; run rag-index again.`);
  }
  return value;
}

function isIndexedChunk(value: unknown): value is IndexedChunk {
  if (!value || typeof value !== "object") return false;
  return "title" in value && typeof value.title === "string"
    && "source" in value && typeof value.source === "string"
    && "chunk" in value && typeof value.chunk === "number"
    && "content" in value && typeof value.content === "string";
}
