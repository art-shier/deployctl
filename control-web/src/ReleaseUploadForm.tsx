import { useState } from "react";
import { api, type Project } from "./api";
import { PackageOverview, type PackageInfo } from "./PackageOverview";
import { uploadRelease } from "./releaseUpload";

export function ReleaseUpload({
  project,
  done,
  openRepository,
}: {
  project: Project;
  done: () => void;
  openRepository?: () => void;
}) {
  const [version, setVersion] = useState(""),
    [file, setFile] = useState<File | null>(null),
    [stable, setStable] = useState(true),
    [proof, setProof] = useState(""),
    [commit, setCommit] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [progress, setProgress] = useState(0);
  const staticProject = project.deployment_type === "static";
  const [preview, setPreview] = useState<PackageInfo | null>(null);
  const inspect = async () => {
    if (!file) return;
    setBusy(true);
    setError("");
    setPreview(null);
    try {
      if (!file.size || file.size > 10 * 1024 * 1024)
        throw new Error("发布包须为非空文件，最大 10 MiB。");
      const info = await api<PackageInfo>(
        `/projects/${project.slug}/package-preview`,
        {
          method: "POST",
          body: file,
          headers: {
            "Content-Type": "application/gzip",
            ...(proof ? { "X-Registry-Verification-Token": proof } : {}),
          },
        },
      );
      setPreview(info);
      setVersion(info.version);
    } catch (e) {
      setError(e instanceof Error ? e.message : "无法校验发布包。");
    } finally {
      setBusy(false);
    }
  };
  const verified =
    !!preview?.checks && Object.values(preview.checks).every(Boolean);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file || (!staticProject && !verified)) return;
    setBusy(true);
    setError("");
    setProgress(0);
    try {
      await uploadRelease(
        project,
        file,
        version,
        stable ? "stable" : "",
        commit || undefined,
        { proof, onProgress: setProgress },
      );
      done();
    } catch (e) {
      setError(e instanceof Error ? e.message : "发布失败。");
    } finally {
      setBusy(false);
      setProof("");
      setPreview(null);
    }
  };
  return (
    <form onSubmit={submit} className="form-stack">
      <p className="muted">
        {staticProject
          ? "上传构建产物的 ZIP 或 tar.gz，解压时保留包内目录结构。压缩包最大 256 MiB。"
          : "镜像需要先推送到项目仓库。上传由 ctl package 生成的标准包。"}
      </p>
      {staticProject && (
        <label>
          版本号
          <input
            value={version}
            onChange={(e) => setVersion(e.target.value)}
            placeholder="v1.0.0"
            required
            disabled={busy}
          />
        </label>
      )}
      <label>
        {staticProject ? "静态文件压缩包" : "选择发布包（.tar.gz）"}
        <input
          type="file"
          accept={staticProject ? ".zip,.tar.gz,.gz" : ".tar.gz,.gz"}
          onChange={(e) => {
            setFile(e.target.files?.[0] ?? null);
            setPreview(null);
            setError("");
          }}
          required
          disabled={busy}
        />
      </label>
      {staticProject && (
        <label>
          来源提交（可选）
          <input
            value={commit}
            onChange={(e) => setCommit(e.target.value)}
            placeholder="Git commit hash"
            disabled={busy}
          />
        </label>
      )}
      <label className="checkbox">
        <input
          type="checkbox"
          checked={stable}
          onChange={(e) => setStable(e.target.checked)}
          disabled={busy}
        />
        发布成功后设为 stable
      </label>
      {!staticProject && (
        <details className="registry-proof">
          <summary>外部私有仓库验证（可选）</summary>
          <label>
            短期 pull Token
            <input
              type="password"
              autoComplete="off"
              maxLength={12288}
              value={proof}
              onChange={(e) => {
                setProof(e.target.value);
                setPreview(null);
              }}
              disabled={busy}
            />
          </label>
          <p className="muted small">
            只验证本次镜像，不保存或转交安装主机。托管 Registry 无需填写。
          </p>
        </details>
      )}
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      {preview && (
        <>
          <strong>预览发布包 · {preview.version}</strong>
          <PackageOverview info={preview} />
          {!verified && (
            <p className="notice warn">
              请在项目镜像仓库补传对应
              Digest，或检查仓库读取权限，然后重新校验。
              {openRepository && (
                <button type="button" onClick={openRepository}>
                  项目镜像仓库
                </button>
              )}
            </p>
          )}
        </>
      )}
      {busy && (
        <p role="status" className="small muted">
          {progress ? `已上传 ${progress}%` : "正在校验发布包与镜像…"}
        </p>
      )}
      {!staticProject && !verified && (
        <button
          type="button"
          className="primary"
          disabled={busy || !file}
          onClick={inspect}
        >
          {preview ? "重新校验" : "预览并校验"}
        </button>
      )}
      {(staticProject || preview) && (
        <button
          className="primary"
          disabled={busy || (!staticProject && !verified)}
        >
          {staticProject ? "登记版本" : "确认添加版本"}
        </button>
      )}
    </form>
  );
}
