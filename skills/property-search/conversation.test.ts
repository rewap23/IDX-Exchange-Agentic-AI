import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlePropertySearchMessage } from "./conversation.ts";
import type { ListingRow } from "./listings.ts";
import { clearSession, loadSession } from "./sessions.ts";
import type { searchActiveListings } from "./listings.ts";

let sessionDirectory: string;

before(async () => {
  sessionDirectory = await mkdtemp(join(tmpdir(), "idx-property-search-"));
  process.env.IDX_SESSION_DIR = sessionDirectory;
});

after(async () => {
  delete process.env.IDX_SESSION_DIR;
  await rm(sessionDirectory, { recursive: true, force: true });
});

const listing: ListingRow = {
  L_ListingID: 101, L_DisplayId: "MLS-101", L_Address: "123 Main St",
  L_City: "Irvine", L_Zip: "92618", price: 1200000, beds: 3, baths: 2,
  sqft: 1800, type: "SingleFamilyResidence", status: "Active", lat: null, lng: null,
  YearBuilt: 2010, AssociationFee: null, DaysOnMarket: 5,
  PoolPrivateYN: "False", ViewYN: "False", FireplaceYN: "False", PhotoCount: 6,
  LA1_UserFirstName: null, LA1_UserLastName: null, LO1_OrganizationName: null,
};

function fakeSearch(pages: number[]): typeof searchActiveListings {
  return async (_filters, page = 1, limit = 10) => {
    pages.push(page);
    return { total: 6, page, limit, rows: [listing] };
  };
}

test("asks for missing criteria and carries filters across persisted turns", async () => {
  const pages: number[] = [];
  const userId = "whatsapp-session-1";
  const first = await handlePropertySearchMessage(userId, "Find homes in Irvine", fakeSearch(pages));
  assert.match(first.message, /What budget/);

  const second = await handlePropertySearchMessage(userId, "Under $1.2M", fakeSearch(pages));
  assert.match(second.message, /Any preferences/);

  clearSession(userId);
  const third = await handlePropertySearchMessage(
    userId,
    "Single family with at least 3 beds",
    fakeSearch(pages),
  );
  assert.deepEqual(pages, [1]);
  assert.deepEqual(third.filters, {
    city: "Irvine", maxPrice: 1200000, beds: 3, baths: null, sqft: null,
    type: "SingleFamilyResidence", pool: null, hasView: null, maxHoa: null,
  });
  assert.match(third.message, /123 Main St, Irvine, 92618/);
  assert.match(third.message, /\$1,200,000 · 3 bd · 2 ba/);
  assert.match(third.message, /6 photos/);
  assert.deepEqual((await loadSession(userId)).lastResults, [listing]);
});

test("supports an explicit no-budget and no-preference search", async () => {
  const pages: number[] = [];
  const userId = "whatsapp-session-2";
  await handlePropertySearchMessage(userId, "Homes in Irvine", fakeSearch(pages));
  assert.match((await handlePropertySearchMessage(userId, "No budget", fakeSearch(pages))).message, /Any preferences/);
  const result = await handlePropertySearchMessage(userId, "No preference", fakeSearch(pages));
  assert.deepEqual(pages, [1]);
  assert.match(result.message, /123 Main St/);
});

test("more requests the next parameterized result page", async () => {
  const pages: number[] = [];
  const userId = "whatsapp-session-3";
  await handlePropertySearchMessage(
    userId,
    "3 bed condos in Irvine under $1.5M",
    fakeSearch(pages),
  );
  const next = await handlePropertySearchMessage(userId, "more", fakeSearch(pages));
  assert.deepEqual(pages, [1, 2]);
  assert.match(next.message, /showing 6-6 of 6/);
});
