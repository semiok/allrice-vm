# AllRice 4.0 DSH 原生前端规范

本文依据锁定的 DSH `0.2.1-rc.2` 已发布包源码和类型声明。更新 DSH 时同步核对公开原语和 token。设计确认、视觉验收和交付回执按现有 [AllRice 前端规范与验收清单](../../.agents/skills/allrice-frontend/SKILL.md) 执行。

## 1. 从真实宿主和公开导出开始

4.0 有两个样式边界。Next 外页由 `apps/web/app/layout.tsx:4–16,62–73` 引入已登记的 Web 主题和 AllRice tokens，`apps/web/lib/theme/theme.ts:58–66` 同步 `html[data-theme]` 与 `body[data-ds-dark-theme]`。员工 iframe 从已封存 DSH profile 启动。原生 UI 样式随 DSH 模块装载，AllRice 贡献 CSS 由 `packages/dsh-web-composition/build.mjs:6–51,72–98` 在贡献生命周期注入 `style[data-allrice-employee-sidebar]`，共用同一次 CSS Modules 编译。portal 渲染进**本 document** 的 `body`，因此弹层、菜单和提示的亮暗主题要分别在两种文档内核对。定位灰按钮先核对组件和 CSS 实际绑定，再核对 iframe 的 stylesheet、根级变量以及计算样式。

优先使用 `@deepseek-ai/dsh-client-ui-primitives` 根公开导出与已安装插件的公开 slot。需要扩展布局时，用 className、CSS 模块及公开 token，保留现有业务所有权、回执、请求和取消链路。复制上游、深导入、使用编译后的 hash 类名、为排版篡改原生能力事实都属于越界。既有已登记的上游拷贝按 `dsh:verify` 和 `dsh-ui:verify` 原流程维护。

## 2. 原生原语速查

以下相对路径以 `@deepseek-ai/dsh-client-ui-primitives/lib/` 为根，除非注明其他包。

