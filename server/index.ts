import "jsr:@supabase/functions-js/edge-runtime.d.ts";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPTransport } from "@hono/mcp";
import { Hono } from "hono";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const OPENROUTER_API_KEY = Deno.env.get("OPENROUTER_API_KEY")!;
const MCP_ACCESS_KEY = Deno.env.get("MCP_ACCESS_KEY")!;

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

type ThoughtMatch = {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
  project_id?: string | null;
  similarity: number;
  created_at: string;
};

type ThoughtRecord = {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
  project_id?: string | null;
  created_at: string;
  updated_at?: string | null;
};

type ProjectRecord = {
  id: string;
  name: string;
  description?: string | null;
  source_repo_url?: string | null;
  source_repo_host?: string | null;
  source_repo_owner?: string | null;
  source_repo_name?: string | null;
  default_branch?: string | null;
  metadata?: Record<string, unknown> | null;
  created_at?: string;
  updated_at?: string | null;
};

type SearchScope = "project" | "global" | "project_then_global";

const CITATION_BASE_URL =
  Deno.env.get("OPEN_BRAIN_CITATION_BASE_URL") || "https://openbrain.local/thoughts";
const DEFAULT_PROJECT_ID = normalizeProjectId(Deno.env.get("OPEN_BRAIN_DEFAULT_PROJECT_ID") || "general");

function normalizeProjectId(projectId?: string | null): string {
  const normalized = (projectId || "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalized || "general";
}

function normalizeSearchScope(scope?: string | null): SearchScope {
  if (scope === "global" || scope === "project" || scope === "project_then_global") return scope;
  return "project_then_global";
}

function projectLabel(projectId?: string | null): string {
  return projectId || "general";
}

function thoughtTitle(content: string, createdAt?: string): string {
  const firstLine = content.replace(/\s+/g, " ").trim().slice(0, 80);
  const datePrefix = createdAt ? new Date(createdAt).toLocaleDateString() : "Open Brain";
  return firstLine ? `${datePrefix} - ${firstLine}` : `${datePrefix} thought`;
}

function thoughtUrl(id: string): string {
  return `${CITATION_BASE_URL.replace(/\/$/, "")}/${id}`;
}

async function matchThoughts(
  query: string,
  {
    limit = 10,
    threshold = 0.5,
    projectId = DEFAULT_PROJECT_ID,
    scope = "project_then_global",
  }: { limit?: number; threshold?: number; projectId?: string; scope?: SearchScope } = {}
): Promise<{ rows: ThoughtMatch[]; searchedScope: SearchScope }> {
  const qEmb = await getEmbedding(query);
  const normalizedProjectId = normalizeProjectId(projectId);

  const run = async (searchScope: "project" | "global") => {
    const { data, error } = await supabase.rpc("match_thoughts", {
      query_embedding: qEmb,
      match_threshold: threshold,
      match_count: limit,
      filter: {},
      p_project_id: normalizedProjectId,
      p_search_scope: searchScope,
    });
    if (error) throw new Error(error.message);
    return ((data || []) as ThoughtMatch[]);
  };

  if (scope === "global") {
    return { rows: await run("global"), searchedScope: "global" };
  }

  const projectRows = await run("project");
  if (scope === "project" || projectRows.length > 0) {
    return { rows: projectRows, searchedScope: "project" };
  }

  return { rows: await run("global"), searchedScope: "global" };
}

async function getEmbedding(text: string): Promise<number[]> {
  const r = await fetch(`${OPENROUTER_BASE}/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/text-embedding-3-small",
      input: text,
    }),
  });
  if (!r.ok) {
    const msg = await r.text().catch(() => "");
    throw new Error(`OpenRouter embeddings failed: ${r.status} ${msg}`);
  }
  const d = await r.json();
  return d.data[0].embedding;
}

async function extractMetadata(text: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `Extract metadata from the user's captured thought. Return JSON with:
- "people": array of people mentioned (empty if none)
- "action_items": array of implied to-dos (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "type": one of "observation", "task", "idea", "reference", "person_note"
Only extract what's explicitly there.`,
        },
        { role: "user", content: text },
      ],
    }),
  });
  const d = await r.json();
  try {
    return JSON.parse(d.choices[0].message.content);
  } catch {
    return { topics: ["uncategorized"], type: "observation" };
  }
}

