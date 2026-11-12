import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calculatePriceAssessment,
  calculateSimilarityScore,
  recommendSimilarListings,
} from "./recommendations.ts";

test("hybrid recommendation score combines the handbook structured and semantic weights", () => {
  const target = { price: 500000, beds: 3, L_City: "Irvine", sqft: 1800 };
  const candidate = { price: 540000, beds: 3, L_City: "irvine", sqft: 2000 };
  assert.equal(calculateSimilarityScore(target, candidate, [1, 0], [1, 0]), 100);
  assert.equal(calculateSimilarityScore(target, candidate, [1, 0], [0, 1]), 60);
});

test("hybrid recommendation score omits unavailable structured fields", () => {
  const unavailable = { price: null, beds: null, L_City: null, sqft: null };
  assert.equal(calculateSimilarityScore(
    unavailable,
    unavailable,
    [1, 0],
    [1, 0],
  ), 40);
});

test("price assessment compares list price with recent price-per-square-foot comps", () => {
  assert.deepEqual(calculatePriceAssessment(550000, 2000, 250, 4), {
    compPrice: 500000,
    listPrice: 550000,
    compCount: 4,
    deltaPct: 10,
  });
  assert.deepEqual(calculatePriceAssessment(550000, 2000, null, 0), {
    compPrice: null,
    listPrice: 550000,
    compCount: 0,
    deltaPct: null,
  });
});

test("recommendation lookup rejects an empty listing identifier before querying", async () => {
  await assert.rejects(
    recommendSimilarListings("  "),
    /Provide the MLS listing ID/,
  );
});
