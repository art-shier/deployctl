import {
  useEffect,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  RegisterSystemRelease,
  VersionRegistrationAccess,
  SystemReleaseDetails,
} from "./SystemReleaseRegistration";
import { ChevronLeft, ChevronRight, RefreshCw, Server } from "lucide-react";
import { api, send } from "./api";
import { remoteDate, type DeploymentNode } from "./remote";
import {
  activeUpdate,
  blockedReason,
  catalogErrorText,
  eligibility,
  UpdateSubmission,
  updateRequestStorage,
  type UpdateDraft,
  type UpdateJob,
  type Updater,
  type ReleaseCatalog,
  type SystemRelease,
  isNewerRelease,
  type UpdateState,
} from "./systemUpdates";
import "./systemUpdates.css";

type DialogType = ComponentType<{
  title: string;
  children: ReactNode;
  close: () => void;
}>;
type Target = {
  kind: "node" | "center";
  target_id: string;
  name: string;
  updater?: Updater;
  node?: DeploymentNode;
};

const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : "操作失败，请重试。";
const statusName = (value: string) =>
  ({
    queued: "排队中",
    leased: "已领取",
    running: "执行中",
    succeeded: "成功",
    rolled_back: "已回滚",
    failed: "失败",
    needs_attention: "需要人工处理",
    cancelled: "已取消",
  })[value] || value;
const stageName = (value: string) =>
  ({
    queued: "排队",
    waiting: "等待业务任务结束",
    downloading: "下载并校验",
    backing_up: "备份",
    stopping: "停止服务",
    installing: "安装",
    restarting: "重启",
    verifying: "健康验证",
    restoring: "恢复原版本",
    completed: "已完成",
    failed: "失败",
    interrupted: "执行中断",
  })[value] || value;
const resultName = (value: string) =>
  ({
    ok: "已验证",
    download_failed: "下载或校验失败",
    backup_failed: "备份失败",
    install_failed: "安装失败",
    health_failed: "健康验证失败",
    rolled_back: "已恢复原版本",
    interrupted: "执行中断",
    manual_recovery_required: "请在主机上检查备份与待处理状态",
  })[value] || value;

const statusTone = (status: string) => {
  if (status === "succeeded") return "ok";
  if (status === "running" || status === "leased") return "info";
  if (status === "needs_attention") return "warn";
  if (status === "failed" || status === "rolled_back") return "danger";
  return "";
};

function Setup({
  target,
  Dialog,
  close,
}: {
  target: Target;
  Dialog: DialogType;
  close: () => void;
}) {
  const center = target.kind === "center";
  return (
    <Dialog title={`更新服务说明 · ${target.name}`} close={close}>
      <div className="form-stack">
        <p>
          {center
            ? "更新服务随中心安装、升级自动配置。安装程序使用本机已有身份完成接入，无需另外生成凭据或登记。"
            : "节点安装时会自动安装并启动 Agent 和更新服务，只需首次接入节点的一次性凭据，无需再次登记更新器。"}
        </p>
        <p>
          更新服务在宿主机独立运行，中心或 Agent 停止升级时仍能继续执行。
          正常安装后，这里会自动显示版本和连接状态。
        </p>
        <h3>已有主机补装或修复</h3>
        <p>
          在对应的 Linux 宿主机上，使用包含此能力的官方 ctl 执行以下命令。
          {center
            ? "命令从本机中心配置读取身份。"
            : "命令复用本机节点身份，不会重新创建节点，也不再要求接入凭据。"}
        </p>
        <code className="code-block">
          {center
            ? "sudo ctl updater setup --kind center --server-home /opt/ctl-platform"
            : "sudo ctl agent install --executable /usr/local/bin/ctl"}
        </code>
        <p className="muted small">
          以上使用默认目录。自定义安装请沿用原来的路径和服务名；先运行命令的
          --help 查看参数。
          不要删除现有身份和任务日志。有正在执行或待恢复的更新时，请先处理任务。
        </p>
        <h3>检查运行状态</h3>
        <code className="code-block">
          sudo systemctl status{" "}
          {center ? "ctl-updater-center" : "ctl-agent ctl-updater-node"}
        </code>
        <p className="muted small">
          若已安装但仍未连接，请检查对应服务日志及主机到中心的网络。自定义服务名请使用实际名称。
          状态每 5 秒自动刷新。
        </p>
        <a className="inline-link" href="#agent">
          查看 CLI 安装与校验说明
        </a>
      </div>
    </Dialog>
  );
}