// --- MCP Server Setup ---

const server = new McpServer({
  name: "open-brain",
  version: "1.0.0",
});

// ChatGPT compatibility: restricted connector surfaces, company knowledge, and deep
// research look for exact read-only `search` and `fetch` tool shapes.
server.registerTool(
  "search",
  {
    title: "Search Open Brain",
    description:
      "Search Open Brain memories by meaning. Use this read-only compatibility tool when ChatGPT needs search/fetch-style access to stored thoughts.",
    annotations: {
      readOnlyHint: true,
    },
    inputSchema: {
      query: z.string().describe("The search query to run against Open Brain thoughts"),
      project_id: z.string().optional().describe("Project scope to search. Defaults to the configured default project, usually general."),
      scope: z.enum(["project", "global", "project_then_global"]).optional().describe("Search only the project, all projects, or project first with global fallback."),
    },
  },
  async ({ query, project_id, scope }) => {
    try {
      const { rows, searchedScope } = await matchThoughts(query, {
        threshold: 0.5,
        limit: 10,
        projectId: project_id,
        scope: normalizeSearchScope(scope),
      });

      const results = rows.map((t) => ({
        id: t.id,
        title: thoughtTitle(t.content, t.created_at),
        url: thoughtUrl(t.id),
        project_id: projectLabel(t.project_id),
      }));

      return {
        content: [{ type: "text" as const, text: JSON.stringify({ results, scope: searchedScope }) }],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "fetch",
  {
    title: "Fetch Open Brain Thought",
    description:
      "Fetch one Open Brain thought by ID after using search. Use this read-only compatibility tool to retrieve the full text and metadata for citation.",
    annotations: {
      readOnlyHint: true,
    },
    inputSchema: {
      id: z.string().describe("The Open Brain thought ID returned by the search tool"),
    },
  },
  async ({ id }) => {
    try {
      const { data, error } = await supabase
        .from("thoughts")
        .select("id, content, metadata, project_id, created_at, updated_at")
        .eq("id", id)
        .single();

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Fetch error: ${error.message}` }],
          isError: true,
        };
      }

      const thought = data as ThoughtRecord;
      const document = {
        id: thought.id,
        title: thoughtTitle(thought.content, thought.created_at),
        text: thought.content,
        url: thoughtUrl(thought.id),
        metadata: {
          ...thought.metadata,
          project_id: projectLabel(thought.project_id),
          created_at: thought.created_at,
          updated_at: thought.updated_at,
        },
      };

      return {
        content: [{ type: "text" as const, text: JSON.stringify(document) }],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 1: Semantic Search
server.registerTool(
  "search_thoughts",
  {
    title: "Search Thoughts",
    description:
      "Search captured thoughts by meaning. Use this when the user asks about a topic, person, or idea they've previously captured.",
    annotations: {
      readOnlyHint: true,
    },
    inputSchema: {
      query: z.string().describe("What to search for"),
      limit: z.number().optional().default(10),
      threshold: z.number().optional().default(0.5),
      project_id: z.string().optional().describe("Project scope to search. Defaults to the configured default project, usually general."),
      scope: z.enum(["project", "global", "project_then_global"]).optional().default("project_then_global").describe("Search only the project, all projects, or project first with global fallback."),
    },
  },
  async ({ query, limit, threshold, project_id, scope }) => {
    try {
      const { rows, searchedScope } = await matchThoughts(query, {
        threshold,
        limit,
        projectId: project_id,
        scope: normalizeSearchScope(scope),
      });

      if (!rows.length) {
        return {
          content: [{ type: "text" as const, text: `No thoughts found matching "${query}".` }],
        };
      }

      const results = rows.map(
        (
          t: ThoughtMatch,
          i: number
        ) => {
          const m = t.metadata || {};
          const parts = [
            `--- Result ${i + 1} (${(t.similarity * 100).toFixed(1)}% match) ---`,
            `Project: ${projectLabel(t.project_id)}`,
            `Captured: ${new Date(t.created_at).toLocaleDateString()}`,
            `Type: ${m.type || "unknown"}`,
          ];
          if (Array.isArray(m.topics) && m.topics.length)
            parts.push(`Topics: ${(m.topics as string[]).join(", ")}`);
          if (Array.isArray(m.people) && m.people.length)
            parts.push(`People: ${(m.people as string[]).join(", ")}`);
          if (Array.isArray(m.action_items) && m.action_items.length)
            parts.push(`Actions: ${(m.action_items as string[]).join("; ")}`);
          parts.push(`\n${t.content}`);
          return parts.join("\n");
        }
      );

      return {
        content: [
          {
            type: "text" as const,
            text: `Found ${rows.length} thought(s) in ${searchedScope} scope:\n\n${results.join("\n\n")}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 2: List Recent
server.registerTool(
  "list_thoughts",
  {
    title: "List Recent Thoughts",
    description:
      "List recently captured thoughts with optional filters by type, topic, person, or time range.",
    annotations: {
      readOnlyHint: true,
    },
    inputSchema: {
      limit: z.number().optional().default(10),
      type: z.string().optional().describe("Filter by type: observation, task, idea, reference, person_note"),
      topic: z.string().optional().describe("Filter by topic tag"),
      person: z.string().optional().describe("Filter by person mentioned"),
      days: z.number().optional().describe("Only thoughts from the last N days"),
      project_id: z.string().optional().describe("Project scope to list. Use all_projects=true to list across projects."),
      all_projects: z.boolean().optional().default(false).describe("When true, list thoughts across every project."),
    },
  },
  async ({ limit, type, topic, person, days, project_id, all_projects }) => {
    try {
      let q = supabase
        .from("thoughts")
        .select("id, content, metadata, project_id, created_at")
        .order("created_at", { ascending: false })
        .limit(limit);

      if (!all_projects) q = q.eq("project_id", normalizeProjectId(project_id || DEFAULT_PROJECT_ID));
      if (type) q = q.contains("metadata", { type });
      if (topic) q = q.contains("metadata", { topics: [topic] });
      if (person) q = q.contains("metadata", { people: [person] });
      if (days) {
        const since = new Date();
        since.setDate(since.getDate() - days);
        q = q.gte("created_at", since.toISOString());
      }

      const { data, error } = await q;

      if (error) {
        return {
          content: [{ type: "text" as const, text: `Error: ${error.message}` }],
          isError: true,
        };
      }

      if (!data || !data.length) {
        return { content: [{ type: "text" as const, text: "No thoughts found." }] };
      }

      const results = data.map(
        (
          t: { id?: string; content: string; metadata: Record<string, unknown>; project_id?: string | null; created_at: string },
          i: number
        ) => {
          const m = t.metadata || {};
          const tags = Array.isArray(m.topics) ? (m.topics as string[]).join(", ") : "";
          return `${i + 1}. [${new Date(t.created_at).toLocaleDateString()}] [${projectLabel(t.project_id)}] (${m.type || "??"}${tags ? " - " + tags : ""})${t.id ? `\n   ID: ${t.id}` : ""}\n   ${t.content}`;
        }
      );

      return {
        content: [
          {
            type: "text" as const,
            text: `${data.length} recent thought(s):\n\n${results.join("\n\n")}`,
          },
        ],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 3: Stats
server.registerTool(
  "thought_stats",
  {
    title: "Thought Statistics",
    description: "Get a summary of all captured thoughts: totals, types, top topics, and people.",
    annotations: {
      readOnlyHint: true,
    },
    inputSchema: {
      project_id: z.string().optional().describe("Project scope for stats. Defaults to the configured default project, usually general."),
      all_projects: z.boolean().optional().default(false).describe("When true, summarize thoughts across every project."),
    },
  },
  async ({ project_id, all_projects }) => {
    try {
      let countQuery = supabase
        .from("thoughts")
        .select("*", { count: "exact", head: true });
      let dataQuery = supabase
        .from("thoughts")
        .select("metadata, project_id, created_at")
        .order("created_at", { ascending: false });

      if (!all_projects) {
        const normalizedProjectId = normalizeProjectId(project_id || DEFAULT_PROJECT_ID);
        countQuery = countQuery.eq("project_id", normalizedProjectId);
        dataQuery = dataQuery.eq("project_id", normalizedProjectId);
      }

      const { count } = await countQuery;

      const { data } = await dataQuery;

      const types: Record<string, number> = {};
      const topics: Record<string, number> = {};
      const people: Record<string, number> = {};
      const projects: Record<string, number> = {};

      for (const r of data || []) {
        const row = r as { metadata?: Record<string, unknown> | null; project_id?: string | null };
        const m = (row.metadata || {}) as Record<string, unknown>;
        projects[projectLabel(row.project_id)] = (projects[projectLabel(row.project_id)] || 0) + 1;
        if (m.type) types[m.type as string] = (types[m.type as string] || 0) + 1;
        if (Array.isArray(m.topics))
          for (const t of m.topics) topics[t as string] = (topics[t as string] || 0) + 1;
        if (Array.isArray(m.people))
          for (const p of m.people) people[p as string] = (people[p as string] || 0) + 1;
      }

      const sort = (o: Record<string, number>): [string, number][] =>
        Object.entries(o)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10);

      const lines: string[] = [
        `Total thoughts: ${count}`,
        `Scope: ${all_projects ? "all projects" : projectLabel(project_id || DEFAULT_PROJECT_ID)}`,
        `Date range: ${
          data?.length
            ? new Date(data[data.length - 1].created_at).toLocaleDateString() +
              " → " +
              new Date(data[0].created_at).toLocaleDateString()
            : "N/A"
        }`,
        "",
        "Types:",
        ...sort(types).map(([k, v]) => `  ${k}: ${v}`),
      ];

      if (Object.keys(topics).length) {
        lines.push("", "Top topics:");
        for (const [k, v] of sort(topics)) lines.push(`  ${k}: ${v}`);
      }

      if (all_projects && Object.keys(projects).length) {
        lines.push("", "Projects:");
        for (const [k, v] of sort(projects)) lines.push(`  ${k}: ${v}`);
      }

      if (Object.keys(people).length) {
        lines.push("", "People mentioned:");
        for (const [k, v] of sort(people)) lines.push(`  ${k}: ${v}`);
      }

      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

// Tool 4: Capture Thought
server.registerTool(
  "capture_thought",
  {
    title: "Capture Thought",
    description:
      "Save a new thought to the Open Brain. Generates an embedding and extracts metadata automatically. Use this when the user wants to save something to their brain directly from any AI client — notes, insights, decisions, or migrated content from other systems.",
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    inputSchema: {
      content: z.string().describe("The thought to capture — a clear, standalone statement that will make sense when retrieved later by any AI"),
      project_id: z.string().optional().describe("Project this thought belongs to. Defaults to the configured default project, usually general."),
    },
  },
  async ({ content, project_id }) => {
    try {
      const normalizedProjectId = normalizeProjectId(project_id || DEFAULT_PROJECT_ID);
      const [embedding, metadata] = await Promise.all([
        getEmbedding(content),
        extractMetadata(content),
      ]);

      const { data: upsertResult, error: upsertError } = await supabase.rpc("upsert_thought", {
        p_content: content,
        p_payload: { metadata: { ...metadata, source: "mcp", project_id: normalizedProjectId } },
        p_project_id: normalizedProjectId,
      });

      if (upsertError) {
        return {
          content: [{ type: "text" as const, text: `Failed to capture: ${upsertError.message}` }],
          isError: true,
        };
      }

      const thoughtId = upsertResult?.id;
      const { error: embError } = await supabase
        .from("thoughts")
        .update({ embedding })
        .eq("id", thoughtId);

      if (embError) {
        return {
          content: [{ type: "text" as const, text: `Failed to save embedding: ${embError.message}` }],
          isError: true,
        };
      }

      const meta = metadata as Record<string, unknown>;
      let confirmation = `Captured as ${meta.type || "thought"} in ${normalizedProjectId}`;
      if (Array.isArray(meta.topics) && meta.topics.length)
        confirmation += ` — ${(meta.topics as string[]).join(", ")}`;
      if (Array.isArray(meta.people) && meta.people.length)
        confirmation += ` | People: ${(meta.people as string[]).join(", ")}`;
      if (Array.isArray(meta.action_items) && meta.action_items.length)
        confirmation += ` | Actions: ${(meta.action_items as string[]).join("; ")}`;

      return {
        content: [{ type: "text" as const, text: confirmation }],
      };
    } catch (err: unknown) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "list_projects",
  {
    title: "List Projects",
    description:
      "List Open Brain projects. Use this before capture or search when you need to choose a project-specific memory scope.",
    annotations: {
      readOnlyHint: true,
    },
    inputSchema: {
      limit: z.number().optional().default(50),
    },
  },
  async ({ limit }) => {
    try {
      const { data, error } = await supabase
        .from("projects")
        .select("id, name, description, source_repo_url, source_repo_host, source_repo_owner, source_repo_name, default_branch, metadata, created_at, updated_at")
        .order("id", { ascending: true })
        .limit(limit);
      if (error) {
        return { content: [{ type: "text" as const, text: `Project list error: ${error.message}` }], isError: true };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify({ projects: data || [] }) }] };
    } catch (err: unknown) {
      return { content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }], isError: true };
    }
  }
);

server.registerTool(
  "search_projects",
  {
    title: "Search Projects",
    description:
      "Search project names, descriptions, and source repo metadata to pick the right Open Brain project scope.",
    annotations: {
      readOnlyHint: true,
    },
    inputSchema: {
      query: z.string().describe("Project name, description text, repo URL, owner, or repo name to match."),
      limit: z.number().optional().default(10),
    },
  },
  async ({ query, limit }) => {
    try {
      const term = `%${query.trim()}%`;
      const { data, error } = await supabase
        .from("projects")
        .select("id, name, description, source_repo_url, source_repo_host, source_repo_owner, source_repo_name, default_branch, metadata, created_at, updated_at")
        .or(`id.ilike.${term},name.ilike.${term},description.ilike.${term},source_repo_url.ilike.${term},source_repo_owner.ilike.${term},source_repo_name.ilike.${term}`)
        .order("id", { ascending: true })
        .limit(limit);
      if (error) {
        return { content: [{ type: "text" as const, text: `Project search error: ${error.message}` }], isError: true };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify({ projects: data || [] }) }] };
    } catch (err: unknown) {
      return { content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }], isError: true };
    }
  }
);

server.registerTool(
  "upsert_project",
  {
    title: "Upsert Project",
    description:
      "Create or update an Open Brain project scope, including optional repository metadata agents can use for future scope resolution.",
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      id: z.string().describe("Stable project id, for example general, open-brain, or client-acme."),
      name: z.string().optional().describe("Human-readable project name. Defaults to the id."),
      description: z.string().optional(),
      source_repo_url: z.string().optional(),
      source_repo_host: z.string().optional(),
      source_repo_owner: z.string().optional(),
      source_repo_name: z.string().optional(),
      default_branch: z.string().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    },
  },
  async ({ id, name, description, source_repo_url, source_repo_host, source_repo_owner, source_repo_name, default_branch, metadata }) => {
    try {
      const normalizedId = normalizeProjectId(id);
      const payload: ProjectRecord = {
        id: normalizedId,
        name: name?.trim() || normalizedId,
        description: description || null,
        source_repo_url: source_repo_url || null,
        source_repo_host: source_repo_host || null,
        source_repo_owner: source_repo_owner || null,
        source_repo_name: source_repo_name || null,
        default_branch: default_branch || null,
        metadata: metadata || {},
      };
      const { data, error } = await supabase.from("projects").upsert(payload, { onConflict: "id" }).select("*").single();
      if (error) {
        return { content: [{ type: "text" as const, text: `Project upsert error: ${error.message}` }], isError: true };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    } catch (err: unknown) {
      return { content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }], isError: true };
    }
  }
);

server.registerTool(
  "move_thought_to_project",
  {
    title: "Move Thought To Project",
    description:
      "Move one existing thought into a project after reviewing it. Useful for reorganizing migrated or legacy thoughts from the general project.",
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      thought_id: z.string().describe("Thought id to move."),
      project_id: z.string().describe("Destination project id."),
      project_name: z.string().optional().describe("Optional name to create the project if it does not exist."),
    },
  },
  async ({ thought_id, project_id, project_name }) => {
    try {
      const normalizedProjectId = normalizeProjectId(project_id);
      await supabase.from("projects").upsert({
        id: normalizedProjectId,
        name: project_name?.trim() || normalizedProjectId,
      }, { onConflict: "id" });

      const { data, error } = await supabase
        .from("thoughts")
        .update({
          project_id: normalizedProjectId,
        })
        .eq("id", thought_id)
        .select("id, project_id")
        .single();

      if (error) {
        return { content: [{ type: "text" as const, text: `Move error: ${error.message}` }], isError: true };
      }

      return { content: [{ type: "text" as const, text: `Moved thought ${data.id} to project ${data.project_id}.` }] };
    } catch (err: unknown) {
      return { content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }], isError: true };
    }
  }
);

