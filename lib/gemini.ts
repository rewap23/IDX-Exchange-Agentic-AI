// Shared Gemini client for every skill (embeddings + grounded text generation).
// Uses the REST API directly so no SDK dependency is needed. Never logs the key.

export const EMBEDDING_MODEL = "gemini-embedding-001";
export const GENERATION_MODEL = process.env.IDX_GEMINI_MODEL ?? "gemini-2.5-flash-lite";
const API_ROOT = "https://generativelanguage.googleapis.com/v1beta/models";
const MAX_BATCH = 100; // batchEmbedContents limit
const MAX_ATTEMPTS = 4;

// Published paid-tier list prices (USD per 1M tokens), used only for cost estimates.
export const PRICE_PER_MILLION = {
  embeddingInput: 0.15,
  flashLiteInput: 0.10,
  flashLiteOutput: 0.40,
};

export type EmbeddingTask = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY" | "SEMANTIC_SIMILARITY";

export interface EmbedOptions {
  taskType?: EmbeddingTask;
  /** Truncate vectors (MRL). Omit to keep the model default (3072). */
  dimensions?: number;
}

export function geminiApiKey(): string {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is required (set it in the repository .env file).");
  return key;
}

export function hasGeminiKey(): boolean {
  return Boolean(process.env.GEMINI_API_KEY);
}

/** Rough token estimate (≈4 characters per token) for budgeting before a paid call. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function post(url: string, body: unknown): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "x-goog-api-key": geminiApiKey(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      // Network-level failure (DNS, reset, timeout): retry with backoff.
      if (attempt >= MAX_ATTEMPTS) {
        const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : "";
        throw new Error(`Gemini request failed: ${error instanceof Error ? error.message : error}${cause}`);
      }
      await sleep(1000 * 2 ** (attempt - 1));
      continue;
    }
    if (response.ok) return response.json();
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS) {
      let detail = "";
      try {
        const payload = await response.json() as { error?: { message?: string } };
        detail = payload.error?.message ? `: ${payload.error.message.slice(0, 200)}` : "";
      } catch { /* ignore non-JSON error bodies */ }
      throw new Error(`Gemini request failed with HTTP ${response.status}${detail}`);
    }
    await sleep(1000 * 2 ** (attempt - 1));
  }
}

function isVector(value: unknown): value is { values: number[] } {
  if (!value || typeof value !== "object" || !("values" in value)) return false;
  const values = (value as { values: unknown }).values;
  return Array.isArray(values) && values.length > 0
    && values.every(n => typeof n === "number" && Number.isFinite(n));
}

export async function embedTexts(inputs: string[], options: EmbedOptions = {}): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < inputs.length; start += MAX_BATCH) {
    const batch = inputs.slice(start, start + MAX_BATCH);
    const payload = await post(`${API_ROOT}/${EMBEDDING_MODEL}:batchEmbedContents`, {
      requests: batch.map(text => ({
        model: `models/${EMBEDDING_MODEL}`,
        content: { parts: [{ text }] },
        ...(options.taskType ? { taskType: options.taskType } : {}),
        ...(options.dimensions ? { outputDimensionality: options.dimensions } : {}),
      })),
    });
    const embeddings = payload && typeof payload === "object" && "embeddings" in payload
      ? (payload as { embeddings: unknown }).embeddings : undefined;
    if (!Array.isArray(embeddings)) throw new Error("Gemini returned an invalid embeddings response.");
    const valid = embeddings.filter(isVector);
    if (valid.length !== batch.length) {
      throw new Error("Gemini returned an incomplete or invalid embeddings response.");
    }
    vectors.push(...valid.map(item => item.values));
  }
  return vectors;
}

export interface GenerationResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export async function generateText(
  prompt: string,
  options: { system?: string; maxOutputTokens?: number; temperature?: number } = {},
): Promise<GenerationResult> {
  const payload = await post(`${API_ROOT}/${GENERATION_MODEL}:generateContent`, {
    ...(options.system ? { systemInstruction: { parts: [{ text: options.system }] } } : {}),
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: options.temperature ?? 0.2,
      maxOutputTokens: options.maxOutputTokens ?? 800,
    },
  }) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  };
  const text = payload.candidates?.[0]?.content?.parts
    ?.map(part => part.text ?? "").join("").trim();
  if (!text) throw new Error("Gemini returned an empty response.");
  return {
    text,
    inputTokens: payload.usageMetadata?.promptTokenCount ?? 0,
    outputTokens: payload.usageMetadata?.candidatesTokenCount ?? 0,
  };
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
