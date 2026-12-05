import { test, expect, type Page } from "@playwright/test";

async function fixture(page: Page) {
  const project = {
    slug: "notes",
    name: "Notes",
    group: "apps",
    default_environment: "prod",
  };
  const base = {
    capabilities: [] as string[],
    enabled: true,
    groups: ["apps"],
    projects: [],
    excluded_projects: [],
    environments: ["prod"],
    created_at: "2026-11-05T10:00:00Z",
    last_seen: null,
    agent_version: "1",
    platform: "linux",
    docker_available: true,
    online: false,
  };
  const nodes = [
    { ...base, id: "node-a", name: "Server A" },
    { ...base, id: "node-b", name: "Server B" },
  ];
  const tasks: Record<string, unknown>[] = [];
  const bodies: Record<string, unknown>[] = [];
  const enrollmentBodies: unknown[] = [];
  let loseResponse = true;
  const gets: string[] = [];
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/v1", "");
    if (request.method() === "GET") gets.push(path);
    let json: unknown = [];
    if (path === "/me") json = { role: "owner" };
    if (path === "/groups") json = [{ slug: "apps", name: "Apps" }];
    if (path === "/projects") json = [project];
    if (path === "/projects/notes") json = project;
    if (path.endsWith("/environments")) json = ["prod"];
    if (path.endsWith("/releases"))
      json = [{ id: "release", version: "v2", status: "published" }];
    if (path === "/node-enrollments" && request.method() === "POST") {
      enrollmentBodies.push(request.postDataJSON());
      return route.fulfill({
        status: 201,
        json: {
          enrollment_token: "single-use-secret",
          expires_at: "2026-11-05T12:00:00Z",
        },
      });
    }
    if (path === "/nodes" || path === "/projects/notes/nodes") json = nodes;
    if (path.startsWith("/nodes/") && request.method() === "PATCH") {
      const node = nodes.find((node) => node.id === path.split("/")[2])!;
      Object.assign(node, request.postDataJSON());
      if (
        node.enabled &&
        (node.groups.length || node.projects.length) &&
        node.environments.length
      )
        Object.assign(node, { pending_authorization: false });
      json = node;
    }
    if (path === "/nodes/node-a/enrollment")
      json = {
        enrollment_token: "rotated-enrollment",
        expires_at: "2026-11-05T12:00:00Z",
      };
    if (path === "/projects/notes/instances")
      json = [
        {
          id: "instance-a",
          node_id: "node-a",
          project: "notes",
          environment: "prod",
          actual_version: "v1",
          health: "healthy",
          observed_at: "2020-01-01T00:00:00Z",
          binding: { host_port: 8080, bind_address: "127.0.0.1" },
          pending_transaction: false,
        },
        {
          id: "instance-b",
          node_id: "node-b",
          project: "notes",
          environment: "prod",
          actual_version: "v2",
          health: "unknown",
          observed_at: null,
          binding: null,
          pending_transaction: true,
        },
      ];
    if (path === "/projects/notes/tasks" && request.method() === "POST") {
      const body = request.postDataJSON();
      bodies.push(body);
      if (!tasks.length)
        tasks.push({
          ...body,
          id: "task-a",
          instance_id: "instance-a",
          project: "notes",
          actor: "owner",
          status: "queued",
          stage: "accepted",
          created_at: "2026-11-05T10:00:00Z",
          updated_at: "2026-11-05T10:00:00Z",
          result: {},
        });
      if (loseResponse) {
        loseResponse = false;
        return route.abort("failed");
      }
      return route.fulfill({ status: 201, json: tasks[0] });
    }
    if (path === "/projects/notes/tasks/task-a/cancel") {
      tasks[0].status = "cancelled";
      json = tasks[0];
    }
    if (path === "/projects/notes/tasks") json = tasks;
    await route.fulfill({ json });
  });
  return {
    bodies,
    gets,
    tasks,
    nodes,
    enrollmentBodies,
    discover: () => {
      nodes.push({
        ...base,
        id: "node-c",
        name: "discovered-linux",
        groups: [],
        projects: [],
        environments: [],
        online: true,
        last_seen: new Date().toISOString(),
        pending_authorization: true,
      } as (typeof nodes)[number]);
    },
  };
}

