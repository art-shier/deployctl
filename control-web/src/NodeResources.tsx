import {
  remoteDate,
  type DeploymentNode,
  type ResourceCapacity,
} from "./remote";

const bytes = (value: number) => `${(value / 1024 ** 3).toFixed(1)} GiB`;

function usagePct(value: ResourceCapacity | null) {
  if (!value || value.total_bytes <= 0) return null;
  const used = Math.max(0, value.total_bytes - value.available_bytes);
  return Math.min(100, (100 * used) / value.total_bytes);
}

function capacity(value: ResourceCapacity | null) {
  if (!value) return "未采集";
  const used = value.total_bytes - value.available_bytes;
  return `${bytes(used)} / ${bytes(value.total_bytes)}（${((100 * used) / value.total_bytes).toFixed(1)}%）`;
}

function barTone(pct: number | null, defaultTone = "") {
  if (pct == null) return defaultTone;
  if (pct >= 85) return "danger";
  if (pct >= 70) return "warn";
  return defaultTone;
}

export function NodeResources({
  node,
  unavailable = false,
}: {
  node: DeploymentNode;
  unavailable?: boolean;
}) {
  if (!node.metrics)
    return <span className="muted">尚未采集（需新版 Agent）</span>;
  const metrics = node.metrics;
  const age = Date.now() - Date.parse(node.metrics_at || "");
  const fresh =
    !unavailable &&
    node.online &&
    Number.isFinite(age) &&
    age >= -5000 &&
    age <= 90000;
  const cpuPct =
    metrics.cpu_percent == null
      ? null
      : Math.max(0, Math.min(100, metrics.cpu_percent));
  const memPct = usagePct(metrics.memory);
  const diskPct = usagePct(metrics.disk);

  return (
    <div className="node-resources">
      <div className="node-res-head">
        <strong>{fresh ? "最近采集" : "历史数据 · 当前状态未知"}</strong>
        <small className="muted tnum">
          {remoteDate(node.metrics_at || null)}
        </small>
      </div>
      <div className="metric-row">
        <span className="muted">CPU</span>
        <div className="metric-bar">
          <div
            className={`metric-fill ${barTone(cpuPct, "info")}`}
            style={{ width: `${cpuPct ?? 0}%` }}
          />
        </div>
        <span className="tnum">
          CPU{" "}
          {metrics.cpu_percent == null
            ? "采样中 / 未采集"
            : `${metrics.cpu_percent.toFixed(1)}%`}{" "}
          · {metrics.cpu_cores || "未知"} 核
        </span>
      </div>
      <div className="metric-row">
        <span className="muted">内存</span>
        <div className="metric-bar">
          <div
            className={`metric-fill ${barTone(memPct)}`}
            style={{ width: `${memPct ?? 0}%` }}
          />
        </div>
        <span className="tnum">{capacity(metrics.memory)}</span>
      </div>
      <div className="metric-row">
        <span className="muted">磁盘</span>
        <div className="metric-bar">
          <div
            className={`metric-fill ${barTone(diskPct)}`}
            style={{ width: `${diskPct ?? 0}%` }}
          />
        </div>
        <span className="tnum">{capacity(metrics.disk)}</span>
      </div>
      {metrics.disk && (
        <small className="muted">
          剩余 {bytes(metrics.disk.available_bytes)} · 部署目录{" "}
          {metrics.disk.path}
        </small>
      )}
    </div>
  );
}
