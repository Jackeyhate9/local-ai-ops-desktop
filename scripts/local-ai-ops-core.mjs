import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_EXCLUDES = [
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "AppData",
  "Windows",
  "Program Files",
  "Program Files (x86)",
  ".cache",
  ".conda",
  ".gradle",
  "target",
  "dist",
  "build",
];

export function defaultDbPath() {
  if (process.env.LOCAL_AI_OPS_DB) return resolve(process.env.LOCAL_AI_OPS_DB);
  const base = process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || process.cwd();
  return join(base, "local-ai-ops-desktop", "local-ai-ops.sqlite3");
}

export function openDb(dbPath = defaultDbPath()) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  initDb(db);
  return db;
}

export function initDb(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      remote_url TEXT,
      git_platform TEXT NOT NULL,
      project_type TEXT NOT NULL,
      branch TEXT,
      current_commit TEXT,
      status TEXT NOT NULL,
      risk_level TEXT NOT NULL DEFAULT 'unknown',
      test_command TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scan_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      remote_url TEXT,
      git_platform TEXT NOT NULL,
      project_type TEXT NOT NULL,
      branch TEXT,
      "commit" TEXT,
      dirty INTEGER NOT NULL,
      imported INTEGER NOT NULL,
      scanned_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS update_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      command TEXT,
      stdout TEXT,
      stderr TEXT,
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      backup_path TEXT NOT NULL,
      previous_commit TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

export function now() {
  return new Date().toISOString();
}

export function run(cwd, command, args, timeoutMs = 120000) {
  const started = Date.now();
  try {
    const stdout = execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    });
    return { ok: true, status: 0, command: `${command} ${args.join(" ")}`, stdout: stdout.trim(), stderr: "", duration_ms: Date.now() - started };
  } catch (error) {
    return {
      ok: false,
      status: error.status ?? 1,
      command: `${command} ${args.join(" ")}`,
      stdout: String(error.stdout || "").trim(),
      stderr: String(error.stderr || error.message || "").trim(),
      duration_ms: Date.now() - started,
    };
  }
}

export function git(cwd, args, timeoutMs = 120000) {
  const result = run(cwd, "git", args, timeoutMs);
  if (!result.ok) throw new Error(result.stderr || result.stdout || `git ${args.join(" ")} failed`);
  return result.stdout;
}

export function getDashboardStats(db = openDb()) {
  const one = (sql) => db.prepare(sql).get();
  return {
    imported_projects: one("SELECT COUNT(*) AS count FROM projects").count,
    scan_results: one("SELECT COUNT(*) AS count FROM scan_results").count,
    update_available: one("SELECT COUNT(*) AS count FROM projects WHERE status IN ('update_available','dirty_update_available')").count,
    risky_projects: one("SELECT COUNT(*) AS count FROM projects WHERE risk_level='high'").count,
    last_scan_at: one("SELECT MAX(scanned_at) AS value FROM scan_results").value,
  };
}

export function defaultScanRoots() {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const roots = home ? [join(home, "Desktop"), join(home, "Documents"), join(home, "Downloads")] : [];
  return [...roots, "D:\\AI", "D:\\Projects", "D:\\Github"].filter((path) => existsSync(path));
}

export function scanProjects({ roots, maxDepth = 5, excludes = DEFAULT_EXCLUDES } = {}, db = openDb()) {
  const normalizedRoots = (roots?.length ? roots : defaultScanRoots()).map((path) => resolve(path));
  const excludeSet = new Set(excludes.map((item) => item.toLowerCase()));
  const found = [];
  for (const root of normalizedRoots) {
    if (!existsSync(root)) continue;
    walk(root, 0, maxDepth, excludeSet, (projectPath) => {
      const result = inspectGitProject(projectPath, db);
      upsertScanResult(db, result);
      found.push(result);
    });
  }
  writeLog(db, null, "scan", "success", null, "", "", `MCP scanned ${found.length} projects`, 0);
  return found;
}

function walk(dir, depth, maxDepth, excludeSet, onProject) {
  if (depth > maxDepth) return;
  const name = dir.split(/[\\/]/).pop() || "";
  if (excludeSet.has(name.toLowerCase())) return;
  if (existsSync(join(dir, ".git"))) {
    onProject(dir);
    return;
  }
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) walk(join(dir, entry.name), depth + 1, maxDepth, excludeSet, onProject);
  }
}

export function inspectGitProject(projectPath, db = openDb()) {
  const path = resolve(projectPath);
  const status = checkGitStatus(path, { fetch: false });
  return {
    id: null,
    name: repoDisplayName(status.remote_url) || path.split(/[\\/]/).pop() || "project",
    path,
    remote_url: status.remote_url,
    git_platform: gitPlatform(status.remote_url),
    project_type: detectProjectType(path),
    branch: status.branch,
    commit: status.current_commit,
    dirty: status.dirty,
    imported: db.prepare("SELECT COUNT(*) AS count FROM projects WHERE path=?").get(path).count > 0,
    scanned_at: now(),
  };
}