| 用途             | rc.2 公开原语及实际规范                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 依据                                                                                                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主要与次要动作   | `Button` 的 `primary`、`outline`、`ghost`、`toolbar`。原生默认 `ghost/md`。`md` 高 36、圆角 12、14/22，横垫 14px；`sm` 高 28、圆角 8、12/18，横垫 10px。outline 使用 0.5px `border-l3`；primary 使用 `button-primary-fill/hover` 和 `label-primary-foreground`；ghost 用交互 hover/active，toolbar 用独立工具栏填色。图标、禁用、表单 submit 使用公开 props。                                                                                                                | `types/Button.d.ts:1–21`、`Button.module.css:1–64`、`index.js:3234–3248`                                                                                               |
| 对话框           | `Modal` 默认结构有遮罩、居中卡片、头部标题与右上关闭、内容、可选底部动作。默认宽 `min(380px,100%)`，外缘至少 24px 并消费 frame inset；头部 padding 22/14/12/24，标题 16/24，关闭按钮 28px 配 14px 图标。正文横垫 24px，底部靠右、间距 8px。短表单使用默认壳，长表单和确认沿其公开布局参数。内容用 `data-modal-autofocus`，核 Tab、Shift+Tab、Esc、遮罩以及关闭后的焦点恢复。取消靠左、确认靠右是 AllRice 的统一选择，原生 Modal 的 footer 只负责布局，资源归档是原生调用例。 | `Modal.module.css:1–144`、`index.js:3776–3862,5039–5117`；仓库 `apps/web/app/chatflow/dsh-upstream/archive/ArchiveSession.tsx:116–142`                                 |
| 单行输入         | `Input` 保留原生 input props 和 ref；类名作用在外包裹。默认高 32、横垫 8px、0.5px `border-l4`、`radius-md`、`bg-layer-1`，内文字 14/22，`:focus-within` 边框为 `state-business-primary`。全宽由调用方给包裹布局；label/id、IME、required、键盘、禁用由原表单保持。弹框需要加大触达尺寸时用已确认的布局规格。                                                                                                                                                                 | `types/Input.d.ts`、`Input.module.css:1–39`、`index.js:3541–3561`                                                                                                      |
| 多行、单选、下拉 | 根导出有 `InlineEditor`，它是带 Enter 保存、Shift+Enter 换行、IME 与 Escape 语义的短编辑器。长表单用途/说明采用共享的语义 textarea 与 Input 同组边框、圆角、焦点 token。根导出没有通用 `Textarea`、`Select`、`Radio`、`Dropdown`；设置场景可复用 `SettingsForm`/字段原语。表单选项可用已有 `apps/web/components/select-field.tsx:14–24` 及其 token CSS，单选保留 radiogroup 的选择语义并画主题指示器；动作列表使用 `Menu`。文件选择使用可访问的文件输入及可见 DSH Button。   | `types/index.d.ts:20–29,62–67`、`types/InlineEditor.d.ts`、`apps/web/components/select-field.module.css`                                                               |
| 分段与页签       | `SegmentedControl` 是有 ID 与 panel 对应关系的紧凑 tablist，统一轨道，等宽，自适应文案，外垫 4px、轨间 2px、选项 28px/13–20，活动指示为 layer-1 和 soft elevation。支持 Left/Right/Home/End、禁用及减少动态效果。已归档对话/员工用它。`SegmentedTabs` 是面板型等宽滑动标签，轨道 radius-lg，选项高 34px、14/20，有调用方指定 tab/panel ID 和活动项焦点。按页面信息层级选其一。                                                                                               | `types/SegmentedControl.d.ts:1–35`、`SegmentedControl.module.css:11–74`、`types/SegmentedTabs.d.ts:3–25`、`SegmentedTabs.module.css:1–49`                              |
| 下拉动作与提示   | `Menu`、`MenuItemButton`、`MenuSurface` 处理箭头、外部点击、Escape、选中/危险/禁用。默认动作行最小 34px，13/20，菜单卡片横垫 4px、常规宽 144–360px，portal 置于 modal 上方。`Tooltip` 支持 hover/焦点、侧向/对齐、延迟及 portal；13/20、圆角 8、边距 3/7px。图标动作提供可访问名称，Tooltip 补充视觉提示。                                                                                                                                                                   | `types/Menu.d.ts:33–147`、`Menu.module.css:6–45,94–127`、`types/Tooltip.d.ts:20–61`、`Tooltip.module.css:1–26`                                                         |
| 开关、勾选、反馈 | `Switch` 根据 `aria-checked` 作色，36×20、16px thumb，禁用和 focus-visible 均有样式。`Checkbox` 是带 label 的语义 checkbox，16px、品牌 accent、自带可见焦点；保留 fieldset 语义。`StateDot` 有 done、warning、ongoing、error、idle，进行中 14px、实心状态 10px。使用 `Toast` 表达原生短暂结果、`TextShimmer`/StateDot 表达适当的在途状态；重要错误需读到文字与下一步。                                                                                                       | `types/Switch.d.ts`、`Switch.module.css:1–39`、`Checkbox.module.css:1–29`、`types/StateDot.d.ts:5–23`、`StateDot.module.css:17–61`、`types/Toast.d.ts`                 |
| 图标和现成界面   | 公开图标接 `size` 与 `className`，颜色走 `currentColor`。Plus/Close 默认在 16px 网格，Regular 1、Medium 1.3 的 SVG stroke；Ellipsis 是填充点，不统一改 stroke。按实际宿主取尺寸，例如 Modal 关闭 glyph 14px、文件卡 FileTypeIcon 20px、文件行采用已封定的 28px 文件图标。会话、原生进度、计划、任务、文件预览、设置与自动化本体优先保留原生插件画面。                                                                                                                        | `types/icons/props.d.ts:1–8`、`index.js:254,367–418,603–631,5083–5089`；`dsh-client-ui-deliverables/lib/client.js:1547–1573`；仓库 `dsh-upstream/files/FileRow.tsx:46` |

## 3. 主题、字体与空间

