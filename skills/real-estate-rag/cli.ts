import "../../lib/env.ts"; // must stay first: loads .env before other modules read it
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  answerQuestion,
  embedChunks,
  formatRagAnswer,
  indexDocuments,
  loadIndex,
  loadSourceDocuments,
  saveIndex,
  search,
} from "./rag.ts";
import { PRICE_PER_MILLION, estimateTokens, hasGeminiKey } from "../../lib/gemini.ts";

const [command, ...args] = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const MARKET_SUMMARY_DIR = join(dirname(fileURLToPath(import.meta.url)), "sources", "private", "market-summaries");
const DEFAULT_SUMMARY_CITIES = "Irvine,Pasadena,Newport Beach,San Diego,Los Angeles";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main(): Promise<void> {
  if (command === "rag-index") {
    let chunks = indexDocuments(await loadSourceDocuments());
    const embed = !args.includes("--no-embed") && hasGeminiKey();
    if (embed) {
      const tokens = chunks.reduce((sum, chunk) => sum + estimateTokens(chunk.content), 0);
      chunks = await embedChunks(chunks);
      const cost = (tokens / 1_000_000) * PRICE_PER_MILLION.embeddingInput;
      console.log(`RAG index updated: ${chunks.length} chunks embedded with Gemini (~${tokens.toLocaleString("en-US")} tokens, est. $${cost.toFixed(4)}).`);
    } else {
      console.log(`RAG index updated: ${chunks.length} chunks (keyword-only; no embeddings).`);
    }
    await saveIndex(chunks);
    return;
  }

  if (command === "rag-search") {
    const question = await readStdin();
    if (!question) throw new Error("Provide a question on standard input.");
    const results = (await search(question, await loadIndex()))
      .map(({ embedding: _vector, ...chunk }) => chunk);
    console.log(JSON.stringify({ question, results }, null, 2));
    return;
  }

  if (command === "rag-answer") {
    const question = await readStdin();
    if (!question) throw new Error("Provide a question on standard input.");
    const result = await answerQuestion(question, await loadIndex());
    console.log(args.includes("--json") ? JSON.stringify(result, null, 2) : formatRagAnswer(result));
    return;
  }

  if (command === "rag-market-summaries") {
    // Week 5 market summaries become RAG source documents (derived MLS data: kept in gitignored sources/private).
    const { getMarketReport } = await import("../property-search/market.ts");
    const { formatMarketReport } = await import("../property-search/cards.ts");
    const { closePool } = await import("../property-search/db.ts");
    try {
      const cities = (flag("cities") ?? DEFAULT_SUMMARY_CITIES)
        .split(",").map(city => city.trim()).filter(Boolean);
      await mkdir(MARKET_SUMMARY_DIR, { recursive: true });
      for (const city of cities) {
        const report = await getMarketReport({ city }, flag("as-of"));
        const slug = city.toLowerCase().replace(/[^a-z0-9]+/g, "-");
        const body = [
          `# ${city} market summary (Week 5 market analytics agent)`,
          "",
          `Generated from california_sold and rets_property on ${new Date().toISOString().slice(0, 10)}. Historical snapshot; for live numbers ask the market agent.`,
          "",
          formatMarketReport(report),
          "",
        ].join("\n");
        await writeFile(join(MARKET_SUMMARY_DIR, `${slug}-market-summary.md`), body, "utf8");
        console.log(`Wrote ${city} market summary (${report.summary.soldCount} sales).`);
      }
    } finally {
      await closePool();
    }
    return;
  }

  console.error("usage: node cli.ts rag-index [--no-embed] | rag-search | rag-answer [--json] | rag-market-summaries [--cities 'A,B'] [--as-of YYYY-MM-DD]  (question on stdin)");
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`RAG operation failed: ${message}`);
  process.exitCode = 1;
});
