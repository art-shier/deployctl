import { usePackageInfo } from "./PackageOverview";
import { StackDetails } from "./StackDetails";
import { useDialogFocus } from "./useDialogFocus";
import { LogViewer, type LogTarget } from "./LogViewer";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ComponentType,
  type ReactNode,
} from "react";
import { ChevronLeft, ChevronRight, Plus, RefreshCw, X } from "lucide-react";
import { api, send, type Project, type Release } from "./api";
import {
  DeploymentBatch,
  MAX_DEPLOYMENT_NODES,
  currentHealth,
  type BatchResult,
  activeTask,
  cancellableTask,
  findInstance,
  healthLabel,
  nodeLabel,
  remoteDate,
  stageLabel,
  taskLabel,
  type DeploymentDraft,
  type DeploymentNode,
  type DeploymentTask,
  type Instance,
} from "./remote";

const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : "操作失败，请重试。";
const actionNames: Record<string, string> = {
  install: "安装",
  upgrade: "升级",
  rollback: "回滚",
  stop: "停止服务",
  uninstall: "卸载部署",
};

const actionDescriptions: Record<DeploymentDraft["action"], string> = {
  install: "选择要安装的版本和目标节点。",
  upgrade: "选择升级版本和需要更新的节点。",
  rollback: "使用所选节点上已验证的部署快照恢复服务。",
  stop: "停止所选节点上的应用服务，保留容器和镜像。",
  uninstall: "移除所选节点上的部署容器，保留数据卷和配置。",
};