export function importScanResult(scanId, db = openDb()) {
  const scan = db.prepare('SELECT * FROM scan_results WHERE id=?').get(scanId);
  if (!scan) throw new Error(`scan_result not found: ${scanId}`);
  db.prepare(`
    INSERT INTO projects (name,path,remote_url,git_platform,project_type,branch,current_commit,status,risk_level,updated_at)
    VALUES (@name,@path,@remote_url,@git_platform,@project_type,@branch,@commit,'imported','unknown',@updated_at)
    ON CONFLICT(path) DO UPDATE SET
      name=excluded.name,
      remote_url=excluded.remote_url,
      git_platform=excluded.git_platform,
      project_type=excluded.project_type,
      branch=excluded.branch,
      current_commit=excluded.current_commit,
      updated_at=excluded.updated_at
  `).run({
    name: scan.name,
    path: scan.path,
    remote_url: scan.remote_url,
    git_platform: scan.git_platform,
    project_type: scan.project_type,
    branch: scan.branch,
    commit: scan.commit,
    updated_at: now(),
  });
  db.prepare("UPDATE scan_results SET imported=1 WHERE id=?").run(scanId);
  const project = db.prepare("SELECT * FROM projects WHERE path=?").get(scan.path);
  writeLog(db, project.id, "import", "success", null, "", "", "MCP imported scan result", 0);
  return project;
}

export function listProjects(db = openDb()) {
  return db.prepare("SELECT * FROM projects ORDER BY updated_at DESC").all();
}

export function checkProjectUpdate({ projectId, path }, db = openDb()) {
  const project = resolveProject({ projectId, path }, db);
  const status = checkGitStatus(project.path, { fetch: true });
  db.prepare("UPDATE projects SET remote_url=?,git_platform=?,branch=?,current_commit=?,status=?,updated_at=? WHERE id=?")
    .run(status.remote_url, status.git_platform, status.branch, status.current_commit, status.status, now(), project.id);
  writeLog(db, project.id, "check", "success", "git fetch/status", JSON.stringify(status), "", "MCP checked project update status", 0);
  return status;
}

export function checkGitStatus(projectPath, { fetch = true } = {}) {
  const path = resolve(projectPath);
  git(path, ["rev-parse", "--is-inside-work-tree"], 10000);
  const remote_url = optionalGit(path, ["config", "--get", "remote.origin.url"]);
  const branch = optionalGit(path, ["branch", "--show-current"]);
  const head = optionalGit(path, ["rev-parse", "HEAD"]);
  const dirty = Boolean(optionalGit(path, ["status", "--porcelain"]));
  if (fetch) run(path, "git", ["fetch", "--prune"], 60000);
  const upstream = run(path, "git", ["rev-parse", "@{u}"], 10000);
  if (!upstream.ok) {
    return gitStatus("no_upstream", remote_url, branch, head, dirty, 0, 0);
  }
  const counts = git(path, ["rev-list", "--left-right", "--count", "HEAD...@{u}"], 10000).split(/\s+/).map((n) => Number(n));
  const ahead = counts[0] || 0;
  const behind = counts[1] || 0;
  if (dirty) return gitStatus(behind > 0 ? "dirty_update_available" : "dirty", remote_url, branch, head, true, ahead, behind);
  if (ahead > 0 && behind > 0) return gitStatus("diverged", remote_url, branch, head, false, ahead, behind);
  if (behind > 0) return gitStatus("update_available", remote_url, branch, head, false, ahead, behind);
  if (ahead > 0) return gitStatus("ahead", remote_url, branch, head, false, ahead, behind);
  return gitStatus("up_to_date", remote_url, branch, head, false, ahead, behind);
}

