import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { Plus, Search } from "lucide-react";
import { api, type Project, type Release } from "./api";
import { PackageOverview, shortImage, usePackageInfo } from "./PackageOverview";
import { ReleaseImages } from "./ReleaseImages";
import { ReleaseUpload } from "./ReleaseUploadForm";
import { ImagesView } from "./ImagesView";
import type { ImageTag } from "./imageInventory";
import "./versions.css";

function groupedImages(release: Release) {
  const groups = new Map<string, string[]>();
  for (const [name, image] of Object.entries(
    Object.keys(release.images || {}).length
      ? release.images!
      : { app: release.image || "未记录镜像" },
  )) {
    groups.set(image, [...(groups.get(image) || []), name]);
  }
  return [...groups];
}

export function compareVersions(a: string, b: string) {
  const split = (s: string) => s.replace(/^v/, "").split(/-(.*)/);
  const [am, ap] = split(a),
    [bm, bp] = split(b);
  const main = bm.localeCompare(am, "en", { numeric: true });
  if (main) return main;
  if (!ap || !bp) return Number(!!ap) - Number(!!bp);
  const left = ap.split("."),
    right = bp.split(".");
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const l = left[i],
      r = right[i];
    if (l === r) continue;
    const ln = /^\d+$/.test(l),
      rn = /^\d+$/.test(r);
    if (ln !== rn) return ln ? 1 : -1;
    return ln ? r.localeCompare(l, "en", { numeric: true }) : l < r ? 1 : -1;
  }
  return right.length - left.length;
}

