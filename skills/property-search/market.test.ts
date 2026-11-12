import { test } from "node:test";
import assert from "node:assert/strict";
import { validateMarketFilters } from "./market.ts";

test("market report requires a city or a ZIP", () => {
  assert.throws(() => validateMarketFilters({}), /city, ZIP code, or property type/);
  assert.doesNotThrow(() => validateMarketFilters({ city: "San Diego" }));
  assert.doesNotThrow(() => validateMarketFilters({ zip: "90210" }));
  assert.doesNotThrow(() => validateMarketFilters({ propertyType: "Single Family Residence" }));
});

test("market report validates ZIP codes", () => {
  assert.throws(() => validateMarketFilters({ zip: "9021" }), /five digits/);
  assert.throws(() => validateMarketFilters({ zip: "9021x" }), /five digits/);
});