test("node enrollment is one-time and deployment retry preserves identity across two-node state", async ({
  page,
}) => {
  const { bodies } = await fixture(page);
  await page.goto("/#nodes");
  await page.getByRole("button", { name: "接入节点", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText(
    "sudo ctl agent install --server",
  );
  await expect(page.getByRole("dialog")).toContainText(
    "自动安装并启动 Agent 和更新服务",
  );
  await expect(page.getByRole("dialog")).not.toContainText("agent service");

  await page
    .getByRole("button", { name: "生成一次性注册凭据", exact: true })
    .click();
  await expect(page.getByLabel("一次性注册凭据")).toHaveValue(
    "single-use-secret",
  );
  expect(
    await page.evaluate(() =>
      JSON.stringify({
        local: { ...localStorage },
        session: { ...sessionStorage },
        href: location.href,
      }),
    ),
  ).not.toContain("single-use-secret");
  await page.getByRole("button", { name: "已保存，关闭凭据" }).click();
  await expect(page.getByText("single-use-secret")).toHaveCount(0);
  await page.goto("/#project/notes");
  await page.getByRole("tab", { name: "部署", exact: true }).click();
  await expect(
    page.getByRole("table", { name: "已部署实例" }).getByRole("row"),
  ).toHaveCount(3);
  await expect(page.getByRole("table", { name: "已部署实例" })).toContainText(
    "上次观测 · 健康",
  );
  await expect(
    page
      .getByRole("table", { name: "已部署实例" })
      .getByRole("row")
      .filter({ hasText: "Server B" }),
  ).toContainText("v2");
  await page.getByRole("button", { name: "打开发起部署抽屉" }).click();
  await page.getByLabel("目标节点 Server A").check();
  await page.getByLabel("操作", { exact: true }).selectOption("upgrade");
  await page.getByLabel("部署版本").selectOption("v2");
  await page.getByLabel("主机端口").fill("8081");
  await page.getByRole("button", { name: "创建部署任务", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("结果尚未确认");
  await expect(page.getByLabel("目标节点 Server A")).toBeDisabled();
  await page.getByRole("dialog").getByRole("button", { name: "关闭", exact: true }).first().click();
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("link", { name: "部署节点", exact: true }).click();
  await expect(page).toHaveURL(/#project\/notes$/);
  await page
    .getByRole("button", { name: "重试原任务请求", exact: true })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "任务已创建" }),
  ).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toEqual(bodies[1]);
  expect(bodies[0].request_id).toMatch(/^[a-f0-9]{32}$/);
  await page.getByRole("button", { name: "取消任务 task-a" }).click();
  await expect(page.getByRole("table", { name: "部署任务" })).toContainText(
    "已取消",
  );
  await page.getByRole("button", { name: "打开发起部署抽屉" }).click();
  await page.getByLabel("目标节点 Server A").uncheck();
  await page.getByLabel("目标节点 Server B").check();
  await page.getByLabel("操作", { exact: true }).selectOption("upgrade");
  await expect(
    page.getByRole("button", { name: "创建部署任务" }),
  ).toBeDisabled();
  await page.getByLabel("操作", { exact: true }).selectOption("rollback");
  await expect(page.getByLabel("部署版本")).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "创建部署任务" }),
  ).toBeEnabled();
});