type DialogType = ComponentType<{
  title: string;
  close: () => void;
  children: ReactNode;
}>;
export function VersionList({
  project,
  releases,
  Dialog,
  reload,
  deploy,
}: {
  project: Project;
  releases: Release[];
  Dialog: DialogType;
  reload: () => void;
  deploy: (v: string) => void;
}) {
  const [query, setQuery] = useState(""),
    [repository, setRepository] = useState(false),
    [upload, setUpload] = useState(false);
  const [selected, select] = useState<Release | null>(null);
  const [removal, setRemoval] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const details = usePackageInfo(project.slug, selected?.version);
  const close = () => {
    if (!busy) {
      select(null);
      setRemoval(false);
      setError("");
    }
  };
  const references = new Map<string, number>();
  const rows = releases.map((r) => ({ r, groups: groupedImages(r) }));
  for (const { groups } of rows)
    for (const [image] of groups)
      references.set(image, (references.get(image) || 0) + 1);
  const search = query.trim().toLowerCase();
  const [tagIndex, setTagIndex] = useState(new Map<string, string[]>());
  const [tagError, setTagError] = useState("");
  const needsTags = !!search && !repository;
  useEffect(() => {
    if (!needsTags) return;
    const controller = new AbortController();
    setTagError("");
    api<ImageTag[]>(`/projects/${project.slug}/images`, {
      signal: controller.signal,
    })
      .then((images) => {
        const index = new Map<string, string[]>();
        for (const item of images) {
          const tags = index.get(item.digest) || [];
          tags.push(item.tag.toLowerCase());
          index.set(item.digest, tags);
        }
        if (!controller.signal.aborted) setTagIndex(index);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setTagError("仓库标签暂不可用，仍可搜索版本、组件和 Digest。");
      });
    return () => controller.abort();
  }, [project.slug, needsTags]);
  const visible = rows
    .filter(({ r, groups }) =>
      [
        r.version,
        ...groups.flatMap(([image, names]) => [
          image,
          ...names,
          ...(tagIndex.get(image.split("@").pop() || "") || []),
        ]),
      ].some((v) => v.toLowerCase().includes(search)),
    )
    .sort((a, b) => compareVersions(a.r.version, b.r.version));
  async function act(action: "retire" | "delete") {
    if (!selected) return;
    if (action === "retire" && !confirm("停止此版本的新安装？")) return;
    setBusy(true);
    setError("");
    try {
      const path = `/projects/${project.slug}/releases/${selected.version}`;
      await api(action === "retire" ? path + "/retire" : path, {
        method: action === "retire" ? "POST" : "DELETE",
      });
      select(null);
      setRemoval(false);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="version-view">
      {repository && (
        <>
          <button className="text-button" onClick={() => setRepository(false)}>
            {upload ? "← 返回添加版本" : "← 返回发布版本"}
          </button>
          <ImagesView project={project} Dialog={Dialog} />
        </>
      )}
      <div hidden={repository}>
        <header className="section-heading">
          <h2>发布版本</h2>
          <div className="actions">
            <button onClick={() => setRepository(true)}>项目镜像仓库</button>
            <button className="primary" onClick={() => setUpload(true)}>
              <Plus size={16} />
              添加版本
            </button>
          </div>
        </header>
        <label className="version-search">
          <Search size={16} />
          <input
            aria-label="搜索版本、组件、标签或 Digest"
            placeholder="搜索版本、组件、标签或 Digest"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {search && tagError && <p className="small muted">{tagError}</p>}
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>发布日期</th>
                <th aria-sort="descending">版本号 ↓</th>
                <th>镜像 / Digest</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(({ r, groups }) =>
                groups.map(([image, names], index) => (
                  <tr key={r.id + image}>
                    {index === 0 && (
                      <>
                        <td rowSpan={groups.length} className="muted">
                          {new Date(r.created_at).toLocaleDateString("sv-SE")}
                        </td>
                        <td rowSpan={groups.length}>
                          <button
                            className="link-button mono"
                            onClick={() => select(r)}
                          >
                            {r.version}
                          </button>
                          <small className="block muted">
                            {groups.length} 个镜像
                          </small>
                        </td>
                      </>
                    )}
                    <td>
                      <strong>{names.join("、")}</strong>{" "}
                      {(references.get(image) || 0) > 1 && (
                        <span className="badge">跨版本共用</span>
                      )}
                      <small className="block mono muted" title={image}>
                        {shortImage(image)}
                      </small>
                    </td>
                    {index === 0 && (
                      <>
                        <td rowSpan={groups.length}>
                          <span
                            className={
                              "badge " +
                              (r.status === "published" ? "success" : "")
                            }
                          >
                            {r.status === "published"
                              ? "已登记"
                              : r.status === "deleting"
                                ? "待清理"
                                : "已停用"}
                          </span>
                        </td>
                        <td rowSpan={groups.length}>
                          <button onClick={() => select(r)}>版本详情 →</button>
                        </td>
                      </>
                    )}
                  </tr>
                )),
              )}
              {!visible.length && (
                <tr>
                  <td colSpan={5} className="muted">
                    {query ? "没有匹配的版本" : "还没有发布版本"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      {upload && (
        <div hidden={repository}>
          <Dialog title="添加版本" close={() => setUpload(false)}>
            <ReleaseUpload
              project={project}
              openRepository={() => setRepository(true)}
              done={() => {
                setUpload(false);
                reload();
              }}
            />
          </Dialog>
        </div>
      )}
      {selected && (
        <Dialog
          title={(removal ? "删除版本" : "版本详情") + " · " + selected.version}
          close={close}
        >
          <div className="detail-stack version-detail">
            {removal ? (
              <>
                <p>
                  确认删除此版本？托管仓库会清理最后一个引用已解除的镜像。其他版本仍引用的镜像将保留。
                </p>
                {groupedImages(selected).map(([image, names]) => (
                  <p key={image}>
                    <strong>{names.join("、")}　</strong>
                    <code>{shortImage(image)}</code>　
                    {(references.get(image) || 0) > 1
                      ? "其他版本仍在引用"
                      : "服务端将复核仓库引用"}
                  </p>
                ))}
              </>
            ) : (
              <>
                <div className="version-package-heading">
                  <div>
                    <strong>
                      {project.slug}-{selected.version}.tar.gz
                    </strong>
                    <small className="block muted">
                      {new Date(selected.created_at).toLocaleDateString(
                        "sv-SE",
                      )}{" "}
                      发布
                    </small>
                  </div>
                  <span
                    className={
                      "badge " +
                      (selected.status === "published" ? "success" : "")
                    }
                  >
                    {selected.status === "published"
                      ? "已登记"
                      : selected.status === "deleting"
                        ? "待清理"
                        : "已停用"}
                  </span>
                </div>
                {details?.info ? (
                  <PackageOverview info={details.info} />
                ) : (
                  <>
                    <ReleaseImages release={selected} />
                    <small className="muted">
                      {details?.error || "正在读取发布清单…"}
                    </small>
                  </>
                )}
                <details>
                  <summary>版本信息与安装命令</summary>
                  <p>发布包 SHA256</p>
                  <code className="code-block">{selected.sha256}</code>
                  <p>提交：{selected.commit || "未记录"}</p>
                  <code className="code-block">
                    ctl install {project.slug} --env{" "}
                    {project.default_environment} --version {selected.version}
                  </code>
                  {selected.status === "published" && (
                    <button disabled={busy} onClick={() => act("retire")}>
                      停止新安装
                    </button>
                  )}
                </details>
              </>
            )}
            {error && (
              <div className="error" role="alert">
                {error}
              </div>
            )}
            <div className="actions">
              <button
                className="danger"
                disabled={busy}
                onClick={() => (removal ? act("delete") : setRemoval(true))}
              >
                {removal ? "确认删除版本" : "删除版本"}
              </button>
              <button
                disabled={busy}
                onClick={removal ? () => setRemoval(false) : close}
              >
                {removal ? "取消" : "关闭"}
              </button>
              {!removal && selected.status === "published" && (
                <button
                  className="primary"
                  onClick={() => deploy(selected.version)}
                >
                  部署此版本
                </button>
              )}
            </div>
          </div>
        </Dialog>
      )}
    </section>
  );
}
