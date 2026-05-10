---
description: Save session checkpoint to the vault — call before /clear or /exit
---

Save a checkpoint of this session to `mcp-vault-memory` using the `save_session_state` tool.

Infer the project name from the current working directory (last 2 path segments, e.g. `ecash/fedimint` from `~/Downloads/ecash/fedimint`).

Infer these fields from the conversation we just had:

- **current_feature** — what we worked on, in 1-3 lines.
- **next_steps** — concrete pending items, as a short list. Empty if none.
- **decisions** — technical decisions made and *why*. One line each. Skip if none.
- **architecture** — only if a structural choice was made (new module, new dependency, new pattern). Skip otherwise.
- **blockers** — things stuck on something external (PR review, CI, third-party). Skip if none.

After saving, reply with **one line**: "Checkpoint saved: <project>" plus the slots that were written. Then suggest the natural next action (e.g. "next session: load_project_context to resume"). No headers, no narrative.

If the conversation has nothing worth saving (just casual back-and-forth), reply "Nothing substantive to checkpoint." and do not call the tool.
