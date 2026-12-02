import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  EMBEDDING_MODEL,
  cosineSimilarity,
  embedTexts,
  generateText,
  hasGeminiKey,
} from "../../lib/gemini.ts";

export const CHUNK_SIZE = 600;
export const CHUNK_OVERLAP = 100;
export const DEFAULT_TOP_K = 4;
/** RAG vectors are truncated to 768 dims: plenty for short passages, 4x smaller index. */
export const RAG_EMBEDDING_DIMENSIONS = 768;
const RRF_K = 60; // reciprocal-rank-fusion constant
const INDEX_VERSION = 2;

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
  embedding?: number[];
}

export interface RetrievedChunk extends IndexedChunk {
  score: number;
}

export interface RagIndex {
  version: number;
  embeddingModel: string | null;
  dimensions: number | null;
  chunks: IndexedChunk[];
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

/** Adds Gemini embeddings (RETRIEVAL_DOCUMENT) to every chunk. One batched call per 100 chunks. */
export async function embedChunks(
  chunks: IndexedChunk[],
  embed: typeof embedTexts = embedTexts,
): Promise<IndexedChunk[]> {
  const vectors = await embed(
    chunks.map(chunk => `${chunk.title}\n${chunk.content}`),
    { taskType: "RETRIEVAL_DOCUMENT", dimensions: RAG_EMBEDDING_DIMENSIONS },
  );
  return chunks.map((chunk, i) => ({ ...chunk, embedding: vectors[i] }));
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

const SCHEMA_TITLE = /schema|table definition|field-definitions/i;

function wantsCompleteSchema(query: string, chunks: IndexedChunk[]): IndexedChunk[] | undefined {
  if (!/\b(columns?|fields?)\b/i.test(query)) return undefined;
  const queryTerms = tokenize(query);
  const schemaChunks = chunks.filter(chunk =>
    SCHEMA_TITLE.test(chunk.title)
    && queryTerms.some(term => tokenize(chunk.title).includes(term)));
  return schemaChunks.length ? schemaChunks : undefined;
}

const chunkKey = (chunk: IndexedChunk) => `${chunk.source}#${chunk.chunk}`;

/**
 * Hybrid retrieval: BM25 keyword ranking fused with embedding cosine ranking
 * (reciprocal rank fusion). With no query embedding it is keyword-only.
 * A "what columns are in <table>" question returns every schema passage for that table.
 */
export function retrieveChunks(
  query: string,
  chunks: IndexedChunk[],
  topK = DEFAULT_TOP_K,
  queryEmbedding?: number[],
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
    const terms = tokenize(chunk.content);
    totalLength += terms.length;
    for (const term of new Set(terms)) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
  }
  const averageLength = totalLength / candidates.length || 1;
  const tieBreak = (a: IndexedChunk, b: IndexedChunk) =>
    a.source.localeCompare(b.source) || a.chunk - b.chunk;

  const lexical = candidates
    .map(chunk => ({
      chunk,
      score: lexicalScore(queryTokens, chunk, frequencies, candidates.length, averageLength),
    }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || tieBreak(a.chunk, b.chunk));

  if (completeSchema) {
    // Every passage of the table definition, in document order.
    return [...completeSchema].sort(tieBreak).map(chunk => ({
      ...chunk,
      score: lexical.find(item => item.chunk === chunk)?.score ?? 0,
    }));
  }

  const fused = new Map<string, { chunk: IndexedChunk; score: number }>();
  const addRanking = (ranking: IndexedChunk[]) => ranking.forEach((chunk, rank) => {
    const entry = fused.get(chunkKey(chunk)) ?? { chunk, score: 0 };
    entry.score += 1 / (RRF_K + rank + 1);
    fused.set(chunkKey(chunk), entry);
  });
  addRanking(lexical.map(item => item.chunk));

  const embedded = queryEmbedding ? candidates.filter(chunk => chunk.embedding) : [];
  if (embedded.length) {
    const semantic = embedded
      .map(chunk => ({ chunk, score: cosineSimilarity(queryEmbedding!, chunk.embedding!) }))
      .sort((a, b) => b.score - a.score || tieBreak(a.chunk, b.chunk))
      .slice(0, Math.max(topK * 5, 20));
    addRanking(semantic.map(item => item.chunk));
  }

  return [...fused.values()]
    .sort((a, b) => b.score - a.score || tieBreak(a.chunk, b.chunk))
    .slice(0, topK)
    .map(({ chunk, score }) => ({ ...chunk, score: Number(score.toFixed(5)) }));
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
  reader.close();

  if (!foundTable || !definitions.length) {
    throw new Error(`Could not read the ${table} schema from ${relative(REPOSITORY_ROOT, sqlPath)}.`);
  }
  return {
    title: `${table} schema table definition`,
    source: relative(REPOSITORY_ROOT, sqlPath),
    content: `Columns in ${table}:\n${definitions.join("\n")}`,
  };
}

async function listSourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listSourceFiles(path));
    else if (entry.isFile() && /\.(md|txt|csv)$/i.test(entry.name)) files.push(path);
  }
  return files;
}

/**
 * Loads every indexed source: checked-in glossary files, the gitignored
 * `sources/private/` folder (Primer, Trestle metadata, handbook schema table,
 * Week 5 market summaries), and the two table DDLs parsed from the local SQL dumps.
 */
