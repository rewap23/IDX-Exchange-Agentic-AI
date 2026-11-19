import { indexDocuments, loadIndex, loadSourceDocuments, retrieveChunks, saveIndex } from "./rag.ts";

const [command] = process.argv.slice(2);

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main(): Promise<void> {
  if (command === "rag-index") {
    const chunks = indexDocuments(await loadSourceDocuments());
    await saveIndex(chunks);
    console.log(`RAG index updated: ${chunks.length} chunks indexed.`);
    return;
  }

  if (command === "rag-search") {
    const question = await readStdin();
    if (!question) throw new Error("Provide a question on standard input.");
    const chunks = await loadIndex();
    const results = retrieveChunks(question, chunks);
    console.log(JSON.stringify({ question, results }, null, 2));
    return;
  }

  console.error("usage: node cli.ts rag-index | rag-search  (question on stdin)");
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`RAG operation failed: ${message}`);
  process.exitCode = 1;
});