export function SystemUpdatesPage({ Dialog }: { Dialog: DialogType }) {
  const [activeTab, setActiveTab] = useState<"console" | "catalog" | "jobs">(
    "console",
  );
  const [registerOpen, setRegisterOpen] = useState(false);
  const [registrationAccess, setRegistrationAccess] = useState(false);
  const [releaseDetails, setReleaseDetails] = useState<SystemRelease | null>(
    null,
  );
  const [state, setState] = useState<UpdateState>({ updaters: [], jobs: [] });
  const [nodes, setNodes] = useState<DeploymentNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [revision, reload] = useState(0);
  const [catalog, setCatalog] = useState<ReleaseCatalog | null>(null);
  const releases = catalog?.releases || [];
  const [catalogBusy, setCatalogBusy] = useState(true);
  const [catalogSyncing, setCatalogSyncing] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [catalogNotice, setCatalogNotice] = useState("");
  const catalogRequest = useRef<AbortController | null>(null);
  const manualCatalogRequest = useRef(false);
  const catalogSelectionLocked = useRef(false);
  const [requestStore] = useState(updateRequestStorage);
  const [submission] = useState(() => new UpdateSubmission(requestStore));
  const [version, setVersion] = useState(() => submission.draft?.version || "");
  const [selected, setSelected] = useState<string[]>(
    () => submission.draft?.updater_ids || [],
  );
  const [parallelism, setParallelism] = useState(
    () => submission.draft?.parallelism || 1,
  );
  const [setup, setSetup] = useState<Target | null>(null);
  const [review, setReview] = useState<"node" | "center" | null>(null);
  const [backup, setBackup] = useState(false);
  const [draft, setDraft] = useState<UpdateDraft | null>(
    () => submission.draft,
  );
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const mutation = useRef<AbortController | null>(null);

  // Fleet filters & pagination
  const [nodeFilter, setNodeFilter] = useState<
    "all" | "eligible" | "uptodate" | "blocked"
  >("all");
  const [nodeQuery, setNodeQuery] = useState("");
  const [curVerFilter, setCurVerFilter] = useState("");
  const [fleetPage, setFleetPage] = useState(1);

  // Catalog filters & pagination
  const [catalogQuery, setCatalogQuery] = useState("");
  const [catalogSourceFilter, setCatalogSourceFilter] = useState("");
  const [catalogPage, setCatalogPage] = useState(1);

  // Jobs filter
  const [jobFilter, setJobFilter] = useState<
    "all" | "active" | "needs_attention" | "succeeded" | "failed"
  >("all");

  useEffect(() => () => mutation.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const [next, nextNodes] = await Promise.all([
          api<UpdateState>("/system-updates", { signal: controller.signal }),
          api<DeploymentNode[]>("/nodes", { signal: controller.signal }),
        ]);
        if (!controller.signal.aborted) {
          setState(next);
          if (submission.reconcile(next.jobs)) {
            setDraft(null);
            setReview(null);
            setSelected([]);
            setNotice("已在历史记录中确认原请求的更新任务。");
          }
          setNodes(nextNodes);
          setLoadError("");
        }
      } catch (cause) {
        if (!controller.signal.aborted) setLoadError(errorText(cause));
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          timer = setTimeout(refresh, 5000);
        }
      }
    };
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [revision]);

  const loadCatalog = useCallback(async (force: boolean) => {
    if (manualCatalogRequest.current) return;
    catalogRequest.current?.abort();
    const controller = new AbortController();
    catalogRequest.current = controller;
    manualCatalogRequest.current = force;
    setCatalogSyncing(force);
    setCatalogBusy(true);
    if (force) setCatalogNotice("");
    try {
      const result = await api<ReleaseCatalog>(
        force ? "/system-updates/catalog/sync" : "/system-updates/catalog",
        { ...(force ? send("POST", {}) : {}), signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setCatalog(result);
      setCatalogError("");
      if (force && !result.sync_error) setCatalogNotice("清单已同步");
      if (result.sync_error) setCatalogNotice("");
      if (!catalogSelectionLocked.current) {
        setVersion((current) =>
          result.releases.some((item) => item.version === current)
            ? current
            : "",
        );
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setCatalogError(errorText(cause));
        setCatalogNotice("");
      }
    } finally {
      if (!controller.signal.aborted) {
        setCatalogBusy(false);
        setCatalogSyncing(false);
        manualCatalogRequest.current = false;
        catalogRequest.current = null;
      }
    }
  }, []);

  useEffect(() => {
    void loadCatalog(false);
    const timer = setInterval(() => {
      if (!catalogRequest.current) void loadCatalog(false);
    }, 30000);
    return () => {
      clearInterval(timer);
      catalogRequest.current?.abort();
    };
  }, [loadCatalog]);

  const centerUpdater = state.updaters.find((item) => item.kind === "center");
  const centerTarget: Target = {
    kind: "center",
    target_id: "center",
    name: "中心",
    updater: centerUpdater,
  };
  const nodeTargets: Target[] = nodes.map((node) => ({
    kind: "node",
    target_id: node.id,
    name: node.name,
    node,
    updater: state.updaters.find(
      (item) => item.kind === "node" && item.target_id === node.id,
    ),
  }));

  const uncertain = submission.uncertain;
  const locked = busy || uncertain;
  catalogSelectionLocked.current = locked || !!review;
  const catalogUnavailable = !releases.some((item) => item.version === version);
  const catalogFailure =
    catalogError || catalogErrorText(catalog?.sync_error || "");

  const reason = (target: Target) => {
    const release = releases.find((item) => item.version === version);
    const base = `https://github.com/art-shier/deployctl/releases/download/${version}/`;
    const custom =
      release &&
      ((release.cli_url && release.cli_url !== base + "deployctl.pyz") ||
        (release.server_url &&
          release.server_url !== base + `ctl-platform-${version}.tar.gz`));
    if (
      custom &&
      target.updater &&
      isNewerRelease("v1.17.0", target.updater.helper_version)
    )
      return "自定义下载地址需要先将更新器升级至 1.17.0";
    return target.updater
      ? eligibility(target.updater, version, state.jobs, target.node)
      : "尚未配置更新服务";
  };

  const classifyNode = (
    target: Target,
  ): { cat: "eligible" | "uptodate" | "blocked"; why: string } => {
    const why = reason(target);
    if (!why) return { cat: "eligible", why: "" };
    if (
      target.updater &&
      version &&
      why === "需要高于当前版本的兼容版本" &&
      target.updater.online &&
      target.updater.ready
    ) {
      return { cat: "uptodate", why };
    }
    return { cat: "blocked", why };
  };

  const evaluatedNodes = nodeTargets.map((target) => ({
    target,
    ...classifyNode(target),
  }));
  const eligibleNodes = evaluatedNodes.filter((x) => x.cat === "eligible");
  const uptodateNodes = evaluatedNodes.filter((x) => x.cat === "uptodate");
  const blockedNodes = evaluatedNodes.filter((x) => x.cat === "blocked");

  const currentVersions = useMemo(
    () =>
      [
        ...new Set(
          nodeTargets
            .map((t) => t.updater?.current_version || t.node?.agent_version)
            .filter(Boolean) as string[],
        ),
      ].sort(),
    [nodeTargets],
  );

  const filteredNodes = evaluatedNodes.filter(({ target, cat }) => {
    if (nodeFilter !== "all" && cat !== nodeFilter) return false;
    const curVer =
      target.updater?.current_version || target.node?.agent_version || "";
    if (curVerFilter && curVer !== curVerFilter) return false;
    const q = nodeQuery.trim().toLowerCase();
    if (
      q &&
      !`${target.name} ${target.target_id} ${target.updater?.platform || ""} ${curVer}`
        .toLowerCase()
        .includes(q)
    )
      return false;
    return true;
  });

  const selectableNodes = filteredNodes.filter(node => node.cat === "eligible").slice(0, 50);
  const fleetPageSize = 10;
  const fleetPages = Math.max(
    1,
    Math.ceil(filteredNodes.length / fleetPageSize),
  );
  const currentFleetPage = Math.min(fleetPage, fleetPages);
  const shownNodes = filteredNodes.slice(
    (currentFleetPage - 1) * fleetPageSize,
    currentFleetPage * fleetPageSize,
  );

  const chosen = nodeTargets.filter(
    (target) => target.updater && selected.includes(target.updater.id),
  );
  const validSelection =
    chosen.length > 0 &&
    chosen.length <= 50 &&
    chosen.length === selected.length &&
    chosen.every((target) => !reason(target));

  const startReview = (kind: "node" | "center") => {
    setActionError("");
    setNotice("");
    setBackup(false);
    setDraft({
      updater_ids: kind === "center" ? [centerUpdater!.id] : [...selected],
      version,
      parallelism: kind === "center" ? 1 : parallelism,
      backup_confirmed: false,
    });
    setReview(kind);
  };

  const submit = async () => {
    if (busy || !draft) return;
    if (!requestStore) {
      setActionError(
        "浏览器无法保存待核对更新请求，请启用当前会话存储后重试。",
      );
      return;
    }
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setActionError("");
    const body = uncertain
      ? draft
      : { ...draft, backup_confirmed: review === "center" };
    setDraft(body);
    try {
      const jobs = await submission.submit(body, (payload) =>
        api<UpdateJob[]>("/system-updates/jobs", {
          ...send("POST", payload),
          signal: controller.signal,
        }),
      );
      if (!controller.signal.aborted) {
        setState((previous) => ({
          ...previous,
          jobs: [
            ...jobs,
            ...previous.jobs.filter(
              (job) => !jobs.some((next) => next.id === job.id),
            ),
          ],
        }));
        setReview(null);
        setDraft(null);
        setSelected([]);
        setNotice("更新任务已提交，将等待相关业务任务结束后执行。");
        reload((value) => value + 1);
      }
    } catch (cause) {
      if (!controller.signal.aborted)
        setActionError(
          submission.uncertain
            ? `提交结果尚未确认。${errorText(cause)} 请使用“重试原请求”核对同一批任务。`
            : errorText(cause),
        );
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const jobAction = async (job: UpdateJob, action: "cancel" | "resolve") => {
    if (locked) return;
    if (
      action === "resolve" &&
      !confirm(
        "请先在目标主机完成修复。中心将验证更新服务已重新上线、就绪且安装版本符合任务记录。确认已恢复？",
      )
    )
      return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setActionError("");
    try {
      const result = await api<UpdateJob>(
        `/system-updates/jobs/${encodeURIComponent(job.id)}/${action}`,
        { ...send("POST", {}), signal: controller.signal },
      );
      if (!controller.signal.aborted) {
        setState((previous) => ({
          ...previous,
          jobs: previous.jobs.map((item) =>
            item.id === result.id ? result : item,
          ),
        }));
        reload((value) => value + 1);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setActionError(errorText(cause));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const centerActive = state.jobs.some(
    (job) =>
      job.kind === "center" && activeUpdate(job.status) && !job.resolved_at,
  );
  const attentionJobs = state.jobs.filter(
    (job) => job.status === "needs_attention" && !job.resolved_at,
  );
  const runningJobs = state.jobs.filter((job) =>
    ["queued", "leased", "running"].includes(job.status),
  );
  const alertJobIds = new Set([
    ...attentionJobs.map((j) => j.id),
    ...runningJobs.slice(0, 2).map((j) => j.id),
  ]);
  const recentConsoleJobs = state.jobs
    .filter((job) => !alertJobIds.has(job.id))
    .slice(0, 3);

  const jobTargetName = (job: UpdateJob) =>
    job.kind === "center"
      ? "中心"
      : nodes.find((node) => node.id === job.target_id)?.name || job.target_id;

  // Catalog tab filtering & pagination
  const filteredReleases = releases.filter((release) => {
    const src = release.registration_source || "imported";
    if (catalogSourceFilter && src !== catalogSourceFilter) return false;
    const q = catalogQuery.trim().toLowerCase();
    if (
      q &&
      !`${release.version} ${release.cli_sha256} ${release.server_sha256}`
        .toLowerCase()
        .includes(q)
    )
      return false;
    return true;
  });
  const catalogPageSize = 10;
  const catalogPages = Math.max(
    1,
    Math.ceil(filteredReleases.length / catalogPageSize),
  );
  const currentCatalogPage = Math.min(catalogPage, catalogPages);
  const shownReleases = filteredReleases.slice(
    (currentCatalogPage - 1) * catalogPageSize,
    currentCatalogPage * catalogPageSize,
  );

  // Jobs tab filtering
  const filteredJobs = state.jobs.filter((job) => {
    if (jobFilter === "active")
      return ["queued", "leased", "running"].includes(job.status);
    if (jobFilter === "needs_attention")
      return job.status === "needs_attention";
    if (jobFilter === "succeeded") return job.status === "succeeded";
    if (jobFilter === "failed")
      return (
        job.status === "failed" ||
        job.status === "rolled_back" ||
        job.status === "cancelled"
      );
    return true;
  });

  const centerDisabledReason = reason(centerTarget);
  const selectedReleaseObj = releases.find((r) => r.version === version);
  const sourceLabels: Record<string, string> = {
    bundled: "镜像内置清单",
    cache: "本地缓存",
    remote: "在线同步",
    none: "暂无清单",
    registered: "中心版本记录",
  };

  return (
    <div className="remote-page system-updates">
      <div className="page-heading" style={{ marginBottom: 4 }}>
        <div>
          <p className="eyebrow">SYSTEM MAINTENANCE</p>
          <h1>系统更新</h1>
          <p className="muted">管理中心与节点 Agent 的官方版本更新。</p>
        </div>
        <div className="actions">
          {catalog?.source === "registered" && (
            <>
              <button
                onClick={() => setRegisterOpen(true)}
                disabled={locked || !!review}
              >
                登记版本
              </button>
              <button
                onClick={() => setRegistrationAccess(true)}
                disabled={locked || !!review}
              >
                流水线登记接入
              </button>
            </>
          )}
          <button
            onClick={() => reload((value) => value + 1)}
            disabled={busy}
          >
            <RefreshCw size={15} />
            刷新状态
          </button>
        </div>
      </div>

      {/* 3-Tab Fleet Update Architecture */}
      <div className="tabs" role="tablist" aria-label="系统更新视图">
        <button
          role="tab"
          aria-selected={activeTab === "console"}
          onClick={() => setActiveTab("console")}
        >
          更新控制台
        </button>
        <button
          role="tab"
          aria-selected={activeTab === "catalog"}
          onClick={() => setActiveTab("catalog")}
        >
          版本库
          <span className="count">{releases.length}</span>
        </button>
        <button
          role="tab"
          aria-selected={activeTab === "jobs"}
          onClick={() => setActiveTab("jobs")}
        >
          任务与历史
          <span className="count">
            {attentionJobs.length > 0
              ? `${attentionJobs.length} 异常 · ${state.jobs.length}`
              : state.jobs.length}
          </span>
        </button>
      </div>

      {loading && <p role="status">正在加载更新服务…</p>}
      {loadError && (
        <div className="notice error" role="alert">
          {centerActive
            ? "中心更新期间连接中断，正在重新连接。"
            : "更新状态加载失败。"}
          {loadError}
          <button onClick={() => reload((value) => value + 1)}>重试状态</button>
          <p className="small">每 5 秒自动重连，当前显示上次状态。</p>
        </div>
      )}
      {actionError && !review && (
        <p className="notice error" role="alert">
          {actionError}
        </p>
      )}
      {notice && (
        <p className="notice success" role="status">
          {notice}
        </p>
      )}
      {catalogNotice && (
        <p className="notice success" role="status">
          {catalogNotice}
        </p>
      )}
      {catalogFailure && (
        <div className="notice error" role="alert">
          {catalogFailure}
          {releases.length > 0 && (
            <p>已保留现有版本清单，可继续选择已知版本。</p>
          )}
        </div>
      )}
      {uncertain && !review && (
        <div className="notice warn">
          <p>
            已恢复原请求，目标版本 {draft?.version}，共{" "}
            {draft?.updater_ids.length} 个目标，并发 {draft?.parallelism}
            。已锁定原请求的目标、版本与并发数。重试会查询或创建同一批任务。
          </p>
          <button
            className="primary"
            disabled={busy}
            onClick={() => void submit()}
          >
            重试原请求
          </button>
        </div>
      )}

      {/* ==================== TAB 1: 更新控制台 ==================== */}
      {activeTab === "console" && (
        <div className="remote-section" style={{ gap: 16 }}>
          {/* 置顶告警 / 活动任务横幅 */}
          {(attentionJobs.length > 0 || runningJobs.length > 0) && (
            <div className="sys-alert-strip">
              {attentionJobs.map((job) => (
                <div className="sys-alert-row warn" key={job.id}>
                  <div>
                    <strong>{jobTargetName(job)} · 需要人工处理</strong>{" "}
                    <code className="code-chip">
                      {job.from_version || "未知"} → {job.version}
                    </code>{" "}
                    <span className="small">
                      {stageName(job.stage)}
                      {job.result_code && ` · ${resultName(job.result_code)}`}
                    </span>
                  </div>
                  <div className="actions">
                    <button
                      className="sm"
                      onClick={() => {
                        setJobFilter("needs_attention");
                        setActiveTab("jobs");
                      }}
                    >
                      查看任务
                    </button>
                    <button
                      className="primary sm"
                      disabled={locked}
                      onClick={() => void jobAction(job, "resolve")}
                    >
                      确认已恢复
                    </button>
                  </div>
                </div>
              ))}
              {runningJobs.slice(0, 2).map((job) => (
                <div className="sys-alert-row info" key={job.id}>
                  <div>
                    <span className="badge info" style={{ marginRight: 8 }}>
                      <span className="status-dot info" />
                      {statusName(job.status)}
                    </span>
                    <strong>{jobTargetName(job)}</strong>{" "}
                    <code className="code-chip">
                      {job.from_version || "未知"} → {job.version}
                    </code>{" "}
                    <span className="small">{stageName(job.stage)}</span>
                  </div>
                  <div className="actions">
                    {job.status === "queued" && (
                      <button
                        className="danger sm"
                        disabled={locked}
                        onClick={() => void jobAction(job, "cancel")}
                      >
                        取消排队任务
                      </button>
                    )}
                    <button
                      className="sm"
                      onClick={() => {
                        setJobFilter("active");
                        setActiveTab("jobs");
                      }}
                    >
                      全部进度
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 紧凑目标版本选择条（不再将长版本表压在操作区上方） */}
          <section className="sys-version-bar" aria-label="目标版本选择">
            <div className="sys-version-picker">
              <label>
                目标版本
                <select
                  aria-label="目标版本"
                  value={version}
                  disabled={locked || catalogBusy || !releases.length}
                  onChange={(event) => {
                    setVersion(event.target.value);
                    setSelected([]);
                  }}
                >
                  <option value="">请选择官方版本</option>
                  {releases.map((item) => (
                    <option key={item.version} value={item.version}>
                      {item.version} · {remoteDate(item.published_at)}
                    </option>
                  ))}
                </select>
              </label>
              {selectedReleaseObj && (
                <button
                  type="button"
                  className="sm"
                  onClick={() => setReleaseDetails(selectedReleaseObj)}
                >
                  查看摘要
                </button>
              )}
              <button
                type="button"
                className="sm"
                disabled={catalogBusy || locked || !!review}
                onClick={() =>
                  void loadCatalog(catalog?.source !== "registered")
                }
              >
                {catalog?.source === "registered"
                  ? "刷新版本"
                  : catalogSyncing
                    ? "正在同步…"
                    : "立即同步清单"}
              </button>
              <button
                type="button"
                className="link-button small"
                onClick={() => setActiveTab("catalog")}
              >
                管理版本库 ({releases.length})
              </button>
            </div>
            <div className="sys-delta-pills">
              <button
                type="button"
                className="sys-delta-pill"
                onClick={() => {
                  setNodeFilter("eligible");
                  setFleetPage(1);
                }}
              >
                <span className="status-dot info" />
                可更新 <strong>{eligibleNodes.length}</strong>
              </button>
              <button
                type="button"
                className="sys-delta-pill"
                onClick={() => {
                  setNodeFilter("uptodate");
                  setFleetPage(1);
                }}
              >
                <span className="status-dot ok" />
                已最新 <strong>{uptodateNodes.length}</strong>
              </button>
              <button
                type="button"
                className="sys-delta-pill"
                onClick={() => {
                  setNodeFilter("blocked");
                  setFleetPage(1);
                }}
              >
                <span className="status-dot warn" />
                阻塞 <strong>{blockedNodes.length}</strong>
              </button>
            </div>
          </section>

          {catalogBusy && !catalog && <p role="status">正在加载版本清单…</p>}
          {catalog && (
            <div className="sys-catalog-meta">
              <span>
                清单来源：<span>{sourceLabels[catalog.source]}</span>
                {catalog.generated_at && (
                  <> · 生成于 {remoteDate(catalog.generated_at)}</>
                )}
                {catalog.source !== "registered" && (
                  <>
                    {" · "}
                    {catalog.last_success_at ? (
                      <>上次成功同步：{remoteDate(catalog.last_success_at)}</>
                    ) : (
                      <span>尚未完成在线同步</span>
                    )}
                  </>
                )}
              </span>
              {catalog.stale && releases.length > 0 && (
                <span>当前使用已有清单，可能不是最新版本。</span>
              )}
            </div>
          )}
          {!catalogBusy && !releases.length && (
            <p className="notice warn" style={{ marginBottom: 0 }}>
              {catalog?.source === "registered"
                ? "暂无可用的兼容版本，请登记版本或等待发布流水线登记。"
                : "暂无可用的兼容版本，请点击「立即同步清单」。"}
            </p>
          )}

          {/* 独立区域 A：控制中心横条卡片 */}
          <section className="center-strip" aria-label="控制中心更新">
            <div className="center-strip-main">
              <span className="project-icon">
                <Server size={16} />
              </span>
              <div style={{ minWidth: 0 }}>
                <div className="title-with-icon" style={{ gap: 8 }}>
                  <h3>中心</h3>
                  <span className="badge info square">管理中心</span>
                  <span
                    className={
                      "badge " +
                      (centerUpdater
                        ? centerUpdater.online
                          ? "ok"
                          : "danger"
                        : "")
                    }
                  >
                    <span
                      className={
                        "status-dot " +
                        (centerUpdater
                          ? centerUpdater.online
                            ? "ok"
                            : "danger"
                          : "neutral")
                      }
                    />
                    {centerUpdater
                      ? centerUpdater.online
                        ? "在线"
                        : "失联"
                      : "尚未连接"}
                  </span>
                  <span className="small muted">
                    {!centerUpdater
                      ? "等待更新服务自动接入"
                      : centerUpdater.ready
                        ? "已就绪"
                        : blockedReason(centerUpdater.blocked_reason)}
                  </span>
                </div>
                <p className="xs muted" style={{ marginTop: 4 }}>
                  {centerUpdater
                    ? `更新服务 ${centerUpdater.helper_version} · 协议 ${centerUpdater.protocol} · ${centerUpdater.platform} · 最近心跳 ${remoteDate(centerUpdater.last_seen)}`
                    : "中心更新单独执行，维护期间暂停领取新的业务部署任务。"}
                  {centerDisabledReason && centerUpdater
                    ? ` · ${centerDisabledReason}`
                    : ""}
                </p>
              </div>
            </div>
            <div className="actions">
              <div className="ver-arrow">
                <span className="code-chip">
                  {centerUpdater?.current_version || "尚未上报"}
                </span>
                {version &&
                  centerUpdater &&
                  isNewerRelease(version, centerUpdater.current_version) && (
                    <>
                      <span className="muted">→</span>
                      <span className="code-chip next">{version}</span>
                    </>
                  )}
              </div>
              <button
                className="text-button sm"
                onClick={() => setSetup(centerTarget)}
              >
                更新说明 中心
              </button>
              {centerUpdater && (
                <button
                  className="primary sm"
                  disabled={
                    locked ||
                    !!centerDisabledReason ||
                    catalogBusy ||
                    catalogUnavailable ||
                    !!loadError
                  }
                  onClick={() => startReview("center")}
                >
                  审阅中心更新
                </button>
              )}
            </div>
          </section>

          {/* 独立区域 B：节点 Agent 集群高密度更新表 */}
          <section className="data-panel">
            <div className="data-panel-heading" style={{ flexWrap: "wrap" }}>
              <div>
                <h2>
                  更新目标
                  <span className="count">{nodeTargets.length}</span>
                </h2>
                <p
                  className="xs muted"
                  style={{ fontWeight: 400, marginTop: 2 }}
                >
                  每 5 秒刷新 · 一次最多选择 50 个节点，建议先选单节点试点。
                </p>
              </div>
              <div className="actions">
                <button
                  type="button"
                  className="sm"
                  disabled={
                    locked ||
                    !selectableNodes.length ||
                    catalogBusy ||
                    catalogUnavailable ||
                    !!loadError
                  }
                  onClick={() =>
                    setSelected(
                      selectableNodes
                        .map((x) => x.target.updater!.id),
                    )
                  }
                >
                  全选可更新 ({selectableNodes.length})
                </button>
                {selected.length > 0 && (
                  <button
                    type="button"
                    className="text-button sm"
                    disabled={locked}
                    onClick={() => setSelected([])}
                  >
                    清空已选
                  </button>
                )}
              </div>
            </div>

            <div className="table-toolbar">
              <div className="seg-pills" role="group" aria-label="节点更新筛选">
                {(
                  [
                    ["all", `全部 (${nodeTargets.length})`],
                    ["eligible", `可更新 (${eligibleNodes.length})`],
                    ["uptodate", `已最新 (${uptodateNodes.length})`],
                    ["blocked", `阻塞 (${blockedNodes.length})`],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={nodeFilter === id ? "active" : ""}
                    onClick={() => {
                      setNodeFilter(id);
                      setFleetPage(1);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="list-filters">
                {currentVersions.length > 1 && (
                  <select
                    aria-label="按当前版本筛选节点"
                    value={curVerFilter}
                    onChange={(e) => {
                      setCurVerFilter(e.target.value);
                      setFleetPage(1);
                    }}
                    style={{ width: 145 }}
                  >
                    <option value="">全部当前版本</option>
                    {currentVersions.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                )}
                <input
                  aria-label="搜索更新节点"
                  placeholder="搜索节点名或平台…"
                  value={nodeQuery}
                  onChange={(e) => {
                    setNodeQuery(e.target.value);
                    setFleetPage(1);
                  }}
                  style={{ width: 200 }}
                />
              </div>
            </div>

            <div className="table-wrap">
              <table aria-label="节点更新目标">
                <thead>
                  <tr>
                    <th style={{ width: 42, textAlign: "center" }}>选择</th>
                    <th>节点 / 平台</th>
                    <th>版本</th>
                    <th>连接与就绪状态</th>
                    <th>更新服务 / 心跳</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {shownNodes.map(({ target, cat, why }) => {
                    const updater = target.updater;
                    const isChecked =
                      !!updater && selected.includes(updater.id);
                    const curVer =
                      updater?.current_version ||
                      target.node?.agent_version ||
                      "尚未上报";
                    const canToggle =
                      !!updater &&
                      !locked &&
                      (isChecked ||
                        (!why &&
                          !catalogBusy &&
                          !catalogUnavailable &&
                          !loadError &&
                          selected.length < 50));
                    return (
                      <tr
                        key={target.target_id}
                        className={
                          isChecked
                            ? "row-selected"
                            : cat !== "eligible"
                              ? "row-muted"
                              : ""
                        }
                      >
                        <td style={{ textAlign: "center" }}>
                          {updater ? (
                            <input
                              type="checkbox"
                              aria-label={`选择 ${target.name}`}
                              checked={isChecked}
                              disabled={!canToggle}
                              onChange={(event) =>
                                setSelected((current) =>
                                  event.target.checked
                                    ? [...current, updater.id]
                                    : current.filter((id) => id !== updater.id),
                                )
                              }
                            />
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td>
                          <strong>{target.name}</strong>
                          <small className="block muted mono">
                            {updater?.platform || target.node?.platform || "—"}
                          </small>
                        </td>
                        <td>
                          <div className="ver-arrow">
                            <span className="code-chip">{curVer}</span>
                            {cat === "eligible" && version && (
                              <>
                                <span className="muted">→</span>
                                <span className="code-chip next">
                                  {version}
                                </span>
                              </>
                            )}
                          </div>
                        </td>
                        <td>
                          {cat === "eligible" ? (
                            <span className="badge ok">
                              <span className="status-dot ok" />
                              在线 · 已就绪
                            </span>
                          ) : !updater ? (
                            <span className="badge">等待更新服务自动接入</span>
                          ) : cat === "uptodate" ? (
                            <span className="badge">
                              <span className="status-dot ok" />
                              {why}
                            </span>
                          ) : (
                            <div>
                              <span
                                className={
                                  "badge " + (updater.online ? "warn" : "danger")
                                }
                              >
                                {updater.online ? "在线" : "失联"} ·{" "}
                                {updater.ready
                                  ? "受限"
                                  : blockedReason(updater.blocked_reason)}
                              </span>
                              <small className="block muted">{why}</small>
                            </div>
                          )}
                        </td>
                        <td className="small muted tnum">
                          {updater ? (
                            <>
                              更新服务 {updater.helper_version} · 协议{" "}
                              {updater.protocol}
                              <small className="block muted">
                                心跳 {remoteDate(updater.last_seen)}
                              </small>
                            </>
                          ) : (
                            "尚未连接"
                          )}
                        </td>
                        <td>
                          <button
                            className="text-button sm"
                            onClick={() => setSetup(target)}
                          >
                            更新说明 {target.name}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {!shownNodes.length && (
                <p className="list-empty">
                  {nodeTargets.length
                    ? "没有符合筛选条件的节点"
                    : "暂无已接入的部署节点"}
                </p>
              )}
            </div>

            {fleetPages > 1 && (
              <div className="table-footer">
                <span className="small muted tnum">
                  第 {currentFleetPage} / {fleetPages} 页 · 共{" "}
                  {filteredNodes.length} 个匹配节点
                </span>
                <div className="actions">
                  <button
                    className="sm"
                    disabled={currentFleetPage <= 1}
                    onClick={() => setFleetPage(currentFleetPage - 1)}
                  >
                    <ChevronLeft size={14} />
                    上一页
                  </button>
                  <button
                    className="sm"
                    disabled={currentFleetPage >= fleetPages}
                    onClick={() => setFleetPage(currentFleetPage + 1)}
                  >
                    下一页
                    <ChevronRight size={14} />
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* 底部悬浮批量执行栏 */}
          <div
            className={
              "fleet-batch-bar" + (selected.length > 0 ? " has-selection" : "")
            }
          >
            <div style={{ display: "grid", gap: 6, minWidth: 0, flex: 1 }}>
              <span className="small tnum">
                <strong>已选 {selected.length} 个节点</strong>
                {version ? ` · 目标 ${version}` : ""}
              </span>
              {chosen.length > 0 && (
                <div className="chip-list">
                  {chosen.slice(0, 5).map((t) => (
                    <span className="sel-chip" key={t.target_id}>
                      {t.name}
                      <button
                        type="button"
                        disabled={locked}
                        aria-label={`移除已选 ${t.name}`}
                        onClick={() =>
                          setSelected((cur) =>
                            cur.filter((id) => id !== t.updater!.id),
                          )
                        }
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  {chosen.length > 5 && (
                    <span className="xs muted">+{chosen.length - 5} 个</span>
                  )}
                </div>
              )}
            </div>
            <div className="fleet-batch-controls">
              <label>
                节点批次并发
                <select
                  aria-label="节点批次并发"
                  value={parallelism}
                  disabled={locked}
                  onChange={(event) =>
                    setParallelism(Number(event.target.value))
                  }
                >
                  {[1, 2, 3, 4, 5].map((value) => (
                    <option key={value} value={value}>
                      {value === 1
                        ? "1 · 逐个更新（默认）"
                        : value + " · 并行更新"}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="primary"
                disabled={
                  locked ||
                  !validSelection ||
                  catalogBusy ||
                  catalogUnavailable ||
                  !!loadError
                }
                onClick={() => startReview("node")}
              >
                审阅节点更新
              </button>
            </div>
          </div>

          {/* 精简最近更新任务（最多展示最近 3 条，完整列表见「任务与历史」Tab） */}
          {recentConsoleJobs.length > 0 && (
            <section className="data-panel">
              <div className="data-panel-heading">
                <h3>最近更新记录</h3>
                {state.jobs.length > 3 && (
                  <button
                    className="link-button small"
                    onClick={() => setActiveTab("jobs")}
                  >
                    查看全部 {state.jobs.length} 条记录
                  </button>
                )}
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>目标 / 任务 ID</th>
                      <th>版本变化</th>
                      <th>状态 / 阶段</th>
                      <th>更新时间</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentConsoleJobs.map((job) => (
                      <tr key={job.id}>
                        <td>
                          <strong>{jobTargetName(job)}</strong>
                          <code className="block muted">{job.id}</code>
                        </td>
                        <td>
                          <code>
                            {job.from_version || "未知"} → {job.version}
                          </code>
                          {job.current_version && (
                            <small className="block muted">
                              已观测 {job.current_version}
                            </small>
                          )}
                        </td>
                        <td>
                          <span className={`badge ${statusTone(job.status)}`}>
                            {statusName(job.status)}
                          </span>
                          <small className="block muted">
                            {stageName(job.stage)}
                            {job.result_code &&
                              ` · ${resultName(job.result_code)}`}
                          </small>
                          {job.status === "needs_attention" && (
                            <small className="block muted">
                              {job.resolved_at
                                ? "已确认恢复，历史结果保留。"
                                : "请先在主机修复安装和待处理状态，再确认恢复。"}
                            </small>
                          )}
                        </td>
                        <td className="small muted tnum">
                          {remoteDate(job.updated_at)} · 并发 {job.parallelism}
                        </td>
                        <td>
                          <div
                            className="actions"
                            style={{ justifyContent: "flex-start" }}
                          >
                            {job.status === "queued" && (
                              <button
                                className="danger sm"
                                disabled={locked}
                                onClick={() => void jobAction(job, "cancel")}
                              >
                                取消排队任务
                              </button>
                            )}
                            {job.status === "needs_attention" &&
                              !job.resolved_at && (
                                <button
                                  className="primary sm"
                                  disabled={locked}
                                  onClick={() => void jobAction(job, "resolve")}
                                >
                                  确认已恢复
                                </button>
                              )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}

      {/* ==================== TAB 2: 版本库（独立分页承载海量版本） ==================== */}
      {activeTab === "catalog" && (
        <section className="data-panel">
          <div className="data-panel-heading" style={{ flexWrap: "wrap" }}>
            <div>
              <h2>
                可用版本库
                <span className="count">{releases.length}</span>
              </h2>
              <p className="xs muted" style={{ fontWeight: 400, marginTop: 2 }}>
                支持协议 1 的 1.15.0 至 2.0.0 之前版本。登记不会执行更新，也不验证下载地址可达性。
              </p>
            </div>
            <div className="actions">
              <button
                className="sm"
                disabled={catalogBusy || locked || !!review}
                onClick={() =>
                  void loadCatalog(catalog?.source !== "registered")
                }
              >
                {catalog?.source === "registered"
                  ? "刷新版本"
                  : catalogSyncing
                    ? "正在同步…"
                    : "立即同步清单"}
              </button>
            </div>
          </div>

          <div className="table-toolbar">
            <div className="list-filters">
              <input
                aria-label="搜索系统版本"
                placeholder="搜索版本号或 SHA-256…"
                value={catalogQuery}
                onChange={(e) => {
                  setCatalogQuery(e.target.value);
                  setCatalogPage(1);
                }}
              />
              {catalog?.source === "registered" && (
                <select
                  aria-label="按登记来源筛选"
                  value={catalogSourceFilter}
                  onChange={(e) => {
                    setCatalogSourceFilter(e.target.value);
                    setCatalogPage(1);
                  }}
                >
                  <option value="">全部来源</option>
                  <option value="pipeline">流水线登记</option>
                  <option value="manual">手动登记</option>
                  <option value="imported">历史清单导入</option>
                </select>
              )}
            </div>
            {catalog && (
              <span className="xs muted">
                来源：{sourceLabels[catalog.source]}
              </span>
            )}
          </div>

          {shownReleases.length ? (
            <>
              <div className="table-wrap">
                <table aria-label="登记版本列表">
                  <thead>
                    <tr>
                      <th>版本</th>
                      <th>发布时间</th>
                      <th>来源</th>
                      <th>CLI SHA-256</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownReleases.map((release) => {
                      const picked = release.version === version;
                      return (
                        <tr
                          key={release.version}
                          className={picked ? "row-selected" : ""}
                        >
                          <td>
                            <strong className="mono">{release.version}</strong>
                            {picked && (
                              <span
                                className="badge info square"
                                style={{ marginLeft: 6 }}
                              >
                                当前目标
                              </span>
                            )}
                          </td>
                          <td className="small muted tnum">
                            {remoteDate(release.published_at)}
                          </td>
                          <td>
                            {{
                              pipeline: "流水线登记",
                              manual: "手动登记",
                              imported: "历史清单导入",
                            }[release.registration_source || "imported"] ||
                              "已登记"}
                          </td>
                          <td>
                            <code className="muted">
                              {release.cli_sha256.slice(0, 14)}…
                            </code>
                          </td>
                          <td>
                            <div
                              className="actions"
                              style={{ justifyContent: "flex-start" }}
                            >
                              <button
                                className={"sm" + (picked ? "" : " primary")}
                                disabled={picked || locked}
                                onClick={() => {
                                  setVersion(release.version);
                                  setSelected([]);
                                  setActiveTab("console");
                                }}
                              >
                                {picked ? "已选为目标" : "设为更新目标"}
                              </button>
                              <button
                                className="sm"
                                onClick={() => setReleaseDetails(release)}
                              >
                                查看 {release.version}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {catalogPages > 1 && (
                <div className="table-footer">
                  <span className="small muted tnum">
                    第 {currentCatalogPage} / {catalogPages} 页 · 共{" "}
                    {filteredReleases.length} 个版本
                  </span>
                  <div className="actions">
                    <button
                      className="sm"
                      disabled={currentCatalogPage <= 1}
                      onClick={() => setCatalogPage(currentCatalogPage - 1)}
                    >
                      <ChevronLeft size={14} />
                      上一页
                    </button>
                    <button
                      className="sm"
                      disabled={currentCatalogPage >= catalogPages}
                      onClick={() => setCatalogPage(currentCatalogPage + 1)}
                    >
                      下一页
                      <ChevronRight size={14} />
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <p className="list-empty">暂无匹配的版本记录。</p>
          )}
        </section>
      )}

      {/* ==================== TAB 3: 任务与历史 ==================== */}
      {activeTab === "jobs" && (
        <section className="data-panel">
          <div className="data-panel-heading" style={{ flexWrap: "wrap" }}>
            <h2>
              进度与历史
              <span className="count">{state.jobs.length}</span>
            </h2>
            <div className="seg-pills" role="group" aria-label="更新任务筛选">
              {(
                [
                  ["all", "全部"],
                  ["active", "进行中 / 排队"],
                  ["needs_attention", "需要人工处理"],
                  ["succeeded", "成功"],
                  ["failed", "回滚 / 失败 / 取消"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={jobFilter === id ? "active" : ""}
                  onClick={() => setJobFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {filteredJobs.length ? (
            <div className="table-wrap">
              <table aria-label="系统更新历史">
                <thead>
                  <tr>
                    <th>目标 / 任务 ID</th>
                    <th>版本变化</th>
                    <th>状态</th>
                    <th>阶段 / 结果</th>
                    <th>更新时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredJobs.map((job) => (
                    <tr key={job.id}>
                      <td>
                        <strong>{jobTargetName(job)}</strong>
                        <code className="block muted">{job.id}</code>
                      </td>
                      <td>
                        <code>
                          {job.from_version || "未知"} → {job.version}
                        </code>
                        {job.current_version && (
                          <small className="block muted">
                            已观测安装版本 {job.current_version}
                          </small>
                        )}
                      </td>
                      <td>
                        <span className={`badge ${statusTone(job.status)}`}>
                          {statusName(job.status)}
                        </span>
                      </td>
                      <td>
                        <div>
                          {stageName(job.stage)}
                          {job.result_code &&
                            ` · ${resultName(job.result_code)}`}
                        </div>
                        {job.status === "needs_attention" && (
                          <small className="block muted">
                            {job.resolved_at
                              ? "已确认恢复，历史结果保留。"
                              : "请先在主机修复安装和待处理状态，再确认恢复以解除业务任务暂停。"}
                          </small>
                        )}
                      </td>
                      <td className="small muted tnum">
                        {remoteDate(job.updated_at)}
                        <small className="block muted">
                          并发 {job.parallelism}
                        </small>
                      </td>
                      <td>
                        <div
                          className="actions"
                          style={{ justifyContent: "flex-start" }}
                        >
                          {job.status === "queued" && (
                            <button
                              className="danger sm"
                              disabled={locked}
                              onClick={() => void jobAction(job, "cancel")}
                            >
                              取消排队任务
                            </button>
                          )}
                          {job.status === "needs_attention" &&
                            !job.resolved_at && (
                              <button
                                className="primary sm"
                                disabled={locked}
                                onClick={() => void jobAction(job, "resolve")}
                              >
                                确认已恢复
                              </button>
                            )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="list-empty">暂无系统更新任务。</p>
          )}
        </section>
      )}

      {/* Modals */}
      {registerOpen && (
        <RegisterSystemRelease
          Dialog={Dialog}
          close={() => setRegisterOpen(false)}
          saved={() => {
            setRegisterOpen(false);
            setCatalogNotice("版本已登记");
            void loadCatalog(false);
          }}
        />
      )}
      {registrationAccess && (
        <VersionRegistrationAccess
          Dialog={Dialog}
          close={() => setRegistrationAccess(false)}
        />
      )}
      {releaseDetails && (
        <SystemReleaseDetails
          release={releaseDetails}
          Dialog={Dialog}
          close={() => setReleaseDetails(null)}
        />
      )}
      {setup && (
        <Setup
          key={setup.kind + setup.target_id}
          target={setup}
          Dialog={Dialog}
          close={() => setSetup(null)}
        />
      )}
      {review && draft && (
        <Dialog
          title={review === "center" ? "确认中心更新" : "确认节点更新"}
          close={() => {
            if (!busy) setReview(null);
          }}
        >
          <div className="form-stack">
            {actionError && (
              <p className="notice error" role="alert">
                {actionError}
              </p>
            )}
            <p>
              目标版本 <strong>{draft.version}</strong> ·{" "}
              {draft.updater_ids.length} 个目标 · 并发 {draft.parallelism}
            </p>
            {review === "center" ? (
              <>
                <p>
                  管理台和 API
                  将短暂中断，页面会持续尝试重连。更新前由服务备份数据库、配置与密钥。大型镜像和物料备份由管理员另行安排。
                </p>
                <p>
                  中心更新失败时不会自动回滚数据库结构。请保留备份，在主机检查安装状态并按需人工恢复。
                </p>
                <label className="scope-option">
                  <input
                    type="checkbox"
                    checked={backup}
                    disabled={locked}
                    onChange={(event) => setBackup(event.target.checked)}
                  />
                  <span>我已安排镜像和物料备份，并接受维护中断</span>
                </label>
              </>
            ) : (
              <>
                <div className="chip-list">
                  {chosen.map((target) => (
                    <span className="sel-chip" key={target.target_id}>
                      {target.name}
                    </span>
                  ))}
                </div>
                <p>
                  更新会等待已有业务任务结束，逐步下载、备份、重启和验证
                  Agent。失败时尝试恢复原版本，无法恢复的目标需要人工处理。
                </p>
              </>
            )}
            <div className="actions">
              <button disabled={busy} onClick={() => setReview(null)}>
                返回
              </button>
              {uncertain && (
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() => void submit()}
                >
                  重试原请求
                </button>
              )}
              {!uncertain && (
                <button
                  className="primary"
                  disabled={busy || (review === "center" && !backup)}
                  onClick={() => void submit()}
                >
                  {busy
                    ? "正在提交…"
                    : review === "center"
                      ? "确认中心更新"
                      : "确认节点更新"}
                </button>
              )}
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
