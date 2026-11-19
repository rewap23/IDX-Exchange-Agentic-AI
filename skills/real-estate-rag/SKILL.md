---
name: real-estate-rag
description: Answer real-estate terminology and MLS-schema questions from indexed reference documents.
metadata: { "openclaw": { "requires": { "bins": ["node"] } } }
---
# Real Estate RAG

Use this skill for questions about real-estate terms, MLS field definitions, or indexed market reports. It retrieves local source passages without requiring Gemini embeddings, a Gemini API key, or a database connection.

Before the first question, build or refresh the local index:

```bash
node --experimental-strip-types {baseDir}/cli.ts rag-index
```

For each question, pass only the question on standard input:

```bash
node --experimental-strip-types {baseDir}/cli.ts rag-search <<'IDX_RAG_QUERY_END'
<user question>
IDX_RAG_QUERY_END
```

The command returns JSON containing matching passages and their source paths. Answer using only those passages, cite the source path(s), and say when the retrieved sources do not contain enough information. Do not infer missing definitions, field mappings, or market statistics. When the user asks for all columns in a table, use all returned schema passages rather than only the first passage.

The index includes the `california_sold` and `rets_property` table definitions from the repository SQL dumps, this skill's Markdown and text sources, and the market calculation definitions in the property-search implementation. Add approved Primer, Trestle metadata, or Week 5 market-summary documents as `.md`, `.txt`, or `.csv` files under `{baseDir}/sources`, then rerun `rag-index`. Text exported from PDFs can also be added there.

Gemini embeddings are deliberately not used by this skill. This keeps OpenClaw retrieval available while embedding support is unfinished; it does not change the separate Gemini-powered property similarity feature.

Do not treat retrieved market summaries as current market data. For live market statistics, use the `property-search` skill's `market` command instead.
