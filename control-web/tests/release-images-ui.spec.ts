import { test, expect } from "@playwright/test";

for (const width of [1440, 390]) {
  test(`multi-service release images appear in list and details at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const project = {
      slug: "notes",
      name: "Notes",
      group: "apps",
      default_environment: "prod",
      deployment_type: "docker",
    };
    const image = "ctl.example/notes@sha256:" + "a".repeat(64);
    const postgres = "ctl.example/notes@sha256:" + "b".repeat(64);
    const release = {
      id: "release",
      version: "v2.0.0",
      image: "",
      images: { api: image, postgres, restore: image },
      status: "published",
      size: 1200,
      created_at: "2026-11-16T09:00:00Z",
      sha256: "c".repeat(64),
    };
    await page.route("**/api/v1/**", async (route) => {
      const path = new URL(route.request().url()).pathname.replace(
        "/api/v1",
        "",
      );
      let json: unknown = [];
      if (path === "/me") json = { role: "owner" };
      if (path === "/groups") json = [{ slug: "apps", name: "Apps" }];
      if (path === "/projects") json = [project];
      if (path === "/projects/notes") json = project;
      if (path.endsWith("/images"))
        json = [{ tag: "database-latest", digest: postgres.split("@")[1] }];
      if (path.endsWith("/environments")) json = ["prod"];
      if (path.endsWith("/releases"))
        json = [
          release,
          {
            ...release,
            id: "old",
            version: "v1.0.0",
            images: undefined,
            image: "legacy@sha256:old",
          },
        ];
      if (path.endsWith("/package-details"))
        json = {
          version: "v2.0.0",
          components: {
            api: { kind: "application", image },
            restore: { kind: "job", image },
            postgres: { kind: "persistent", image: postgres },
          },
          endpoint: {
            name: "api.http",
            service: "api",
            container_port: 8080,
            host_port: 8081,
          },
          files: ["release.yaml", "compose.yaml", ".env.example", "README.md"],
        };
      await route.fulfill({ json });
    });
    await page.goto("/#project/notes");
    await page.getByRole("tab", { name: "版本", exact: true }).click();
    await expect(page.getByText("api、restore", { exact: true })).toBeVisible();
    await expect(page.getByText("postgres", { exact: true })).toBeVisible();
    await expect(
      page.locator('small[title="legacy@sha256:old"]'),
    ).toBeVisible();
    await page
      .getByLabel("搜索版本、组件、标签或 Digest")
      .fill("database-latest");
    await expect(
      page.getByRole("button", { name: "v1.0.0", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "v2.0.0", exact: true }),
    ).toBeVisible();
    await page.getByLabel("搜索版本、组件、标签或 Digest").fill("");
    await page.getByRole("button", { name: "v2.0.0", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("api", { exact: true })).toBeVisible();
    await expect(dialog.getByTitle(postgres)).toBeVisible();
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await page.screenshot({
      path: test.info().outputPath(`release-images-${width}.png`),
    });
  });
}

test("missing image can be supplied from the repository before registering the same package", async ({
  page,
}) => {
  let ready = false,
    published = false;
  const image = "registry.example/notes@sha256:" + "a".repeat(64);
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let json: unknown = [];
    if (path.endsWith("/me")) json = { role: "owner" };
    if (path.endsWith("/projects/notes"))
      json = {
        slug: "notes",
        name: "Notes",
        group: "apps",
        default_environment: "prod",
      };
    if (path.endsWith("/package-preview")) {
      expect(route.request().postDataBuffer()?.length).toBeGreaterThan(0);
      json = {
        version: "v1.0.0",
        components: { app: { image, kind: "application" } },
        checks: { [image]: ready },
        missing: ready ? [] : [image],
        files: ["release.yaml"],
        endpoint: null,
      };
    }
    if (path.endsWith("/images/capabilities"))
      json = { managed: true, max_archive_bytes: 2147483648 };
    if (path.endsWith("/releases") && route.request().method() === "POST") {
      published = true;
      json = { version: "v1.0.0" };
    }
    await route.fulfill({ json });
  });
  await page.goto("/#project/notes");
  await page.getByRole("button", { name: "添加版本", exact: true }).click();
  await page.getByLabel("选择发布包").setInputFiles({
    name: "notes-v1.0.0.tar.gz",
    mimeType: "application/gzip",
    buffer: Buffer.from("fixture"),
  });
  await page.getByRole("button", { name: "预览并校验" }).click();
  await expect(page.getByText("仓库缺失")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "确认添加版本" }),
  ).toBeDisabled();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "项目镜像仓库" })
    .click();
  await expect(
    page.getByRole("button", { name: "上传镜像", exact: true }),
  ).toBeVisible();
  ready = true;
  await page.getByRole("button", { name: "返回添加版本" }).click();
  await page.getByRole("button", { name: "重新校验" }).click();
  await page.getByRole("button", { name: "确认添加版本" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(published).toBeTruthy();
});
