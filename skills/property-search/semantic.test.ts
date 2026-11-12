import { test } from "node:test";
import assert from "node:assert/strict";
import { buildListingText, cosineSimilarity, rankSimilarListings } from "./semantic.ts";

test("listing embeddings include structured details and remarks", () => {
  const text = buildListingText({
    L_Type_: "SingleFamilyResidence", L_City: "Pasadena", L_Keyword2: 3,
    LM_Dec_3: 2, LM_Int2_3: 1800, YearBuilt: 1925, L_SystemPrice: 950000,
    L_Remarks: "Charming craftsman with mountain views.",
  });
  assert.match(text, /SingleFamilyResidence in Pasadena, CA/);
  assert.match(text, /3 beds/);
  assert.match(text, /Charming craftsman with mountain views/);
});

test("cosine similarity ranks the most semantically similar vectors first", () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  const ranked = rankSimilarListings([
    { id: 2, embedding: [0, 1] },
    { id: 1, embedding: [1, 0] },
  ], [1, 0]);
  assert.deepEqual(ranked.map(row => row.id), [1, 2]);
});

test("cosine similarity rejects vectors with invalid dimensions and values", () => {
  assert.throws(() => cosineSimilarity([1, 0], [1]), /same non-zero dimension/);
  assert.throws(() => cosineSimilarity([1], [Number.NaN]), /finite numbers/);
  assert.throws(() => cosineSimilarity([0], [1]), /zero vectors/);
});
