import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

function run(cwd, command, args) {
  return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function detectProjectType(projectPath) {
  const has = (name) => existsSync(join(projectPath, name));
  const types = [];
  if (has("package.json")) types.push("Node");
  if (has("requirements.txt") || has("pyproject.toml")) types.push("Python");
  if (has("docker-compose.yml") || has("compose.yml") || has("Dockerfile")) types.push("Docker");
  return types.length ? types.join(" + ") : "Unknown";
}

function platform(remote) {
  if (!remote) return "Local Git";
  const value = remote.toLowerCase();
  if (value.includes("github.com")) return "GitHub";
  if (value.includes("gitlab.com") || value.includes("gitee.com") || value.includes("bitbucket.org")) return "Other Git";
  return "Other Git";
}

function checkGitStatus(projectPath) {
  run(projectPath, "git", ["rev-parse", "--is-inside-work-tree"]);
  const remoteUrl = run(projectPath, "git", ["config", "--get", "remote.origin.url"]);
  const branch = run(projectPath, "git", ["branch", "--show-current"]);
  const commit = run(projectPath, "git", ["rev-parse", "HEAD"]).slice(0, 8);
  const dirty = run(projectPath, "git", ["status", "--porcelain"]).length > 0;
  let status = "check_failed";
  try {
    run(projectPath, "git", ["rev-parse", "@{u}"]);
    status = dirty ? "dirty" : "up_to_date";
  } catch {
    status = "no_upstream";
  }
  return { remoteUrl, branch, commit, dirty, status };
}

const root = mkdtempSync(join(tmpdir(), "local-ai-ops-smoke-"));
const repo = join(root, "demo-github-ai-project");
const dbPath = join(root, "smoke.sqlite3");

mkdirSync(repo);
run(repo, "git", ["init"]);
run(repo, "git", ["config", "user.email", "smoke@example.com"]);
run(repo, "git", ["config", "user.name", "Smoke Test"]);
writeFileSync(join(repo, "README.md"), "# Demo\n");
writeFileSync(join(repo, "requirements.txt"), "requests\n");
run(repo, "git", ["add", "."]);
run(repo, "git", ["commit", "-m", "initial"]);
run(repo, "git", ["remote", "add", "origin", "https://github.com/example/demo-github-ai-project.git"]);

const gitDirFound = existsSync(join(repo, ".git"));
const status = checkGitStatus(repo);
const projectType = detectProjectType(repo);
const gitPlatform = platform(status.remoteUrl);

const db = new DatabaseSync(dbPath);
db.exec(`
    CREATE TABLE scan_results (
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
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      remote_url TEXT,
      git_platform TEXT NOT NULL,
      project_type TEXT NOT NULL,
      branch TEXT,
      current_commit TEXT,
      status TEXT NOT NULL
    );
    CREATE TABLE update_logs (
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
  `);
db.prepare(`
    INSERT INTO scan_results
    (name,path,remote_url,git_platform,project_type,branch,"commit",dirty,imported,scanned_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run("demo-github-ai-project", repo, status.remoteUrl, gitPlatform, projectType, status.branch, status.commit, status.dirty ? 1 : 0, 0, new Date().toISOString());
db.prepare(`
    INSERT INTO projects
    (name,path,remote_url,git_platform,project_type,branch,current_commit,status)
    SELECT name,path,remote_url,git_platform,project_type,branch,"commit",? FROM scan_results
  `).run(status.status);
const imported = db.prepare("SELECT * FROM projects WHERE path=?").get(repo);
db.prepare("UPDATE scan_results SET imported=1 WHERE path=?").run(repo);
db.prepare(`
    INSERT INTO update_logs
    (project_id,action,status,command,stdout,stderr,summary,created_at,duration_ms)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(imported.id, "scan", "success", "scan temp root", "", "", "Smoke scan/import completed", new Date().toISOString(), 0);
db.prepare(`
    INSERT INTO update_logs
    (project_id,action,status,command,stdout,stderr,summary,created_at,duration_ms)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(imported.id, "check", "success", "git status/fetch", JSON.stringify(status), "", "Smoke git status completed", new Date().toISOString(), 0);
const importedScan = db.prepare("SELECT imported FROM scan_results WHERE path=?").get(repo);
const logCount = db.prepare("SELECT COUNT(*) AS count FROM update_logs WHERE project_id=?").get(imported.id).count;
db.close();

const checks = [
  ["created temporary Git repository", gitDirFound],
  ["recognized as Git project", status.commit.length === 8],
  ["read GitHub remote URL", status.remoteUrl === "https://github.com/example/demo-github-ai-project.git"],
  ["classified Git platform", gitPlatform === "GitHub"],
  ["detected project type", projectType === "Python"],
  ["imported into SQLite", imported?.path === repo],
  ["marked scan result imported", importedScan?.imported === 1],
  ["check_git_status returned reasonable status", ["no_upstream", "up_to_date", "dirty"].includes(status.status)],
  ["wrote scan/check logs", logCount >= 2],
];

for (const [label, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
  if (!ok) process.exitCode = 1;
}
console.log(JSON.stringify({ repo, dbPath, status, gitPlatform, projectType, logCount }, null, 2));
console.log(`Smoke artifacts kept at ${root}`);
