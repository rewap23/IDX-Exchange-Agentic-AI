import { test } from "node:test";
import assert from "node:assert/strict";
import { recommendationCard } from "./cards.ts";
import type { RecommendedListing } from "./recommendations.ts";

const listing: RecommendedListing = {
  L_ListingID: "1001", L_DisplayId: "MLS-1001", L_Address: "123 Main St",
  L_City: "Irvine", L_Zip: "92618", price: 550000, beds: 3, baths: 2,
  sqft: 2000, type: "Condominium", status: "Active", lat: null, lng: null,
  YearBuilt: 2010, AssociationFee: null, DaysOnMarket: 5, PoolPrivateYN: "False",
  ViewYN: "False", FireplaceYN: "False", PhotoCount: 6,
  LA1_UserFirstName: null, LA1_UserLastName: null, LO1_OrganizationName: null,
  score: 82.4,
  semanticSimilarity: 0.875,
  priceAssessment: { compPrice: 500000, listPrice: 550000, compCount: 4, deltaPct: 10 },
};

test("recommendation card formats match score and comp-backed price delta", () => {
  const card = recommendationCard(listing);
  assert.match(card, /Hybrid match: 82\.40\/100 · semantic 87\.5%/);
  assert.match(card, /\$550,000 list · \$500,000 comp estimate/);
  assert.match(card, /\+10\.0% vs\. comps; 4 sales in the last 6 months/);
});

test("recommendation card reports missing comps without inventing a comp price", () => {
  const card = recommendationCard({
    ...listing,
    priceAssessment: { compPrice: null, listPrice: 550000, compCount: 0, deltaPct: null },
  });
  assert.match(card, /Price check: insufficient recent sold comps \(0 found\)/);
});
