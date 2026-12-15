---
name: skill-creator
description: "把重复业务步骤做成可预览、能试用的标准技能包。"
metadata:
  displayName: "技能创建器"
  version: "1.1.0"
---

# 技能创建器

从真实 SOP 和已有素材写出最短可复用流程。只追问影响触发、权限或交付的缺项。入口 YAML 写英文小写连字符 `name`、中文 `title`、一句话 `description`、`version` 和 1–2 条完整任务 `examples`，可选 `category`。正文交代输入、步骤、交付和失败处理。只有确实需要时才附参考文件、脚本或专属工具。使用脱敏样例，资源里的脚本不会在安装时自动执行。

## 检查与交付

- 当前工作区是普通沙箱目录，默认没有 Git 仓库。不要探测 `git`、`yamllint` 或 `yq`，也不要传入工作区外的 `workdir`。需要检查生成的 YAML 头和文本结构时，用工作区内的内置 `python3` 一次完成。
- 单文件纯文本 SOP 直接在当前对话内联自检正常触发并交付、边界缺项处理和越权拒止三类场景。多文件、含脚本或复杂工具链的技能才使用可用的只读子智能体演练。报告实际做过的检查。改编现有技能时保留作者、许可、版本和改动说明。
- 用户只要求编写 `SKILL.md` 时，交付该文件。用户要求保存或安装到 AllRice 个人技能库时，再用 `mcp__allrice__vocational_author_personal_skill` 提交 `create` 或 `update` 预览。收到缺项或同名冲突时，按工具回执局部修正一次后重提。明确要升级时用回执中的安装标识转 `update`，保留旧版本。使用已加载的指南继续，无需重载。预览通过后请本人在卡片确认并选择启用员工。工具不可用时交付目录或 ZIP，通过「职业技能 → 我的添加」预览。

## 上游来源

作者 Anthropic，许可 Apache-2.0。
固定版 [上游源文件](https://github.com/anthropics/skills/blob/6e83444ffacecd38b93d1be8381967de84a427f6/skills/skill-creator/SKILL.md)，随包的 [原版资料](references/upstream.md) 和 [许可证](references/LICENSE.upstream.txt) 供核对。
执行以本文的 AllRice 工作步骤和当前授权为准。原版中的外部连接器、安装命令或辅助运行器只作查阅。
