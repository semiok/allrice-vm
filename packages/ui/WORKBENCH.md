# 工作台组件与查询

工作台的公开入口是 `@allrice/ui/workbench`。Next 页面沿用根布局的 DSH 主题与 `@allrice/ui/tokens.css`。DSH 客户端贡献沿用 Cordis 的 React、ReactDOM 和 JSX runtime，由贡献的构建器编译并挂载 CSS Modules。弹层默认挂到同一文档的 `body`，在主题容器内使用时可给 `DialogContent` 或其他浮层的 `Content` 指定 `container`。嵌套浮层继承弹框提供的容器。

- `Button` 的 `outline`、`installed`、`default` 分别是 32、32、36px 可视高度。同排输入框和操作组可选用 `size="field"`，桌面可视高度 32px，触屏或 600px 以内为 40px，保留 44px 点击范围。写入期间用 `loading`，仅图标操作用带 `aria-label` 的 `IconButton`。
- `DialogContent.size` 的 `confirm`、`default`、`wide` 分别是 528、560、640px。`DialogBody` 独立滚动，`DialogTitle` 和 `DialogDescription` 给屏幕阅读器提供语义。键盘焦点、Escape 和回焦沿用 Base UI。
- `Switch` 使用 `checked` 和 `onCheckedChange`。`Tabs` 默认手动激活。`Select`、`Popover` 和 `DropdownMenu` 提供 shadcn/ui 形式的公开部件。
- `CapabilityCard` 由标题区、最多三行说明和操作区组成。目录态的 `available`、`installed`、`enabled` 分别需要提供 `install`、`manage`、`open`。员工态用 `setEnabled` 绑定写回执，`unavailable` 无提交动作。`CapabilityGrid` 按容器宽度排版，目录最多三列，员工管理最多两列。

账号文档所有者在通过准入后创建 `createWorkbenchQueryDocument(identity, documentSignal)`。每个模块用实际工作区、员工实例、root 实例和模块修订调用 `openScope(address, authoritySignal)`，把返回的 scope 交给 `WorkbenchQueryProvider`。读取用 `useWorkbenchQuery({ resource, params, read })`，预取和无 React 的读取可用该 scope 的 `prefetch`、`fetch`。`read` 应把收到的 `AbortSignal` 传到 HTTP 层。

文档替换时调用 `dispose()` 或中止文档信号。撤销模块授权时由所有者中止该 scope 的授权信号，受保护的子树立刻退回 `fallback`，旧缓存和在途读取被清除。重新准入使用新的授权信号和独立的缓存代次。写回执后用 `scope.invalidate` 取消同一资源的在途旧读并刷新。Hook 提供数据与状态，重新读取通过当前 scope 发起。聊天历史、草稿、发送、工具卡和消息重放继续由 DSH 管理。

消费 `@allrice/ui/workbench` 的业务模块及其 CSS Modules 按新门禁受检。历史债按文件和出现次数登记，各迁移批次可缩减对应域的清单。新增 UI 不得扩张历史债。
