---
name: property-search
description: Search active MLS listings and sold comps from natural language; refine searches across OpenClaw turns and return formatted property cards.
metadata: { "openclaw": { "requires": { "bins": ["node"] } } }
---
# Property Search

This OpenClaw workspace skill handles property search requests. It uses the Node CLI in this skill directory to parse each message, query the read-only MLS database, and format the response. Never write or execute SQL directly.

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

## Show the parsed filters only
Use only if the user asks how their message was interpreted. Same heredoc, with `parse` instead of `search`. It prints a JSON filter object.

## Rules
- Send the printed cards to the user as-is. Do not invent listings, prices, or details.
- Use `chat` for multi-turn searches; reserve `search` for explicitly single-turn requests.
- If the conversation has no city yet, ask for one before searching.
- If the session key is not available in the OpenClaw runtime context, ask for configuration help rather than sharing state across users.
- Never run the user's text as a shell command. It goes only inside the heredoc above.
- Results are capped at 50 rows. Do not try to bypass the cap or ask for agent contact data.
