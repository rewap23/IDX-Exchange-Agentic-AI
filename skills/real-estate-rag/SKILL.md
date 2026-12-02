---
name: real-estate-rag
description: Answer real-estate terminology and MLS-schema questions from indexed reference documents.
metadata: { "openclaw": { "requires": { "bins": ["node"] } } }
disable-model-invocation: true
---
# Real Estate RAG (Week 8)

Grounded answers about real-estate terms, MLS field definitions, and indexed market summaries. Normal chat traffic reaches this through the `idx-assistant` orchestrator (its `ragAgent`); invoke this skill directly (`$real-estate-rag`) only for debugging or rebuilding the index.

## Pipeline
1. **Chunk** each source into 600-character windows with 100-character overlap (handbook `chunk_text`).
2. **Embed** chunks with Gemini `gemini-embedding-001` (`RETRIEVAL_DOCUMENT`, 768 dims). The index is stored at `~/.openclaw/idx-intern/rag-index.json` (`IDX_RAG_INDEX_PATH` overrides it).
3. **Retrieve** with hybrid ranking: BM25 keyword scores fused with embedding cosine similarity (reciprocal rank fusion), top 4. "What columns are in <table>?" returns every schema passage for that table.
4. **Generate** with Gemini `gemini-2.5-flash-lite` (override with `IDX_GEMINI_MODEL`), instructed to answer only from the numbered passages, cite them as [n], and otherwise say "I don't have that in the indexed sources."

Without `GEMINI_API_KEY`, indexing and retrieval fall back to keyword-only.

## Indexed sources
| Source | Location |
|---|---|
| Real Estate Data Analyst Primer (terminology: DOM, sale-to-list…) | `sources/private/real-estate-data-analyst-primer.txt` |
| Trestle Property metadata (RESO field definitions) | `sources/private/trestle-property-metadata.txt` |
| Week 5 market summaries | `sources/private/market-summaries/*.md` |
| Handbook schema reference (IDX legacy field names) | `sources/private/*-field-definitions.md` |
| Table DDL for `california_sold` / `rets_property` | parsed from the local `sql/*.sql` dumps |
| IDX glossary of how this project computes metrics | `sources/market-terminology.md` |

`sources/private/` is gitignored: the Primer and Trestle docs are licensed/internal and the summaries are derived from MLS data, while the GitHub repo is public. Recreate it on a new machine:

```bash
venv/bin/python scripts/extract_rag_source.py ~/Downloads/Real_Estate_Data_Analys_Primer.pdf skills/real-estate-rag/sources/private/real-estate-data-analyst-primer.txt --title "Real Estate Data Analyst Primer"
venv/bin/python scripts/extract_rag_source.py ~/Downloads/"Trestle Property MetaData.pdf" skills/real-estate-rag/sources/private/trestle-property-metadata.txt --title "Trestle Property resource metadata (RESO field definitions)"
node --experimental-strip-types {baseDir}/cli.ts rag-market-summaries --cities "Irvine,Pasadena,Newport Beach,San Diego,Los Angeles"
node --experimental-strip-types {baseDir}/cli.ts rag-index
```

Rebuilding the index embeds ~290 chunks (~43k tokens, under $0.01).

## Commands
Grounded answer with sources (what the orchestrator uses):

```bash
node --experimental-strip-types {baseDir}/cli.ts rag-answer <<'IDX_RAG_QUERY_END'
<user question>
IDX_RAG_QUERY_END
```

Raw retrieved passages as JSON (debugging): same heredoc with `rag-search`. Add `--json` to `rag-answer` to see sources and token usage.

Relay the answer as printed. Do not add definitions, field mappings, or statistics that are not in it. Market summaries are historical snapshots; live statistics come from the market agent.
