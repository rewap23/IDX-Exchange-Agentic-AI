# OpenClaw Architecture: IDX Exchange MLS Agent

## Overview
OpenClaw is a multi-agent orchestration runtime handling skill routing,
session state, channel integration, and tool execution.

## Query Flow

```mermaid
flowchart LR
    U[User] -->|message| W[WhatsApp Channel]
    W --> G[OpenClaw Gateway / Runtime]
    G --> S[Session State and Memory]
    G --> O[Orchestrator / Skill Selector]
    O --> P[MLS Search Skill]
    O --> M[Market Stats Skill]
    O --> R[RAG Skill]
    P --> T[CLI: parse filters and query MLS]
    M --> T
    R --> T
    T --> DB1[(rets_property: active listings)]
    T --> DB2[(california_sold: sold comps)]
    DB1 --> T
    DB2 --> T
    T --> MU[Memory Update]
    MU --> S
    MU --> RESP[Response Builder]
    RESP --> W
    W --> U
```

## Components
| Component | Role in this project |
|---|---|
| Channels | WhatsApp (also email/web) |
| Sessions | Per-user conversation state |
| Skills | Property search, market stats, RAG |
| Tools | Typed async functions, e.g. SQL query runners |
| Memory | Short-term session + long-term vector storage |
| Orchestrator | Routes each query to the right skill |

## Example trace
"3 bed homes in Irvine under $1.2M" →
1. WhatsApp delivers the message to Gateway.
2. The orchestrator selects `property-search`, the workspace skill for finding and filtering listings.
3. The MLS CLI uses the property-search parser internally, then runs a parameterized query on `rets_property`.
4. The skill returns matching listing cards through the response builder to WhatsApp.
5. The workspace `property-search` skill handles follow-up turns using the current OpenClaw session key; its persistent state is isolated by session.

## Data layer
- `rets_property` joins `california_sold` on
  `CAST(L_ListingID AS UNSIGNED) = ListingKey`
- Market-level joins use city and postal code

## Market statistics and semantic search
- The `market` CLI reads `california_sold` for trailing-year price/DOM/list-to-close summaries and 24-month trends, and compares location-wide active `rets_property` inventory with sales volume.
- A database administrator provisions `idx_property_embeddings` from `skills/property-search/semantic-schema.sql` and grants the app `SELECT`, `INSERT`, and `UPDATE`; runtime commands do not execute DDL.
- `semantic-index` builds or refreshes Gemini `gemini-embedding-001` vectors from active listing details and remarks in `idx_property_embeddings`.
- `semantic-search` embeds the user's free-text description, scores active listings with cosine similarity, and returns at most five. Embedding generation requires `GEMINI_API_KEY` and sends listing text to Gemini, so this must comply with the data provider's external-processing rules.
- `recommend` combines the handbook's 60-point structured similarity score and 40-point Gemini embedding score for a selected active listing, then validates each suggested price against matching six-month residential sold comps.

## Document retrieval (RAG)
- The separate `real-estate-rag` OpenClaw skill chunks local `.md`, `.txt`, and `.csv` sources (600 characters with 100-character overlap) and ranks passages with BM25-style lexical retrieval; it does not depend on Gemini or MySQL.
- `rag-index` includes the checked-in glossary and parses the `california_sold` and `rets_property` DDLs from the SQL dumps. Add approved Primer, Trestle, and Week 5 market-summary files under `skills/real-estate-rag/sources`, then rebuild the index.
- `rag-search` returns ranked source passages for OpenClaw to answer from with citations. The RAG index is stored under `~/.openclaw/idx-intern/rag-index.json` by default; `IDX_RAG_INDEX_PATH` can override it.