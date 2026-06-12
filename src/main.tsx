import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Activity,
  BarChart3,
  CheckCircle2,
  Database,
  FolderOpen,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Settings as SettingsIcon,
  ShieldAlert,
  Sparkles,
  TerminalSquare,
} from "lucide-react";
import "./styles.css";

type Page = "dashboard" | "scan" | "projects" | "logs" | "settings";

type DashboardStats = {
  imported_projects: number;
  scan_results: number;
  update_available: number;
  risky_projects: number;
  last_scan_at?: string | null;
};

type ScanResult = {
  id: number | null;
  name: string;
  path: string;
  remote_url?: string | null;
  git_platform: string;
  project_type: string;
  branch?: string | null;
  commit?: string | null;
  dirty: boolean;
  imported: boolean;
  scanned_at: string;
};

type ScanProgress = {
  phase: string;
  current_root?: string | null;
  current_path?: string | null;
  found: number;
  message: string;
};

type Project = {
  id: number;
  name: string;
  path: string;
  remote_url?: string | null;
  git_platform: string;
  project_type: string;
  branch?: string | null;
  current_commit?: string | null;
  status: string;
  risk_level: string;
  test_command?: string | null;
  updated_at: string;
};

type GitStatus = {
  status: string;
  dirty: boolean;
  ahead: number;
  behind: number;
  summary: string;
};

type RiskAnalysis = {
  risk_level: string;
  summary: string;
  major_changes: string[];
  affected_modules: string[];
  backup_suggestions: string[];
  test_suggestions: string[];
  should_update: boolean;
};

type UpdateLog = {
  id: number;
  project_id?: number | null;
  project_name?: string | null;
  action: string;
  status: string;
  command?: string | null;
  stdout?: string | null;
  stderr?: string | null;
  summary: string;
  created_at: string;
  duration_ms: number;
};

type BackupRecord = {
  id: number;
  project_id: number;
  backup_path: string;
  previous_commit: string;
  created_at: string;
};

type SettingItem = { key: string; value: string };
type DirtyStrategy = "reject" | "move" | "overwrite";

const excludes = [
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

const browserFallbacks: Record<string, unknown> = {
  get_dashboard_stats: {
    imported_projects: 0,
    scan_results: 0,
    update_available: 0,
    risky_projects: 0,
    last_scan_at: null,
  } satisfies DashboardStats,
  list_projects: [] satisfies Project[],
  list_logs: [] satisfies UpdateLog[],
  get_default_scan_roots: [
    "C:\\Users\\当前用户\\Desktop",
    "C:\\Users\\当前用户\\Documents",
    "C:\\Users\\当前用户\\Downloads",
    "D:\\AI",
    "D:\\Projects",
    "D:\\Github",
  ],
  scan_projects: [] satisfies ScanResult[],
  list_backups: [] satisfies BackupRecord[],
  get_settings: [] satisfies SettingItem[],
  open_path: null,
  update_settings: null,
};

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await tauriInvoke<T>(command, args);
  } catch (error) {
    const message = String(error);
    if (message.includes("invoke") || message.includes("__TAURI")) {
      return browserFallbacks[command] as T;
    }
    throw error;
  }
}

