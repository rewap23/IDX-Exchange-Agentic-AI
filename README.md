# IDX Exchange Multi-Agent Real Estate Assistant

A WhatsApp AI assistant for California real estate, built on OpenClaw. It searches active MLS listings, analyzes sold-comp markets, finds homes by description, recommends similar homes with comp-validated pricing, and answers terminology questions from indexed documents.

**Demo video:** <!-- TODO: link -->
**Screenshots:** <!-- TODO: WhatsApp conversation + dashboard -->

---

## Features
| Feature | Week | Data source | Status |
|---|---|---|---|
| Natural-language property search | 2–3 | rets_property | ✅ |
| Multi-turn conversational memory | 4 | rets_property + session store | ✅ |
| Market analytics & trends | 5 | california_sold | ✅ |
| Semantic (embedding) search | 6 | rets_property remarks → Gemini embeddings | ✅ |
| Comp-validated recommendations | 7 | rets_property + california_sold | ✅ |
| RAG knowledge assistant | 8 | Primer, Trestle metadata, schema, market summaries | ✅ |
| Multi-agent orchestration | 9 | all | ✅ |
| WhatsApp interface | 10 | all | <!-- TODO --> |
| Email drafting with approval gate | 11 | all | 🟡 drafts only (sending in Week 11) |

## Architecture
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
See [docs/architecture.md](docs/architecture.md).

**Flow:** WhatsApp → OpenClaw gateway → `idx-assistant` skill → intent classifier → agent(s) in parallel → MySQL / Gemini → merged reply → WhatsApp

### The five agents
| Agent | Handles | Example |
|---|---|---|
| propertySearchAgent | filters, follow-ups, descriptive search | "3 bed condos in Irvine under $900k" |
| marketStatsAgent | prices, DOM, list-to-close, trends | "Are prices rising in Pasadena?" |
| recommendationAgent | similar homes + comp check | "show me similar to #2" |
| ragAgent | definitions, MLS fields | "What does DOM mean?" |
| emailDraftAgent (in progress) | draft summaries (never auto-sends) | "Email me these listings" |

### Design decisions


## Tech stack
OpenClaw · Node.js 22 (TypeScript via `--experimental-strip-types`) · MySQL (`mysql2`) · Google Gemini (`gemini-embedding-001`, `gemini-2.5-flash-lite`) · Python (PDF extraction) · WhatsApp

## Repository structure


## Setup


## Usage


### Example conversation


## Data & schema notes


## Safety & guardrails



## Weekly progress
| Week | Deliverable | Notes |
|---|---|---|
| 0 | Environment setup | |
| 1 | Architecture doc | |
| 2 | NL parser | |
| 3 | DB integration | |
| 4 | Conversational agent | |
| 5 | Market stats | |
| 6 | Embeddings | |
| 7 | Recommendations | |
| 8 | RAG | |
| 9 | Orchestration | |
| 10–12 |  | |

## Known limitations
- Semantic search and recommendations only cover indexed cities (Irvine, Pasadena, Newport Beach)
- Flash-Lite sometimes paraphrases agent output instead of relaying it verbatim
- Sold data ends Sep 2026, so year-over-year comparisons are often n/a



## Acknowledgments
IDX Exchange internship program · OpenClaw