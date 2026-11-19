import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chunkText,
  indexDocuments,
  loadSourceDocuments,
  retrieveChunks,
} from "./rag.ts";

test("chunks text at the configured size with overlapping boundaries", () => {
  const chunks = chunkText("abcdefghij", 6, 2);
  assert.deepEqual(chunks, ["abcdef", "efghij", "ij"]);
  assert.throws(() => chunkText("text", 4, 4), /overlap must be smaller/);
});

test("retrieves the glossary passages for the sample terminology questions", async () => {
  const documents = await loadSourceDocuments();
  const chunks = indexDocuments(documents);
  const dom = retrieveChunks("What does DOM mean?", chunks);
  const ratio = retrieveChunks("What is a list-to-close ratio?", chunks);

  assert.ok(dom.some(chunk => /Days on Market/i.test(chunk.content)));
  assert.ok(ratio.some(chunk => /ClosePrice \/ ListPrice/i.test(chunk.content)));
});

test("returns every schema chunk for a complete column-list question", async () => {
  const chunks = indexDocuments(await loadSourceDocuments());
  const results = retrieveChunks("What columns are in california_sold?", chunks);
  const schema = results.filter(result => result.title.startsWith("california_sold schema"));

  assert.ok(schema.length > 1);
  assert.ok(schema.some(result => /`ListingKey`/.test(result.content)));
  assert.ok(schema.some(result => /`ClosePrice`/.test(result.content)));
});

test("ranks relevant passages and limits ordinary queries to topK", () => {
  const chunks = indexDocuments([
    { title: "Terms", source: "terms.md", content: "DOM means Days on Market." },
    { title: "Other", source: "other.md", content: "Escrow is a transaction process." },
  ]);
  const results = retrieveChunks("DOM", chunks, 1);
  assert.equal(results.length, 1);
  assert.match(results[0]!.content, /Days on Market/);
});