export async function loadSourceDocuments(): Promise<SourceDocument[]> {
  const documents: SourceDocument[] = [];
  for (const path of await listSourceFiles(SOURCE_DIR)) {
    documents.push({
      title: path.split("/").at(-1)!.replace(/\.[^.]+$/, ""),
      source: relative(REPOSITORY_ROOT, path),
      content: await readFile(path, "utf8"),
    });
  }
  for (const table of ["california_sold", "rets_property"]) {
    const sqlPath = join(REPOSITORY_ROOT, "sql", `${table}.sql`);
    try {
      documents.push(await readTableSchema(table, sqlPath));
    } catch (error) {
      // SQL dumps are local-only (gitignored); the handbook field definitions still cover the schema.
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
  }
  return documents;
}

export async function saveIndex(chunks: IndexedChunk[]): Promise<void> {
  const path = indexPath();
  await mkdir(dirname(path), { recursive: true });
  const embedded = chunks.some(chunk => chunk.embedding);
  const index: RagIndex = {
    version: INDEX_VERSION,
    embeddingModel: embedded ? EMBEDDING_MODEL : null,
    dimensions: embedded ? RAG_EMBEDDING_DIMENSIONS : null,
    chunks,
  };
  await writeFile(path, `${JSON.stringify(index)}\n`, "utf8");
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
  // Version 1 indexes were a bare array of keyword-only chunks.
  const chunks = Array.isArray(value)
    ? value
    : value && typeof value === "object" && "chunks" in value ? (value as RagIndex).chunks : null;
  if (!Array.isArray(chunks) || !chunks.every(isIndexedChunk)) {
    throw new Error(`RAG index at ${path} has an invalid format; run rag-index again.`);
  }
  return chunks;
}

function isIndexedChunk(value: unknown): value is IndexedChunk {
  if (!value || typeof value !== "object") return false;
  const embedding = (value as { embedding?: unknown }).embedding;
  return "title" in value && typeof value.title === "string"
    && "source" in value && typeof value.source === "string"
    && "chunk" in value && typeof value.chunk === "number"
    && "content" in value && typeof value.content === "string"
    && (embedding === undefined || (Array.isArray(embedding)
      && embedding.every(n => typeof n === "number" && Number.isFinite(n))));
}

export async function embedQuery(
  question: string,
  embed: typeof embedTexts = embedTexts,
): Promise<number[]> {
  return (await embed([question], {
    taskType: "RETRIEVAL_QUERY",
    dimensions: RAG_EMBEDDING_DIMENSIONS,
  }))[0]!;
}

/** Retrieves with a query embedding when the index has vectors and a key is configured. */
export async function search(
  question: string,
  chunks: IndexedChunk[],
  topK = DEFAULT_TOP_K,
  embed: typeof embedTexts = embedTexts,
): Promise<RetrievedChunk[]> {
  const useVectors = chunks.some(chunk => chunk.embedding)
    && (embed !== embedTexts || hasGeminiKey());
  const queryEmbedding = useVectors ? await embedQuery(question, embed) : undefined;
  return retrieveChunks(question, chunks, topK, queryEmbedding);
}

export const ANSWER_SYSTEM_PROMPT = [
  "You are the IDX Exchange real-estate knowledge assistant.",
  "Answer ONLY from the numbered context passages. Do not use outside knowledge.",
  "Cite the passages you used inline as [1], [2], etc.",
  "If the passages do not contain the answer, reply exactly:",
  "\"I don't have that in the indexed sources.\"",
  "When asked for all columns of a table, list every column found in the passages, grouped sensibly.",
  "Keep answers concise and suitable for a WhatsApp message (plain text, short lines).",
].join(" ");

export function buildAnswerPrompt(question: string, passages: RetrievedChunk[]): string {
  const context = passages.map((passage, i) =>
    `[${i + 1}] (${passage.title})\n${passage.content}`).join("\n\n");
  return `Context passages:\n\n${context}\n\nQuestion: ${question}`;
}

export interface RagAnswer {
  question: string;
  answer: string;
  sources: Array<{ ref: number; title: string; source: string; chunk: number }>;
  usage?: { inputTokens: number; outputTokens: number };
}

/** Full RAG: retrieve → build grounded prompt → Gemini answer with citations. */
export async function answerQuestion(
  question: string,
  chunks: IndexedChunk[],
  deps: { embed?: typeof embedTexts; generate?: typeof generateText } = {},
): Promise<RagAnswer> {
  const passages = await search(question, chunks, DEFAULT_TOP_K, deps.embed);
  const sources = passages.map((passage, i) => ({
    ref: i + 1, title: passage.title, source: passage.source, chunk: passage.chunk,
  }));
  if (!passages.length) {
    return { question, answer: "I don't have that in the indexed sources.", sources };
  }
  const generate = deps.generate ?? generateText;
  const result = await generate(buildAnswerPrompt(question, passages), {
    system: ANSWER_SYSTEM_PROMPT,
    maxOutputTokens: 1200,
  });
  return {
    question,
    answer: result.text,
    sources,
    usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens },
  };
}

/** Citation numbers used in an answer; handles "[1]", "[1, 4]" and "[1][2]". */
export function citedRefs(answer: string): Set<number> {
  const refs = new Set<number>();
  for (const group of answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)) {
    for (const ref of group[1]!.split(",")) refs.add(Number(ref.trim()));
  }
  return refs;
}

export function formatRagAnswer(result: RagAnswer): string {
  const refs = citedRefs(result.answer);
  const seen = new Set<string>();
  const cited = result.sources.filter(source => {
    if (!refs.has(source.ref) || seen.has(source.title)) return false;
    seen.add(source.title);
    return true;
  });
  const list = cited.map(source => `[${source.ref}] ${source.title}`);
  return list.length ? `${result.answer}\n\nSources: ${list.join("; ")}` : result.answer;
}