test("onboarding creates a credential before discovery, then assigns grants to the online waiting node", async ({
  page,
}) => {
  const { nodes, discover, enrollmentBodies, gets } = await fixture(page);
  await page.goto("/#nodes");
  await page.getByRole("button", { name: "接入节点", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("节点名称")).toHaveCount(0);
  await expect(dialog.getByLabel("允许环境")).toHaveCount(0);
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(dialog).toContainText(
    `sudo ctl agent install --server ${new URL(page.url()).origin}`,
  );
  await page
    .getByRole("button", { name: "生成一次性注册凭据", exact: true })
    .click();
  await expect(dialog.getByLabel("一次性注册凭据")).toHaveValue(
    "single-use-secret",
  );
  expect(enrollmentBodies).toEqual([{}]);
  expect(nodes).toHaveLength(2);
  await expect(dialog).toContainText("尚未创建节点");
  discover();
  await expect(page.getByRole("table", { name: "部署节点" })).toContainText(
    "discovered-linux",
    { timeout: 8000 },
  );
  await expect(dialog).toContainText("等待分配授权");
  await page.getByRole("button", { name: "已保存，关闭凭据" }).click();
  const row = page.getByRole("row").filter({ hasText: "discovered-linux" });
  await expect(row).toContainText("在线");
  await expect(row).toContainText("等待分配授权");
  await page
    .getByRole("button", { name: "分配授权 discovered-linux", exact: true })
    .click();
  await page.getByRole("button", { name: "保存节点" }).click();
  await expect(page.getByRole("alert")).toContainText("项目组或项目");
  await page.getByLabel("授权项目组 apps").check();
  await page.getByRole("button", { name: "保存节点" }).click();
  await expect(row).not.toContainText("等待分配授权");
  await expect(row).toContainText("已授权");
  await expect(page.getByLabel("一次性注册凭据")).toHaveCount(0);
  await page.getByRole("link", { name: "全部项目", exact: true }).click();
  const stopped = gets.filter((path) => path === "/nodes").length;
  await page.waitForTimeout(5500);
  expect(gets.filter((path) => path === "/nodes").length).toBe(stopped);
});

test("node authorization validates environments, edit replaces grants and reenrollment token disappears on navigation", async ({
  page,
}) => {
  await fixture(page);
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto("/#nodes");
  await page.getByRole("button", { name: "编辑节点 Server A" }).click();
  await page.getByLabel("允许环境").fill("");
  await page.getByRole("button", { name: "保存节点" }).click();
  await expect(page.getByRole("alert")).toContainText("至少一个环境");
  await page.getByLabel("允许环境").fill("staging");
  await page.getByLabel("排除项目 notes").check();
  await page.getByRole("button", { name: "保存节点" }).click();
  const row = page.getByRole("row").filter({ hasText: "Server A" });
  await expect(row).toContainText("环境 staging");
  await expect(row).toContainText("排除 notes");
  await page.getByRole("button", { name: "禁用节点 Server A" }).click();
  await expect(row).toContainText("已禁用");
  await page.getByRole("button", { name: "启用节点 Server A" }).click();
  await expect(row).toContainText("失联");
  await page.getByRole("button", { name: "重新登记节点 Server A" }).click();
  await expect(page.getByLabel("一次性注册凭据")).toHaveValue(
    "rotated-enrollment",
  );
  await page.goto("/#projects");
  await page.getByRole("link", { name: "部署节点", exact: true }).click();
  await expect(page.getByLabel("一次性注册凭据")).toHaveCount(0);
});

test("deployment polling stops on tab departure and mobile layout stays within viewport", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const { gets } = await fixture(page);
  await page.goto("/#project/notes");
  await page.getByRole("tab", { name: "部署", exact: true }).click();
  await expect(page.getByRole("table", { name: "已部署实例" })).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("mobile.png"),
    fullPage: true,
  });
  const before = gets.filter((path) => path === "/projects/notes/tasks").length;
  await expect
    .poll(
      () => gets.filter((path) => path === "/projects/notes/tasks").length,
      { timeout: 10000 },
    )
    .toBeGreaterThan(before);
  await page.getByRole("tab", { name: "版本", exact: true }).click();
  const stopped = gets.filter(
    (path) => path === "/projects/notes/tasks",
  ).length;
  await page.waitForTimeout(5500);
  expect(gets.filter((path) => path === "/projects/notes/tasks").length).toBe(
    stopped,
  );
});

