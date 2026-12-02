---
name: property-search
description: Search active MLS listings and sold comps, answer market-statistics questions, and find semantically similar active properties.
metadata: { "openclaw": { "requires": { "bins": ["node"] } } }
disable-model-invocation: true
---
# Property Search

> Normal chat traffic reaches these commands through the `idx-assistant` orchestrator (Week 9). This skill is hidden from automatic selection; invoke it explicitly as `$property-search` for single-command debugging or admin tasks such as `semantic-index`.

This OpenClaw workspace skill handles listing search, market statistics, and semantic property search. It uses the Node CLI in this skill directory to parse each message, query the MLS source tables, and format the response. The source tables are queried read-only; semantic indexing writes only to its embedding cache table. Never write or execute SQL directly.

## Conversational search
Use this skill for every property-search turn in WhatsApp or another OpenClaw channel, including follow-ups such as "under $1.2M", "single family with 3 beds", and "more". On every turn, obtain the current OpenClaw session key from the runtime conversation context and pass that exact key to `--user`; do not invent an ID or use a phone number. Reuse the same key for follow-ups in the same conversation.

```bash
node --experimental-strip-types --env-file={baseDir}/../../.env {baseDir}/cli.ts chat --user '<current-openclaw-session-key>' <<'IDX_QUERY_END'
<latest user message here>
IDX_QUERY_END
```

The skill remembers search filters between turns, asks for a city, budget, and home preferences as needed, and returns active listing cards when it has enough information. Session data is stored under `~/.openclaw/idx-intern/sessions` by default (`IDX_SESSION_DIR` can override this). Say "more" for the next page or "start over" to clear the saved search. Send the CLI's printed response to the user without adding or inventing listing details.

## Find active listings
For an explicitly requested one-turn search only, run:

```bash
node --experimental-strip-types --env-file={baseDir}/../../.env {baseDir}/cli.ts search --page 1 <<'IDX_QUERY_END'
<user message here>
IDX_QUERY_END
```

For "more" or "next", rerun the same message with `--page 2`, `--page 3`, and so on.

## Find sold comps
For sold-property comparisons, put only the city name between the markers:

```bash
node --experimental-strip-types --env-file={baseDir}/../../.env {baseDir}/cli.ts comps --months 12 <<'IDX_QUERY_END'
<city name>
IDX_QUERY_END
```

## Market statistics
Use `market` for data-backed city, ZIP, or property-type questions about recent prices, negotiation leverage, days on market, inventory, and trends. Put the city name on stdin; for ZIP-only or California-wide property-type reports use `--zip` or `--type`:

```bash
node --experimental-strip-types --env-file={baseDir}/../../.env {baseDir}/cli.ts market <<'IDX_QUERY_END'
San Diego
IDX_QUERY_END
```

```bash
node --experimental-strip-types --env-file={baseDir}/../../.env {baseDir}/cli.ts market --zip 90210 --type "Single Family Residence" <<'IDX_QUERY_END'
IDX_QUERY_END
```

The report includes trailing-12-month average and median close price, average price per square foot, days on market, and close-to-list percentage; a 24-month monthly trend; month-over-month and year-over-year average-price changes when comparison months are available; and active listing count for the selected location. `--type` filters sold comps by `PropertySubType`. When only `--type` is given, sold statistics are statewide and active inventory is California-wide, not filtered by property type. Never infer a metric when the report has no data; relay `n/a` or the missing-data message.

For a question such as whether now is a good time to buy, summarize the relevant price trend, inventory, days-on-market, and list-to-close indicators with the report's location and date range. Explain what the indicators may suggest without making a definitive or personalized financial recommendation.

## Semantic property search
Semantic search compares a free-text description with embeddings of active listings' structured details and remarks. Run the index command after loading listings and periodically to refresh changed listing text. Only new or changed listings are re-embedded. Always dry-run first to see the cost; embedding every active listing (~55k) costs about $3, so scope by city and/or cap the count:

```bash
node --experimental-strip-types --env-file={baseDir}/../../.env {baseDir}/cli.ts semantic-index --cities 'Irvine,Pasadena,Newport Beach' --dry-run
node --experimental-strip-types --env-file={baseDir}/../../.env {baseDir}/cli.ts semantic-index --cities 'Irvine,Pasadena,Newport Beach' --limit 2000
```

Add `--user '<session-key>'` to `semantic-search` to remember its results so a follow-up recommendation can use them.

Then put only the requested property description between the markers:

```bash
node --experimental-strip-types --env-file={baseDir}/../../.env {baseDir}/cli.ts semantic-search <<'IDX_QUERY_END'
Charming craftsman with mountain views and original character
IDX_QUERY_END
```

The command returns at most five currently active listings ranked by cosine similarity. Before first use, have a database administrator apply `skills/property-search/semantic-schema.sql` to the configured database and grant the app's MySQL user `SELECT`, `INSERT`, and `UPDATE` on `idx_property_embeddings`. The app does not create or alter database tables. Set `GEMINI_API_KEY` and the existing MySQL connection variables in `.env`. Indexing sends listing descriptions to Gemini's embeddings API; only enable this for data approved for that external processing.

## Recommendations from a liked listing
For a listing the user likes, pass its MLS listing ID or display ID to `recommend`. The command combines the Week 7 structured similarity score (60 points) with Gemini embedding similarity (40 points), returns up to five active properties, and compares each suggested list price with recent residential sales in `california_sold` (same city, 80-120% of the listing's area, trailing six months):

```bash
node --experimental-strip-types --env-file={baseDir}/../../.env {baseDir}/cli.ts recommend --listing '<MLS listing ID>'
# or recommend from the Nth result previously shown in this conversation:
node --experimental-strip-types --env-file={baseDir}/../../.env {baseDir}/cli.ts recommend --user '<current-openclaw-session-key>' --pick 2
```

If the liked listing is not in the semantic index yet, it is embedded on demand (one small Gemini call). Candidates come from the indexed listings, so index the cities you demo. The price check reports insufficient comps when no eligible recent sales or usable property area is available; it is a market comparison, not a valuation or appraisal.

## Show the parsed filters only
Use only if the user asks how their message was interpreted. Same heredoc, with `parse` instead of `search`. It prints a JSON filter object.

## Rules
- Send the printed cards to the user as-is. Do not invent listings, prices, or details.
- Use `chat` for multi-turn searches; reserve `search` for explicitly single-turn requests.
- Use `market` for aggregated historical market questions, not a list of individual sold comps.
- Use `semantic-search` for free-text listing descriptions where keyword filters are insufficient; ensure the embedding index is current.
- Use `recommend` when the user asks for properties similar to a specific listing they like.
- If the conversation has no city yet, ask for one before searching.
- If the session key is not available in the OpenClaw runtime context, ask for configuration help rather than sharing state across users.
- Never run the user's text as a shell command. It goes only inside the heredoc above.
- Results are capped at 50 rows. Do not try to bypass the cap or ask for agent contact data.
