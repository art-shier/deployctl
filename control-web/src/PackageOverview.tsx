import { useEffect, useState } from "react";
import { api } from "./api";

export interface PackageInfo {
  version: string;
  components: Record<
    string,
    { kind: string; image: string; depends_on?: Record<string, string> }
  >;
  endpoint: {
    name: string;
    service: string;
    container_port: number;
    host_port: number;
  } | null;
  files: string[];
  checks?: Record<string, boolean>;
  missing?: string[];
}
export function usePackageInfo(
  project: string,
  version?: string,
  environment?: string,
) {
  const path = environment
    ? `/projects/${project}/deployment-package?${new URLSearchParams({ environment, version: version || "" })}`
    : version
      ? `/projects/${project}/releases/${encodeURIComponent(version)}/package-details`
      : "";
  const [state, setState] = useState<{
    path: string;
    info?: PackageInfo;
    error?: string;
  }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    api<PackageInfo>(path, { signal: controller.signal })
      .then((info) => {
        if (!controller.signal.aborted) setState({ path, info });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setState({ path, error: e.message });
      });
    return () => controller.abort();
  }, [path]);
  return state?.path === path ? state : undefined;
}
export function shortImage(image: string) {
  const digest = image.split("@").pop() || image;
  return digest.length > 26
    ? digest.slice(0, 19) + "…" + digest.slice(-4)
    : digest;
}
export function PackageOverview({ info }: { info: PackageInfo }) {
  const kinds: Record<string, string> = {
    persistent: "持久服务",
    application: "应用服务",
    job: "一次性任务",
  };
  const components = Object.entries(info.components);
  return (
    <div className="package-overview">
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>组件</th>
              <th>类型</th>
              <th>镜像 Digest</th>
              {info.checks && <th>仓库校验</th>}
            </tr>
          </thead>
          <tbody>
            {components.map(([name, c]) => (
              <tr key={name}>
                <td>
                  <strong>{name}</strong>
                </td>
                <td>{kinds[c.kind] || c.kind}</td>
                <td>
                  <code title={c.image}>{shortImage(c.image)}</code>
                </td>
                {info.checks && (
                  <td>
                    <span
                      className={
                        "badge " + (info.checks[c.image] ? "success" : "warn")
                      }
                    >
                      {info.checks[c.image]
                        ? "已找到"
                        : info.missing?.includes(c.image)
                          ? "仓库缺失"
                          : "未能验证"}
                    </span>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <dl>
        <dt>主入口</dt>
        <dd>
          {info.endpoint ? (
            <>
              <code>{info.endpoint.name}</code>　主机 {info.endpoint.host_port}{" "}
              → {info.endpoint.service}:{info.endpoint.container_port}
            </>
          ) : (
            "未声明"
          )}
        </dd>
        {components.some(
          ([, c]) => Object.keys(c.depends_on || {}).length > 0,
        ) && (
          <>
            <dt>启动依赖</dt>
            <dd>
              {components
                .filter(([, c]) => Object.keys(c.depends_on || {}).length > 0)
                .map(([name, c]) => (
                  <div key={name}>
                    {Object.entries(c.depends_on || {})
                      .map(
                        ([dep, condition]) =>
                          dep +
                          " " +
                          ({ healthy: "就绪", succeeded: "成功" }[condition] ||
                            condition),
                      )
                      .join("、")}{" "}
                    → {name}
                  </div>
                ))}
            </dd>
          </>
        )}
      </dl>
      <details>
        <summary>发布包文件（{info.files.length}）</summary>
        <p className="small mono">{info.files.join(" · ")}</p>
      </details>
    </div>
  );
}