test("tasks follow the selected environment and missing node metadata keeps connection unknown", async ({
  page,
}) => {
  const { tasks } = await fixture(page);
  const running = {
    instance_id: "instance",
    project: "notes",
    actor: "owner",
    status: "running",
    stage: "deploying",
    action: "upgrade",
    version: "v2",
    created_at: "2026-11-05T10:00:00Z",
    updated_at: "2026-11-05T10:00:00Z",
    result: null,
  };
  tasks.push(
    {
      ...running,
      id: "staging-task",
      node_id: "staging-only-node",
      environment: "staging",
    },
    {
      ...running,
      id: "prod-task",
      node_id: "disabled-node",
      environment: "prod",
    },
  );
  await page.goto("/#project/notes");
  await page.getByRole("tab", { name: "部署", exact: true }).click();
  const table = page.getByRole("table", { name: "部署任务" });
  await expect(table).not.toContainText("staging-task");
  await expect(table).toContainText("prod-task");
  await expect(table).toContainText("执行中 · 连接状态未知");
});

test("onboarding retries errors, cancels pending generation on dismissal and clears tokens on navigation", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await fixture(page);
  let calls = 0;
  let finish!: () => void;
  const paused = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let aborted = false;
  page.on("requestfailed", (request) => {
    if (request.url().endsWith("/node-enrollments")) aborted = true;
  });
  await page.route("**/api/v1/node-enrollments", async (route) => {
    calls++;
    if (calls === 1)
      return route.fulfill({
        status: 503,
        json: { message: "注册服务暂不可用" },
      });
    if (calls === 2) await paused;
    await route.fulfill({
      status: 201,
      json: {
        enrollment_token: "transient-token",
        expires_at: "2026-11-06T12:00:00Z",
      },
    });
  });
  await page.goto("/#nodes");
  await page.getByRole("button", { name: "接入节点", exact: true }).click();
  await page.getByRole("button", { name: "生成一次性注册凭据" }).click();
  await expect(page.getByRole("alert")).toContainText("注册服务暂不可用");
  await page.getByRole("button", { name: "生成一次性注册凭据" }).click();
  await expect(
    page.getByRole("button", { name: "正在生成凭据…" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "关闭接入说明" }).click();
  finish();
  await expect.poll(() => aborted).toBe(true);
  await page.getByRole("button", { name: "接入节点", exact: true }).click();
  await expect(page.getByLabel("一次性注册凭据")).toHaveCount(0);
  await page.getByRole("button", { name: "生成一次性注册凭据" }).click();
  await expect(page.getByLabel("一次性注册凭据")).toHaveValue(
    "transient-token",
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("onboarding-mobile.png"),
    fullPage: true,
  });
  await page
    .getByRole("link", {
      name: "打开 Agent 接入，获取 CLI 安装说明与 SHA-256 校验值",
    })
    .click();
  await page.getByRole("link", { name: "部署节点", exact: true }).click();
  await page.getByRole("button", { name: "接入节点", exact: true }).click();
  await expect(page.getByLabel("一次性注册凭据")).toHaveCount(0);
});

