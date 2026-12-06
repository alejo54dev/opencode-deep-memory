# Deep Memory (tiny brain, big thoughts)

![Version](https://img.shields.io/badge/version-1.1.42-blue)
![License](https://img.shields.io/badge/license-AGPL%203.0-blue)
![OpenCode v2](https://img.shields.io/badge/OpenCode-v2-purple)

> Your AI has amnesia. Every session starts from scratch? You repeat configs, decisions, errors you already fixed? Not anymore!

## 💡 What it does

> Your AI should remember. Period.

- **Global memory** — every text message of every session, across every project, in one global FTS5 database at `~/.config/opencode/storage/deep-memory.db`. Capture is tracked per session, but the store is not scoped. `data_keep_days` prunes the store at startup; search always covers what remains.

- **Auto memory** — every eligible text message saves itself. Injected handoff blocks, synthetic V2 runtime blocks and compaction checkpoints are skipped, DCP/compression tags are stripped, whitespace is collapsed, and near-duplicates are skipped via trigram Jaccard > 0.65 over the last 200 records (only for text of 20+ chars). You do nothing.

- **Cross-project search** — that bug you fixed last week shows up on its own. SQLite FTS5, keyword + prefix matching, `bm25()` ranking.

- **Plain pipeline** — FTS5 → `bm25()` → snippet cut → word budget. No embeddings, no LLM calls in retrieval.

- **Store on demand** — `memory_store(role, content)` persists a specific fact or decision. Same normalize and dedup gates as the automatic capture — just triggered by you.

- **Copy and it works** — one TypeScript file, native `bun:sqlite`. No npm, no node_modules, no drama.

- **Safe by design** — normalize, dedup gates, FTS5 triggers that keep the index in sync, and a controlled startup prune. Ranking only reorders.

## 🧠 Philosophy

Memory is a growing stack, not a cache that gets cleaned. Everything saved stays until `data_keep_days` says otherwise.

The model decides when to ask. A short `<memory>` reminder in the system prompt points at `memory_search()` and `memory_store()`. No forced injection, no tokens wasted on noise.

When it asks, the search runs over the whole database — across projects, across sessions, across months — and returns only what matters.

The recall path has no knobs: its constants are fixed, never settings. Nothing to tune — and nothing to break.

## 🔄 How it works

One store; messages go in, searches come out.

```mermaid
flowchart TD
    AGENT["🤖 agent"] --> D{"which tool?"}

    MSG["💬 every text message"] -->|"auto-capture"| STORE["🗄️ store<br/>SQLite + FTS5"]

    D -->|"memory_search"| READ["🔍 FTS5 → bm25<br/>→ snippet cut → budget"]
    D -->|"memory_store"| WRITE["💾 memory_store"]

    WRITE --> STORE
    STORE -. "reads" .-> READ
    READ --> OUT["📎 past context"]

    style AGENT fill:#1a1a2e,stroke:#e94560,color:#fff
    style D fill:#16213e,stroke:#e94560,color:#fff
    style MSG fill:#0f3460,stroke:#53a8b6,color:#fff
    style STORE fill:#16213e,stroke:#e94560,color:#fff
    style READ fill:#0f3460,stroke:#53a8b6,color:#fff
    style WRITE fill:#0f3460,stroke:#53a8b6,color:#fff
    style OUT fill:#1a1a2e,stroke:#e94560,color:#fff
```

Every eligible text message is captured automatically. `memory_store` saves one fact when the user explicitly asks. `memory_search` runs when the model needs past context: FTS5 over the whole store → `bm25()` ranking → the snippet cut → the word budget.

### Storage schema

```sql
records       ( id TEXT PRIMARY KEY, role TEXT, content TEXT, created TEXT )
records_fts   ( role UNINDEXED, content, content='records',
                tokenize="unicode61 remove_diacritics 1" )
meta          ( key TEXT PRIMARY KEY, value TEXT )
```

- `records_ai`, `records_ad` and `records_au` keep the external-content FTS5 index in sync on insert, delete and update.
- The `fts_rebuilt_v2` meta marker rebuilds the index once per database, covering rows written by v1 without the matching FTS delete entry.
- Connection: WAL, `synchronous=NORMAL`, `temp_store=MEMORY`, `cache_size=-16384`, `busy_timeout=5000`.

## 🧰 Tools

| Tool | What it does | Answer wrapped in |
|---|---|---|
| `memory_search(query, max_results?)` | Recall: FTS5 + bm25, compressed to a fixed word budget | `<memory-result>` |
| `memory_store(role, content)` | Save one fact or decision | `<memory-store>` |

`memory_store` answers with `(stored)`, `(already exists)`, `(skipped: similar record exists)` or `(error: invalid role or empty content)`.

A short `<memory>` reminder is also injected into the system prompt on every context turn:

```text
memory_search() reads global memory across projects and sessions;
memory_store() persists an explicit fact or decision.
When you don't know something, search memory before inventing; if memory
has nothing, look outside.
Store only when the user explicitly asks.
```

## 🎯 Use cases

**History repeats.** You fixed a bug in project A two months ago. Now project B has something similar. The model remembers and hands you the fix. 30 minutes saved.

**The "why we used SQLite".** You discussed it three sessions ago. The model knows. No more Slack digging or git blame archaeology.

**Time machine.** A new feature touches code you discussed weeks ago. The model brings the context, the trade-offs, the discarded alternatives. Old debates, settled.

**Bug backtrack.** Same error message, different file. The model: "Last time it was a null pointer after the refactor." Fixed in seconds.

## 🚀 Installation

```bash
cp deep-memory.ts ~/.config/opencode/plugins/deep-memory.ts
cp deep-memory.jsonc ~/.config/opencode/deep-memory.jsonc   # optional, defaults are used otherwise
```

No npm, no build step, no dependencies. OpenCode runs TypeScript natively. Restart opencode; capture runs on its own and the tools become available. The storage directory and database are created on first load.

## ⚙️ Configuration

Copy `deep-memory.jsonc` (included in this repo) to `~/.config/opencode/` and edit:

```jsonc
{
	"enabled": true,            // master switch
	"data_keep_days": 600,      // 0 = forever, prune records older than this on startup
	"log_level": "info"         // "silent" | "error" | "info" | "debug"
}
```

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | Master switch |
| `data_keep_days` | `600` | 0 = forever, prune records older than this on startup (min 0) |
| `log_level` | `"info"` | `"silent"`, `"error"`, `"info"`, `"debug"` |

Recall is fixed by design — these are measured constants, not settings:

| Constant | Value | Why |
|---|---|---|
| Results per call | `10` default, `20` max | `max_results` is clamped to 1-20; the caller can ask for fewer per call |
| Snippet length | `600` chars | long records are cut at the last sentence boundary inside the limit; if there is none, they are hard-cut at 600 |
| Block budget | `1200` words | 10 short-to-medium results usually fit; long snippets can exhaust it before the `20` cap |
| Near-dup window | `200` recent records | trigram Jaccard is computed only against recent rows |
| Near-dup threshold | `0.65` Jaccard | above this the record is treated as similar and skipped |
| Per-session seen | `32` sessions | oldest session's id set is dropped when the map grows |

The config file carries only operational keys — switch, retention, log level. Zero recall knobs, nothing to misconfigure.

## 🪵 Logs

`~/.config/opencode/deep-memory.log` (append-only). Format: `[TIMESTAMP] [LEVEL]: message`.

```bash
tail -f ~/.config/opencode/deep-memory.log
```

```log
[2026-09-19T15:20:15] [INFO]: Config loaded
[2026-09-19T15:20:15] [INFO]: Initialized
[2026-09-19T15:20:24] [INFO]: Stored: 1 records
[2026-09-19T15:20:24] [DEBUG]: Skipped: 62 duplicate, 0 similar, 0 invalid
[2026-09-19T15:20:41] [DEBUG]: Search: 3 hits (limit 3)
[2026-09-19T15:20:59] [DEBUG]: Backfill ses_abc: stored (role=assistant)
[2026-09-19T15:20:59] [INFO]: Disposed
```

Startup can also log `FTS5 index rebuilt` (first run with the marker missing) and `Pruned: N records` (retention pass).

## 💬 Notes

- **Exact dedup** — `id` is the MD5 of `role + ":" + <normalized content lowercased>`, stored as a `TEXT PRIMARY KEY` with `INSERT OR IGNORE`.
- **Normalization** — DCP tags, `[Tool output truncated]`, `[Old tool result]` and compression markers are stripped; whitespace is collapsed; the hash is computed on that normalized text, so two identical messages with different spacing dedup.
- **Near-dup scope** — the trigram gate uses the first 800 chars and only compares against the last 200 records, so two near-identical messages far apart in time can both be stored.
- **What is skipped** — non-text parts are ignored; messages starting with `<handoff-resume>` (the auto-handoff injection) are never stored; synthetic runtime notices and compaction checkpoints are skipped by stored metadata; only `user`/`assistant` types reach idle backfill; empty text is ignored.
- **Ranking only** — no recency decay and no reranking pass. The snippet/word budget adds results until the next one would exceed 1200 words: 10 short-to-medium results usually fit, but long snippets can stop the list before the requested cap.
- **Retention is startup-only** — pruning happens when the plugin opens the DB, not continuously.

Less is more. :)

## 👤 Authors

- Alejandro Carraretto
- DeepSeek-Flash — assistant model during development

## 📄 License

AGPL-3.0 — version 1.1.42
