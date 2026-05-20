# Migrating an Existing Open Brain to Project-Scoped Thoughts

This guide upgrades an existing Open Brain installation from one shared thought bucket to project-scoped memory.

After the migration:

- existing thoughts remain available under the `general` project
- new thoughts can be captured into a specific `project_id`
- searches can run in one project, across all projects, or project-first with global fallback
- agents can review and move legacy thoughts into projects over time

## Before You Start

You need:

- access to the Supabase project that stores your Open Brain data
- permission to run SQL in the Supabase SQL Editor
- the updated `open-brain-mcp` Edge Function from this branch
- a current copy of your existing `MCP_ACCESS_KEY`, `OPENROUTER_API_KEY`, `SUPABASE_URL`, and `SUPABASE_SERVICE_ROLE_KEY`

Do this during a quiet window if agents are actively writing to the same Open Brain.

## 1. Back Up Your Existing Data

In Supabase, open **Table Editor -> thoughts** and export the table as CSV.

For a SQL-level snapshot, run:

```sql
create table if not exists public.thoughts_backup_before_project_scopes as
select *
from public.thoughts;
```

Verify the backup count:

```sql
select
  (select count(*) from public.thoughts) as thoughts_count,
  (select count(*) from public.thoughts_backup_before_project_scopes) as backup_count;
```

The counts should match before continuing.

## 2. Run The Migration SQL

Open [`schemas/project-scoped-thoughts/schema.sql`](../schemas/project-scoped-thoughts/schema.sql), copy the full file, and run it in the Supabase SQL Editor.

The migration is designed for existing deployments. It:

- creates `public.projects`
- creates the default `general` project
- adds `thoughts.project_id`
- assigns existing thoughts to `general`, unless a row already has `metadata.project_id`
- replaces global fingerprint dedupe with project-scoped dedupe
- replaces `match_thoughts`
- replaces `upsert_thought`
- grants `service_role` permissions

## 3. Verify The Database

Run:

```sql
select id, name, description
from public.projects
order by id;
```

You should see at least:

```text
general | General | Cross-project personal knowledge...
```

Check that every thought has a project:

```sql
select project_id, count(*)
from public.thoughts
group by project_id
order by count(*) desc;
```

Check that no thought is missing a project:

```sql
select count(*) as missing_project_id
from public.thoughts
where project_id is null;
```

Expected result:

```text
0
```

## 4. Deploy The Updated MCP Server

Deploy the updated core MCP server from [server/index.ts](../server/index.ts) using the same process you used for the original install.

If you are using Supabase CLI, the command is typically:

```bash
supabase functions deploy open-brain-mcp
```

Then confirm your secrets are still set:

```bash
supabase secrets list
```

You should have:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `OPENROUTER_API_KEY`
- `MCP_ACCESS_KEY`

Optional:

- `OPEN_BRAIN_DEFAULT_PROJECT_ID`

If `OPEN_BRAIN_DEFAULT_PROJECT_ID` is not set, the MCP server defaults to `general`.

## 5. Smoke Test The MCP Tools

In an MCP-connected AI client, test:

```text
Use Open Brain list_projects.
```

Expected: a JSON list containing the `general` project.

Then test project-scoped search:

```text
Use Open Brain search_thoughts for "anything I recently saved" in project_id "general".
```

Then test global search:

```text
Use Open Brain search_thoughts for "anything I recently saved" with scope "global".
```

Then test capture into a project:

```text
Use Open Brain upsert_project to create project "open-brain" with repo URL "https://github.com/ivanpointer/OB1".
Use Open Brain capture_thought to save "Open Brain now supports project-scoped thoughts." into project_id "open-brain".
Use Open Brain search_thoughts for "project-scoped thoughts" in project_id "open-brain".
```

## 6. Create Your Known Projects

Create project records for scopes you expect agents to use.

Good project IDs are short, stable, lowercase strings:

- `general`
- `open-brain`
- `client-acme`
- `personal-site`
- `netrise`

Use `upsert_project` with as much context as you have:

```json
{
  "id": "open-brain",
  "name": "Open Brain",
  "description": "Personal fork and implementation work for OB1/Open Brain.",
  "source_repo_url": "https://github.com/ivanpointer/OB1",
  "source_repo_host": "github.com",
  "source_repo_owner": "ivanpointer",
  "source_repo_name": "OB1",
  "default_branch": "main"
}
```

Repo metadata is optional, but useful. It lets agents resolve the current project from a Git remote instead of guessing from a local path.

## 7. Reorganize Existing Thoughts

The migration intentionally leaves legacy thoughts in `general`. That is the safe default.

Use agents to review and move thoughts gradually:

```text
Use Open Brain list_thoughts with project_id "general" and limit 20.
Identify any thoughts that clearly belong to the Open Brain project.
Before moving anything, show me the thought IDs and your proposed destination project.
```

After review:

```text
Move these reviewed thought IDs to project_id "open-brain": [...]
```

The MCP server exposes:

- `move_thought_to_project` for one thought
- `move_thoughts_to_project` for a reviewed batch

Avoid asking an agent to move every legacy thought automatically. Keyword-only migration can misclassify general preferences, reusable lessons, and cross-project context.

## 8. Recommended Agent Behavior After Migration

For normal work, instruct agents to:

1. Resolve the current project from the repo URL when possible.
2. Use `list_projects` or `search_projects` if the scope is unclear.
3. Capture project-specific facts with `project_id`.
4. Capture reusable or personal facts in `general`.
5. Search with `scope: "project_then_global"` by default.
6. Use `scope: "global"` only when intentionally looking across projects.
7. Move legacy thoughts only after showing the proposed IDs and destinations.

Example instruction:

```text
When using Open Brain, first infer the current project from the Git remote. If a matching Open Brain project exists, use that project_id for captures and searches. Use project_then_global search when project-local search has no useful result. Store reusable cross-project knowledge in general. Do not move legacy general thoughts into a project without showing me the proposed thought IDs first.
```

## 9. Rollback Notes

The safest rollback is restoring from the backup table or exported CSV.

If you only need to stop using project scopes, set all thoughts back to `general`:

```sql
update public.thoughts
set project_id = 'general';
```

Then redeploy the previous MCP server version.

Avoid dropping the `projects` table or `project_id` column until you are sure no deployed server, dashboard, or integration expects them.

## 10. Troubleshooting

### `function match_thoughts(...) does not exist`

Redeploy the updated MCP server after running the SQL migration. The new server calls `match_thoughts` with `p_project_id` and `p_search_scope`.

### `permission denied for table projects`

Run the grant lines at the bottom of [`schema.sql`](../schemas/project-scoped-thoughts/schema.sql):

```sql
grant select, insert, update, delete on table public.projects to service_role;
grant select, insert, update, delete on table public.thoughts to service_role;
```

### Searches return nothing after migration

Check that existing thoughts were assigned to `general`:

```sql
select project_id, count(*)
from public.thoughts
group by project_id;
```

Then search with `project_id: "general"` or `scope: "global"`.

### Duplicate captures behave differently

This is expected. Deduplication is now scoped by `(project_id, content_fingerprint)`, so the same content can exist separately in two projects without merging their metadata.
