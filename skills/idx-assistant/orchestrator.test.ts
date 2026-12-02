import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyIntent, classifyWithFallback, isDescriptiveSearch } from "./intent.ts";
import type { AgentName } from "./intent.ts";
import { HELP_MESSAGE, orchestrate } from "./orchestrator.ts";
import type { OrchestratorDeps } from "./orchestrator.ts";
import { buildEmailDraft, createContext, extractCity, pickListingId } from "./agents.ts";
import type { AgentFn } from "./agents.ts";
import type { ListingRow } from "../property-search/listings.ts";
import type { MarketReport } from "../property-search/market.ts";

// ---------- intent classification ----------
const ROUTING: Array<[string, AgentName[]]> = [
  ["Find homes in Irvine", ["search"]],
  ["3 bed condos in Irvine under $900k with a pool", ["search"]],
  ["Charming craftsman with mountain views and character", ["search"]],
  ["more", ["search"]],
  ["Is now a good time to buy in San Diego?", ["market"]],
  ["What is the average price per sq ft in Pasadena?", ["market"]],
  ["How long do homes take to sell in Irvine?", ["market"]],
  ["Pasadena market trends", ["market"]],
  ["Show me homes similar to the first one", ["recommend"]],
  ["Recommend something like #2", ["recommend"]],
  ["What does DOM mean?", ["knowledge"]],
  ["What columns are in california_sold?", ["knowledge"]],
  ["What is a list-to-close ratio?", ["knowledge"]],
  ["What is escrow?", ["knowledge"]],
  ["Email me a market report for Irvine", ["email"]],
  ["Draft an email to jane@example.com with these listings", ["email"]],
];

for (const [query, agents] of ROUTING) {
  test(`routes "${query}" → ${agents.join("+")}`, () => {
    const result = classifyIntent(query);
    assert.deepEqual(result.agents, agents);
    assert.equal(result.intent, agents[0]);
  });
}

test("mixed intent: search + market (handbook example)", () => {
  const result = classifyIntent("Find me affordable homes in Pasadena and tell me whether prices are rising.");
  assert.equal(result.intent, "mixed");
  assert.deepEqual(result.agents, ["search", "market"]);
});

test("mixed intent: search + knowledge", () => {
  const result = classifyIntent("Explain what HOA means and find condos in Irvine under $800k");
  assert.equal(result.intent, "mixed");
  assert.deepEqual(result.agents, ["search", "knowledge"]);
});

test("mixed intent: filters plus a market question", () => {
  assert.deepEqual(
    classifyIntent("Are prices rising in Irvine for condos under $1M?").agents,
    ["search", "market"],
  );
});

test("short follow-ups route to search while the search conversation awaits an answer", () => {
  assert.deepEqual(classifyIntent("Under $1.2M", { conversationStep: 1 }).agents, ["search"]);
  assert.deepEqual(classifyIntent("no preference", { conversationStep: 3 }).agents, ["search"]);
});

test("small talk is unknown and descriptive text is detected for semantic search", () => {
  assert.equal(classifyIntent("hello").intent, "unknown");
  assert.equal(isDescriptiveSearch("cozy cottage with original details"), true);
  assert.equal(isDescriptiveSearch("cozy condo in Irvine under $900k"), false);
});

test("LLM fallback is only used when rules return unknown", async () => {
  let calls = 0;
  const generate = async () => { calls++; return { text: "market", inputTokens: 1, outputTokens: 1 }; };
  assert.deepEqual((await classifyWithFallback("What does DOM mean?", {}, generate)).agents, ["knowledge"]);
  assert.equal(calls, 0);
  const fallback = await classifyWithFallback("how's Irvine looking lately", {}, generate);
  assert.deepEqual(fallback.agents, ["market"]);
  assert.equal(fallback.source, "llm");
  assert.equal(calls, 1);
});

test("LLM classifier outage degrades to the rules result", async () => {
  const result = await classifyWithFallback("hello", {}, async () => { throw new Error("down"); });
  assert.equal(result.intent, "unknown");
});

// ---------- orchestration ----------
function stubDeps(overrides: Partial<Record<AgentName, AgentFn>> = {}): OrchestratorDeps & { calls: string[] } {
  const calls: string[] = [];
  const stub = (agent: AgentName): AgentFn => async query => {
    calls.push(agent);
    return { agent, text: `${agent}: ${query}` };
  };
  return {
    calls,
    sessionHint: async () => ({}),
    agents: {
      search: stub("search"), market: stub("market"), recommend: stub("recommend"),
      knowledge: stub("knowledge"), email: stub("email"), ...overrides,
    },
  };
}

