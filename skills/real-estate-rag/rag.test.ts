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

import {
  answerQuestion,
  buildAnswerPrompt,
  citedRefs,
  formatRagAnswer,
} from "./rag.ts";

test("hybrid retrieval lets the embedding ranking surface a passage with no keyword overlap", () => {
  const chunks = [
    { title: "A", source: "a.md", chunk: 0, content: "Escrow holds funds.", embedding: [0, 1] },
    { title: "B", source: "b.md", chunk: 0, content: "Time a home sits unsold.", embedding: [1, 0] },
  ];
  const keywordOnly = retrieveChunks("days listed", chunks, 2);
  assert.equal(keywordOnly.length, 0);
  const hybrid = retrieveChunks("days listed", chunks, 1, [1, 0]);
  assert.equal(hybrid[0]!.source, "b.md");
});

test("citation parser handles single, grouped and adjacent references", () => {
  assert.deepEqual([...citedRefs("x [1] y [2, 4][5]")].sort(), [1, 2, 4, 5]);
});

test("answerQuestion grounds the prompt in retrieved passages and lists cited sources", async () => {
  const chunks = indexDocuments([
    { title: "Glossary", source: "g.md", content: "DOM means Days on Market." },
  ]);
  let prompt = "";
  const result = await answerQuestion("What does DOM mean?", chunks, {
    embed: async () => [[1]],
    generate: async (text) => { prompt = text; return { text: "Days on Market [1].", inputTokens: 1, outputTokens: 1 }; },
  });
  assert.match(prompt, /\[1\] \(Glossary\)\nDOM means Days on Market/);
  assert.match(formatRagAnswer(result), /Sources: \[1\] Glossary/);
});

test("answerQuestion refuses without calling the model when nothing is retrieved", async () => {
  const result = await answerQuestion("capital of France", indexDocuments([
    { title: "Glossary", source: "g.md", content: "DOM means Days on Market." },
  ]), {
    embed: async () => [[1]],
    generate: async () => { throw new Error("must not be called"); },
  });
  assert.equal(result.answer, "I don't have that in the indexed sources.");
});

test("answer prompt numbers passages in order", () => {
  const prompt = buildAnswerPrompt("q", [
    { title: "T1", source: "s", chunk: 0, content: "one", score: 1 },
    { title: "T2", source: "s", chunk: 1, content: "two", score: 1 },
  ]);
  assert.match(prompt, /\[1\] \(T1\)\none\n\n\[2\] \(T2\)\ntwo/);
});
