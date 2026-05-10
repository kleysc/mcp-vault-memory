# mcp-vault-memory

Persistent memory and hybrid search for Claude Code, backed by a markdown vault. Local-only — no API keys.

```
                                          ┌── markdown vault (your notes + distilled sessions)
Claude Code  ──MCP/stdio──  mcp-vault-memory ──┤
   any account                                │── embeddings.json (vector store)
                                              │── index.db (SQLite + FTS5)
                                              └── Ollama  (embeddings, distillation)
```

The MCP server is **not a daemon**. Claude Code spawns it on demand at session start and shuts it down when the session ends. Nothing runs in the background between sessions, except the optional Stop hook (a few hundred ms when a session closes).

Search and outputs are **multilingual** by design — the embedding model and the prompts handle Spanish, English, and mixed content equally well.

---

## What it does

- **Project memory** — load/save state per project (current feature, next steps, decisions, blockers).
- **Semantic + keyword search** over your notes and past distilled sessions.
- **Multi-account aware** — works across every `~/.claude*` config dir (see [Multi-account](#multi-account) below).
- **Distill past sessions** — turn `~/.claude*/projects/*.jsonl` into searchable markdown. Local, $0.

---

## Requirements

- **Node** 20+
- **[Ollama](https://ollama.com)** running locally (`ollama serve`)
- **Claude Code** (or any MCP-compatible client)

---

## Setup

```bash
git clone https://github.com/<your-username>/mcp-vault-memory
cd mcp-vault-memory
npm install
```

Then run the four steps below. `init` is interactive; the rest are idempotent — safe to re-run.

```bash
npm run init                # vault path, Ollama check, model pull, write CLAUDE.md
npm run register            # register the MCP server in every Claude Code account
npm run install-commands    # install /vault, /concise, /verbose
npm run install-hooks       # auto-checkpoint hook (recommended; opt-out with uninstall-hooks)
```

`init` will offer to write `~/CLAUDE.md` — that file tells Claude Code to prefer the vault over its built-in memory. Without it, the model will sometimes ignore the MCP tools. You can decline and add it manually later.

**Restart Claude Code** in every account where you want the changes active (close the running session and start a new one). MCP servers, slash commands, and hooks are all loaded at session start.

### Optional: import past session history

If you've used Claude Code before, you have `*.jsonl` transcripts under `~/.claude*/projects/`. Distill them into searchable markdown:

```bash
npm run import -- --dry-run    # show what would run, est. tokens
npm run import                 # actually run, ~30s/session, $0 (uses local Ollama)
```

Idempotent. Multi-account aware. Skip with `--limit=5` for a smaller first pass.

---

## Multi-account

Claude Code supports multiple accounts via `CLAUDE_CONFIG_DIR=~/.claude-<name>`. Each account has its own settings.json, its own MCP server registry, and its own session history.

This project automatically discovers any `~/.claude*` directory:

- `~/.claude` (the default account)
- `~/.claude-personal`
- `~/.claude-work`
- ...etc.

`npm run register`, `npm run install-commands`, `npm run install-hooks`, and `npm run import` all walk every account. Re-run them after adding a new account.

The vault is **shared** across accounts by default — useful if all the accounts are yours. If you need confidentiality between accounts, run `init` on a separate vault per account and skip `register` for the ones that should not see the shared vault.

---

## Daily use

You don't call the tools directly. Just talk in natural language:

| You say (Spanish or English)                     | Claude calls                              |
|--------------------------------------------------|-------------------------------------------|
| "retomemos worksteps" / "let's resume worksteps" | `load_project_context`                    |
| "cuál fue el último edge case en e2e" / "what was the last e2e edge case" | `list_sessions` + `query_knowledge` |
| "alguna vez trabajé sobre PSBT" / "have I ever worked on PSBT" | `query_knowledge`            |
| "buscá PR #8482" / "find PR #8482"               | `keyword_search`                          |
| `/vault`                                         | `save_session_state` (end of session)     |

Claude picks the tool by matching your prompt against the tool descriptions. The CLAUDE.md installed by `init` reinforces this so the model doesn't fall back to its built-in memory.

---

## Tools exposed

| Tool                  | Purpose                                                     |
|-----------------------|-------------------------------------------------------------|
| `load_project_context`| Read project state                                          |
| `save_session_state`  | Write project state (5 slots)                               |
| `list_projects`       | Projects with saved memory                                  |
| `query_knowledge`     | Semantic search; filters: project, account, since, until, tag |
| `keyword_search`      | BM25 full-text; same filters                                |
| `list_sessions`       | Metadata-only listing for temporal queries                  |
| `reindex_knowledge`   | Rebuild embeddings + SQLite + FTS, incremental              |

You almost never invoke these manually. Claude does, based on your prompt.

---

## Slash commands

| Command     | Purpose                                                                  |
|-------------|--------------------------------------------------------------------------|
| `/vault`    | End-of-session checkpoint: infers project + state, calls `save_session_state`. Skips trivially-short sessions. Run before `/clear` or `/exit`. |
| `/concise`  | Switch to terse output mode for the rest of the session. Preserves code accuracy; only compresses prose. |
| `/verbose`  | Restore default verbose output. |

Edit files in `commands/` and re-run `npm run install-commands` to update them.

---

## Auto-checkpoint hook

After every Claude Code session, the Stop hook decides whether to call `/vault` automatically. A session is considered trivial and skipped if any of these is true:

- Fewer than 3 user prompts.
- No `Edit`/`Write`/`MultiEdit`/`NotebookEdit` and no side-effecting `Bash`.
- All tool calls were vault MCP reads (no real work to checkpoint).

When the hook fires, it spawns `claude -p /vault` headless. **This consumes subscription tokens** on Claude Max — usually trivial (one short turn) but worth knowing. A lockfile prevents concurrent hook runs.

Disable with `npm run uninstall-hooks` if you prefer manual `/vault` only.

---

## Configuration

Resolved in this order (first wins):

1. Env vars: `VAULT_PATH`, `OLLAMA_URL`, `EMBED_MODEL`, `CHAT_MODEL`, `EMBED_TIMEOUT_MS`, `EMBED_CONCURRENCY`, `EMBED_CACHE_TTL_MS`, `EMBED_CACHE_MAX`
2. `~/.config/mcp-vault-memory/config.json` (written by `npm run init`)
3. Defaults

Example `config.json`:

```json
{
  "vaultPath": "/Users/me/vault-memory",
  "ollamaUrl": "http://localhost:11434",
  "embedModel": "mxbai-embed-large",
  "chatModel": "qwen2.5:7b",
  "embedTimeoutMs": 15000
}
```

| Variable             | Default | Purpose                                              |
|----------------------|---------|------------------------------------------------------|
| `EMBED_TIMEOUT_MS`   | 15000   | Per-request timeout for Ollama embeddings.           |
| `EMBED_CONCURRENCY`  | 4       | Parallel embedding requests in `embedBatch`.         |
| `EMBED_CACHE_TTL_MS` | 300000  | TTL for the in-process query-embedding cache (5 min).|
| `EMBED_CACHE_MAX`    | 256     | Max entries before FIFO eviction.                    |

---

## Vault layout

```
your-vault/
├── memory/<project>/{current-feature,next-steps,decisions,architecture,blockers}.md
├── knowledge/                          ← long-lived notes you write or import
│   └── extracted-sessions/<account>/<project>/<date>-<id>.md
└── .mcp-cache/{embeddings.json, index.db, imported.json}
```

You can edit any markdown by hand and run `reindex_knowledge` to update the indexes.

---

## Reindex performance

Reindex is incremental at two levels:

1. **By file `mtime`** — unchanged files are skipped entirely.
2. **By chunk hash** — when a file's mtime changes, only chunks whose text actually changed are re-embedded. Touching a file with no real edit costs zero round-trips to Ollama.

The output of `reindex_knowledge` shows both counts (`chunks reused` vs `chunks new`).

---

## Maintenance

```bash
npm run import          # idempotent — only processes new sessions
npm run register        # re-run after creating a new ~/.claude-<name> account
npm run install-commands
npm run install-hooks
npm test                # run the unit tests
```

In Claude Code: ask for `reindex_knowledge` after editing notes manually.

---

## Observability

Two log files for debugging:

- `~/.config/mcp-vault-memory/server.log` — every MCP tool call (name, args summary, hits, latency).
- `~/.config/mcp-vault-memory/hook.log` — every Stop-hook decision (SKIP/RUN, reason, turn counts).

Both append-only. Rotate or `truncate -s 0` if they grow large.

---

## Troubleshooting

**`mcp-vault-memory` not listed by `/mcp`** — restart the Claude Code session (it reads MCP config at start). Confirm the entry exists with `cat ~/.claude*/.claude.json | grep mcp-vault-memory`.

**`/mcp` shows it red or "failed to connect"** — usually a `PATH` issue. The registered command uses the absolute paths to `npx` and `node` resolved at register time. If you moved Node, re-run `npm run register`. Check the server log: `tail ~/.config/mcp-vault-memory/server.log`.

**Claude ignores the tools and reads filesystem instead** — `~/CLAUDE.md` is missing or didn't apply because you launched Claude Code from a directory outside `~`. Re-run `npm run init` and accept the CLAUDE.md prompt, or copy `templates/CLAUDE.md` to a parent directory of where you launch.

**`Ollama unreachable` / timeout** — check `ollama serve` is running and the model is pulled (`ollama list`). Increase `EMBED_TIMEOUT_MS` in `~/.config/mcp-vault-memory/config.json` if your hardware has cold starts.

**`reindex already in progress`** — a previous reindex crashed. Check for `embeddings.json.lock` in your vault's `.mcp-cache/`. Remove it if older than ~30 minutes.

**Hook never fires** — check `~/.config/mcp-vault-memory/hook.log`. Every Stop event leaves an entry with the decision and reason. If empty, run `npm run install-hooks` again.

**`tsx: command not found` during `npm run register`** — install dependencies: `npm install` in the repo root.

---

## Uninstall

```bash
npm run uninstall-hooks                    # remove the Stop hook
# Manual cleanup:
rm -rf ~/.config/mcp-vault-memory          # config + logs
# In each ~/.claude*/.claude.json, remove the "mcp-vault-memory" entry under mcpServers.
# In each ~/.claude*/commands/, remove vault.md, concise.md, verbose.md.
# Optionally delete the vault: rm -rf <vaultPath>
```

---

## Defaults

| | |
|-|-|
| Embeddings   | `mxbai-embed-large` (670MB, multilingual)              |
| Distillation | `qwen2.5:7b` (4.7GB)                                   |
| Storage      | JSON for vectors, SQLite (FTS5) for metadata + keyword |

Migrate vectors to SQLite + `sqlite-vec` if you grow past ~5k chunks.

---

## License

[MIT](LICENSE).