server.registerTool(
  "move_thoughts_to_project",
  {
    title: "Move Thoughts To Project",
    description:
      "Move several reviewed thoughts into a project. Use this after listing or searching legacy general thoughts and deciding they belong together.",
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      thought_ids: z.array(z.string()).min(1).describe("Thought ids to move."),
      project_id: z.string().describe("Destination project id."),
      project_name: z.string().optional().describe("Optional name to create the project if it does not exist."),
    },
  },
  async ({ thought_ids, project_id, project_name }) => {
    try {
      const normalizedProjectId = normalizeProjectId(project_id);
      await supabase.from("projects").upsert({
        id: normalizedProjectId,
        name: project_name?.trim() || normalizedProjectId,
      }, { onConflict: "id" });

      const { data, error } = await supabase
        .from("thoughts")
        .update({
          project_id: normalizedProjectId,
        })
        .in("id", thought_ids)
        .select("id");

      if (error) {
        return { content: [{ type: "text" as const, text: `Bulk move error: ${error.message}` }], isError: true };
      }

      return { content: [{ type: "text" as const, text: `Moved ${(data || []).length} thought(s) to project ${normalizedProjectId}.` }] };
    } catch (err: unknown) {
      return { content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }], isError: true };
    }
  }
);

// --- Hono App with Auth + CORS ---

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-brain-key, accept, mcp-session-id, mcp-protocol-version, last-event-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS, DELETE",
};