export function analyzeUpdateRisk({ projectId, path }, db = openDb()) {
  const project = resolveProject({ projectId, path }, db);
  const status = checkGitStatus(project.path, { fetch: true });
  const files = status.behind > 0 ? optionalGit(project.path, ["diff", "--name-only", "HEAD..@{u}"]).split(/\r?\n/).filter(Boolean) : [];
  const commits = status.behind > 0 ? optionalGit(project.path, ["log", "HEAD..@{u}", "--oneline", "-30"]).split(/\r?\n/).filter(Boolean) : [];
  let risk_level = "low";
  const lower = files.map((file) => file.toLowerCase());
  if (status.dirty || status.status === "diverged") risk_level = "high";
  else if (lower.some((file) => ["auth", "api", "provider", "config", "database", "migration"].some((key) => file.includes(key)))) risk_level = "high";
  else if (lower.some((file) => ["requirements.txt", "pyproject.toml", "package.json", "docker-compose.yml", "compose.yml", "dockerfile"].some((key) => file.endsWith(key)))) risk_level = "medium";
  const analysis = {
    risk_level,
    summary: `规则分析：${commits.length} 个提交，${files.length} 个文件变更。`,
    major_changes: commits.slice(0, 8),
    affected_modules: files.slice(0, 20),
    backup_suggestions: ["更新前备份 .env、config、data、database、user_data。"],
    test_suggestions: ["更新后运行项目自带测试或启动命令。"],
    should_update: risk_level !== "high",
  };
  db.prepare("UPDATE projects SET risk_level=?,updated_at=? WHERE id=?").run(risk_level, now(), project.id);
  writeLog(db, project.id, "analyze", "success", null, JSON.stringify(analysis), "", analysis.summary, 0);
  return analysis;
}

export function safeUpdateProject({ projectId, path, dirtyStrategy = "reject" }, db = openDb()) {
  const project = resolveProject({ projectId, path }, db);
  const status = checkGitStatus(project.path, { fetch: true });
  if (status.status === "diverged") throw new Error("Project branch has diverged from upstream. Resolve manually before safe update.");
  if (status.dirty && !["move", "overwrite"].includes(dirtyStrategy)) {
    throw new Error("项目有本地修改，请传入 dirtyStrategy=move 或 dirtyStrategy=overwrite。");
  }
  const backup = createBackup(db, project, status.current_commit || "");
  if (status.dirty && dirtyStrategy === "move") moveDirtyChanges(db, project, backup.backup_path);
  if (status.dirty && dirtyStrategy === "overwrite") discardDirtyChanges(db, project);
  const pull = run(project.path, "git", ["pull", "--ff-only"], 120000);
  writeLog(db, project.id, "update", pull.ok ? "success" : "fail", pull.command, pull.stdout, pull.stderr, "MCP git pull --ff-only", pull.duration_ms);
  if (!pull.ok) throw new Error(pull.stderr || pull.stdout || "git pull failed");
  const next = checkGitStatus(project.path, { fetch: false });
  db.prepare("UPDATE projects SET status='updated',current_commit=?,updated_at=? WHERE id=?").run(next.current_commit, now(), project.id);
  return { message: "Updated", backup, status: next };
}

