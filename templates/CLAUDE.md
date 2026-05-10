# Use mcp-vault-memory before built-in memory

For any question about past work, sessions, decisions, or projects, query `mcp-vault-memory` first — it has the user's full distilled history across every Claude Code account.

Triggers:
- "el último / la última vez / latest / yesterday" → `list_sessions`
- PR numbers, issue numbers, function names, error messages → `keyword_search`
- Decisions, design, "ever / how did I / qué decisiones" → `query_knowledge`
- User names a project → `load_project_context`
- "guardá / save / I'm done / cerremos" → `save_session_state`

Don't read random files, run `git log`, or ask "in which project?" before searching the vault.
