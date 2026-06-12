#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  analyzeUpdateRisk,
  checkProjectUpdate,
  defaultDbPath,
  defaultScanRoots,
  getDashboardStats,
  importScanResult,
  listBackups,
  listLogs,
  listProjects,
  openDb,
  safeUpdateProject,
  scanProjects,
} from "./local-ai-ops-core.mjs";

const server = new McpServer({
  name: "local-ai-ops-desktop",
  version: "0.1.0",
});

function jsonResult(data) {
  const text = JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text", text }],
    structuredContent: Array.isArray(data) ? { items: data } : data,
  };
}

function withDb(handler) {
  return async (args) => {
    const db = openDb(args?.dbPath);
    try {
      return jsonResult(await handler(args || {}, db));
    } finally {
      db.close();
    }
  };
}

const projectSelector = {
  projectId: z.number().int().positive().optional().describe("Imported project id."),
  path: z.string().optional().describe("Imported project path. Used when projectId is not provided."),
  dbPath: z.string().optional().describe("Optional SQLite DB path. Defaults to LOCAL_AI_OPS_DB or the desktop app DB."),
};

server.registerTool(
  "get_dashboard_stats",
  {
    title: "Get Dashboard Stats",
    description: "Read Local AI Ops dashboard counters from the SQLite database.",
    inputSchema: {
      dbPath: z.string().optional().describe("Optional SQLite DB path."),
    },
  },
  withDb((_, db) => getDashboardStats(db)),
);

server.registerTool(
  "get_default_scan_roots",
  {
    title: "Get Default Scan Roots",
    description: "Return existing default Windows folders used for Git project scans.",
    inputSchema: {},
  },
  async () => jsonResult({ dbPath: defaultDbPath(), roots: defaultScanRoots() }),
);

server.registerTool(
  "scan_projects",
  {
    title: "Scan Projects",
    description: "Scan folders for Git repositories, detect GitHub remotes, project types, branch, commit, and dirty state.",
    inputSchema: {
      roots: z.array(z.string()).optional().describe("Folders to scan. Defaults to common local project folders."),
      maxDepth: z.number().int().min(0).max(12).default(5).describe("Maximum recursion depth."),
      excludes: z.array(z.string()).optional().describe("Folder names to skip."),
      dbPath: z.string().optional().describe("Optional SQLite DB path."),
    },
  },
  withDb((args, db) => scanProjects(args, db)),
);

server.registerTool(
  "import_scan_result",
  {
    title: "Import Scan Result",
    description: "Import a scan_results row into managed projects.",
    inputSchema: {
      scanId: z.number().int().positive().describe("scan_results.id to import."),
      dbPath: z.string().optional().describe("Optional SQLite DB path."),
    },
  },
  withDb((args, db) => importScanResult(args.scanId, db)),
);

server.registerTool(
  "list_projects",
  {
    title: "List Projects",
    description: "List imported projects.",
    inputSchema: {
      dbPath: z.string().optional().describe("Optional SQLite DB path."),
    },
  },
  withDb((_, db) => listProjects(db)),
);

server.registerTool(
  "check_project_update",
  {
    title: "Check Project Update",
    description: "Run Git status/fetch for a managed project and update its ahead/behind/dirty status.",
    inputSchema: projectSelector,
  },
  withDb((args, db) => checkProjectUpdate(args, db)),
);

server.registerTool(
  "analyze_update_risk",
  {
    title: "Analyze Update Risk",
    description: "Run rule-based update risk analysis from upstream commits and changed files.",
    inputSchema: projectSelector,
  },
  withDb((args, db) => analyzeUpdateRisk(args, db)),
);

server.registerTool(
  "safe_update_project",
  {
    title: "Safe Update Project",
    description: "Create a backup and run git pull --ff-only. Dirty projects require dirtyStrategy=move or overwrite.",
    inputSchema: {
      ...projectSelector,
      dirtyStrategy: z.enum(["reject", "move", "overwrite"]).default("reject").describe("How to handle local changes before update."),
    },
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  withDb((args, db) => safeUpdateProject(args, db)),
);

server.registerTool(
  "list_logs",
  {
    title: "List Logs",
    description: "List recent scan/check/analyze/update logs.",
    inputSchema: {
      limit: z.number().int().min(1).max(500).default(100),
      dbPath: z.string().optional().describe("Optional SQLite DB path."),
    },
  },
  withDb((args, db) => listLogs(args, db)),
);

server.registerTool(
  "list_backups",
  {
    title: "List Backups",
    description: "List backups recorded for a managed project.",
    inputSchema: projectSelector,
  },
  withDb((args, db) => listBackups(args, db)),
);

const transport = new StdioServerTransport();
await server.connect(transport);
