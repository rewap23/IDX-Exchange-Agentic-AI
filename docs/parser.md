# How The Property Search Parser Works

## Problem
People type searches like this:
"Show me 3-bedroom condos in Irvine under $1.5M with a pool"
The database can't read this search It only understands structured filters: L_City = 'Irvine', L_Keyword2 >= 3, L_SystemPrice <= 1500000, and so on. The parser translates the sentence into those filters.

## How OpenClaw Uses This Parser
```mermaid
flowchart LR
    U[User asks to find listings] --> OC[OpenClaw selects property-search]
    OC --> MLS[MLS search CLI]
    MLS --> P[Parser module converts message to filters]
    P --> DB[(MLS database)]
    DB --> MLS
    MLS --> Cards[Formatted listing cards]
    Cards --> U
    D[User explicitly asks to inspect/test parsing] --> Debug[OpenClaw selects property-search]
    Debug --> P
```

`property-search` is a workspace skill discovered by OpenClaw from `skills/property-search/SKILL.md`. The Node CLI is its query implementation; the skill should be selected for any request to find or refine listings.

## Multi-turn searches
Use the `chat` CLI command for conversational searches. The skill passes the current OpenClaw session key as `--user` on every turn; the CLI merges parsed filters with that session's saved search. State is stored separately under `~/.openclaw/idx-intern/sessions` by default. “More” requests the next result page, and “start over” clears that session's search.