| 范畴             | 从 rc.2 实读的值与用法                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UI 字体          | `ui-theme/lib/client.js:1407` 的 `--dsw-font-family` 来自系统正文字体栈，依次含 -apple-system、BlinkMacSystemFont、Segoe UI、PingFang SC、Hiragino Sans GB、Microsoft YaHei、Helvetica Neue、Helvetica、Arial。代码使用 `--ds-font-family-code` 的 SF Mono、JetBrains Mono、Fira Code、Consolas 等栈；角色覆盖走原生设置。源文件 1009–1028 的会话/代码/终端默认 14/11/13，范围 10–22、10–16、10–20。                                           |
| 字号/行高        | 原生 `ui-theme/lib/client.js:1425`：`xl-24` 24/32、`l-20` 20/28、`m-18` 实值 16/28、`base-16` 16/24、`s-14` 14/22、`xs-13` 13/20、`xxs-12` 12/18、`xxxs-11` 11/14，使用对应 `--dsw-font-…-font-size/line-height`。Markdown 正文会话字号使用 `--dsh-content-font-size` 和对应 delta。组件自带字体时沿用其规格。                                                                                                                                 |
| 圆角、描边、间距 | `--dsw-radius-xs/sm/md/lg/xl/panel` 对应 4/8/12/16/20/28px（1407）；设计层用 `--dsw-alias-border-l1/l2/l3/l4`，线宽采用实际组件 0.5px/1px。间距从原生原语实读，典型如 Modal 内容 24px、动作 gap 8px、分段轨道 padding 4px、菜单项 gap 6px。AllRice SaaS 布局已有 `--ar-space-1/2/3/4/5/6/8/10` 对应 4/8/12/16/20/24/32/40px（`packages/ui/src/tokens.css:55–62`），它们属于 AllRice 别名。                                                     |
| 颜色、亮暗主题   | 使用 `--dsw-alias-bg-base/layer-1/layer-2/layer-3`、`label-primary/secondary/tertiary`、`interactive-bg-hover/active`、`state-business/success/warn/error/idle-primary`。1413 行官方主题中，layer-2 亮为 bluish-00、暗为 bluish-850，border-l3 亮 `#0000001f`、暗 `#ffffff29`，hover 亮 `#2631480f`、暗 `#ffffff14`。主题由原生 `body[data-ds-dark-theme]` 分支统一选择；宿主业务色、危险色落在相应语义 alias。                                |
| 阴影、焦点、动效 | 1425 行 `--dsw-elevation-soft/panel/prominent` 使用主题边线阴影；Modal 和菜单用 prominent、分段指示器用 soft。原生遮罩用 `bg-mask-1`/`--dsw-mask-blur`。1416 行 `--dsw-focus-ring-width` 为 2px，`--dsw-focus-ring-color` 与 input modality 协同；输入边框用 state-business-primary。1407 行主题默认 `--ds-transition-duration:.2s`、fast .1s、slow .3s、`--ds-ease-in-out:cubic-bezier(.4,0,.2,1)`，具体组件保持自己的动画和 reduced-motion。 |

## 4. AllRice 4.0 交互与等待态规范

- 组件新增和迁移先找原生公开原语。可见业务控制使用组件或经登记的同 token 共享包装。四种 HTML 控件的语义仍应保留在正确的原语或包装内，静态门禁检查页面直接使用的可见 HTML 控件。确需原生元素的表单 radio、文件输入、现有复刻与浏览器无障碍入口走逐节点登记。
- 语义弹层以标题、关闭、正文、底部为同一个所有者，保留焦点陷阱、回焦、禁用与写入回执。较长内容在正文内滚动，底部动作可达。长标题剪裁/换行按已确认稿；图标与文本触达均检查在 390px。
- 文件行操作的状态贴在**同一文件行**，置于固定操作位之前，容纳不下时采用轻量布局；过滤/切换看不到原行时静默。对列表的行盒、滚动区和原图标坐标做准备前→准备中→取消/完成的 **0px** 检查。保留 `role="status"`、原取消方法和请求代际，状态插入保持行高、滚动量及其他行位置。
- 空态、加载、失败、无权限都显示实际已知事实，空态/错误留在所属面板，重试走原失败分类与幂等机制。短回执可用原生 Toast，关键错误有 `role="alert"`，普通准备有 `role="status"`。权限撤销、退役或结果未知的业务语义独立于视觉。
- 统一设计按 1440/390 CSS px × 亮/暗定稿。保存变更前后原图、Chrome/OS/DPR/字体/数据与动画设置、交互断言和受影响测试。标题、焦点、对齐、列表位移和可点击范围分别核验。已有零像素门禁和精确哈希例外按其授权继续执行。先由用户确认可点击预览，再写产品、批量送审及集成。

