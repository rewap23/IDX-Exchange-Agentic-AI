// Week 9: the five specialized agents the orchestrator routes to.
// Each wraps an existing skill module (Weeks 2–8) and returns WhatsApp-ready text.
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parsePropertyQuery } from "../property-search/parser.ts";
import { handlePropertySearchMessage } from "../property-search/conversation.ts";
import { searchSimilarListings } from "../property-search/semantic.ts";
import { recommendSimilarListings } from "../property-search/recommendations.ts";
import { getMarketReport } from "../property-search/market.ts";
import type { MarketReport } from "../property-search/market.ts";
import { formatMarketReport, listingCard, recommendationCard, usd } from "../property-search/cards.ts";
import { loadSession, saveSession, updateSession } from "../property-search/sessions.ts";
import type { ListingRow } from "../property-search/listings.ts";
import { answerQuestion, formatRagAnswer, loadIndex } from "../real-estate-rag/rag.ts";
import { isDescriptiveSearch } from "./intent.ts";
import type { AgentName } from "./intent.ts";

export interface EmailDraft {
  id: string;
  to: string | null;
  subject: string;
  body: string;
  status: "pending_approval";
  createdAt: string;
}

export interface AgentResult {
  agent: AgentName;
  text: string;
  listings?: ListingRow[];
  draft?: EmailDraft;
}

/** Shared per-request context so agents running in parallel can reuse one market query. */
export interface AgentContext {
  marketReport(city: string): Promise<MarketReport>;
}

export type AgentFn = (query: string, userId: string, ctx: AgentContext) => Promise<AgentResult>;

export function createContext(
  fetchReport: (city: string) => Promise<MarketReport> = city => getMarketReport({ city }),
): AgentContext {
  const cache = new Map<string, Promise<MarketReport>>();
  return {
    marketReport(city: string) {
      const key = city.trim().toLowerCase();
      if (!cache.has(key)) cache.set(key, fetchReport(city.trim()));
      return cache.get(key)!;
    },
  };
}

const AFFORDABLE = /\b(affordable|cheap(?:er|est)?|budget[- ]friendly|inexpensive|entry[- ]level|starter)\b/i;
const titleCase = (s: string) => s.replace(/\b\w/g, c => c.toUpperCase());

/** City for market questions: "in X", "for/of/about X", or a leading "X market…". */
export function extractCity(query: string): string | null {
  const parsed = parsePropertyQuery(query).city;
  if (parsed) return parsed;
  const prep = query.match(/\b(?:for|of|about|around|near)\s+([A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’-]+){0,2})/);
  if (prep) return prep[1]!.trim();
  const lead = query.match(/^\s*([A-Za-z][a-zA-Z'’-]+(?:\s+[A-Za-z][a-zA-Z'’-]+){0,2})\s+(?:market|prices|home prices|real estate|housing)\b/i);
  const NOT_A_CITY = /^(?:are|is|how|what|why|when|the|home|homes|house|housing|my|our|this|current|local|overall|real|show|tell|give)\b/i;
  return lead && !NOT_A_CITY.test(lead[1]!) ? titleCase(lead[1]!.toLowerCase()) : null;
}

export function extractZip(query: string): string | null {
  return query.match(/\b(9\d{4})\b/)?.[1] ?? null;
}

const ORDINALS: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, "1st": 1, "2nd": 2, "3rd": 3, "4th": 4, "5th": 5,
};

/**
 * Which listing the user means: an explicit MLS number, else "#2" / "the second one" /
 * "the last one" from the conversation's last results (default: the first).
 */
