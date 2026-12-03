---
name: skill-creator
description: "把重复业务步骤做成可预览、能试用的标准技能包。"
metadata:
  displayName: "技能创建器"
  version: "1.1.0"
---

# 技能创建器

先把一个真实 SOP 缩成能重复测试的任务。收集一个正常例、一个容易出错的例子和一项明确排除的工作。拿已有素材先做出草稿，问题只问会影响触发、授权或结果的关键点。

入口用小写连字符命名，YAML 写 `name`（英文小写连字符）、`title`（中文标题）、`description`（一句话）、`version`（例如 `1.0.0`）、`examples`（1 至 2 条完整任务），可选 `category`。正文写输入、核心步骤、交付、失败处理。规则长了放进参考文件，在入口说何时读取。样例用脱敏或合成内容，写清必需的专属工具。通用方法、文字和脚本保持空工具依赖，脚本作为资源上传不会自动执行。

用三个用例检查是否应触发、产物是否满足结构、越权请求是否停在许可检查。报告实际跑过哪些检查。调整后保留修改前后的版本。需要移植或扩展现有技能时，根据许可保留作者、版本和改动说明。

**AllRice 保存流程。** 当前对话有 `mcp__allrice__vocational_author_personal_skill` 时，提交 `create` 或 `update`，以新版本保留旧版本历史。创建和升级都只做预览，看到缺项清单后先自修。请本人在对话卡片里确认安装或升级，并勾选需要启用的员工。后续可用原生 `skill` 加载，使用 `read_resource` 读取明确的包内文件。缺少该工具时，交付技能目录或 ZIP，请本人打开职业技能中的「我的添加」预览。

## 上游来源

作者 Anthropic，许可 Apache-2.0。
固定版 [上游源文件](https://github.com/anthropics/skills/blob/6e83444ffacecd38b93d1be8381967de84a427f6/skills/skill-creator/SKILL.md)，随包的 [原版资料](references/upstream.md) 和 [许可证](references/LICENSE.upstream.txt) 供核对。
执行以本文的 AllRice 工作步骤和当前授权为准。原版中的外部连接器、安装命令或辅助运行器只作查阅。