export function ProjectDeployments({
  project,
  initialVersion = "",
  Dialog,
}: {
  initialVersion?: string;
  project: Project;
  Dialog: ComponentType<{
    title: string;
    close: () => void;
    children: ReactNode;
  }>;
}) {
  const [logTarget, setLogTarget] = useState<LogTarget | null>(null);
  useEffect(() => setLogTarget(null), [project.slug]);
  const base = `/projects/${project.slug}`;
  const [environments, setEnvironments] = useState<string[]>([]);
  const [releases, setReleases] = useState<Release[]>([]);
  const [nodes, setNodes] = useState<DeploymentNode[]>([]);
  const [instances, setInstances] = useState<Instance[]>([]);
  const [tasks, setTasks] = useState<DeploymentTask[]>([]);
  const [draft, setDraft] = useState<DeploymentDraft>({
    node_id: "",
    environment: project.default_environment,
    action: "install",
    version: initialVersion,
    host_port: "",
    bind_address: "",
  });
  const [selectedNodes, setSelectedNodes] = useState<string[]>([]);
  const [selectedInstances, setSelectedInstances] = useState<string[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(!!initialVersion);
  const [drawerNodeQuery, setDrawerNodeQuery] = useState("");
  const [drawerOnlineOnly, setDrawerOnlineOnly] = useState(false);
  const [taskFilter, setTaskFilter] = useState<
    "all" | "active" | "done" | "failed"
  >("all");
  const [taskPage, setTaskPage] = useState(1);
  const [batchResults, setBatchResults] = useState<BatchResult[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [optionsError, setOptionsError] = useState("");
  const [optionsLoading, setOptionsLoading] = useState(true);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [cancelError, setCancelError] = useState("");
  const [cancelling, setCancelling] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [revision, reload] = useState(0);
  const submission = useRef(new DeploymentBatch());
  const mounted = useRef(true);
  const locked = useRef(false);
  locked.current = busy || uncertain;

  useEffect(() => {
    mounted.current = true;
    const guard = (event: Event) => {
      if (
        locked.current &&
        !confirm(
          "部署请求的结果尚未确认。离开后请先查看任务列表，避免重复创建。继续离开？",
        )
      )
        event.preventDefault();
    };
    const unload = (event: BeforeUnloadEvent) => {
      if (locked.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const click = (event: MouseEvent) => {
      const link = (event.target as Element).closest<HTMLAnchorElement>(
        'a[href^="#"]',
      );
      if (link && link.hash !== location.hash && !event.defaultPrevented)
        guard(event);
    };
    window.addEventListener("ctl-before-navigate", guard);
    window.addEventListener("beforeunload", unload);
    document.addEventListener("click", click, true);
    return () => {
      mounted.current = false;
      window.removeEventListener("ctl-before-navigate", guard);
      window.removeEventListener("beforeunload", unload);
      document.removeEventListener("click", click, true);
    };
  }, []);

  const drawerPanel = useDialogFocus(drawerOpen, () => {
    if (!busy) setDrawerOpen(false);
  });

  useEffect(() => {
    const controller = new AbortController();
    const get = <T,>(path: string) =>
      api<T>(path, { signal: controller.signal });
    setOptionsLoading(true);
    setOptionsError("");
    Promise.all([
      get<string[]>(`${base}/environments`),
      get<Release[]>(`${base}/releases`),
    ])
      .then(([environments, releases]) => {
        if (!controller.signal.aborted) {
          setEnvironments(environments);
          setReleases(releases);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setOptionsError(message(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setOptionsLoading(false);
      });
    return () => controller.abort();
  }, [base, revision]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setLoading(true);
    const refresh = async () => {
      try {
        const [nodes, instances, tasks] = await Promise.all([
          api<DeploymentNode[]>(
            `${base}/nodes?environment=${encodeURIComponent(draft.environment)}`,
            { signal: controller.signal },
          ),
          api<Instance[]>(`${base}/instances`, { signal: controller.signal }),
          api<DeploymentTask[]>(`${base}/tasks`, { signal: controller.signal }),
        ]);
        if (!controller.signal.aborted) {
          setNodes(nodes);
          setInstances(instances);
          setTasks(tasks);
          setError("");
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(message(cause));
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
  }, [base, draft.environment, revision]);

  const envOptions = [
    ...new Set([project.default_environment, ...environments]),
  ].filter(Boolean);
  const envInstances = instances.filter(
    (instance) => instance.environment === draft.environment,
  );
  const selectedRelease = releases.find(
    (release) => release.version === draft.version,
  );
  const lifecycle = draft.action === "stop" || draft.action === "uninstall";
  const supportsLifecycle = (id: string) =>
    nodes.some(
      (n) => n.id === id && n.capabilities?.includes("instance_lifecycle_v1"),
    ) && !!findInstance(instances, id, draft.environment)?.actual_version;
  const lookupEndpoint =
    drawerOpen && !lifecycle && draft.action !== "rollback";
  const packageState = usePackageInfo(
    project.slug,
    lookupEndpoint ? draft.version : undefined,
    lookupEndpoint ? draft.environment : undefined,
  );
  const endpoint = packageState?.info?.endpoint;
  const environmentTasks = tasks.filter(
    (task) => task.environment === draft.environment,
  );
  const remainingNodes = selectedNodes.filter(
    (id) =>
      !batchResults.some((result) => result.node_id === id && result.task),
  );
  const selected = nodes.filter((node) => selectedNodes.includes(node.id));
  const active = tasks.some(
    (task) =>
      remainingNodes.includes(task.node_id) &&
      task.environment === draft.environment &&
      activeTask(task.status) &&
      !batchResults.some((result) => result.task?.id === task.id),
  );
  const needsRollback =
    draft.action !== "rollback" &&
    draft.action !== "uninstall" &&
    remainingNodes.some(
      (id) =>
        findInstance(instances, id, draft.environment)?.pending_transaction,
    );

  const update = (changes: Partial<DeploymentDraft>) => {
    submission.current.reset();
    setBatchResults([]);
    setDraft((value) => ({ ...value, ...changes }));
    setActionError("");
    setNotice("");
  };

  const changeEnvironment = (environment: string) => {
    update({ environment, node_id: "" });
    setSelectedNodes([]);
    setSelectedInstances([]);
    setTaskPage(1);
    setCancelError("");
  };

  const openDrawer = (
    action?: DeploymentDraft["action"],
    presetNodeIds?: string[],
  ) => {
    if (!locked.current) {
      if (action) update({ action });
      if (presetNodeIds) setSelectedNodes(presetNodeIds);
    }
    setDrawerOpen(true);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      const results = await submission.current.submit(
        selectedNodes.map((node_id) => ({
          ...draft,
          ...(packageState?.info?.endpoint === null
            ? { host_port: "", bind_address: "" }
            : {}),
          node_id,
        })),
        (body) => api<DeploymentTask>(`${base}/tasks`, send("POST", body)),
      );
      if (mounted.current) {
        setBatchResults(results);
        const count = results.filter((result) => result.task).length;
        setNotice(
          `任务已创建：${count} / ${results.length} 个节点。各节点独立执行，请查看部署任务。`,
        );
        if (results.some((result) => result.error))
          setActionError(
            "部分任务创建结果尚未确认或创建失败。重试只提交未成功的节点，已创建任务不会重复提交。",
          );
        setSelectedInstances([]);
        reload((value) => value + 1);
      }
    } catch (cause) {
      if (mounted.current)
        setActionError(
          submission.current.uncertain
            ? "任务创建结果尚未确认。请重试原任务请求，系统会使用同一请求标识确认结果。"
            : message(cause),
        );
    } finally {
      if (mounted.current) {
        setUncertain(submission.current.uncertain);
        setBusy(false);
      }
    }
  };

  const cancel = async (task: DeploymentTask) => {
    if (cancelling) return;
    setCancelling(task.id);
    setCancelError("");
    try {
      await api(`${base}/tasks/${task.id}/cancel`, send("POST", {}));
      if (mounted.current) reload((value) => value + 1);
    } catch (cause) {
      if (mounted.current)
        setCancelError(`取消任务 ${task.id} 失败：${message(cause)}`);
    } finally {
      if (mounted.current) setCancelling("");
    }
  };

  const nodeName = (id: string) =>
    nodes.find((node) => node.id === id)?.name || id;

  // Overview stats
  const states = envInstances.map((instance) =>
    currentHealth(
      instance,
      !!nodes.find((node) => node.id === instance.node_id)?.online && !error,
    ),
  );
  const healthyCount = states.filter((s) => s === "healthy").length;
  const unhealthyCount = states.filter((s) => s === "unhealthy").length;
  const stoppedCount = states.filter((s) => s === "stopped").length;
  const notInstalledCount = states.filter((s) => s === "not_installed").length;
  const unknownCount = states.filter(
    (s) => !["healthy", "unhealthy", "stopped", "not_installed"].includes(s),
  ).length;
  const activeTaskCount = environmentTasks.filter((t) =>
    activeTask(t.status),
  ).length;

  // Filtered & paginated tasks
  const filteredTasks = environmentTasks.filter((task) => {
    if (taskFilter === "active") return activeTask(task.status);
    if (taskFilter === "done") return task.status === "succeeded";
    if (taskFilter === "failed")
      return task.status === "failed" || task.status === "cancelled";
    return true;
  });
  const taskPageSize = 20;
  const taskPages = Math.max(1, Math.ceil(filteredTasks.length / taskPageSize));
  const currentTaskPage = Math.min(taskPage, taskPages);
  const shownTasks = filteredTasks.slice(
    (currentTaskPage - 1) * taskPageSize,
    currentTaskPage * taskPageSize,
  );

  // Drawer node filtering
  const drawerNodes = nodes.filter((node) => {
    if (drawerOnlineOnly && !node.online) return false;
    const q = drawerNodeQuery.trim().toLowerCase();
    if (q && !`${node.name} ${node.id}`.toLowerCase().includes(q)) return false;
    return true;
  });

  const selectAllAvailableDrawerNodes = () => {
    update({});
    const eligible = drawerNodes
      .filter((node) => {
        const running = tasks.some(
          (task) =>
            task.node_id === node.id &&
            task.environment === draft.environment &&
            activeTask(task.status),
        );
        return (
          node.enabled && !running && (!lifecycle || supportsLifecycle(node.id))
        );
      })
      .slice(0, MAX_DEPLOYMENT_NODES)
      .map((node) => node.id);
    setSelectedNodes(eligible);
  };

  return (
    <div className="remote-page">
      <div className="section-heading" style={{ marginBottom: 0 }}>
        <div>
          <h2>远程部署</h2>
          <p className="muted small">
            查看实例健康与部署任务；勾选实例或点击「发起部署」在右侧抽屉创建任务。
          </p>
        </div>
        <div className="actions">
          <div className="seg-pills" role="group" aria-label="切换部署环境">
            {envOptions.map((environment) => (
              <button
                key={environment}
                type="button"
                disabled={busy || uncertain}
                className={draft.environment === environment ? "active" : ""}
                onClick={() => changeEnvironment(environment)}
              >
                {environment}
              </button>
            ))}
          </div>
          <button disabled={busy} onClick={() => reload((value) => value + 1)}>
            <RefreshCw size={15} />
            刷新部署
          </button>
          <button
            className="primary"
            onClick={() => openDrawer()}
            aria-label="打开发起部署抽屉"
          >
            <Plus size={15} />
            发起部署
          </button>
        </div>
      </div>

      {(error || optionsError) && (
        <div className="notice error" role="alert">
          {error || optionsError}
          <button onClick={() => reload((value) => value + 1)}>重试加载</button>
        </div>
      )}

      {notice && !drawerOpen && (
        <p className="notice success" role="status">
          {notice}
        </p>
      )}
      {uncertain && !drawerOpen && (
        <div className="notice warn" role="alert">
          <span>
            上次部署请求的结果尚未确认，可打开抽屉核对或直接重试原任务请求。
          </span>
          <div className="actions">
            <button className="sm" onClick={() => setDrawerOpen(true)}>
              查看抽屉
            </button>
            <button
              className="primary sm"
              disabled={busy}
              onClick={(e) => void submit(e as unknown as FormEvent)}
            >
              重试原任务请求
            </button>
          </div>
        </div>
      )}

      {/* 服务运行概览 KPI */}
      <section className="remote-section">
        <div className="kpi-grid cols-5" style={{ margin: 0 }}>
          <div className="kpi-card">
            <span>环境实例数</span>
            <strong>{envInstances.length}</strong>
            <small>{draft.environment} 环境</small>
          </div>
          <div className="kpi-card">
            <span>运行正常</span>
            <strong style={{ color: "var(--ok-text)" }}>{healthyCount}</strong>
            <small>健康观测通过</small>
          </div>
          <div className="kpi-card">
            <span>异常</span>
            <strong
              style={{
                color: unhealthyCount ? "var(--danger-text)" : undefined,
              }}
            >
              {unhealthyCount}
            </strong>
            <small>需关注或回滚</small>
          </div>
          <div className="kpi-card">
            <span>停止 / 未知</span>
            <strong>{stoppedCount + unknownCount}</strong>
            <small>
              {stoppedCount} 停止 · {unknownCount} 未知
            </small>
          </div>
          <div className="kpi-card">
            <span>活动部署任务</span>
            <strong
              style={{ color: activeTaskCount ? "var(--brand)" : undefined }}
            >
              {activeTaskCount}
            </strong>
            <small>排队或执行中</small>
          </div>
        </div>
        <div className="panel runtime-summary" role="status">
          {`${envInstances.length} 个实例：${healthyCount} 个正常，${unhealthyCount} 个异常，${stoppedCount} 个停止，${notInstalledCount} 个未安装，${unknownCount} 个状态未知`}
        </div>
      </section>

      {/* 1. 已部署实例（支持多选批量操作 + 行内快捷操作） */}
      <section className="data-panel">
        <div className="data-panel-heading" style={{ flexWrap: "wrap" }}>
          <div>
            <h3>
              已部署实例
              <span className="count">{envInstances.length}</span>
            </h3>
            <p
              className="muted small"
              style={{ fontWeight: 400, marginTop: 2 }}
            >
              业务健康取自最后一次观测。离线期间显示历史状态。
            </p>
          </div>
          {selectedInstances.length > 0 && (
            <div className="actions">
              <span className="small muted tnum">
                已选 {selectedInstances.length} 台
                {selectedInstances.length === MAX_DEPLOYMENT_NODES &&
                  "（已达单批上限，请分批部署）"}
              </span>
              <button
                className="primary sm"
                onClick={() => openDrawer("upgrade", selectedInstances)}
              >
                批量升级
              </button>
              <button
                className="sm"
                onClick={() => openDrawer("rollback", selectedInstances)}
              >
                批量回滚
              </button>
              <button
                className="text-button sm"
                onClick={() => setSelectedInstances([])}
              >
                清空
              </button>
            </div>
          )}
        </div>
        {loading && (
          <p className="loading" role="status">
            正在刷新部署状态…
          </p>
        )}
        {envInstances.length ? (
          <div className="table-wrap">
            <table aria-label="已部署实例">
              <thead>
                <tr>
                  <th style={{ width: 40, textAlign: "center" }}>
                    <input
                      type="checkbox"
                      aria-label="全选已部署实例"
                      checked={
                        envInstances.length > 0 &&
                        (selectedInstances.length === MAX_DEPLOYMENT_NODES ||
                          envInstances.every((i) =>
                            selectedInstances.includes(i.node_id),
                          ))
                      }
                      onChange={(e) =>
                        setSelectedInstances(
                          e.target.checked
                            ? envInstances
                                .slice(0, MAX_DEPLOYMENT_NODES)
                                .map((i) => i.node_id)
                            : [],
                        )
                      }
                    />
                  </th>
                  <th>节点 / 环境</th>
                  <th>实际版本</th>
                  <th>健康观测</th>
                  <th>绑定</th>
                  <th>事务</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {envInstances.map((instance) => {
                  const node = nodes.find((n) => n.id === instance.node_id);
                  const canManageInstance = supportsLifecycle(instance.node_id);
                  const checked = selectedInstances.includes(instance.node_id);
                  return (
                    <tr
                      key={instance.id}
                      className={checked ? "row-selected" : ""}
                    >
                      <td style={{ textAlign: "center" }}>
                        <input
                          type="checkbox"
                          aria-label={`勾选实例 ${nodeName(instance.node_id)}`}
                          disabled={
                            !checked &&
                            selectedInstances.length >= MAX_DEPLOYMENT_NODES
                          }
                          checked={checked}
                          onChange={(e) =>
                            setSelectedInstances((ids) =>
                              e.target.checked
                                ? [...new Set([...ids, instance.node_id])]
                                : ids.filter((id) => id !== instance.node_id),
                            )
                          }
                        />
                      </td>
                      <td>
                        <strong>{nodeName(instance.node_id)}</strong>
                        <small className="block muted">
                          {instance.environment} ·{" "}
                          {node ? nodeLabel(node) : "节点不在当前可用范围"}
                        </small>
                      </td>
                      <td>
                        <code className="code-chip">
                          {instance.actual_version || "未安装"}
                        </code>
                      </td>
                      <td>
                        {healthLabel(instance, !error && !!node?.online)}
                        <small className="block muted tnum">
                          {remoteDate(instance.observed_at)}
                        </small>
                      </td>
                      <td>
                        <code>
                          {instance.binding
                            ? `${instance.binding.bind_address}:${instance.binding.host_port}`
                            : "—"}
                        </code>
                      </td>
                      <td>
                        {instance.stack?.recovery_required
                          ? "需要恢复检查"
                          : instance.pending_transaction
                            ? "待回滚恢复"
                            : "无待处理事务"}
                        {instance.stack && (
                          <StackDetails
                            stack={instance.stack}
                            fresh={
                              !error &&
                              !!nodes.find(
                                (node) => node.id === instance.node_id,
                              )?.online &&
                              currentHealth(
                                { ...instance, health: "healthy" },
                                true,
                              ) !== "unknown"
                            }
                          />
                        )}
                      </td>
                      <td>
                        <div
                          className="actions"
                          style={{ justifyContent: "flex-start" }}
                        >
                          {instance.pending_transaction ? (
                            <button
                              className="danger sm"
                              onClick={() =>
                                openDrawer("rollback", [instance.node_id])
                              }
                            >
                              回滚恢复
                            </button>
                          ) : (
                            <button
                              className="sm"
                              onClick={() =>
                                openDrawer(
                                  instance.health === "not_installed"
                                    ? "install"
                                    : "upgrade",
                                  [instance.node_id],
                                )
                              }
                            >
                              {instance.health === "not_installed"
                                ? "重新安装"
                                : "升级"}
                            </button>
                          )}
                          {instance.health !== "not_installed" && (
                            <>
                              <button
                                className="sm"
                                disabled={
                                  !canManageInstance ||
                                  instance.pending_transaction
                                }
                                title={
                                  canManageInstance
                                    ? undefined
                                    : "需要已安装的版本和支持实例操作的节点 Agent（1.22.0 起）"
                                }
                                onClick={() =>
                                  openDrawer("stop", [instance.node_id])
                                }
                              >
                                停止服务
                              </button>
                              <button
                                className="sm danger"
                                disabled={!canManageInstance}
                                title={
                                  canManageInstance
                                    ? undefined
                                    : "需要已安装的版本和支持实例操作的节点 Agent（1.22.0 起）"
                                }
                                onClick={() =>
                                  openDrawer("uninstall", [instance.node_id])
                                }
                              >
                                卸载部署
                              </button>
                            </>
                          )}
                          <button
                            className="sm"
                            onClick={() =>
                              setLogTarget({
                                instance: instance.id,
                                node: nodeName(instance.node_id),
                                environment: instance.environment,
                                services: instance.stack
                                  ? [
                                      ...Object.keys(instance.stack.services),
                                      ...Object.keys(instance.stack.jobs),
                                    ]
                                  : undefined,
                              })
                            }
                          >
                            运行日志
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          !loading && <p className="list-empty">此环境尚无部署实例。</p>
        )}
      </section>

      {/* 2. 部署任务历史（紧贴实例表，带状态筛选与分页） */}
      <section className="data-panel">
        <div className="data-panel-heading" style={{ flexWrap: "wrap" }}>
          <div>
            <h3>
              部署任务
              <span className="count">{environmentTasks.length}</span>
            </h3>
            <p
              className="muted small"
              style={{ fontWeight: 400, marginTop: 2 }}
            >
              最近 200
              条任务。排队与待开始任务可取消，执行中的任务由节点完成并上报。
            </p>
          </div>
          <div className="seg-pills" role="group" aria-label="任务状态筛选">
            {(
              [
                ["all", "全部"],
                ["active", "进行中 / 排队"],
                ["done", "成功"],
                ["failed", "失败 / 取消"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={taskFilter === id ? "active" : ""}
                onClick={() => {
                  setTaskFilter(id);
                  setTaskPage(1);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {cancelError && (
          <p className="notice error" role="alert">
            {cancelError}
          </p>
        )}
        {shownTasks.length ? (
          <>
            <div className="table-wrap">
              <table aria-label="部署任务">
                <thead>
                  <tr>
                    <th>节点 / 环境</th>
                    <th>操作 / 版本</th>
                    <th>状态 / 阶段</th>
                    <th>结果</th>
                    <th>更新时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {shownTasks.map((task) => {
                    const nodeOnline = nodes.find(
                      (node) => node.id === task.node_id,
                    )?.online;
                    const badgeTone =
                      task.status === "succeeded"
                        ? "ok"
                        : task.status === "failed"
                          ? "danger"
                          : activeTask(task.status)
                            ? "info"
                            : "";
                    return (
                      <tr key={task.id}>
                        <td>
                          <strong>{nodeName(task.node_id)}</strong>
                          <small className="block muted">
                            {task.environment}
                          </small>
                          <code className="block muted">{task.id}</code>
                        </td>
                        <td>
                          {actionNames[task.action] || task.action}
                          <small className="block mono">
                            {task.version || "—"}
                          </small>
                        </td>
                        <td>
                          <span className={`badge ${badgeTone}`}>
                            {taskLabel(task.status, nodeOnline)}
                          </span>
                          <small className="block muted">
                            {stageLabel(task.stage)}
                          </small>
                        </td>
                        <td>
                          {task.result?.code
                            ? taskLabel(task.result.code, true)
                            : "—"}
                        </td>
                        <td className="tnum">{remoteDate(task.updated_at)}</td>
                        <td>
                          <div
                            className="actions"
                            style={{ justifyContent: "flex-start" }}
                          >
                            <button
                              className="sm"
                              onClick={() =>
                                setLogTarget({
                                  instance: task.instance_id,
                                  node: nodeName(task.node_id),
                                  environment: task.environment,
                                  task: task.id,
                                })
                              }
                            >
                              部署日志
                            </button>
                            {cancellableTask(task.status) && (
                              <button
                                className="danger sm"
                                disabled={!!cancelling}
                                aria-label={`取消任务 ${task.id}`}
                                onClick={() => void cancel(task)}
                              >
                                {cancelling === task.id
                                  ? "正在取消…"
                                  : "取消任务"}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {taskPages > 1 && (
              <div className="table-footer">
                <span className="small muted tnum">
                  第 {currentTaskPage} / {taskPages} 页 · 匹配{" "}
                  {filteredTasks.length} 条
                </span>
                <div className="actions">
                  <button
                    className="sm"
                    disabled={currentTaskPage <= 1}
                    onClick={() => setTaskPage(currentTaskPage - 1)}
                  >
                    <ChevronLeft size={14} />
                    上一页
                  </button>
                  <button
                    className="sm"
                    disabled={currentTaskPage >= taskPages}
                    onClick={() => setTaskPage(currentTaskPage + 1)}
                  >
                    下一页
                    <ChevronRight size={14} />
                  </button>
                </div>
              </div>
            )}
          </>
        ) : (
          !loading && <p className="list-empty">暂无符合条件的部署任务。</p>
        )}
      </section>

      {/* 右侧滑出部署抽屉 */}
      {drawerOpen && (
        <div
          className="drawer-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) setDrawerOpen(false);
          }}
        >
          <aside
            ref={drawerPanel}
            tabIndex={-1}
            className="drawer-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="deployment-action-title"
          >
            <div className="drawer-head">
              <div>
                <h3 id="deployment-action-title">
                  {actionNames[draft.action]} · {project.slug}
                </h3>
                <p className="xs muted" style={{ marginTop: 2 }}>
                  {actionDescriptions[draft.action]}
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭"
                disabled={busy}
                onClick={() => setDrawerOpen(false)}
              >
                <X size={18} />
              </button>
            </div>
            <form
              onSubmit={submit}
              style={{
                display: "flex",
                flexDirection: "column",
                flex: 1,
                minHeight: 0,
              }}
            >
              <div className="drawer-body">
                <fieldset
                  disabled={busy || uncertain}
                  className="remote-fields"
                >
                  <div className="form-two">
                    <label>
                      部署环境
                      <select
                        value={draft.environment}
                        onChange={(event) =>
                          changeEnvironment(event.target.value)
                        }
                      >
                        {envOptions.map((environment) => (
                          <option key={environment} value={environment}>
                            {environment}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      操作
                      <select
                        aria-label="操作"
                        value={draft.action}
                        onChange={(event) =>
                          update({
                            action: event.target
                              .value as DeploymentDraft["action"],
                          })
                        }
                      >
                        <option value="install">安装</option>
                        <option value="upgrade">升级</option>
                        <option value="rollback">回滚</option>
                        <option value="stop">停止服务</option>
                        <option value="uninstall">卸载部署</option>
                      </select>
                    </label>
                  </div>

                  <fieldset className="scope-options">
                    <legend>
                      目标节点（已选 {selectedNodes.length}，最多 50 个）
                    </legend>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        flexWrap: "wrap",
                      }}
                    >
                      <input
                        aria-label="搜索目标节点"
                        placeholder="搜索节点名…"
                        value={drawerNodeQuery}
                        onChange={(e) => setDrawerNodeQuery(e.target.value)}
                        style={{ flex: 1, minWidth: 140 }}
                      />
                      <label className="checkbox small">
                        <input
                          type="checkbox"
                          checked={drawerOnlineOnly}
                          onChange={(e) =>
                            setDrawerOnlineOnly(e.target.checked)
                          }
                        />
                        仅看在线
                      </label>
                      <button
                        type="button"
                        className="sm"
                        onClick={selectAllAvailableDrawerNodes}
                      >
                        全选可用
                      </button>
                    </div>
                    {drawerNodes.map((node) => {
                      const running = tasks.some(
                        (task) =>
                          task.node_id === node.id &&
                          task.environment === draft.environment &&
                          activeTask(task.status),
                      );
                      return (
                        <label key={node.id} className="scope-option">
                          <input
                            type="checkbox"
                            aria-label={`目标节点 ${node.name}`}
                            checked={selectedNodes.includes(node.id)}
                            disabled={
                              !selectedNodes.includes(node.id) &&
                              (running ||
                                (lifecycle && !supportsLifecycle(node.id)) ||
                                !node.enabled ||
                                selectedNodes.length >= MAX_DEPLOYMENT_NODES)
                            }
                            onChange={(event) => {
                              update({});
                              setSelectedNodes((ids) =>
                                event.target.checked
                                  ? [...ids, node.id]
                                  : ids.filter((id) => id !== node.id),
                              );
                            }}
                          />
                          <span>
                            <strong>{node.name}</strong> · {nodeLabel(node)}
                            {running
                              ? " · 已有未完成任务"
                              : lifecycle && !supportsLifecycle(node.id)
                                ? " · 需要已部署实例及支持此操作的 Agent"
                                : ""}
                          </span>
                        </label>
                      );
                    })}
                    {!loading && !drawerNodes.length && (
                      <p className="muted small">
                        {nodes.length
                          ? "没有匹配的节点。"
                          : "当前环境没有可用节点，请在部署节点中配置授权并启用节点。"}
                      </p>
                    )}
                  </fieldset>

                  {selected.some((node) => !node.online) && (
                    <p className="notice warn" style={{ marginBottom: 0 }}>
                      所选节点中有节点失联，对应任务将排队等待连接。任务创建后
                      24 小时内可开始执行。
                    </p>
                  )}

                  {!lifecycle && (
                    <>
                      <label>
                        部署版本
                        <select
                          value={draft.version}
                          disabled={draft.action === "rollback"}
                          onChange={(event) =>
                            update({ version: event.target.value })
                          }
                        >
                          <option value="">使用环境目标版本</option>
                          {releases
                            .filter((release) => release.status === "published")
                            .map((release) => (
                              <option key={release.id} value={release.version}>
                                {release.version}
                              </option>
                            ))}
                        </select>
                      </label>

                      {draft.action !== "rollback" &&
                        selectedRelease?.images && (
                          <details className="stack-details">
                            <summary>
                              查看版本镜像（
                              {Object.keys(selectedRelease.images).length}{" "}
                              个组件）
                            </summary>
                            <p className="muted small">
                              版本 {selectedRelease.version} · 节点 ctl 至少{" "}
                              {selectedRelease.minimum_deployctl_version || "—"}
                              。节点执行前会核对当前配置与数据卷；数据库镜像变更需单独执行维护或恢复。
                            </p>
                            {Object.entries(selectedRelease.images).map(
                              ([name, image]) => (
                                <p key={name}>
                                  <strong>{name}</strong>
                                  <code className="stack-image">{image}</code>
                                </p>
                              ),
                            )}
                          </details>
                        )}
                      <div className="form-two">
                        <label>
                          主机端口
                          <input
                            type="number"
                            min={1}
                            max={65535}
                            step={1}
                            disabled={
                              draft.action === "rollback" ||
                              packageState?.info?.endpoint === null
                            }
                            value={draft.host_port}
                            onChange={(event) =>
                              update({ host_port: event.target.value })
                            }
                            placeholder="使用环境默认端口"
                          />
                          {draft.action !== "rollback" && (
                            <small className="muted">
                              {endpoint
                                ? `主机 ${draft.host_port || (draft.action === "upgrade" && selectedRelease?.schema_version !== 3 && endpoint.name === "app" ? "原绑定或 " + endpoint.host_port : endpoint.host_port)} → ${endpoint.service}:${endpoint.container_port}（${endpoint.name}）`
                                : !draft.version
                                  ? "按环境目标版本的主入口映射"
                                  : packageState?.info
                                    ? "此版本未声明主入口"
                                    : packageState?.error}
                            </small>
                          )}
                        </label>
                        <label>
                          绑定地址
                          <input
                            disabled={
                              draft.action === "rollback" ||
                              packageState?.info?.endpoint === null
                            }
                            value={draft.bind_address}
                            onChange={(event) =>
                              update({ bind_address: event.target.value })
                            }
                            placeholder="使用环境默认地址（默认 127.0.0.1）"
                          />
                        </label>
                      </div>
                    </>
                  )}
                </fieldset>

                {lifecycle ? (
                  <p className="notice warn">
                    {draft.environment} ·{" "}
                    {selected.map((n) => n.name).join("、") || "请选择实例"}：
                    {draft.action === "stop"
                      ? "停止应用服务，持久数据库继续运行，容器和镜像保留。"
                      : "停止并移除此实例的容器（含数据库），清理未被其他容器使用的本机镜像。保留数据卷和配置。"}
                  </p>
                ) : (
                  <p className="muted small">
                    任务创建时冻结版本与配置。回滚使用节点本地受检缓存及原绑定设置。多节点流量需手动配置
                    Nginx、HAProxy 或云负载均衡。
                  </p>
                )}

                {needsRollback && (
                  <p className="notice warn" style={{ marginBottom: 0 }}>
                    所选实例有未完成事务，请选择回滚恢复。
                  </p>
                )}
                {active && !uncertain && (
                  <p className="notice warn" style={{ marginBottom: 0 }}>
                    所选节点的此环境已有未完成任务，请等待任务结束。
                  </p>
                )}
                {actionError && (
                  <p
                    className="notice error"
                    role="alert"
                    style={{ marginBottom: 0 }}
                  >
                    {actionError}
                  </p>
                )}
                {batchResults.length > 0 && (
                  <ul
                    aria-label="批量提交结果"
                    style={{ margin: 0, paddingLeft: 18 }}
                  >
                    {batchResults.map((result) => (
                      <li key={result.node_id} className="small">
                        {nodeName(result.node_id)}：
                        {result.task
                          ? `已创建 · ${result.task.id}`
                          : result.uncertain
                            ? "结果待确认，请重试原请求"
                            : result.error}
                      </li>
                    ))}
                  </ul>
                )}
                {notice && (
                  <p
                    className="notice success"
                    role="status"
                    style={{ marginBottom: 0 }}
                  >
                    {notice}
                  </p>
                )}
              </div>

              <div className="drawer-foot">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setDrawerOpen(false)}
                >
                  关闭
                </button>
                <button
                  className="primary"
                  disabled={
                    busy ||
                    (!uncertain &&
                      (loading ||
                        optionsLoading ||
                        !!error ||
                        !!optionsError ||
                        !selectedNodes.length ||
                        remainingNodes.some(
                          (id) =>
                            !nodes.some(
                              (node) => node.id === id && node.enabled,
                            ),
                        ) ||
                        active ||
                        !!needsRollback ||
                        (lifecycle &&
                          remainingNodes.some(
                            (id) => !supportsLifecycle(id),
                          )) ||
                        (batchResults.length > 0 &&
                          batchResults.every((result) => result.task))))
                  }
                >
                  {busy
                    ? "正在提交…"
                    : uncertain
                      ? "重试原任务请求"
                      : batchResults.some((result) => result.error)
                        ? "重试失败节点"
                        : lifecycle
                          ? "确认" + actionNames[draft.action]
                          : "创建部署任务"}
                </button>
              </div>
            </form>
          </aside>
        </div>
      )}

      {logTarget && (
        <LogViewer
          key={project.slug + logTarget.instance + (logTarget.task || "")}
          project={project.slug}
          target={logTarget}
          Dialog={Dialog}
          close={() => setLogTarget(null)}
        />
      )}
    </div>
  );
}