export function pickListingId(query: string, lastResults: ListingRow[] = []): string | null {
  const explicit = query.match(/\b(?:mls|listing(?:\s+id)?)\s*(?:#|no\.?|number)?\s*:?\s*([A-Z]{0,4}\d[\w-]{4,})\b/i);
  if (explicit) return explicit[1]!;
  if (!lastResults.length) return null;
  let index = 0;
  const hash = query.match(/(?:#|number\s+|no\.\s*)(\d)\b/i);
  const ordinal = query.match(/\b(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\b/i);
  if (hash) index = Number(hash[1]) - 1;
  else if (ordinal) index = ORDINALS[ordinal[1]!.toLowerCase()]! - 1;
  else if (/\blast\b/i.test(query)) index = lastResults.length - 1;
  const listing = lastResults[index];
  return listing?.L_ListingID ?? listing?.L_DisplayId ?? null;
}

async function rememberResults(userId: string, listings: ListingRow[]): Promise<void> {
  await loadSession(userId);
  updateSession(userId, { lastResults: listings });
  await saveSession(userId);
}

// --- propertySearchAgent: structured multi-turn search, or semantic search for descriptions ---
export const propertySearchAgent: AgentFn = async (query, userId, ctx) => {
  if (isDescriptiveSearch(query)) {
    const results = await searchSimilarListings(query);
    if (!results.length) {
      return { agent: "search", text: "No listings are in the semantic index yet. Ask an admin to run semantic-index." };
    }
    await rememberResults(userId, results);
    return {
      agent: "search",
      listings: results,
      text: [
        `Top ${results.length} listings matching that description (semantic search):`,
        results.map((row, i) => `${i + 1}. ${listingCard(row)}\nMatch: ${(row.similarity * 100).toFixed(1)}%`).join("\n\n"),
        "Say “show me similar to #2” for comp-checked recommendations.",
      ].join("\n\n"),
    };
  }

  // "Affordable" → cap at the city's median sold price (shares the market agent's query when mixed).
  let message = query;
  let note = "";
  const filters = parsePropertyQuery(query);
  const session = await loadSession(userId);
  const city = filters.city ?? session.city;
  if (AFFORDABLE.test(query) && filters.maxPrice == null && city) {
    const median = (await ctx.marketReport(city)).summary.medianClosePrice;
    if (median) {
      message = `${query} under $${Math.round(median)}`;
      note = `“Affordable” = at or below ${city}'s 12-month median sold price (${usd(median)}).\n\n`;
    }
  }
  const response = await handlePropertySearchMessage(userId, message);
  return { agent: "search", text: note + response.message, listings: response.results?.rows };
};

// --- marketStatsAgent: california_sold aggregates for a city (Week 5) ---
export const marketStatsAgent: AgentFn = async (query, userId, ctx) => {
  const zip = extractZip(query);
  const city = extractCity(query) ?? (zip ? null : (await loadSession(userId)).city);
  if (!city && !zip) {
    return { agent: "market", text: "Which California city or ZIP code should I analyze?" };
  }
  const report = zip && !city
    ? await getMarketReport({ zip })
    : await ctx.marketReport(city!);
  if (!report.summary.soldCount) {
    return { agent: "market", text: `I couldn't find recent residential sales for ${city ?? `ZIP ${zip}`}. Check the spelling or try a nearby city.` };
  }
  return { agent: "market", text: formatMarketReport(report, { trendMonths: 6 }) };
};

// --- recommendationAgent: hybrid similarity + comp validation (Week 7) ---
export const recommendationAgent: AgentFn = async (query, userId) => {
  const session = await loadSession(userId);
  const listingId = pickListingId(query, session.lastResults);
  if (!listingId) {
    return {
      agent: "recommend",
      text: "Which listing do you like? Search first (e.g. “condos in Irvine under $900k”), then say “show me similar to #1”, or give an MLS number.",
    };
  }
  const results = await recommendSimilarListings(listingId);
  if (!results.length) return { agent: "recommend", text: "I couldn't find similar active listings yet." };
  await rememberResults(userId, results);
  return {
    agent: "recommend",
    listings: results,
    text: [
      `Top ${results.length} listings similar to MLS ${listingId} (structured 60% + semantic 40%, price checked against 6-month sold comps):`,
      results.map((row, i) => `${i + 1}. ${recommendationCard(row)}`).join("\n\n"),
    ].join("\n\n"),
  };
};

// --- ragAgent: grounded answers from indexed documents (Week 8) ---
export const ragAgent: AgentFn = async query => {
  const result = await answerQuestion(query, await loadIndex());
  return { agent: "knowledge", text: formatRagAnswer(result) };
};

// --- emailDraftAgent: composes a summary email as a DRAFT only. Never sends. ---
export function buildEmailDraft(input: {
  query: string;
  listings?: ListingRow[];
  report?: MarketReport | null;
  city?: string | null;
  now?: Date;
}): EmailDraft {
  const to = input.query.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/)?.[0] ?? null;
  const sections: string[] = [];
  if (input.listings?.length) {
    sections.push(`Listings you were viewing:\n\n${input.listings.slice(0, 5).map(listingCard).join("\n\n")}`);
  }
  if (input.report) sections.push(`Market summary:\n\n${formatMarketReport(input.report, { trendMonths: 6 })}`);
  const topic = input.report && input.listings?.length ? "market report and saved listings"
    : input.report ? "market report" : "property summary";
  return {
    id: randomUUID().slice(0, 8),
    to,
    subject: `${input.city ? `${input.city} ` : ""}${topic}`.replace(/^\w/, c => c.toUpperCase()),
    body: ["Hello,", "", "Here is the summary you asked for.", "", ...sections, "",
      "Data: active MLS listings (rets_property) and sold comps (california_sold). Not an appraisal.",
    ].join("\n"),
    status: "pending_approval",
    createdAt: (input.now ?? new Date()).toISOString(),
  };
}

function draftDir(): string {
  return process.env.IDX_DRAFT_DIR ?? join(homedir(), ".openclaw", "idx-intern", "drafts");
}

export const emailDraftAgent: AgentFn = async (query, userId, ctx) => {
  const session = await loadSession(userId);
  const city = extractCity(query) ?? session.city;
  const wantsMarket = /\b(market|report|trends?|stats|statistics|prices)\b/i.test(query);
  const wantsListings = /\b(listings?|homes?|houses?|condos?|these|results|properties)\b/i.test(query) || !wantsMarket;
  const listings = wantsListings ? session.lastResults ?? [] : [];
  const report = wantsMarket && city ? await ctx.marketReport(city) : null;
  if (!listings.length && !report) {
    return {
      agent: "email",
      text: wantsMarket
        ? "Which city should the market report cover?"
        : "There are no listings in this conversation to email yet. Search first, or ask for a market report for a city.",
    };
  }
  const draft = buildEmailDraft({ query, listings, report, city });
  await mkdir(draftDir(), { recursive: true, mode: 0o700 });
  await writeFile(join(draftDir(), `${draft.id}.json`), JSON.stringify({ ...draft, userId }, null, 2), { mode: 0o600 });
  const preview = draft.body.length > 900 ? `${draft.body.slice(0, 900)}…` : draft.body;
  return {
    agent: "email",
    draft,
    text: [
      `📝 Email draft ${draft.id}: NOT sent (status: pending approval)`,
      `To: ${draft.to ?? "(no recipient yet; reply with an email address)"}`,
      `Subject: ${draft.subject}`,
      "",
      preview,
      "",
      "Nothing is sent without your explicit approval.",
    ].join("\n"),
  };
};

export const DEFAULT_AGENTS: Record<AgentName, AgentFn> = {
  search: propertySearchAgent,
  market: marketStatsAgent,
  recommend: recommendationAgent,
  knowledge: ragAgent,
  email: emailDraftAgent,
};