test("batch deploy retries only uncertain node and shows independent tasks", async ({
  page,
}) => {
  await fixture(page);
  const bodies: Record<string, unknown>[] = [];
  const tasks: Record<string, unknown>[] = [];
  let fail = true;
  await page.route("**/api/v1/projects/notes/tasks", async (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({ json: tasks });
    const body = route.request().postDataJSON();
    bodies.push(body);
    let task = tasks.find((t) => t.node_id === body.node_id);
    if (!task) {
      task = {
        ...body,
        id: `task-${body.node_id}`,
        status: "queued",
        stage: "accepted",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      tasks.push(task);
    }
    if (body.node_id === "node-b" && fail) {
      fail = false;
      return route.abort("failed");
    }
    return route.fulfill({ status: 201, json: task });
  });
  await page.goto("/#project/notes");
  await page.getByRole("tab", { name: "部署", exact: true }).click();
  await page.getByRole("button", { name: "打开发起部署抽屉" }).click();
  await page.getByLabel("操作", { exact: true }).selectOption("rollback");
  await page.getByLabel("目标节点 Server A").check();
  await page.getByLabel("目标节点 Server B").check();
  await page.getByRole("button", { name: "创建部署任务", exact: true }).click();
  await expect(page.getByRole("list", { name: "批量提交结果" })).toContainText(
    "Server A：已创建",
  );
  await expect(page.getByRole("list", { name: "批量提交结果" })).toContainText(
    "Server B：结果待确认",
  );
  await page
    .getByRole("button", { name: "重试原任务请求", exact: true })
    .click();
  await expect(page.getByRole("list", { name: "批量提交结果" })).toContainText(
    "Server B：已创建",
  );
  expect(bodies.filter((b) => b.node_id === "node-a")).toHaveLength(1);
  const retried = bodies.filter((b) => b.node_id === "node-b");
  expect(retried).toHaveLength(2);
  expect(retried[0]).toEqual(retried[1]);
  await expect(
    page.getByRole("status").filter({ hasText: "2 个实例：" }),
  ).toContainText("2 个状态未知");
  await page.screenshot({
    path: "test-results/batch-deployment.png",
    fullPage: true,
  });
});

test("node metrics show capacity and explicitly mark old samples", async ({
  page,
}) => {
  const { nodes } = await fixture(page);
  Object.assign(nodes[0], {
    online: true,
    metrics_at: new Date().toISOString(),
    metrics: {
      cpu_cores: 4,
      cpu_percent: 25.5,
      memory: { total_bytes: 8 * 1024 ** 3, available_bytes: 3 * 1024 ** 3 },
      disk: {
        total_bytes: 100 * 1024 ** 3,
        available_bytes: 40 * 1024 ** 3,
        path: "/srv/ctl",
      },
    },
  });
  Object.assign(nodes[1], {
    metrics_at: "2020-01-01T00:00:00Z",
    metrics: { cpu_cores: 2, cpu_percent: null, memory: null, disk: null },
  });
  await page.goto("/#nodes");
  const table = page.getByRole("table", { name: "部署节点" });
  await expect(table).toContainText("CPU 25.5% · 4 核");
  await expect(table).toContainText("5.0 GiB / 8.0 GiB");
  await expect(table).toContainText("剩余 40.0 GiB");
  await expect(table).toContainText("历史数据 · 当前状态未知");
  await page.screenshot({
    path: "test-results/node-metrics.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  await page.screenshot({
    path: "test-results/node-metrics-mobile.png",
    fullPage: true,
  });
});

test("service overview separates healthy, stopped and stale instances", async ({
  page,
}) => {
  const { nodes } = await fixture(page);
  nodes.forEach((node) => (node.online = true));
  await page.route("**/api/v1/projects/notes/instances", (route) =>
    route.fulfill({
      json: [
        {
          id: "a",
          node_id: "node-a",
          environment: "prod",
          health: "healthy",
          observed_at: new Date().toISOString(),
          actual_version: "v2",
        },
        {
          id: "b",
          node_id: "node-b",
          environment: "prod",
          health: "stopped",
          observed_at: new Date().toISOString(),
          actual_version: "v1",
        },
        {
          id: "c",
          node_id: "node-a",
          environment: "prod",
          health: "healthy",
          observed_at: "2020-01-01T00:00:00Z",
          actual_version: "v1",
        },
        {
          id: "d",
          node_id: "node-a",
          environment: "staging",
          health: "healthy",
          observed_at: new Date().toISOString(),
          actual_version: "v1",
        },
      ],
    }),
  );
  await page.goto("/#project/notes");
  await page.getByRole("tab", { name: "部署", exact: true }).click();
  await expect(page.locator(".runtime-summary")).toContainText(
    "3 个实例：1 个正常，0 个异常，1 个停止，0 个未安装，1 个状态未知",
  );
});

async function visitDeployments(page: Page) {
  await page.goto("/#project/notes");
  await page.getByRole("tab", { name: "部署", exact: true }).click();
}

test("drawer environment change clears instance and target selections", async ({
  page,
}) => {
  await fixture(page);
  await page.route("**/projects/notes/environments", (route) =>
    route.fulfill({ json: ["prod", "staging"] }),
  );
  await visitDeployments(page);
  await page.getByLabel("勾选实例 Server A").check();
  await page.getByRole("button", { name: "批量升级" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("部署环境").selectOption("staging");
  await expect(dialog.getByLabel("目标节点 Server A")).not.toBeChecked();
  await dialog
    .getByRole("button", { name: "关闭", exact: true })
    .first()
    .click();
  await expect(page.getByRole("button", { name: "批量升级" })).toHaveCount(0);
});

test("drawer keeps keyboard focus inside and restores the opener", async ({
  page,
}) => {
  await fixture(page);
  await visitDeployments(page);
  const opener = page.getByRole("button", { name: "打开发起部署抽屉" });
  await opener.focus();
  await opener.press("Enter");
  const first = page
    .getByRole("dialog")
    .getByRole("button", { name: "关闭", exact: true })
    .first();
  const last = page
    .getByRole("dialog")
    .getByRole("button", { name: "关闭", exact: true })
    .last();
  await expect(first).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(last).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(first).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

test("cancel rejection is visible at the task list", async ({ page }) => {
  const { tasks } = await fixture(page);
  tasks.push({
    id: "queued-task",
    node_id: "node-a",
    environment: "prod",
    status: "queued",
    action: "install",
  });
  await page.route("**/tasks/queued-task/cancel", (route) =>
    route.fulfill({ status: 409, json: { message: "任务已开始执行" } }),
  );
  await visitDeployments(page);
  await page.getByLabel("取消任务 queued-task").click();
  await expect(page.getByRole("alert")).toContainText("任务已开始执行");
  await page.getByRole("button", { name: "打开发起部署抽屉" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveCount(0);
});

test("instance selection enforces the batch limit before opening the drawer", async ({
  page,
}) => {
  await fixture(page);
  const instances = Array.from({ length: 51 }, (_, i) => ({
    id: "instance-" + i,
    node_id: "target-" + i,
    environment: "prod",
    health: "unknown",
  }));
  await page.route("**/projects/notes/instances", (route) =>
    route.fulfill({ json: instances }),
  );
  await visitDeployments(page);
  await page.getByLabel("全选已部署实例").check();
  const rows = page.getByRole("checkbox", { name: /^勾选实例/ });
  await expect(rows.last()).toBeDisabled();
  await expect(rows.nth(49)).toBeChecked();
  await rows.first().uncheck();
  await rows.last().check();
  await expect(rows.first()).toBeDisabled();
});


for (const [action, label] of [["stop", "停止服务"], ["uninstall", "卸载部署"]]) {
  test(label + " targets the installed node without release overrides", async ({ page }) => {
    const data = await fixture(page);
    data.nodes[0].capabilities = ["instance_lifecycle_v1"];
    await page.goto("/#project/notes");
    await page.getByRole("tab", { name: "部署", exact: true }).click();
    const row = page.getByRole("row").filter({ hasText: "Server A" });
    await row.getByRole("button", { name: label, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: label + " · notes" });
    await expect(dialog.getByRole("heading", { name: label + " · notes" })).toBeVisible();
    await expect(dialog.getByLabel("部署版本")).toHaveCount(0);
    await expect(dialog.getByLabel("主机端口")).toHaveCount(0);
    await dialog.getByRole("button", { name: "确认" + label }).click();
    await expect.poll(() => data.bodies.length).toBe(1);
    expect(data.bodies[0]).toEqual({node_id:"node-a", environment:"prod", action, request_id:expect.any(String)});
  });
}
