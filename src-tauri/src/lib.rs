use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use walkdir::{DirEntry, WalkDir};

const DEFAULT_EXCLUDES: &[&str] = &[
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

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DashboardStats {
    imported_projects: i64,
    scan_results: i64,
    update_available: i64,
    risky_projects: i64,
    last_scan_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ScanRequest {
    roots: Vec<String>,
    max_depth: usize,
    excludes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ScanProgress {
    phase: String,
    current_root: Option<String>,
    current_path: Option<String>,
    found: usize,
    message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ScanResult {
    id: Option<i64>,
    name: String,
    path: String,
    remote_url: Option<String>,
    git_platform: String,
    project_type: String,
    branch: Option<String>,
    commit: Option<String>,
    dirty: bool,
    imported: bool,
    scanned_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Project {
    id: i64,
    name: String,
    path: String,
    remote_url: Option<String>,
    git_platform: String,
    project_type: String,
    branch: Option<String>,
    current_commit: Option<String>,
    status: String,
    risk_level: String,
    test_command: Option<String>,
    created_at: String,
    updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct GitStatus {
    status: String,
    remote_url: Option<String>,
    git_platform: String,
    branch: Option<String>,
    current_commit: Option<String>,
    dirty: bool,
    ahead: i64,
    behind: i64,
    summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RiskAnalysis {
    risk_level: String,
    summary: String,
    major_changes: Vec<String>,
    affected_modules: Vec<String>,
    backup_suggestions: Vec<String>,
    test_suggestions: Vec<String>,
    should_update: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct UpdateLog {
    id: i64,
    project_id: Option<i64>,
    project_name: Option<String>,
    action: String,
    status: String,
    command: Option<String>,
    stdout: Option<String>,
    stderr: Option<String>,
    summary: String,
    created_at: String,
    duration_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BackupRecord {
    id: i64,
    project_id: i64,
    backup_path: String,
    previous_commit: String,
    created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SettingItem {
    key: String,
    value: String,
}

#[derive(Debug)]
struct CmdOutput {
    command: String,
    status: Option<i32>,
    stdout: String,
    stderr: String,
    duration_ms: i64,
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            init_db(&app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_dashboard_stats,
            get_default_scan_roots,
            scan_projects,
            import_scan_result,
            list_projects,
            check_project_update,
            analyze_update_risk,
            safe_update_project,
            rollback_project,
            list_logs,
            list_backups,
            get_settings,
            update_settings,
            open_path
        ])
        .run(tauri::generate_context!())
        .expect("error while running Local AI Ops Desktop");
}

fn db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("local-ai-ops.sqlite3"))
}

fn conn(app: &AppHandle) -> Result<Connection, String> {
    Connection::open(db_path(app)?).map_err(|e| e.to_string())
}

fn init_db(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let db = conn(app).map_err(|e| format!("db open failed: {e}"))?;
    db.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS projects (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE,
            remote_url TEXT,
            git_platform TEXT NOT NULL,
            project_type TEXT NOT NULL,
            branch TEXT,
            current_commit TEXT,
            status TEXT NOT NULL DEFAULT 'unknown',
            risk_level TEXT NOT NULL DEFAULT 'unknown',
            test_command TEXT,
            created_at TEXT NOT NULL,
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
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        "#,
    )?;

    let defaults = [
        ("default_scan_dirs", default_scan_roots().join("\n")),
        ("backup_dir", default_backup_dir().to_string_lossy().to_string()),
        ("allow_dirty_update", "false".to_string()),
        ("allow_auto_install_deps", "false".to_string()),
        ("llm_provider", "none".to_string()),
        ("openai_base_url", "https://api.openai.com/v1".to_string()),
        ("openai_api_key", "".to_string()),
        ("openai_model", "gpt-4.1-mini".to_string()),
        ("ollama_base_url", "http://localhost:11434".to_string()),
        ("ollama_model", "llama3.1".to_string()),
    ];
    for (key, value) in defaults {
        db.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
            params![key, value],
        )?;
    }
    Ok(())
}

#[tauri::command]
fn get_default_scan_roots() -> Vec<String> {
    default_scan_roots()
}

#[tauri::command]
fn get_dashboard_stats(app: AppHandle) -> Result<DashboardStats, String> {
    let db = conn(&app)?;
    let imported_projects = count(&db, "SELECT COUNT(*) FROM projects")?;
    let scan_results = count(&db, "SELECT COUNT(*) FROM scan_results")?;
    let update_available = count(&db, "SELECT COUNT(*) FROM projects WHERE status IN ('update_available','dirty_update_available')")?;
    let risky_projects = count(&db, "SELECT COUNT(*) FROM projects WHERE risk_level='high'")?;
    let last_scan_at: Option<String> = db
        .query_row("SELECT MAX(scanned_at) FROM scan_results", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    Ok(DashboardStats {
        imported_projects,
        scan_results,
        update_available,
        risky_projects,
        last_scan_at,
    })
}

#[tauri::command]
fn scan_projects(app: AppHandle, request: ScanRequest) -> Result<Vec<ScanResult>, String> {
    let db = conn(&app)?;
    let mut seen = HashSet::new();
    let mut results = Vec::new();
    let mut excludes: HashSet<String> = DEFAULT_EXCLUDES.iter().map(|s| s.to_ascii_lowercase()).collect();
    for item in request.excludes {
        excludes.insert(item.to_ascii_lowercase());
    }

    emit_scan_progress(&app, "start", None, None, 0, "开始扫描");
    for root in request.roots {
        let root_path = PathBuf::from(root);
        emit_scan_progress(
            &app,
            "root",
            Some(root_path.to_string_lossy().to_string()),
            None,
            results.len(),
            "正在扫描目录",
        );
        if !root_path.exists() {
            emit_scan_progress(
                &app,
                "skip",
                Some(root_path.to_string_lossy().to_string()),
                None,
                results.len(),
                "目录不存在，已跳过",
            );
            continue;
        }
        let walker = WalkDir::new(root_path)
            .max_depth(request.max_depth)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| !is_excluded(e, &excludes));

        for entry in walker.flatten() {
            if !entry.file_type().is_dir() {
                continue;
            }
            let p = entry.path();
            emit_scan_progress(
                &app,
                "walking",
                None,
                Some(p.to_string_lossy().to_string()),
                results.len(),
                "正在扫描文件夹",
            );
            if p.join(".git").exists() {
                let project_root = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
                let path_key = project_root.to_string_lossy().to_string();
                if seen.insert(path_key.clone()) {
                    let result = inspect_git_project(&project_root, &db)?;
                    upsert_scan_result(&db, &result)?;
                    results.push(result);
                    emit_scan_progress(
                        &app,
                        "found",
                        None,
                        Some(path_key),
                        results.len(),
                        "发现 Git 项目",
                    );
                }
            }
        }
    }

    write_log(&db, None, "scan", "success", None, "", "", &format!("Scanned {} projects", results.len()), 0)?;
    emit_scan_progress(&app, "done", None, None, results.len(), "扫描完成");
    Ok(results)
}

fn emit_scan_progress(app: &AppHandle, phase: &str, current_root: Option<String>, current_path: Option<String>, found: usize, message: &str) {
    let _ = app.emit(
        "scan-progress",
        ScanProgress {
            phase: phase.to_string(),
            current_root,
            current_path,
            found,
            message: message.to_string(),
        },
    );
}

#[tauri::command]
fn import_scan_result(app: AppHandle, scan_id: i64) -> Result<Project, String> {
    let db = conn(&app)?;
    let scan = scan_by_id(&db, scan_id)?;
    let now = now();
    db.execute(
        r#"
        INSERT INTO projects
            (name, path, remote_url, git_platform, project_type, branch, current_commit, status, risk_level, created_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'unknown', 'unknown', ?8, ?8)
        ON CONFLICT(path) DO UPDATE SET
            remote_url=excluded.remote_url,
            git_platform=excluded.git_platform,
            project_type=excluded.project_type,
            branch=excluded.branch,
            current_commit=excluded.current_commit,
            updated_at=excluded.updated_at
        "#,
        params![
            &scan.name,
            &scan.path,
            &scan.remote_url,
            &scan.git_platform,
            &scan.project_type,
            &scan.branch,
            &scan.commit,
            &now
        ],
    )
    .map_err(|e| e.to_string())?;
    db.execute("UPDATE scan_results SET imported=1 WHERE id=?1", params![scan_id])
        .map_err(|e| e.to_string())?;
    project_by_path(&db, &scan.path)
}

#[tauri::command]
fn list_projects(app: AppHandle) -> Result<Vec<Project>, String> {
    let db = conn(&app)?;
    let mut stmt = db
        .prepare(
            "SELECT id,name,path,remote_url,git_platform,project_type,branch,current_commit,status,risk_level,test_command,created_at,updated_at FROM projects ORDER BY updated_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], project_from_row)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
fn check_project_update(app: AppHandle, project_id: i64) -> Result<GitStatus, String> {
    let db = conn(&app)?;
    let project = project_by_id(&db, project_id)?;
    let started = Instant::now();
    let status = check_git_status_raw(Path::new(&project.path));
    let elapsed = started.elapsed().as_millis() as i64;
    match status {
        Ok(gs) => {
            db.execute(
                "UPDATE projects SET status=?1, branch=?2, current_commit=?3, remote_url=?4, git_platform=?5, updated_at=?6 WHERE id=?7",
                params![&gs.status, &gs.branch, &gs.current_commit, &gs.remote_url, &gs.git_platform, now(), project_id],
            ).map_err(|e| e.to_string())?;
            write_log(&db, Some(project_id), "check", "success", Some("git status/fetch"), "", "", &gs.summary, elapsed)?;
            Ok(gs)
        }
        Err(e) => {
            db.execute("UPDATE projects SET status='check_failed', updated_at=?1 WHERE id=?2", params![now(), project_id])
                .map_err(|err| err.to_string())?;
            write_log(&db, Some(project_id), "check", "fail", Some("git status/fetch"), "", &e, "Check failed", elapsed)?;
            Err(e)
        }
    }
}

#[tauri::command]
fn analyze_update_risk(app: AppHandle, project_id: i64) -> Result<RiskAnalysis, String> {
    let db = conn(&app)?;
    let project = project_by_id(&db, project_id)?;
    let changed_files = git_lines(&project.path, &["diff", "--name-only", "HEAD..@{u}"]).unwrap_or_default();
    let commits = git_lines(&project.path, &["log", "HEAD..@{u}", "--oneline", "-30"]).unwrap_or_default();
    let current_status = check_git_status_raw(Path::new(&project.path)).ok();
    let mut risk = rule_based_risk(&project, &changed_files, &commits, current_status.as_ref());
    if let Some(llm_risk) = try_llm_analysis(&db, &project, &changed_files, &commits) {
        risk = llm_risk;
    }
    db.execute(
        "UPDATE projects SET risk_level=?1, updated_at=?2 WHERE id=?3",
        params![&risk.risk_level, now(), project_id],
    )
    .map_err(|e| e.to_string())?;
    write_log(&db, Some(project_id), "analyze", "success", None, "", "", &risk.summary, 0)?;
    Ok(risk)
}

#[tauri::command]
fn safe_update_project(app: AppHandle, project_id: i64, dirty_strategy: Option<String>) -> Result<String, String> {
    let db = conn(&app)?;
    let project = project_by_id(&db, project_id)?;
    let settings = settings_map(&db)?;
    let allow_deps = settings.get("allow_auto_install_deps").map(|v| v == "true").unwrap_or(false);
    let dirty_strategy = dirty_strategy.unwrap_or_else(|| "reject".to_string());
    let status = check_git_status_raw(Path::new(&project.path))?;
    if status.status == "diverged" {
        return Err("Project branch has diverged from upstream. Resolve manually before safe update.".to_string());
    }
    let previous_commit = status.current_commit.clone().unwrap_or_default();
    let backup_path = create_backup(&db, &project, &previous_commit, settings.get("backup_dir").cloned())?;
    if status.dirty {
        match dirty_strategy.as_str() {
            "move" => {
                move_dirty_changes(&db, &project, &backup_path)?;
            }
            "overwrite" => {
                discard_dirty_changes(&db, &project)?;
            }
            _ => {
                return Err("项目有本地修改，请选择“移走后更新”或“直接覆盖更新”。".to_string());
            }
        }
    }
    let pull = run_cmd(Path::new(&project.path), "git", &["pull", "--ff-only"], 120)?;
    write_log(&db, Some(project_id), "update", if pull.status == Some(0) { "success" } else { "fail" }, Some(&pull.command), &pull.stdout, &pull.stderr, "git pull --ff-only", pull.duration_ms)?;
    if pull.status != Some(0) {
        return Err(pull.stderr);
    }
    if allow_deps {
        install_dependencies(&db, &project)?;
    }
    db.execute("UPDATE projects SET status='updated', current_commit=?1, updated_at=?2 WHERE id=?3",
        params![short_or_full_head(&project.path).ok(), now(), project_id]).map_err(|e| e.to_string())?;
    if let Some(cmd) = project.test_command.as_ref().filter(|s| !s.trim().is_empty()) {
        let test = run_shell(Path::new(&project.path), cmd, 300)?;
        let ok = test.status == Some(0);
        write_log(&db, Some(project_id), "test", if ok { "success" } else { "fail" }, Some(&test.command), &test.stdout, &test.stderr, "Configured test command", test.duration_ms)?;
        if !ok {
            db.execute("UPDATE projects SET status='test_failed', updated_at=?1 WHERE id=?2", params![now(), project_id]).map_err(|e| e.to_string())?;
        }
    }
    Ok(format!("Updated. Backup created at {}", backup_path.display()))
}

#[tauri::command]
fn rollback_project(app: AppHandle, project_id: i64, backup_id: i64) -> Result<String, String> {
    let db = conn(&app)?;
    let project = project_by_id(&db, project_id)?;
    let backup = backup_by_id(&db, backup_id)?;
    let reset = run_cmd(Path::new(&project.path), "git", &["reset", "--hard", &backup.previous_commit], 120)?;
    if reset.status != Some(0) {
        write_log(&db, Some(project_id), "rollback", "fail", Some(&reset.command), &reset.stdout, &reset.stderr, "git reset failed", reset.duration_ms)?;
        return Err(reset.stderr);
    }
    restore_backup(Path::new(&backup.backup_path), Path::new(&project.path))?;
    write_log(&db, Some(project_id), "rollback", "success", Some(&reset.command), &reset.stdout, &reset.stderr, "Rollback completed", reset.duration_ms)?;
    db.execute("UPDATE projects SET status='rolled_back', current_commit=?1, updated_at=?2 WHERE id=?3",
        params![&backup.previous_commit, now(), project_id]).map_err(|e| e.to_string())?;
    Ok("Rollback completed".to_string())
}

#[tauri::command]
fn list_logs(app: AppHandle) -> Result<Vec<UpdateLog>, String> {
    let db = conn(&app)?;
    let mut stmt = db.prepare(
        r#"SELECT l.id,l.project_id,p.name,l.action,l.status,l.command,l.stdout,l.stderr,l.summary,l.created_at,l.duration_ms
           FROM update_logs l LEFT JOIN projects p ON p.id=l.project_id ORDER BY l.id DESC LIMIT 300"#,
    ).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |row| {
        Ok(UpdateLog {
            id: row.get(0)?,
            project_id: row.get(1)?,
            project_name: row.get(2)?,
            action: row.get(3)?,
            status: row.get(4)?,
            command: row.get(5)?,
            stdout: row.get(6)?,
            stderr: row.get(7)?,
            summary: row.get(8)?,
            created_at: row.get(9)?,
            duration_ms: row.get(10)?,
        })
    }).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
fn list_backups(app: AppHandle, project_id: i64) -> Result<Vec<BackupRecord>, String> {
    let db = conn(&app)?;
    let mut stmt = db.prepare("SELECT id,project_id,backup_path,previous_commit,created_at FROM backups WHERE project_id=?1 ORDER BY id DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![project_id], backup_from_row).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_settings(app: AppHandle) -> Result<Vec<SettingItem>, String> {
    let db = conn(&app)?;
    let mut stmt = db.prepare("SELECT key,value FROM settings ORDER BY key").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |row| Ok(SettingItem { key: row.get(0)?, value: row.get(1)? })).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
fn update_settings(app: AppHandle, items: Vec<SettingItem>) -> Result<(), String> {
    let db = conn(&app)?;
    for item in items {
        db.execute("INSERT OR REPLACE INTO settings (key,value) VALUES (?1,?2)", params![item.key, item.value])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    opener::open(path).map_err(|e| e.to_string())
}

fn default_scan_roots() -> Vec<String> {
    let mut roots = Vec::new();
    if let Some(home) = dirs::home_dir() {
        roots.push(home.join("Desktop").to_string_lossy().to_string());
        roots.push(home.join("Documents").to_string_lossy().to_string());
        roots.push(home.join("Downloads").to_string_lossy().to_string());
    }
    roots.extend(["D:\\AI", "D:\\Projects", "D:\\Github"].iter().map(|s| s.to_string()));
    roots
}

fn default_backup_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("local-ai-ops-desktop")
        .join("backups")
}

fn is_excluded(entry: &DirEntry, excludes: &HashSet<String>) -> bool {
    entry
        .file_name()
        .to_str()
        .map(|name| excludes.contains(&name.to_ascii_lowercase()))
        .unwrap_or(false)
}

fn inspect_git_project(path: &Path, db: &Connection) -> Result<ScanResult, String> {
    let remote_url = git_one(path, &["config", "--get", "remote.origin.url"]).ok();
    let branch = git_one(path, &["branch", "--show-current"]).ok();
    let commit = git_one(path, &["rev-parse", "HEAD"]).ok().map(|s| short_commit(&s));
    let dirty = !git_lines(path.to_string_lossy().as_ref(), &["status", "--porcelain"]).unwrap_or_default().is_empty();
    let path_text = path.to_string_lossy().to_string();
    let imported = count_where(db, "SELECT COUNT(*) FROM projects WHERE path=?1", &path_text).unwrap_or(0) > 0;
    Ok(ScanResult {
        id: None,
        name: repo_display_name(remote_url.as_deref())
            .or_else(|| path.file_name().and_then(|s| s.to_str()).map(|s| s.to_string()))
            .unwrap_or_else(|| "project".to_string()),
        path: path_text,
        git_platform: git_platform(remote_url.as_deref()),
        remote_url,
        project_type: detect_project_type(path),
        branch,
        commit,
        dirty,
        imported,
        scanned_at: now(),
    })
}

fn detect_project_type(path: &Path) -> String {
    let mut types = Vec::new();
    let has = |name: &str| path.join(name).exists();
    if has("package.json") {
        types.push("Node");
    }
    if has("requirements.txt") || has("pyproject.toml") {
        types.push("Python");
    }
    if has("docker-compose.yml") || has("compose.yml") || has("Dockerfile") {
        types.push("Docker");
    }
    if has("main.py") && path.join("custom_nodes").is_dir() {
        types.push("ComfyUI");
    }
    if file_contains(&path.join("app.py"), "gradio") || file_contains(&path.join("launch.py"), "gradio") {
        types.push("Gradio");
    }
    if has("Modelfile") || file_contains(&path.join("README.md"), "ollama") {
        types.push("Ollama");
    }
    if types.is_empty() {
        "Unknown".to_string()
    } else {
        types.join(" + ")
    }
}

fn file_contains(path: &Path, needle: &str) -> bool {
    fs::read_to_string(path)
        .map(|content| content.to_ascii_lowercase().contains(&needle.to_ascii_lowercase()))
        .unwrap_or(false)
}

fn check_git_status_raw(path: &Path) -> Result<GitStatus, String> {
    run_cmd(path, "git", &["rev-parse", "--is-inside-work-tree"], 10)?;
    let remote_url = git_one(path, &["config", "--get", "remote.origin.url"]).ok();
    let branch = git_one(path, &["branch", "--show-current"]).ok();
    let current_commit = git_one(path, &["rev-parse", "HEAD"]).ok();
    let dirty = !git_lines(path.to_string_lossy().as_ref(), &["status", "--porcelain"]).unwrap_or_default().is_empty();
    let _ = run_cmd(path, "git", &["fetch", "--prune"], 60);
    let upstream = run_cmd(path, "git", &["rev-parse", "@{u}"], 10);
    if upstream.is_err() {
        return Ok(git_status("no_upstream", remote_url, branch, current_commit, dirty, 0, 0));
    }
    let counts = git_one(path, &["rev-list", "--left-right", "--count", "HEAD...@{u}"])?;
    let parts: Vec<i64> = counts.split_whitespace().filter_map(|s| s.parse().ok()).collect();
    let ahead = *parts.get(0).unwrap_or(&0);
    let behind = *parts.get(1).unwrap_or(&0);
    if dirty {
        let status = if behind > 0 {
            "dirty_update_available"
        } else {
            "dirty"
        };
        return Ok(git_status(status, remote_url, branch, current_commit, true, ahead, behind));
    }
    let status = match (ahead, behind) {
        (0, 0) => "up_to_date",
        (0, b) if b > 0 => "update_available",
        (a, 0) if a > 0 => "ahead",
        (a, b) if a > 0 && b > 0 => "diverged",
        _ => "unknown",
    };
    Ok(git_status(status, remote_url, branch, current_commit, false, ahead, behind))
}

fn git_status(status: &str, remote_url: Option<String>, branch: Option<String>, current_commit: Option<String>, dirty: bool, ahead: i64, behind: i64) -> GitStatus {
    GitStatus {
        status: status.to_string(),
        remote_url: remote_url.clone(),
        git_platform: git_platform(remote_url.as_deref()),
        branch,
        current_commit: current_commit.map(|s| short_commit(&s)),
        dirty,
        ahead,
        behind,
        summary: format!("{status}: ahead {ahead}, behind {behind}"),
    }
}

fn rule_based_risk(project: &Project, files: &[String], commits: &[String], status: Option<&GitStatus>) -> RiskAnalysis {
    let mut level = "low";
    let lower_files: Vec<String> = files.iter().map(|f| f.to_ascii_lowercase()).collect();
    if status.map(|s| s.dirty || s.status == "diverged").unwrap_or(false) {
        level = "high";
    } else if lower_files.iter().any(|f| ["auth", "api", "provider", "config", "database", "migration"].iter().any(|k| f.contains(k))) {
        level = "high";
    } else if lower_files.iter().any(|f| ["requirements.txt", "pyproject.toml", "package.json", "docker-compose.yml", "compose.yml", "dockerfile"].iter().any(|k| f.ends_with(k))) {
        level = "medium";
    } else if lower_files.iter().any(|f| f.contains("custom_nodes")) {
        level = "medium";
    }
    let docs_only = !files.is_empty() && lower_files.iter().all(|f| f.ends_with(".md") || f.starts_with("docs/"));
    if docs_only {
        level = "low";
    }
    let commit_items = commits
        .iter()
        .take(8)
        .map(|line| link_commit(project.remote_url.as_deref(), line))
        .collect();
    let file_items = files
        .iter()
        .take(20)
        .map(|file| link_file(project.remote_url.as_deref(), project.branch.as_deref(), file))
        .collect();

    RiskAnalysis {
        risk_level: level.to_string(),
        summary: format!("规则分析：{} 个提交，{} 个文件变更。", commits.len(), files.len()),
        major_changes: commit_items,
        affected_modules: file_items,
        backup_suggestions: vec!["先备份 .env、config、data、database、user_data。".to_string()],
        test_suggestions: vec!["更新后运行项目自带测试或启动命令。".to_string()],
        should_update: level != "high",
    }
}

fn try_llm_analysis(db: &Connection, project: &Project, files: &[String], commits: &[String]) -> Option<RiskAnalysis> {
    let settings = settings_map(db).ok()?;
    let provider = settings.get("llm_provider")?;
    if provider == "none" {
        return None;
    }
    let prompt = format!(
        "Return JSON only with risk_level, summary, major_changes, affected_modules, backup_suggestions, test_suggestions, should_update. Project: {}. Changed files: {:?}. Commits: {:?}",
        project.name, files, commits
    );
    let client = reqwest::blocking::Client::builder().timeout(Duration::from_secs(45)).build().ok()?;
    let content = if provider == "OpenAI Compatible" {
        let base = settings.get("openai_base_url")?.trim_end_matches('/').to_string();
        let key = settings.get("openai_api_key").cloned().unwrap_or_default();
        let model = settings.get("openai_model")?.clone();
        let resp: serde_json::Value = client
            .post(format!("{base}/chat/completions"))
            .bearer_auth(key)
            .json(&serde_json::json!({"model": model, "messages": [{"role":"user","content": prompt}], "temperature": 0.1}))
            .send().ok()?.json().ok()?;
        resp["choices"][0]["message"]["content"].as_str()?.to_string()
    } else if provider == "Ollama" {
        let base = settings.get("ollama_base_url")?.trim_end_matches('/').to_string();
        let model = settings.get("ollama_model")?.clone();
        let resp: serde_json::Value = client
            .post(format!("{base}/api/generate"))
            .json(&serde_json::json!({"model": model, "prompt": prompt, "stream": false, "format": "json"}))
            .send().ok()?.json().ok()?;
        resp["response"].as_str()?.to_string()
    } else {
        return None;
    };
    serde_json::from_str(&content).ok()
}

fn create_backup(db: &Connection, project: &Project, previous_commit: &str, configured_dir: Option<String>) -> Result<PathBuf, String> {
    let base = configured_dir.map(PathBuf::from).unwrap_or_else(default_backup_dir);
    let backup_dir = base.join(safe_name(&project.name)).join(Utc::now().format("%Y%m%d-%H%M%S").to_string());
    fs::create_dir_all(&backup_dir).map_err(|e| e.to_string())?;
    for name in [".env", ".env.local", "config", "configs", "data", "database", "user_data"] {
        let src = Path::new(&project.path).join(name);
        if src.exists() {
            copy_recursively(&src, &backup_dir.join(name))?;
        }
    }
    for entry in fs::read_dir(&project.path).map_err(|e| e.to_string())?.flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) == Some("db") {
            if let Some(name) = p.file_name() {
                copy_recursively(&p, &backup_dir.join(name))?;
            }
        }
    }
    db.execute("INSERT INTO backups (project_id,backup_path,previous_commit,created_at) VALUES (?1,?2,?3,?4)",
        params![project.id, backup_dir.to_string_lossy(), previous_commit, now()]).map_err(|e| e.to_string())?;
    Ok(backup_dir)
}

fn move_dirty_changes(db: &Connection, project: &Project, backup_dir: &Path) -> Result<(), String> {
    let project_path = Path::new(&project.path);
    let dirty_dir = backup_dir.join("dirty_changes");
    fs::create_dir_all(&dirty_dir).map_err(|e| e.to_string())?;
    let status = run_cmd(project_path, "git", &["status", "--porcelain"], 30)?;
    fs::write(dirty_dir.join("git-status.txt"), &status.stdout).map_err(|e| e.to_string())?;

    let mut dirty_files = HashSet::new();
    for args in [
        ["ls-files", "--modified", "--others", "--exclude-standard", "-z"].as_slice(),
        ["diff", "--name-only", "--cached", "-z"].as_slice(),
    ] {
        let files = run_cmd(project_path, "git", args, 30)?;
        for rel in files.stdout.split('\0').map(str::trim).filter(|rel| !rel.is_empty()) {
            dirty_files.insert(rel.to_string());
        }
    }

    for rel in dirty_files {
        let src = project_path.join(&rel);
        if src.exists() {
            copy_recursively(&src, &dirty_dir.join(&rel))?;
        }
    }
    let reset = run_cmd(project_path, "git", &["reset", "--hard", "HEAD"], 120)?;
    write_log(db, Some(project.id), "update", if reset.status == Some(0) { "success" } else { "fail" }, Some(&reset.command), &reset.stdout, &reset.stderr, "Moved dirty tracked changes into backup, then reset worktree", reset.duration_ms)?;
    if reset.status != Some(0) {
        return Err(reset.stderr);
    }
    let clean = run_cmd(project_path, "git", &["clean", "-fd"], 120)?;
    write_log(db, Some(project.id), "update", if clean.status == Some(0) { "success" } else { "fail" }, Some(&clean.command), &clean.stdout, &clean.stderr, "Moved dirty untracked files into backup, then cleaned worktree", clean.duration_ms)?;
    if clean.status != Some(0) {
        return Err(clean.stderr);
    }
    Ok(())
}

fn discard_dirty_changes(db: &Connection, project: &Project) -> Result<(), String> {
    let project_path = Path::new(&project.path);
    let reset = run_cmd(project_path, "git", &["reset", "--hard", "HEAD"], 120)?;
    write_log(db, Some(project.id), "update", if reset.status == Some(0) { "success" } else { "fail" }, Some(&reset.command), &reset.stdout, &reset.stderr, "Discarded tracked local changes before update", reset.duration_ms)?;
    if reset.status != Some(0) {
        return Err(reset.stderr);
    }
    let clean = run_cmd(project_path, "git", &["clean", "-fd"], 120)?;
    write_log(db, Some(project.id), "update", if clean.status == Some(0) { "success" } else { "fail" }, Some(&clean.command), &clean.stdout, &clean.stderr, "Discarded untracked local files before update", clean.duration_ms)?;
    if clean.status != Some(0) {
        return Err(clean.stderr);
    }
    Ok(())
}

fn install_dependencies(db: &Connection, project: &Project) -> Result<(), String> {
    let p = Path::new(&project.path);
    let mut commands: Vec<(&str, Vec<&str>)> = Vec::new();
    if p.join("requirements.txt").exists() {
        commands.push(("python", vec!["-m", "pip", "install", "-r", "requirements.txt"]));
    }
    if p.join("pyproject.toml").exists() && command_exists("uv") {
        commands.push(("uv", vec!["sync"]));
    }
    if p.join("pnpm-lock.yaml").exists() {
        commands.push(("pnpm", vec!["install"]));
    } else if p.join("package-lock.json").exists() {
        commands.push(("npm", vec!["install"]));
    } else if p.join("yarn.lock").exists() {
        commands.push(("yarn", vec!["install"]));
    }
    if p.join("docker-compose.yml").exists() || p.join("compose.yml").exists() {
        commands.push(("docker", vec!["compose", "pull"]));
    }
    for (program, args) in commands {
        let out = run_cmd(p, program, &args, 300)?;
        write_log(db, Some(project.id), "update", if out.status == Some(0) { "success" } else { "fail" }, Some(&out.command), &out.stdout, &out.stderr, "Dependency install step", out.duration_ms)?;
    }
    Ok(())
}

fn restore_backup(backup: &Path, project: &Path) -> Result<(), String> {
    if !backup.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(backup).map_err(|e| e.to_string())?.flatten() {
        let src = entry.path();
        let dst = project.join(entry.file_name());
        copy_recursively(&src, &dst)?;
    }
    Ok(())
}

fn copy_recursively(src: &Path, dst: &Path) -> Result<(), String> {
    if src.is_dir() {
        fs::create_dir_all(dst).map_err(|e| e.to_string())?;
        for entry in fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
            copy_recursively(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else if src.is_file() {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::copy(src, dst).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn run_cmd(cwd: &Path, program: &str, args: &[&str], timeout_secs: u64) -> Result<CmdOutput, String> {
    let command_text = format!("{} {}", program, args.join(" "));
    let started = Instant::now();
    let mut child = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("{command_text}: {e}"))?;
    loop {
        if let Some(_) = child.try_wait().map_err(|e| e.to_string())? {
            let output = child.wait_with_output().map_err(|e| e.to_string())?;
            return Ok(CmdOutput {
                command: command_text,
                status: output.status.code(),
                stdout: String::from_utf8_lossy(&output.stdout).to_string(),
                stderr: String::from_utf8_lossy(&output.stderr).to_string(),
                duration_ms: started.elapsed().as_millis() as i64,
            });
        }
        if started.elapsed() > Duration::from_secs(timeout_secs) {
            let _ = child.kill();
            return Err(format!("{command_text} timed out after {timeout_secs}s"));
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn run_shell(cwd: &Path, command: &str, timeout_secs: u64) -> Result<CmdOutput, String> {
    run_cmd(cwd, "cmd", &["/C", command], timeout_secs)
}

fn git_one(path: &Path, args: &[&str]) -> Result<String, String> {
    let out = run_cmd(path, "git", args, 30)?;
    if out.status == Some(0) {
        Ok(out.stdout.trim().to_string())
    } else {
        Err(out.stderr)
    }
}

fn git_lines(path: &str, args: &[&str]) -> Result<Vec<String>, String> {
    let out = run_cmd(Path::new(path), "git", args, 30)?;
    if out.status == Some(0) {
        Ok(out.stdout.lines().map(|s| s.to_string()).filter(|s| !s.trim().is_empty()).collect())
    } else {
        Err(out.stderr)
    }
}

fn run_shell_capture(program: &str, args: &[&str]) -> bool {
    Command::new(program).args(args).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok()
}

fn command_exists(name: &str) -> bool {
    run_shell_capture("where", &[name])
}

fn short_or_full_head(path: &str) -> Result<String, String> {
    git_one(Path::new(path), &["rev-parse", "HEAD"]).map(|s| short_commit(&s))
}

fn short_commit(s: &str) -> String {
    s.chars().take(8).collect()
}

fn git_platform(remote: Option<&str>) -> String {
    let r = remote.unwrap_or("").to_ascii_lowercase();
    if r.contains("github.com") {
        "GitHub".to_string()
    } else if r.contains("gitlab.com") || r.contains("gitee.com") || r.contains("bitbucket.org") {
        "Other Git".to_string()
    } else if r.is_empty() {
        "Local Git".to_string()
    } else {
        "Other Git".to_string()
    }
}

fn repo_display_name(remote: Option<&str>) -> Option<String> {
    github_owner_repo(remote).or_else(|| {
        remote.and_then(|url| {
            let trimmed = url.trim_end_matches(".git").trim_end_matches('/');
            trimmed.rsplit(['/', ':']).next().map(|name| name.to_string())
        })
    })
}

fn github_owner_repo(remote: Option<&str>) -> Option<String> {
    let remote = remote?;
    let cleaned = remote.trim().trim_end_matches(".git").trim_end_matches('/');
    let lower = cleaned.to_ascii_lowercase();
    if !lower.contains("github.com") {
        return None;
    }
    let tail = if let Some(pos) = lower.find("github.com/") {
        &cleaned[pos + "github.com/".len()..]
    } else if let Some(pos) = lower.find("github.com:") {
        &cleaned[pos + "github.com:".len()..]
    } else {
        return None;
    };
    let parts: Vec<&str> = tail.split('/').filter(|part| !part.is_empty()).collect();
    if parts.len() >= 2 {
        Some(format!("{}/{}", parts[0], parts[1]))
    } else {
        None
    }
}

fn github_base_url(remote: Option<&str>) -> Option<String> {
    github_owner_repo(remote).map(|repo| format!("https://github.com/{repo}"))
}

fn link_commit(remote: Option<&str>, line: &str) -> String {
    let sha = line.split_whitespace().next().unwrap_or("");
    if sha.is_empty() {
        return line.to_string();
    }
    if let Some(base) = github_base_url(remote) {
        format!("{line}||{base}/commit/{sha}")
    } else {
        line.to_string()
    }
}

fn link_file(remote: Option<&str>, branch: Option<&str>, file: &str) -> String {
    if let Some(base) = github_base_url(remote) {
        let branch = branch.unwrap_or("main");
        let encoded = file.replace('\\', "/").split('/').map(url_encode_segment).collect::<Vec<_>>().join("/");
        format!("{file}||{base}/blob/{branch}/{encoded}")
    } else {
        file.to_string()
    }
}

fn url_encode_segment(segment: &str) -> String {
    segment
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect::<Vec<_>>()
        .join("")
}

fn safe_name(name: &str) -> String {
    name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

fn now() -> String {
    Utc::now().to_rfc3339()
}

fn count(db: &Connection, sql: &str) -> Result<i64, String> {
    db.query_row(sql, [], |row| row.get(0)).map_err(|e| e.to_string())
}

fn count_where(db: &Connection, sql: &str, value: &str) -> Result<i64, String> {
    db.query_row(sql, params![value], |row| row.get(0)).map_err(|e| e.to_string())
}

fn upsert_scan_result(db: &Connection, r: &ScanResult) -> Result<(), String> {
    db.execute(
        r#"INSERT INTO scan_results (name,path,remote_url,git_platform,project_type,branch,"commit",dirty,imported,scanned_at)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
           ON CONFLICT(path) DO UPDATE SET remote_url=excluded.remote_url,git_platform=excluded.git_platform,project_type=excluded.project_type,branch=excluded.branch,"commit"=excluded."commit",dirty=excluded.dirty,imported=excluded.imported,scanned_at=excluded.scanned_at"#,
        params![&r.name, &r.path, &r.remote_url, &r.git_platform, &r.project_type, &r.branch, &r.commit, r.dirty as i32, r.imported as i32, &r.scanned_at],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

fn write_log(db: &Connection, project_id: Option<i64>, action: &str, status: &str, command: Option<&str>, stdout: &str, stderr: &str, summary: &str, duration_ms: i64) -> Result<(), String> {
    db.execute(
        "INSERT INTO update_logs (project_id,action,status,command,stdout,stderr,summary,created_at,duration_ms) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![project_id, action, status, command, stdout, redact(stderr), summary, now(), duration_ms],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

fn redact(text: &str) -> String {
    let mut out = text.to_string();
    for marker in ["api_key=", "Authorization: Bearer "] {
        if let Some(pos) = out.find(marker) {
            let end = out[pos..].find('\n').map(|i| pos + i).unwrap_or(out.len());
            out.replace_range(pos..end, "[redacted]");
        }
    }
    out
}

fn scan_by_id(db: &Connection, id: i64) -> Result<ScanResult, String> {
    db.query_row("SELECT id,name,path,remote_url,git_platform,project_type,branch,\"commit\",dirty,imported,scanned_at FROM scan_results WHERE id=?1", params![id], |row| {
        Ok(ScanResult {
            id: row.get(0)?,
            name: row.get(1)?,
            path: row.get(2)?,
            remote_url: row.get(3)?,
            git_platform: row.get(4)?,
            project_type: row.get(5)?,
            branch: row.get(6)?,
            commit: row.get(7)?,
            dirty: row.get::<_, i64>(8)? != 0,
            imported: row.get::<_, i64>(9)? != 0,
            scanned_at: row.get(10)?,
        })
    }).map_err(|e| e.to_string())
}

fn project_by_id(db: &Connection, id: i64) -> Result<Project, String> {
    db.query_row("SELECT id,name,path,remote_url,git_platform,project_type,branch,current_commit,status,risk_level,test_command,created_at,updated_at FROM projects WHERE id=?1", params![id], project_from_row)
        .map_err(|e| e.to_string())
}

fn project_by_path(db: &Connection, path: &str) -> Result<Project, String> {
    db.query_row("SELECT id,name,path,remote_url,git_platform,project_type,branch,current_commit,status,risk_level,test_command,created_at,updated_at FROM projects WHERE path=?1", params![path], project_from_row)
        .map_err(|e| e.to_string())
}

fn backup_by_id(db: &Connection, id: i64) -> Result<BackupRecord, String> {
    db.query_row("SELECT id,project_id,backup_path,previous_commit,created_at FROM backups WHERE id=?1", params![id], backup_from_row)
        .map_err(|e| e.to_string())
}

fn settings_map(db: &Connection) -> Result<HashMap<String, String>, String> {
    let mut stmt = db.prepare("SELECT key,value FROM settings").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))).map_err(|e| e.to_string())?;
    let mut map = HashMap::new();
    for row in rows {
        let (k, v) = row.map_err(|e| e.to_string())?;
        map.insert(k, v);
    }
    Ok(map)
}

fn project_from_row(row: &rusqlite::Row) -> rusqlite::Result<Project> {
    Ok(Project {
        id: row.get(0)?,
        name: row.get(1)?,
        path: row.get(2)?,
        remote_url: row.get(3)?,
        git_platform: row.get(4)?,
        project_type: row.get(5)?,
        branch: row.get(6)?,
        current_commit: row.get(7)?,
        status: row.get(8)?,
        risk_level: row.get(9)?,
        test_command: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
    })
}

fn backup_from_row(row: &rusqlite::Row) -> rusqlite::Result<BackupRecord> {
    Ok(BackupRecord {
        id: row.get(0)?,
        project_id: row.get(1)?,
        backup_path: row.get(2)?,
        previous_commit: row.get(3)?,
        created_at: row.get(4)?,
    })
}
