# 租户反馈与文件修改

回复完成后，鼠标移入或键盘聚焦显示官方 DSH 消息尾栏：复制、赞/踩、总用时、日期。触屏持续显示；已有评价持续可见，可撤回。沿用官方七类反馈弹窗与失败重试体验，不开放分支。评价只写数据，不调用模型或发起任务。

平台管理 → 租户反馈（`/runtime-console?view=feedback`）可按租户、员工、评价、分类和处理状态筛选，查看对应问题、原回复、员工版本和运行信息，记录「待处理 / 处理中 / 已解决」与处理备注。仅平台管理员可跨租户查看；不返回模型凭据或完整原始运行日志。

交付成果栏专注预览、下载和版本对比，不再提供第二个修改输入框、行评论或修改记录。需要调整文件时，直接在当前会话中说明文件和修改要求。回复赞/踩用于产品体验反馈，独立汇总到管理后台。既有版本反馈数据与 API 保留兼容；计划确认与具体执行审批不受影响。

## 数据与复用

- 迁移 `0108_tenant_feedback_inbox.sql` 扩展既有 `allrice_run_feedback`，保留旧评价入口兼容。新增 UUID 版本令牌、分类和处理记录；旧 reviewed 状态迁移为 resolved。
- 租户路由 `/api/v1/sessions/:id/message-feedback` 核对当前成员、会话所有权、工作区与真实助手回复，使用版本比较处理并发和撤回后重建。
- 平台路由 `/api/v1/admin/tenant-feedback` 独立校验平台管理员；处理记录并发更新失败返回 409，不覆盖较新的反馈。
- 现用文案与共享消息样式助手登记在 `upstream.json` 的 `message-feedback` 中。可用 `pnpm dsh-ui:verify --source <DSH checkout>` 重放来源校验。

## 验证

`message-feedback.integration.test.ts` 覆盖真实 PostgreSQL 租户隔离、成员撤销、首次并发、版本冲突、删除重建、旧入口、后台筛选与处理，确认评价不增加任务。

`tenant-feedback.browser.test.ts` 验证后台在 Chromium 中读取对应问答、提交带版本的处理记录并回读。现用文件预览与精确下载由 `native-document-preview.browser.test.ts` 和正式交付 Chromium/PostgreSQL 夹具覆盖。