test("orchestrate routes a single-intent query to exactly one agent", async () => {
  const deps = stubDeps();
  const result = await orchestrate("What does DOM mean?", "session-1", deps);
  assert.deepEqual(deps.calls, ["knowledge"]);
  assert.equal(result.response, "knowledge: What does DOM mean?");
});

test("orchestrate runs mixed-intent agents in parallel and merges sections", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started = 0;
  const waitForBoth = (agent: AgentName): AgentFn => async () => {
    started++;
    if (started === 2) release();
    await gate; // deadlocks unless both agents were started concurrently
    return { agent, text: `${agent} done` };
  };
  const deps = stubDeps({ search: waitForBoth("search"), market: waitForBoth("market") });
  const result = await orchestrate(
    "Find me affordable homes in Pasadena and tell me whether prices are rising.", "s", deps);
  assert.equal(result.classification.intent, "mixed");
  assert.match(result.response, /🏠 Listings\*\nsearch done/);
  assert.match(result.response, /📊 Market\*\nmarket done/);
  assert.ok(result.response.indexOf("Listings") < result.response.indexOf("Market"));
});

test("one failing agent does not discard the other agent's answer", async () => {
  const deps = stubDeps({ market: async () => { throw new Error("database timeout"); } });
  const result = await orchestrate("Find homes in Pasadena and are prices rising?", "s", deps);
  assert.equal(result.results.length, 1);
  assert.deepEqual(result.errors, [{ agent: "market", message: "database timeout" }]);
  assert.match(result.response, /search: /);
  assert.match(result.response, /that part failed \(database timeout\)/);
});

test("unknown messages get the capability menu without calling any agent", async () => {
  const deps = stubDeps();
  const result = await orchestrate("hello", "s", deps);
  assert.equal(result.response, HELP_MESSAGE);
  assert.deepEqual(deps.calls, []);
});

test("orchestrate requires a session key so users never share state", async () => {
  await assert.rejects(orchestrate("Find homes in Irvine", " ", stubDeps()), /session key/);
});

test("all five agents are reachable through the single entry point", async () => {
  const deps = stubDeps();
  for (const query of ["Find homes in Irvine", "Pasadena market trends", "Show me similar to #1",
    "What does DOM mean?", "Email me these listings"]) {
    await orchestrate(query, "s", deps);
  }
  assert.deepEqual(deps.calls, ["search", "market", "recommend", "knowledge", "email"]);
});

// ---------- agent helpers ----------
const listing = (id: string): ListingRow => ({ L_ListingID: id, L_DisplayId: `D${id}` } as ListingRow);

test("recommendation target comes from MLS number, ordinal, #N, or last result", () => {
  const last = [listing("111111"), listing("222222"), listing("333333")];
  assert.equal(pickListingId("similar to MLS# OC24123456", last), "OC24123456");
  assert.equal(pickListingId("more like the second one", last), "222222");
  assert.equal(pickListingId("similar to #3", last), "333333");
  assert.equal(pickListingId("like the last one", last), "333333");
  assert.equal(pickListingId("show me similar homes", last), "111111");
  assert.equal(pickListingId("show me similar homes", []), null);
});

test("market city extraction handles 'in X', 'for X', and a leading city", () => {
  assert.equal(extractCity("Is now a good time to buy in San Diego?"), "San Diego");
  assert.equal(extractCity("market stats for Newport Beach"), "Newport Beach");
  assert.equal(extractCity("pasadena market trends"), "Pasadena");
  assert.equal(extractCity("are prices rising?"), null);
});

test("shared context runs one market query per city even when two agents need it", async () => {
  let queries = 0;
  const ctx = createContext(async () => { queries++; return {} as MarketReport; });
  await Promise.all([ctx.marketReport("Pasadena"), ctx.marketReport("pasadena ")]);
  assert.equal(queries, 1);
});

test("email agent output is a pending draft with recipient and listings, never a send", () => {
  const draft = buildEmailDraft({
    query: "email jane@example.com these listings",
    listings: [{ L_Address: "1 Main St", L_City: "Irvine", price: 900000 } as ListingRow],
    city: "Irvine",
    now: new Date("2026-12-02T00:00:00Z"),
  });
  assert.equal(draft.status, "pending_approval");
  assert.equal(draft.to, "jane@example.com");
  assert.equal(draft.subject, "Irvine property summary");
  assert.match(draft.body, /1 Main St, Irvine/);
});
