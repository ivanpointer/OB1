# Project-Scoped Thoughts

Adds first-class project scopes to the core `thoughts` table.

Use this when one Open Brain contains memories for multiple codebases, clients, workflows, or personal domains and agents need project-local recall before falling back to global memory.

## What It Adds

- `projects` table with optional repo metadata
- `thoughts.project_id`, defaulting to `general`
- project-scoped content fingerprint dedupe
- project-aware `match_thoughts`
- project-aware `upsert_thought`

Existing thoughts are assigned to `general` during migration. Agents can then review legacy thoughts and move them into specific projects with the MCP tools.

## Migration

Run [`schema.sql`](./schema.sql) in the Supabase SQL editor.

For a step-by-step upgrade of an existing installation, see [Migrating an Existing Open Brain to Project-Scoped Thoughts](../../docs/project-scoped-thoughts-migration.md).

After deploying the updated MCP server, use this workflow:

1. Call `list_projects` to confirm `general` exists.
2. Call `upsert_project` for known projects, including repo metadata when available.
3. Call `list_thoughts` with `project_id: "general"` to review legacy thoughts.
4. Call `move_thought_to_project` or `move_thoughts_to_project` after deciding a thought belongs to a project.
5. Use `search_thoughts` with `scope: "project_then_global"` during normal work.

Do not bulk move all legacy thoughts by keyword without review. Keeping uncertain memories in `general` is safer than mis-scoping them.