function createBackup(db, project, previousCommit) {
  const root = join(process.env.LOCALAPPDATA || process.cwd(), "local-ai-ops-desktop", "backups", `${project.name}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  for (const name of [".env", "config", "configs", "data", "database", "user_data"]) {
    const source = join(project.path, name);
    if (existsSync(source)) copyRecursive(source, join(root, name));
  }
  const record = { project_id: project.id, backup_path: root, previous_commit: previousCommit, created_at: now() };
  db.prepare("INSERT INTO backups (project_id,backup_path,previous_commit,created_at) VALUES (@project_id,@backup_path,@previous_commit,@created_at)").run(record);
  return { id: db.prepare("SELECT last_insert_rowid() AS id").get().id, ...record };
}

function moveDirtyChanges(db, project, backupPath) {
  const dirtyDir = join(backupPath, "dirty_changes");
  mkdirSync(dirtyDir, { recursive: true });
  const status = run(project.path, "git", ["status", "--porcelain"], 30000);
  writeFileSync(join(dirtyDir, "git-status.txt"), status.stdout);
  const files = new Set();
  for (const args of [["ls-files", "--modified", "--others", "--exclude-standard", "-z"], ["diff", "--name-only", "--cached", "-z"]]) {
    const result = run(project.path, "git", args, 30000);
    for (const rel of result.stdout.split("\0").map((item) => item.trim()).filter(Boolean)) files.add(rel);
  }
  for (const rel of files) {
    const source = join(project.path, rel);
    if (existsSync(source)) copyRecursive(source, join(dirtyDir, rel));
  }
  resetAndClean(db, project, "Moved dirty changes into backup");
}

function discardDirtyChanges(db, project) {
  resetAndClean(db, project, "Discarded dirty changes");
}

function resetAndClean(db, project, summary) {
  const reset = run(project.path, "git", ["reset", "--hard", "HEAD"], 120000);
  writeLog(db, project.id, "update", reset.ok ? "success" : "fail", reset.command, reset.stdout, reset.stderr, `${summary}: reset`, reset.duration_ms);
  if (!reset.ok) throw new Error(reset.stderr || reset.stdout);
  const clean = run(project.path, "git", ["clean", "-fd"], 120000);
  writeLog(db, project.id, "update", clean.ok ? "success" : "fail", clean.command, clean.stdout, clean.stderr, `${summary}: clean`, clean.duration_ms);
  if (!clean.ok) throw new Error(clean.stderr || clean.stdout);
}

export function listLogs({ limit = 100 } = {}, db = openDb()) {
  return db.prepare(`
    SELECT l.*, p.name AS project_name
    FROM update_logs l LEFT JOIN projects p ON p.id=l.project_id
    ORDER BY l.id DESC LIMIT ?
  `).all(limit);
}

export function listBackups({ projectId, path }, db = openDb()) {
  const project = resolveProject({ projectId, path }, db);
  return db.prepare("SELECT * FROM backups WHERE project_id=? ORDER BY id DESC").all(project.id);
}

function upsertScanResult(db, r) {
  db.prepare(`
    INSERT INTO scan_results (name,path,remote_url,git_platform,project_type,branch,"commit",dirty,imported,scanned_at)
    VALUES (@name,@path,@remote_url,@git_platform,@project_type,@branch,@commit,@dirty,@imported,@scanned_at)
    ON CONFLICT(path) DO UPDATE SET
      name=excluded.name,
      remote_url=excluded.remote_url,
      git_platform=excluded.git_platform,
      project_type=excluded.project_type,
      branch=excluded.branch,
      "commit"=excluded."commit",
      dirty=excluded.dirty,
      imported=excluded.imported,
      scanned_at=excluded.scanned_at
  `).run({
    name: r.name,
    path: r.path,
    remote_url: r.remote_url,
    git_platform: r.git_platform,
    project_type: r.project_type,
    branch: r.branch,
    commit: r.commit,
    dirty: r.dirty ? 1 : 0,
    imported: r.imported ? 1 : 0,
    scanned_at: r.scanned_at,
  });
}

function writeLog(db, projectId, action, status, command, stdout, stderr, summary, durationMs) {
  db.prepare(`
    INSERT INTO update_logs (project_id,action,status,command,stdout,stderr,summary,created_at,duration_ms)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(projectId, action, status, command, stdout, stderr, summary, now(), durationMs);
}

function resolveProject({ projectId, path }, db) {
  const project = projectId
    ? db.prepare("SELECT * FROM projects WHERE id=?").get(projectId)
    : db.prepare("SELECT * FROM projects WHERE path=?").get(resolve(path));
  if (!project) throw new Error(`project not found: ${projectId || path}`);
  return project;
}

function optionalGit(cwd, args) {
  const result = run(cwd, "git", args);
  return result.ok ? result.stdout : "";
}

function gitStatus(status, remoteUrl, branch, commit, dirty, ahead, behind) {
  return {
    status,
    remote_url: remoteUrl || null,
    git_platform: gitPlatform(remoteUrl),
    branch: branch || null,
    current_commit: commit ? commit.slice(0, 8) : null,
    dirty,
    ahead,
    behind,
    summary: `${status}: ahead ${ahead}, behind ${behind}`,
  };
}

function detectProjectType(projectPath) {
  const has = (name) => existsSync(join(projectPath, name));
  const fileContains = (name, needle) => {
    try { return readFileSync(join(projectPath, name), "utf8").toLowerCase().includes(needle); } catch { return false; }
  };
  const types = [];
  if (has("package.json")) types.push("Node");
  if (has("requirements.txt") || has("pyproject.toml")) types.push("Python");
  if (has("docker-compose.yml") || has("compose.yml") || has("Dockerfile")) types.push("Docker");
  if (has("main.py") && existsSync(join(projectPath, "custom_nodes"))) types.push("ComfyUI");
  if (fileContains("app.py", "gradio") || fileContains("launch.py", "gradio")) types.push("Gradio");
  if (has("Modelfile") || fileContains("README.md", "ollama")) types.push("Ollama");
  return types.length ? types.join(" + ") : "Unknown";
}

function gitPlatform(remote) {
  if (!remote) return "Local Git";
  const value = remote.toLowerCase();
  if (value.includes("github.com")) return "GitHub";
  if (value.includes("gitlab.com")) return "GitLab";
  if (value.includes("gitee.com")) return "Gitee";
  if (value.includes("bitbucket.org")) return "Bitbucket";
  return "Other Git";
}

function repoDisplayName(remote) {
  if (!remote) return null;
  const normalized = remote.replace(/\.git$/, "");
  const match = normalized.match(/github\.com[:/](?<owner>[^/]+)\/(?<repo>[^/]+)$/i);
  return match?.groups ? `${match.groups.owner}/${match.groups.repo}` : null;
}

function copyRecursive(source, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  const stats = statSync(source);
  if (stats.isDirectory()) {
    cpSync(source, dest, { recursive: true, force: true });
  } else {
    copyFileSync(source, dest);
  }
}

export function removePath(path) {
  rmSync(path, { recursive: true, force: true });
}