function App() {
  const [page, setPage] = useState<Page>("dashboard");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("就绪");
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [logs, setLogs] = useState<UpdateLog[]>([]);

  const refresh = async () => {
    const [nextStats, nextProjects, nextLogs] = await Promise.all([
      call<DashboardStats>("get_dashboard_stats"),
      call<Project[]>("list_projects"),
      call<UpdateLog[]>("list_logs"),
    ]);
    setStats(nextStats);
    setProjects(nextProjects);
    setLogs(nextLogs);
  };

  useEffect(() => {
    refresh().catch((error) => setNotice(String(error)));
  }, []);

  const runTask = async <T,>(label: string, task: () => Promise<T>) => {
    setBusy(label);
    setNotice(label);
    try {
      const result = await task();
      setNotice("已完成");
      await refresh();
      return result;
    } catch (error) {
      setNotice(String(error));
      throw error;
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="app">
      <aside>
        <div className="brand">
          <Activity size={24} />
          <div>
            <strong>Local AI Ops</strong>
            <span>本地项目更新</span>
          </div>
        </div>
        <Nav page={page} setPage={setPage} />
      </aside>
      <main>
        <header>
          <div>
            <h1>{titleFor(page)}</h1>
            <p>{subtitleFor(page)}</p>
          </div>
          <div className="status">
            {busy ? <Loader2 className="spin" size={16} /> : <CheckCircle2 size={16} />}
            <span>{notice}</span>
          </div>
        </header>

        {page === "dashboard" && <Dashboard stats={stats} projects={projects} setPage={setPage} runTask={runTask} />}
        {page === "scan" && <ScanPage runTask={runTask} />}
        {page === "projects" && <ProjectsPage projects={projects} runTask={runTask} />}
        {page === "logs" && <LogsPage logs={logs} />}
        {page === "settings" && <SettingsPage runTask={runTask} />}
      </main>
    </div>
  );
}

function Nav({ page, setPage }: { page: Page; setPage: (page: Page) => void }) {
  const items: Array<[Page, React.ReactNode, string]> = [
    ["dashboard", <BarChart3 size={18} />, "总览"],
    ["scan", <Search size={18} />, "扫描"],
    ["projects", <FolderOpen size={18} />, "项目"],
    ["logs", <TerminalSquare size={18} />, "日志"],
    ["settings", <SettingsIcon size={18} />, "设置"],
  ];
  return (
    <nav>
      {items.map(([id, icon, label]) => (
        <button key={id} className={page === id ? "active" : ""} onClick={() => setPage(id)}>
          {icon}
          {label}
        </button>
      ))}
    </nav>
  );
}

function Dashboard({
  stats,
  projects,
  setPage,
  runTask,
}: {
  stats: DashboardStats | null;
  projects: Project[];
  setPage: (page: Page) => void;
  runTask: <T>(label: string, task: () => Promise<T>) => Promise<T | undefined>;
}) {
  const recentProjects = projects.slice(0, 5);
  return (
    <section>
      <div className="hero-panel">
        <div>
          <span className="eyebrow"><Sparkles size={15} /> 本地优先 · 不上传项目</span>
          <h2>管理本地 AI 项目更新</h2>
          <p>扫描仓库、检查更新、分析风险；更新前备份，失败可回滚。</p>
        </div>
        <div className="hero-actions">
          <button className="primary" onClick={() => setPage("scan")}><Search size={16} /> 扫描本机项目</button>
          <button onClick={() => setPage("projects")}><FolderOpen size={16} /> 查看项目</button>
        </div>
      </div>
      <div className="metrics">
        <Metric label="已导入" value={stats?.imported_projects ?? 0} hint="可检查/更新" />
        <Metric label="扫描发现" value={stats?.scan_results ?? 0} hint="最近扫描结果" />
        <Metric label="可更新" value={stats?.update_available ?? 0} hint="behind upstream" />
        <Metric label="高风险" value={stats?.risky_projects ?? 0} hint="先审查" warn />
      </div>
      <div className="toolbar">
        <button onClick={() => setPage("scan")}><Search size={16} /> 扫描本机项目</button>
        <button
          onClick={async () => {
            await runTask("正在检查全部项目", async () => {
              const projects = await call<Project[]>("list_projects");
              for (const project of projects) {
                await call("check_project_update", { projectId: project.id });
              }
            });
          }}
        >
          <RefreshCw size={16} /> 检查全部更新
        </button>
        <button onClick={() => setPage("logs")}><History size={16} /> 查看更新日志</button>
      </div>
      <div className="dashboard-grid">
        <div className="panel">
          <h2>最近扫描</h2>
          <p>{stats?.last_scan_at ? formatDate(stats.last_scan_at) : "还没有运行过扫描。"}</p>
        </div>
        <div className="panel">
          <h2>最近项目</h2>
          <div className="project-list">
            {recentProjects.length === 0 && <p>暂无导入项目。先扫描本机目录，把常用 AI 项目加入管理。</p>}
            {recentProjects.map((project) => (
              <div className="project-row" key={project.id}>
                <Database size={16} />
                <div>
                  <strong>{projectLabel(project)}</strong>
                  <span>{project.project_type} · {translateStatus(project.status)}</span>
                </div>
                <RiskBadge risk={project.risk_level} />
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

function ScanPage({
  runTask,
}: {
  runTask: <T>(label: string, task: () => Promise<T>) => Promise<T | undefined>;
}) {
  const [rootsText, setRootsText] = useState("");
  const [depth, setDepth] = useState(5);
  const [results, setResults] = useState<ScanResult[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [progress, setProgress] = useState<ScanProgress | null>(null);

  useEffect(() => {
    call<string[]>("get_default_scan_roots")
      .then((roots) => setRootsText(roots.join("\n")))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listen<ScanProgress>("scan-progress", (event) => {
      setProgress(event.payload);
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => undefined);
    return () => unlisten?.();
  }, []);

  const roots = rootsText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const hasWholeC = roots.some((root) => /^c:\\?$/i.test(root));

  const scan = async () => {
    if (hasWholeC && !confirm("扫描整个 C 盘可能很慢，也可能遇到权限错误。建议选择具体项目目录。仍要继续吗？")) {
      return;
    }
    setProgress({ phase: "start", found: 0, message: "开始扫描" });
    const next = await runTask("正在扫描本机项目", () =>
      call<ScanResult[]>("scan_projects", {
        request: { roots, max_depth: depth, excludes },
      }),
    );
    if (next) {
      setResults(next);
      setSelected(new Set(next.map((r) => r.id).filter((id): id is number => typeof id === "number")));
    }
  };

  const importSelected = async () => {
    await runTask("正在导入项目", async () => {
      for (const id of selected) {
        const project = await call<Project>("import_scan_result", { scanId: id });
        await call("check_project_update", { projectId: project.id });
      }
    });
    setResults((prev) => prev.map((r) => (r.id && selected.has(r.id) ? { ...r, imported: true } : r)));
  };

  return (
    <section>
      <div className="grid two">
        <label className="field">
          <span>扫描目录（每行一个）</span>
          <textarea value={rootsText} onChange={(e) => setRootsText(e.target.value)} rows={8} />
        </label>
        <div className="panel compact">
          <label className="field">
            <span>最大扫描深度</span>
            <input type="number" min={1} max={12} value={depth} onChange={(e) => setDepth(Number(e.target.value))} />
          </label>
          <div className="hint">排除：{excludes.join(", ")}</div>
          {hasWholeC && <div className="alert">不建议扫整个 C:\，请选择项目目录。</div>}
          <button className="primary" onClick={scan}><Search size={16} /> 开始扫描</button>
          <button disabled={selected.size === 0} onClick={importSelected}>导入选中项目</button>
        </div>
      </div>
      {progress && <ScanProgressPanel progress={progress} />}
      <Table>
        <thead>
          <tr>
            <th></th>
            <th>项目</th>
            <th>路径</th>
            <th>平台</th>
            <th>分支</th>
            <th>Commit</th>
            <th>类型</th>
            <th>本地修改</th>
            <th>已导入</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {results.map((r) => (
            <tr key={r.path}>
              <td><input type="checkbox" checked={!!r.id && selected.has(r.id)} onChange={() => r.id && toggleSet(selected, setSelected, r.id)} /></td>
              <td>
                <strong>{repoLabel(r.remote_url) || r.name}</strong>
                {repoLabel(r.remote_url) && <span className="subtle">目录：{r.name}</span>}
              </td>
              <td className="path">{r.path}</td>
              <td>{r.git_platform}</td>
              <td>{r.branch || "-"}</td>
              <td>{r.commit || "-"}</td>
              <td>{r.project_type}</td>
              <td>{r.dirty ? <Badge tone="warn">有修改</Badge> : "干净"}</td>
              <td>{r.imported ? "是" : "否"}</td>
              <td><SmallButton onClick={() => call("open_path", { path: r.path })}>打开目录</SmallButton></td>
            </tr>
          ))}
        </tbody>
      </Table>
    </section>
  );
}

function ScanProgressPanel({ progress }: { progress: ScanProgress }) {
  const current = progress.current_path || progress.current_root || "等待扫描任务";
  const done = progress.phase === "done";
  return (
    <div className={`scan-progress ${done ? "done" : ""}`}>
      <div className="scan-progress-head">
        <strong>{progress.message}</strong>
        <Badge tone={done ? "ok" : "info"}>已发现 {progress.found} 个</Badge>
      </div>
      <div className="progress-track"><span /></div>
      <div className="scan-current">{current}</div>
    </div>
  );
}

function ProjectsPage({
  projects,
  runTask,
}: {
  projects: Project[];
  runTask: <T>(label: string, task: () => Promise<T>) => Promise<T | undefined>;
}) {
  const [analysis, setAnalysis] = useState<Record<number, RiskAnalysis>>({});
  const [backups, setBackups] = useState<Record<number, BackupRecord[]>>({});
  const [dirtyProject, setDirtyProject] = useState<Project | null>(null);

  const check = (project: Project) =>
    runTask(`正在检查 ${project.name}`, () => call<GitStatus>("check_project_update", { projectId: project.id }));

  const analyze = async (project: Project) => {
    const result = await runTask(`正在分析 ${project.name}`, () =>
      call<RiskAnalysis>("analyze_update_risk", { projectId: project.id }),
    );
    if (result) setAnalysis((prev) => ({ ...prev, [project.id]: result }));
  };

  const runUpdate = async (project: Project, dirtyStrategy: DirtyStrategy) => {
    await runTask(`正在更新 ${project.name}`, () =>
      call<string>("safe_update_project", { projectId: project.id, dirtyStrategy }),
    );
    setDirtyProject(null);
  };

  const update = async (project: Project) => {
    if (project.status === "dirty" || project.status === "dirty_update_available") {
      setDirtyProject(project);
      return;
    }
    if (!confirm(`确认安全更新 ${project.name}？执行 git pull --ff-only 前会先创建备份。`)) return;
    await runUpdate(project, "reject");
  };

  const loadBackups = async (project: Project) => {
    const result = await call<BackupRecord[]>("list_backups", { projectId: project.id });
    setBackups((prev) => ({ ...prev, [project.id]: result }));
  };

  const rollback = async (project: Project, backup: BackupRecord) => {
    if (!confirm(`确认回滚 ${project.name} 到 ${backup.previous_commit}？确认后会执行 git reset --hard。`)) return;
    await runTask(`正在回滚 ${project.name}`, () =>
      call("rollback_project", { projectId: project.id, backupId: backup.id }),
    );
  };

  return (
    <section>
      {dirtyProject && (
        <DirtyUpdateDialog
          project={dirtyProject}
          onCancel={() => setDirtyProject(null)}
          onMove={() => runUpdate(dirtyProject, "move")}
          onOverwrite={() => runUpdate(dirtyProject, "overwrite")}
        />
      )}
      <Table>
        <thead>
          <tr>
            <th>项目</th>
            <th>路径</th>
            <th>类型</th>
            <th>平台</th>
            <th>分支</th>
            <th>Commit</th>
            <th>更新状态</th>
            <th>风险</th>
            <th>最后检查</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {projects.map((p) => (
            <React.Fragment key={p.id}>
              <tr>
                <td>
                  <strong>{projectLabel(p)}</strong>
                  {projectLabel(p) !== p.name && <span className="subtle">目录：{p.name}</span>}
                </td>
                <td className="path">{p.path}</td>
                <td>{p.project_type}</td>
                <td>{p.git_platform}</td>
                <td>{p.branch || "-"}</td>
                <td>{p.current_commit || "-"}</td>
                <td><StatusBadge status={p.status} /></td>
                <td><RiskBadge risk={p.risk_level} /></td>
                <td>{formatDate(p.updated_at)}</td>
                <td className="actions">
                  <SmallButton onClick={() => check(p)}>检查</SmallButton>
                  <SmallButton onClick={() => analyze(p)}>AI 分析</SmallButton>
                  <SmallButton onClick={() => update(p)}>安全更新</SmallButton>
                  <SmallButton onClick={() => loadBackups(p)}>备份</SmallButton>
                  <SmallButton onClick={() => call("open_path", { path: p.path })}>打开</SmallButton>
                </td>
              </tr>
              {(analysis[p.id] || backups[p.id]) && (
                <tr className="details-row">
                  <td colSpan={10}>
                    {analysis[p.id] && <AnalysisView data={analysis[p.id]} />}
                    {backups[p.id] && (
                      <div className="backup-list">
                        {backups[p.id].length === 0 && <span>还没有备份记录。</span>}
                        {backups[p.id].map((b) => (
                          <button key={b.id} onClick={() => rollback(p, b)}>
                            <RotateCcw size={14} /> {formatDate(b.created_at)} {b.previous_commit}
                          </button>
                        ))}
                      </div>
                    )}
                  </td>
                </tr>
              )}
            </React.Fragment>
          ))}
        </tbody>
      </Table>
    </section>
  );
}

function DirtyUpdateDialog({
  project,
  onCancel,
  onMove,
  onOverwrite,
}: {
  project: Project;
  onCancel: () => void;
  onMove: () => void;
  onOverwrite: () => void;
}) {
  const confirmOverwrite = () => {
    if (confirm(`直接覆盖会丢弃 ${project.name} 的本地修改和未跟踪文件。确认继续吗？`)) {
      onOverwrite();
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="dirty-update-title">
      <div className="modal">
        <div className="modal-title">
          <ShieldAlert size={20} />
          <h2 id="dirty-update-title">项目有本地修改</h2>
        </div>
        <p>
          {projectLabel(project)} 当前工作区不干净。请选择处理方式后再更新。
        </p>
        <div className="choice-grid">
          <button onClick={onMove}>
            <strong>移走后更新</strong>
            <span>把改动复制到备份目录 dirty_changes，再清理工作区并拉取更新。</span>
          </button>
          <button className="danger" onClick={confirmOverwrite}>
            <strong>直接覆盖更新</strong>
            <span>丢弃本地修改和未跟踪文件，然后拉取远程更新。</span>
          </button>
        </div>
        <div className="modal-actions">
          <button onClick={onCancel}>取消</button>
        </div>
      </div>
    </div>
  );
}

function LogsPage({ logs }: { logs: UpdateLog[] }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <section>
      <Table>
        <thead>
          <tr>
            <th>时间</th>
            <th>项目</th>
            <th>动作</th>
            <th>状态</th>
            <th>摘要</th>
            <th>耗时</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {logs.map((log) => (
            <React.Fragment key={log.id}>
              <tr>
                <td>{formatDate(log.created_at)}</td>
                <td>{log.project_name || "-"}</td>
                <td>{log.action}</td>
                <td><StatusBadge status={log.status} /></td>
                <td>{log.summary}</td>
                <td>{log.duration_ms} ms</td>
                <td><SmallButton onClick={() => setOpen(open === log.id ? null : log.id)}>详情</SmallButton></td>
              </tr>
              {open === log.id && (
                <tr className="details-row">
                  <td colSpan={7}>
                    <pre>命令: {log.command || "-"}{"\n\n"}STDOUT{"\n"}{log.stdout || ""}{"\n\n"}STDERR{"\n"}{log.stderr || ""}</pre>
                  </td>
                </tr>
              )}
            </React.Fragment>
          ))}
        </tbody>
      </Table>
    </section>
  );
}

function SettingsPage({
  runTask,
}: {
  runTask: <T>(label: string, task: () => Promise<T>) => Promise<T | undefined>;
}) {
  const [settings, setSettings] = useState<Record<string, string>>({});

  useEffect(() => {
    call<SettingItem[]>("get_settings").then((items) => {
      setSettings(Object.fromEntries(items.map((item) => [item.key, item.value])));
    });
  }, []);

  const set = (key: string, value: string) => setSettings((prev) => ({ ...prev, [key]: value }));
  const save = async () => {
    await runTask("正在保存设置", () =>
      call("update_settings", {
        items: Object.entries(settings).map(([key, value]) => ({ key, value })),
      }),
    );
  };

  return (
    <section className="settings">
      <label className="field">
        <span>默认扫描目录</span>
        <textarea value={settings.default_scan_dirs || ""} rows={6} onChange={(e) => set("default_scan_dirs", e.target.value)} />
      </label>
      <label className="field">
        <span>默认备份目录</span>
        <input value={settings.backup_dir || ""} onChange={(e) => set("backup_dir", e.target.value)} />
      </label>
      <div className="setting-note">
        有本地修改的项目更新前会让用户选择：移走后更新，或直接覆盖更新。
      </div>
      <label className="check">
        <input type="checkbox" checked={settings.allow_auto_install_deps === "true"} onChange={(e) => set("allow_auto_install_deps", String(e.target.checked))} />
        允许自动安装依赖
      </label>
      <label className="field">
        <span>LLM 提供方</span>
        <select value={settings.llm_provider || "none"} onChange={(e) => set("llm_provider", e.target.value)}>
          <option>none</option>
          <option>OpenAI Compatible</option>
          <option>Ollama</option>
        </select>
      </label>
      <div className="grid two">
        <label className="field"><span>OpenAI Compatible base_url</span><input value={settings.openai_base_url || ""} onChange={(e) => set("openai_base_url", e.target.value)} /></label>
        <label className="field"><span>OpenAI Compatible model</span><input value={settings.openai_model || ""} onChange={(e) => set("openai_model", e.target.value)} /></label>
        <label className="field"><span>OpenAI API key</span><input type="password" value={settings.openai_api_key || ""} onChange={(e) => set("openai_api_key", e.target.value)} /></label>
        <label className="field"><span>Ollama base_url</span><input value={settings.ollama_base_url || ""} onChange={(e) => set("ollama_base_url", e.target.value)} /></label>
        <label className="field"><span>Ollama model</span><input value={settings.ollama_model || ""} onChange={(e) => set("ollama_model", e.target.value)} /></label>
      </div>
      <button className="primary" onClick={save}>保存设置</button>
    </section>
  );
}

function Metric({ label, value, hint, warn }: { label: string; value: number; hint: string; warn?: boolean }) {
  return (
    <div className={`metric ${warn ? "warn" : ""}`}>
      <span>{label}</span>
      <strong>{value}</strong>
      <em>{hint}</em>
    </div>
  );
}

function AnalysisView({ data }: { data: RiskAnalysis }) {
  return (
    <div className="analysis">
      <div><RiskBadge risk={data.risk_level} /> {data.summary}</div>
      <div className="mini-grid">
        <List title="提交" items={data.major_changes} />
        <List title="文件" items={data.affected_modules} />
        <List title="备份建议" items={data.backup_suggestions} />
        <List title="测试建议" items={data.test_suggestions} />
      </div>
    </div>
  );
}

function List({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <strong>{title}</strong>
      <ul>
        {items.slice(0, 8).map((item) => {
          const [label, url] = splitLinkItem(item);
          return (
            <li key={item}>
              {url ? <a href={url} target="_blank" rel="noreferrer">{label}</a> : label}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Table({ children }: { children: React.ReactNode }) {
  return <div className="table-wrap"><table>{children}</table></div>;
}

function SmallButton({ children, onClick }: { children: React.ReactNode; onClick: () => void }) {
  return <button className="small" onClick={onClick}>{children}</button>;
}

function StatusBadge({ status }: { status: string }) {
  const tone = status.includes("fail") || status === "dirty" || status === "dirty_update_available" || status === "diverged" ? "warn" : status.includes("update") ? "info" : "ok";
  return <Badge tone={tone}>{translateStatus(status)}</Badge>;
}

function RiskBadge({ risk }: { risk: string }) {
  const tone = risk === "high" ? "warn" : risk === "medium" ? "info" : "ok";
  return <Badge tone={tone}>{translateRisk(risk)}</Badge>;
}

function Badge({ children, tone }: { children: React.ReactNode; tone: "ok" | "warn" | "info" }) {
  return <span className={`badge ${tone}`}>{tone === "warn" && <ShieldAlert size={13} />} {children}</span>;
}

function toggleSet<T>(set: Set<T>, setter: (set: Set<T>) => void, item: T) {
  const next = new Set(set);
  if (next.has(item)) next.delete(item);
  else next.add(item);
  setter(next);
}

function formatDate(value?: string | null) {
  if (!value) return "-";
  return new Date(value).toLocaleString("zh-CN");
}

function titleFor(page: Page) {
  return { dashboard: "总览", scan: "扫描项目", projects: "项目管理", logs: "操作日志", settings: "设置" }[page];
}

function subtitleFor(page: Page) {
  return {
    dashboard: "快速查看本地 AI 项目、更新状态和风险概况。",
    scan: "查找 Git 仓库，默认避开系统盘和大体积依赖目录。",
    projects: "检查、分析、安全更新和回滚已导入仓库。",
    logs: "命令输出与操作历史只保存在本机。",
    settings: "配置安全默认值、备份目录和可选 LLM 提供方。",
  }[page];
}

function translateStatus(status: string) {
  const map: Record<string, string> = {
    unknown: "未知",
    up_to_date: "已是最新",
    update_available: "可更新",
    dirty: "有本地修改",
    dirty_update_available: "有修改/可更新",
    diverged: "分支分叉",
    no_upstream: "无 upstream",
    check_failed: "检查失败",
    ahead: "本地超前",
    updated: "已更新",
    test_failed: "测试失败",
    rolled_back: "已回滚",
    success: "成功",
    fail: "失败",
    running: "运行中",
  };
  return map[status] || status;
}

function translateRisk(risk: string) {
  const map: Record<string, string> = {
    low: "低风险",
    medium: "中风险",
    high: "高风险",
    unknown: "未分析",
  };
  return map[risk] || "未分析";
}

function projectLabel(project: Project) {
  return repoLabel(project.remote_url) || project.name;
}

function repoLabel(remote?: string | null) {
  if (!remote) return "";
  const cleaned = remote.trim().replace(/\.git$/i, "").replace(/\/$/g, "");
  const githubSlash = cleaned.match(/github\.com\/([^/]+)\/([^/]+)$/i);
  if (githubSlash) return `${githubSlash[1]}/${githubSlash[2]}`;
  const githubSsh = cleaned.match(/github\.com:([^/]+)\/([^/]+)$/i);
  if (githubSsh) return `${githubSsh[1]}/${githubSsh[2]}`;
  return "";
}

function splitLinkItem(item: string) {
  const [label, url] = item.split("||");
  return [label, url] as const;
}

createRoot(document.getElementById("root")!).render(<App />);
