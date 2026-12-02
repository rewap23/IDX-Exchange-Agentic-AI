// Week 9: intent classification for the multi-agent orchestrator.
// Deterministic rules first (free, fast, testable); Gemini only for messages the rules can't place.
import { parsePropertyQuery } from "../property-search/parser.ts";
import { generateText, hasGeminiKey } from "../../lib/gemini.ts";

export type AgentName = "search" | "market" | "recommend" | "knowledge" | "email";
export type Intent = AgentName | "mixed" | "unknown";

export interface Classification {
  intent: Intent;
  /** Agents to run, in display order. More than one means "mixed". */
  agents: AgentName[];
  source: "rules" | "llm" | "none";
}

/** Minimal view of the saved conversation the classifier needs. */
export interface SessionHint {
  conversationStep?: number;
  hasResults?: boolean;
}

const SCHEMA_TERMS = /\b(columns?|fields?|schema|tables?|california_sold|rets_property)\b/i;
const DEFINITIONAL = /\b(what does|what do|what(?:'s| is| are)\b|define|definition|meaning|means|stand for|explain|how (?:is|do you) (?:calculate|compute))/i;
const EXPLICIT_DEFINITION = /\b(mean|means|meaning|define|definition|stand for|explain)\b/i;
const SEARCH_ACTION = /\b(find|show|search|look(?:ing)? for|browse|listings?|for sale)\b/i;
const TERMS = /\b(dom|cdom|days on market|escrow|comps?|cap rate|list[- ]to[- ]close|sale[- ]to[- ]list|close[- ]to[- ]list|contingenc\w*|hoa|apn|mls|reso|trestle|pending|price per (?:sq(?:uare)?\.? ?(?:ft|feet|foot)))\b/i;
const MARKET = /\b(market|trends?|prices? (?:are |is )?(?:rising|falling|going|increasing|decreasing|up|down|dropping|climbing)|rising|appreciat\w*|median|average (?:close |sale |home |sold )?prices?|price per (?:sq|square)|\$\/sq ?ft|how long .* (?:on the market|to sell)|days on market|inventory|good time to (?:buy|sell)|buyer'?s market|seller'?s market|competitive|list[- ]to[- ]close|sale[- ]to[- ]list|negotiat\w*|sold prices?|sales volume)\b/i;
const RECOMMEND = /\b(similar|comparable (?:homes|listings|properties)|more like|like (?:this|that|it|the (?:first|second|third|fourth|fifth|last|\d+(?:st|nd|rd|th)) one|#\d)|recommend\w*|alternatives?)\b/i;
const EMAIL = /\b(e-?mail|draft (?:an?|the|me)|send (?:me|him|her|them|it|this|these|a)\b.*\b(?:summary|report|listings?|digest)|write (?:up|an?) (?:email|summary|report))\b/i;
const SEARCH = /\b(find|show|search|look(?:ing)? for|browse|homes?|houses?|condos?|town ?homes?|town ?houses?|listings?|properties|property|apartments?|bed(?:room)?s?|bath(?:room)?s?|for sale|single[- ]family)\b/i;
const CONTINUATION = /^\s*(?:more|next|show more|next page|start over|reset search|clear preferences|no budget|any budget|no preference|any|surprise me)\s*[.!]?\s*$/i;
const DESCRIPTIVE = /\b(charming|cozy|craftsman|victorian|mid[- ]century|spanish|mediterranean|modern|contemporary|farmhouse|ranch[- ]style|cottage|bungalow|luxur\w*|character|light[- ]filled|bright|airy|remodel\w*|renovated|updated|quiet|private|secluded|tranquil|walkable|vibe|feel|style|gourmet|open[- ]concept|vaulted|original details?|historic|estate|retreat|oasis|entertainer'?s)\b/i;

/** "Charming craftsman with mountain views" style requests → embedding search, not SQL filters. */
export function isDescriptiveSearch(query: string): boolean {
  const filters = parsePropertyQuery(query);
  const structured = filters.city != null || filters.maxPrice != null || filters.beds != null
    || filters.baths != null || filters.sqft != null || filters.maxHoa != null;
  return DESCRIPTIVE.test(query) && !structured;
}

export function classifyIntent(query: string, session: SessionHint = {}): Classification {
  const text = query.trim();
  if (!text) return { intent: "unknown", agents: [], source: "none" };
  const filters = parsePropertyQuery(text);
  const hasFilters = Object.values(filters).some(value => value != null);
  // Filters that only make sense for a listing search (a bare city is also a market location).
  const hasSearchFilters = filters.maxPrice != null || filters.beds != null || filters.baths != null
    || filters.sqft != null || filters.type != null || filters.pool != null || filters.maxHoa != null;
  const hasLocation = filters.city != null || /\b9\d{4}\b/.test(text);

  const found = new Set<AgentName>();
  const definitional = DEFINITIONAL.test(text);
  if (SCHEMA_TERMS.test(text) || (definitional && TERMS.test(text) && (!hasLocation || EXPLICIT_DEFINITION.test(text)))
      || (definitional && !hasLocation && !SEARCH.test(text) && !MARKET.test(text))) {
    found.add("knowledge");
  }
  if (MARKET.test(text) && !found.has("knowledge")) found.add("market");
  if (RECOMMEND.test(text)) found.add("recommend");
  if (EMAIL.test(text)) found.add("email");
  const awaitingAnswer = (session.conversationStep ?? 0) >= 1 && (session.conversationStep ?? 0) <= 3;
  const marketQuestion = found.has("market");
  const searchWords = marketQuestion ? SEARCH_ACTION.test(text) : SEARCH.test(text);
  const filterSignal = marketQuestion ? hasSearchFilters : hasFilters && !found.has("knowledge");
  if (searchWords || CONTINUATION.test(text) || (DESCRIPTIVE.test(text) && !marketQuestion)
      || filterSignal || (awaitingAnswer && !marketQuestion && text.split(/\s+/).length <= 8)) {
    found.add("search");
  }

  // Dominance rules: these agents already work from the user's listings/market data.
  if (found.has("email")) {
    found.delete("search");
    found.delete("market");
    found.delete("recommend");
  }
  if (found.has("recommend")) found.delete("search");
  if (found.has("knowledge") && found.has("search") && !hasSearchFilters && !SEARCH_ACTION.test(text)) found.delete("search");

  const order: AgentName[] = ["search", "recommend", "market", "knowledge", "email"];
  const agents = order.filter(agent => found.has(agent));
  if (!agents.length) return { intent: "unknown", agents, source: "rules" };
  return { intent: agents.length > 1 ? "mixed" : agents[0]!, agents, source: "rules" };
}

const LABELS: AgentName[] = ["search", "market", "recommend", "knowledge", "email"];

/** Rules first; if they can't place the message, ask Gemini (≈100 tokens, a tiny fraction of a cent). */
export async function classifyWithFallback(
  query: string,
  session: SessionHint = {},
  generate: typeof generateText | null = hasGeminiKey() ? generateText : null,
): Promise<Classification> {
  const ruled = classifyIntent(query, session);
  if (ruled.intent !== "unknown" || !generate || !query.trim()) return ruled;
  try {
    const { text } = await generate(
      `Classify this real-estate assistant message. Labels: search (find/browse listings), `
      + `market (prices, trends, market stats for an area), recommend (homes similar to one already shown), `
      + `knowledge (definitions, terminology, MLS fields), email (draft an email), none. `
      + `Reply with one or two labels separated by commas, nothing else.\nMessage: ${query.slice(0, 500)}`,
      { maxOutputTokens: 10, temperature: 0 },
    );
    const agents = LABELS.filter(label => new RegExp(`\\b${label}\\b`, "i").test(text));
    if (!agents.length) return { intent: "unknown", agents: [], source: "llm" };
    return { intent: agents.length > 1 ? "mixed" : agents[0]!, agents, source: "llm" };
  } catch {
    return ruled; // classifier outage must never break the conversation
  }
}