const app = new Hono();

// CORS preflight — required for browser/Electron-based clients (Claude Desktop, claude.ai)
app.options("*", (c) => {
  return c.text("ok", 200, corsHeaders);
});

app.all("*", async (c) => {
  // Accept access key via header OR URL query parameter
  const provided = c.req.header("x-brain-key") || new URL(c.req.url).searchParams.get("key");
  if (!provided || provided !== MCP_ACCESS_KEY) {
    return c.json({ error: "Invalid or missing access key" }, 401, corsHeaders);
  }

  // Fix: Claude Desktop connectors don't send the Accept header that
  // StreamableHTTPTransport requires. Build a patched request if missing.
  // See: https://github.com/NateBJones-Projects/OB1/issues/33
  if (!c.req.header("accept")?.includes("text/event-stream")) {
    const headers = new Headers(c.req.raw.headers);
    headers.set("Accept", "application/json, text/event-stream");
    const patched = new Request(c.req.raw.url, {
      method: c.req.raw.method,
      headers,
      body: c.req.raw.body,
      // @ts-ignore -- duplex required for streaming body in Deno
      duplex: "half",
    });
    Object.defineProperty(c.req, "raw", { value: patched, writable: true });
  }

  const transport = new StreamableHTTPTransport();
  await server.connect(transport);
  return transport.handleRequest(c);
});

Deno.serve(app.fetch);
