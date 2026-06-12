import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function run(cwd, command, args) {
  return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const root = mkdtempSync(join(tmpdir(), "local-ai-ops-mcp-"));
const repo = join(root, "demo-mcp-github-project");
const dbPath = join(root, "mcp.sqlite3");

mkdirSync(repo);
run(repo, "git", ["init"]);
run(repo, "git", ["config", "user.email", "mcp@example.com"]);
run(repo, "git", ["config", "user.name", "MCP Smoke"]);
writeFileSync(join(repo, "README.md"), "# Demo MCP\n");
writeFileSync(join(repo, "package.json"), "{\"scripts\":{\"test\":\"echo ok\"}}\n");
run(repo, "git", ["add", "."]);
run(repo, "git", ["commit", "-m", "initial"]);
run(repo, "git", ["remote", "add", "origin", "https://github.com/example/demo-mcp-github-project.git"]);

const client = new Client({ name: "local-ai-ops-mcp-smoke", version: "0.1.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [resolve("scripts/mcp-server.mjs")],
  cwd: process.cwd(),
  stderr: "pipe",
  env: { ...process.env, LOCAL_AI_OPS_DB: dbPath },
});

await client.connect(transport);
try {
  const tools = await client.listTools();
  const names = new Set(tools.tools.map((tool) => tool.name));
  for (const name of ["scan_projects", "import_scan_result", "check_project_update", "list_logs"]) {
    if (!names.has(name)) throw new Error(`Missing MCP tool: ${name}`);
  }

  const scan = await client.callTool({ name: "scan_projects", arguments: { roots: [root], maxDepth: 2, dbPath } });
  const scanRows = JSON.parse(scan.content[0].text);
  if (scanRows.length !== 1) throw new Error(`Expected one scan result, got ${scanRows.length}`);

  const imported = await client.callTool({ name: "import_scan_result", arguments: { scanId: scanRows[0].id ?? 1, dbPath } });
  const project = JSON.parse(imported.content[0].text);
  if (!project.id) throw new Error("Import did not return a project id.");

  const status = await client.callTool({ name: "check_project_update", arguments: { projectId: project.id, dbPath } });
  const parsedStatus = JSON.parse(status.content[0].text);
  if (!["no_upstream", "up_to_date", "dirty", "dirty_update_available", "ahead", "update_available"].includes(parsedStatus.status)) {
    throw new Error(`Unexpected status: ${parsedStatus.status}`);
  }

  const logs = await client.callTool({ name: "list_logs", arguments: { limit: 20, dbPath } });
  const parsedLogs = JSON.parse(logs.content[0].text);
  if (parsedLogs.length < 2) throw new Error("Expected MCP logs to be written.");

  console.log(JSON.stringify({
    ok: true,
    toolCount: tools.tools.length,
    repo,
    dbPath,
    projectId: project.id,
    status: parsedStatus.status,
    logs: parsedLogs.length,
  }, null, 2));
} finally {
  await client.close();
}
