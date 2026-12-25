# 云端侧边栏浏览器隔离验收

浏览器侧栏默认关闭。在独立 QA 实例的 Web 和 Worker 环境中设置
`ALLRICE_SIDEBAR_BROWSER_ENABLED=1`，保留 `ALLRICE_BROWSER_CONTROL_ENABLED`、
`ALLRICE_RUNTIME_POLICY_ENABLED` 及所选员工的现有云端浏览授权和浏览技能。
为该实例使用独立 URL、端口、PostgreSQL 和存储目录。站点登录功能使用原授权的
`allowHumanCredentials`，保存登录状态还需为实例配置专用的
`ALLRICE_BROWSER_CONTROL_KEY`（64 位十六进制）。两项浏览器配额配置在各 Worker
保持一致。默认 `ALLRICE_BROWSER_QUOTA_SCOPE=per_user`、
`ALLRICE_BROWSER_QUOTA_LIMIT=1`，也支持 `per_employee`。
`ALLRICE_BROWSER_NODE_LIMIT` 默认在一个 Worker 进程内最多打开 4 个受控浏览器。
实时推流默认上限为 18 FPS，JPEG 持续预算为 9 Mbit/s。链路拥塞时只保留最近待发帧。

使用仓库锁定的 Node 和 pnpm。实时模式使用 Playwright 1.62.1 配套 Chromium，
Worker 要能读取 Playwright 浏览器缓存。安装后先构建，再向隔离库应用 `0293_sidebar_browser.sql` 和
`0294_sidebar_browser_authority.sql`。
Ubuntu 环境若启用了 AppArmor 的用户命名空间限制，需为实际运行的固定 Chromium
可执行文件配置对应权限，使 Chromium 保持沙箱运行。[Chromium 环境说明](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md)

```sh
export PATH="$HOME/.local/opt/node-24.22.3/bin:$PATH"
pnpm install --frozen-lockfile
pnpm --filter @allrice/worker exec playwright-core install chromium
pnpm build:test-sources
pnpm typecheck
pnpm --filter @allrice/web build
```

本地手测需准备 DSH Worker 工件和测试租户。[开发环境说明](../development/README.md)

在当前工作树的忽略文件 `.env` 中指定专用 `DATABASE_URL`、独立的
`ALLRICE_WEB_PORT`、`ALLRICE_WORKER_PORT` 和对应的
`ALLRICE_WORKER_INTERNAL_URL`，再运行 `pnpm db:prepare` 与
`pnpm dev:services`。打开 `http://localhost:<Web 端口>`，验完用 Ctrl+C
停止两项服务。

用独立实例的 4.0 工作台打开有浏览能力的员工。对该员工提出打开一个公开 HTTPS
网页的请求，点顶部地球图标或对话里的「查看右栏」。如遇登录页，点「接管操作」，
完成登录后点「交还给 AI」。同一账号可启动第二个员工的浏览任务，第一项关闭后
第二项接力。完成后从右栏更多菜单关闭浏览器，或用同菜单管理已保存的登录状态。
已保存的状态仅包括同站点的安全 HttpOnly Cookie，登录表单内容和画面不会被保存。
待机入口通过当前员工发起新浏览，打开后可以直接接管。

可以用合成站点复跑真 Chromium 和真 PostgreSQL 的 A5 流程。测试数据库必须使用
仓库已接受的隔离测试地址，测试会创建和删除自己的 schema。

```sh
ALLRICE_RUN_DB_INTEGRATION=1 ALLRICE_RUN_BROWSER_INTEGRATION=1 \
  pnpm exec vitest run --maxWorkers=1 \
  apps/worker/src/native-web/a5-vocational-backends.integration.test.ts \
  -t sidebar_login
```

在没有确认物理停止时，浏览器会保留配额占用。Worker 定期核对同一进程命名空间内
已退出的 Chromium 进程组，并按原租约释放配额。丢失启动证明或转移到其他节点时，
界面保留「等待回收确认」。