### 创建员工与跨员工冷启动

- 确认提交后，创建表单在原请求处理期间继续锁定底层。收到创建成功回执时，把表单直接交给同一可见窗口的全屏／模态等待层，中间不露出旧工作台。切换到需要冷启动的新员工时，从外壳接收该切换请求起使用同一等待层。复用首次进入工作台的 `EntryStatus` 版式与现有状态，沿用 DSH 原生遮罩、主题令牌、焦点管理和按钮样式。
- 等待层覆盖整个工作台可视区，旧员工的顶栏、左栏、输入框、状态栏和侧栏全部退到等待层下。旧 iframe 及底层交互区域同时锁定，鼠标、触屏、Tab 聚焦和键盘快捷键都不能操作旧界面；焦点和状态播报只在当前等待层内。保活的后台工作仍按现有机制运行。
- 等待层持续到当前目标员工的工作台通过既有的就绪校验并完成可见切换。创建后的首次新会话一步切到目标员工的 **Brand Hero** 和可用输入框，顶栏、侧栏、状态与输入同属目标员工。预热受理、VM 就绪、文档开始加载或旧目标的迟到事件都不能提前解锁。切换显式选择的历史会话时，仍按原路打开对应目标会话。已经就绪的热切换沿既有保活路径。
- 创建提交失败时在原表单显示错误。创建成功后的开台失败、取消、未确认和重试沿现有状态与动作，重试打开已创建的员工，沿用原创建请求回执。仅在现有确认条件满足后返回可交互工作台；旧目标和已撤回请求的迟到事件不改变当前界面。

## 5. 静态门禁

在仓库根目录运行 `node scripts/dsh-ui-style-gate.mjs`。CI validate 把同一次运行的 PR 基线传给 `--base`，限制既有例外只能减少。检查不需要启动服务或浏览器。

- 范围从 Next 的 4.0 页与 route、两层宿主 layout 和实际构建的员工 profile 贡献入口开始。继续读取静态导入、导出、字面 lazy import、require 及本地 CSS import，检查上游组件引用的自有样式。上游同步文件另由 `pnpm dsh-ui:verify` 验证。
- 可见的自有 `button`、`input`、`select` 和 `textarea` 使用 DSH 原语或已有语义包装。保留有可访问可见触发器的隐藏文件选择器；单选保留浏览器键盘语义并使用主题样式。例外记录包含文件与精确语法指纹，复制或更改节点后重新校验。
- 静态 CSS Modules 成员必须存在于样式表。检查点号和可解析的下标与本文件别名，含本地选择器、组合样式和转义类名。动态成员用受控键映射及对应浏览器回归。
- 新增的颜色、背景色、描边色、阴影、字体和圆角使用 DSH 或 AllRice 的语义 token。检查 CSS 声明和可静态解析的 JSX 样式，并沿自有 token 定义追查字面量。检查器从锁定的原生主题及原语声明和可达样式读取 token，拒绝拼错或从未定义的视觉变量。已核的历史例外绑定文件、条件分支和使用位置。正常内容尺寸、断点、图片和 SVG 几何由所在组件控制。
- 临时 `group-a-pending` 条目记录 A 组仍待替换的原始控件与缺失成员。A+B 合流时删除该组并运行 `node scripts/dsh-ui-style-gate.mjs --without-group-a-pending`，剩余节点按文件和行号定位。字号或颜色历史值的精确基线也随相应模块收敛。
- 静态检查无法验证运行期的 slot、计算样式、可访问名和键盘行为。对应改动在实际受管 iframe 或正式产品组件里留 1440/390 × 亮/暗原图，保留主题、浏览器版本、设备像素比和焦点／取消／重试等断言。
