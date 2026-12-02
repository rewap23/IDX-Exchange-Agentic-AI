# IDX Exchange Multi-Agent Real Estate Assistant

An OpenClaw-based assistant over two MLS tables: `rets_property` (active listings) and `california_sold` (sold comps). It does natural-language search, multi-turn refinement, market analytics, semantic search, comp-validated recommendations, RAG over reference docs, and email drafting behind a single orchestrator. All model calls use Google Gemini.

See [docs/architecture.md](docs/architecture.md) for the full flow diagram.

## Layout
| Path | Purpose |
|---|---|
| `skills/idx-assistant/` | **Week 9** orchestrator: intent classifier, five agents, single OpenClaw entry point |
| `skills/property-search/` | Weeks 2–7: parser, MySQL queries, sessions, market stats, embeddings, recommendations |
| `skills/real-estate-rag/` | Week 8: chunking, Gemini embeddings, hybrid retrieval, grounded answers |
| `lib/gemini.ts` | Shared Gemini client (embeddings + generation, retries, cost constants) |
| `scripts/extract_rag_source.py` | PDF → text for RAG sources |

## Setup
1. `npm install`; Python: `python3 -m venv venv && venv/bin/pip install -r requirements.txt`
2. Copy `.env.example` to `.env` and set `GEMINI_API_KEY` plus the MySQL variables.
3. Import `sql/rets_property.sql` and `sql/california_sold.sql` (local only, gitignored), then apply `skills/property-search/semantic-schema.sql`.
4. Point OpenClaw at the skills: `skills.load.extraDirs: ["<repo>/skills"]` in `~/.openclaw/openclaw.json`.
5. Build the indexes (see the cost notes in the architecture doc):
   ```bash
   node --experimental-strip-types skills/property-search/cli.ts semantic-index --cities 'Irvine,Pasadena,Newport Beach' --dry-run
   node --experimental-strip-types skills/property-search/cli.ts semantic-index --cities 'Irvine,Pasadena,Newport Beach'
   node --experimental-strip-types skills/real-estate-rag/cli.ts rag-market-summaries
   node --experimental-strip-types skills/real-estate-rag/cli.ts rag-index
   ```
   RAG sources that are licensed or MLS-derived live in the gitignored `skills/real-estate-rag/sources/private/`. Recreation steps are in `skills/real-estate-rag/SKILL.md`.

## Try it
```bash
echo "Find me affordable homes in Pasadena and tell me whether prices are rising." \
  | node --experimental-strip-types skills/idx-assistant/cli.ts ask --user demo
echo "What does DOM mean?" | node --experimental-strip-types skills/idx-assistant/cli.ts ask --user demo
echo "Show me similar to #1" | node --experimental-strip-types skills/idx-assistant/cli.ts classify   # routing only, offline
```

## Tests
`npm test` runs all suites (parser, listings, conversation, market, semantic, recommendations, RAG, orchestrator routing and mixed-intent handling). They need no database or API key.
