# OpenClaw Architecture: IDX Exchange Multi-Agent Assistant

## Overview
OpenClaw is the runtime: it receives WhatsApp messages, keeps per-conversation sessions, and lets its LLM (Gemini 2.5 Flash-Lite) pick a skill and run that skill's CLI with `exec`. Since Week 9, **one skill, `idx-assistant`, is the single entry point** for real-estate messages. Its orchestrator classifies each message and routes it to one or more of five specialized agents, in parallel when a message mixes intents.

## Query flow (Week 9)

```mermaid
flowchart LR
    U[User] -->|WhatsApp| G[OpenClaw Gateway]
    G --> S[(OpenClaw session key)]
    G -->|exec idx-assistant ask --user key| O[Orchestrator]
    O --> C{classifyIntent<br/>rules, Gemini fallback}
    C -->|search| PS[propertySearchAgent]
    C -->|market| MS[marketStatsAgent]
    C -->|recommend| RC[recommendationAgent]
    C -->|knowledge| RG[ragAgent]
    C -->|email| EM[emailDraftAgent]
    C -->|mixed| P[[Promise.allSettled<br/>run agents in parallel]]
    P --> PS & MS
    PS --> DB1[(rets_property)]
    PS --> EMB[(idx_property_embeddings<br/>Gemini vectors)]
    MS --> DB2[(california_sold)]
    RC --> EMB
    RC --> DB2
    RG --> IDX[(RAG index<br/>Primer · Trestle · schema · market summaries)]
    RG --> GEM[Gemini Flash-Lite<br/>grounded answer]
    EM --> DR[(drafts/ pending_approval)]
    PS & MS & RC & RG & EM --> M[formatCombinedResponse]
    M --> SS[(per-session state:<br/>filters, lastResults)]
    M --> G --> U
```

## Agents

| Agent | Built in | What it does | Data |
|---|---|---|---|
| propertySearchAgent | Weeks 2–4, 6 | Parses filters, runs the multi-turn search conversation; free-text "vibe" descriptions go to embedding search. "Affordable" = at or below the city's median sold price. | `rets_property`, `idx_property_embeddings` |
| marketStatsAgent | Week 5 | 12-month avg/median price, $/sq ft, DOM, list-to-close, active inventory, 6-month trend, price direction. | `california_sold`, `rets_property` |
| recommendationAgent | Week 7 | Target = MLS number, or "#2" / "the second one" from the session's last results. Hybrid score: 60 structured + 40 semantic. Each pick is price-checked against 6-month sold comps (same city, ±20% area). | both tables + embeddings |
| ragAgent | Week 8 | Hybrid BM25 + Gemini-embedding retrieval, then a Gemini answer grounded in the cited passages; refuses when the sources don't cover the question. | RAG index |
| emailDraftAgent | Week 9 (sending: Week 11) | Builds an email from session listings and/or a market report; saved with status `pending_approval`. **Never sends.** | session + market data |

### Routing rules (`skills/idx-assistant/intent.ts`)
- Deterministic regex rules first: free, instant, and covered by tests. Gemini is called only when the rules return `unknown` (~100 tokens).
- **Mixed** = more than one agent matched, e.g. "Find affordable homes in Pasadena and tell me whether prices are rising" → search + market, run concurrently. Both share one memoized market query through `AgentContext`.
- Dominance: email absorbs search, market, and recommend (it uses their data); recommend absorbs generic search words; a city alone is a market location, not a search, unless search verbs or filters are present.
- Session-aware: while the search conversation is waiting for a budget or preference, short replies ("under $1.2M", "no preference") route to search.
- `Promise.allSettled`: if one agent fails, the others still answer, with a short notice for the failed part.

### OpenClaw wiring
- `skills.load.extraDirs` points at `idx-intern/skills`, so all three skills load from the repo.
- `property-search` and `real-estate-rag` use `disable-model-invocation: true`. The model sees only `idx-assistant`; the other two remain available as explicit `$skill` commands for admin and debug use.
- The workspace `AGENTS.md` has a "Real Estate" rule telling the agent to use `idx-assistant` instead of web search (Flash-Lite otherwise skips skills).
- Each CLI loads the repo `.env` itself (`lib/env.ts`), so a dropped `--env-file` flag cannot break a turn.
- The session key passed as `--user` isolates state per conversation (`~/.openclaw/idx-intern/sessions`, hashed filenames).

## Data layer
- `rets_property` joins `california_sold` on `CAST(L_ListingID AS UNSIGNED) = ListingKey`; market-level joins use city and postal code.
- `idx_property_embeddings` (DDL in `skills/property-search/semantic-schema.sql`) caches `gemini-embedding-001` vectors keyed by listing ID, with a content hash so only changed listings are re-embedded.

## Gemini usage and cost ($5 budget)
All model calls go through `lib/gemini.ts` (REST, retries on 429/5xx and network errors). No OpenAI.

| Operation | Model | Approx. cost |
|---|---|---|
| Index 1,264 listings (Irvine, Pasadena, Newport Beach) | gemini-embedding-001 | $0.08 (one-time) |
| Index all ~55k active listings | gemini-embedding-001 | ~$3; not done, scope with `--cities` / `--limit`, check with `--dry-run` |
| RAG index (290 chunks) | gemini-embedding-001, 768 dims | <$0.01 |
| RAG answer / semantic query | embedding + Flash-Lite | <$0.001 each |
| OpenClaw agent turn (~19k prompt tokens) | gemini-2.5-flash-lite | ~$0.002 |

## Example trace
"Find me affordable homes in Pasadena and tell me whether prices are rising" →
1. WhatsApp delivers the message to the Gateway; the agent runs `idx-assistant ask --user <session key>`.
2. `classifyIntent` → `mixed` [search, market].
3. Both agents start together. The market agent loads Pasadena's report. The search agent reuses the same report to turn "affordable" into "under the $1.29M median", then the Week 4 conversation asks for a home preference.
4. The merged reply contains *🏠 Listings* (the follow-up question) and *📊 Market* (stats plus "Price direction: rising").
5. "single family with at least 3 beds" (same session) → search → five cards, saved as `lastResults`.
6. "show me similar to the second one" → recommend, using `lastResults[1]` → five comp-checked similar homes.
