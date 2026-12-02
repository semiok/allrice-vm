---
name: skill-creator
description: "把重复业务步骤做成可预览、能试用的标准技能包。"
metadata:
  displayName: "技能制作助手"
  version: "1.0.0"
---

# 技能制作助手

先把一个真实 SOP 缩成能重复测试的任务。收集一个正常例、一个容易出错的例子和一项明确排除的工作。拿已有素材先做出草稿，问题只问会影响触发、授权或结果的关键点。

入口用小写连字符命名，YAML 写 `name`、简短 `description` 和可选 `metadata.displayName`、`metadata.version`。正文写输入、核心步骤、交付、失败处理。规则长了放进参考文件，在入口说何时读取。样例用脱敏或合成内容，写清必需的专属工具。通用方法、文字和脚本保持空工具依赖，脚本作为资源上传不会自动执行。

用三个用例检查是否应触发、产物是否满足结构、越权请求是否停在许可检查。报告实际跑过哪些检查。调整后保留修改前后的版本。需要移植或扩展现有技能时，根据许可保留作者、版本和改动说明。

**AllRice 保存流程。** 先交付 `SKILL.md` 与确实用到的相对路径资源，再引导本人进入个人技能入口的预览。预览时核对技能名、来源、依赖、入口说明、绑定员工与更新目标。由本人点确认保存，或按现有已授权操作确认同一份预览。工具返回明确保存回执后再说已安装。入口尚未开放时，交付技能目录或 ZIP 和待操作说明。

## 上游来源

作者 Anthropic，许可 Apache-2.0。
固定版 [上游源文件](https://github.com/anthropics/skills/blob/6e83444ffacecd38b93d1be8381967de84a427f6/skills/skill-creator/SKILL.md)，随包的 [原版资料](references/upstream.md) 和 [许可证](references/LICENSE.upstream.txt) 供核对。
执行以本文的 AllRice 工作步骤和当前授权为准。原版中的外部连接器、安装命令或辅助运行器只作查阅。
