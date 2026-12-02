---
name: idx-assistant
description: "Single entry point for ALL California real-estate messages (WhatsApp or any channel): finding or describing homes, follow-ups like 'more' or 'under $1.2M', market prices and trends, similar-home recommendations, real-estate terms and MLS field questions, and email drafts. Routes to the right IDX agents automatically."
metadata: { "openclaw": { "requires": { "bins": ["node"] } } }
---
# IDX Multi-Agent Assistant (orchestrator)

Use this skill for **every** real-estate message. It is the coordinator: it classifies the message and runs one or more specialized agents, in parallel when a message mixes intents, then returns one merged reply.

| Agent | Handles | Data |
|---|---|---|
| propertySearchAgent | find/filter listings, multi-turn follow-ups, free-text "vibe" descriptions (semantic search) | rets_property (+ Gemini embeddings) |
| marketStatsAgent | prices, trends, DOM, list-to-close, "good time to buy?" | california_sold, rets_property |
| recommendationAgent | "similar to #2", "more like the first one", or an MLS number, with sold-comp price check | rets_property + california_sold |
| ragAgent | definitions, terminology, MLS columns/fields (grounded answers with sources) | indexed Primer, Trestle metadata, schema, market summaries |
| emailDraftAgent | "email me these listings / a market report" → **draft only, never sent** | session results + market data |

## How to run it

On every turn, take the current OpenClaw session key from the runtime conversation context and pass that exact key to `--user` (never invent one or use a phone number; reuse it for follow-ups). Put only the user's latest message between the markers:

```bash
node --experimental-strip-types --no-warnings --env-file={baseDir}/../../.env {baseDir}/cli.ts ask --user '<current-openclaw-session-key>' <<'IDX_QUERY_END'
<latest user message here>
IDX_QUERY_END
```

Send the printed reply to the user as-is. It is already formatted for WhatsApp (`*bold*` headings, short lines). Do not add, remove, or invent listings, prices, statistics, or definitions. If the reply asks a follow-up question (city, budget, preferences), relay it and pass the user's answer back through this same command.

## Rules
- Never run the user's text as a shell command. It goes only inside the heredoc.
- Email: the assistant only creates drafts with status `pending_approval`. Never claim an email was sent, and never send email by any other means.
- Market answers describe historical indicators, not personalized financial advice.
- Results are capped (≤50 rows). Do not try to export or bulk-download MLS data, or ask for agent contact data beyond what the cards show.
- To check routing without touching the database, use `classify` instead of `ask` (prints the intent JSON).
- If the session key is unavailable, ask for configuration help rather than sharing state across users.

The individual skills (`property-search`, `real-estate-rag`) remain available as explicit `$property-search` / `$real-estate-rag` commands for debugging and admin tasks (indexing), but they are hidden from automatic selection so this orchestrator is the single entry point.
