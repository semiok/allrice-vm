---
name: antv-infographic
description: "用 AntV 信息图语法组织可比较的数据与流程，交付可复用图源。"
metadata:
  displayName: "AntV 信息图"
  version: "1.0.0"
---

# AntV 信息图

先把用户给的数据整理成带单位、基准和日期的表，再判断是对比、组成、顺序、层级或时间变化。AntV 模板要与数据关系相符，排序须和句中结论一致。整百分比受舍入影响时说明，缺失留空，图例不要只靠颜色解释。

交付 `.infographic` 文本及数据表。许可且已经有锁定渲染器时，可以在现有环境生成 SVG 或 PNG，复核标题、单位、最短和最长标签、图例与输出边界。没有渲染器时交出可复用语法和输入说明，参考 [AntV 短例](assets/example.infographic)。

模板、图标和字体需要从已许可资源取用。原图中的第三方图片先核授权，不为生成一张图去自动安装 npm 包或挂接新工具。

## 上游来源

作者 AntV Visualization Team，许可 MIT。
固定版 [上游源文件](https://github.com/antvis/Infographic/blob/a917d85d82de75a1fa023bac3f19a3cd86a06602/skills/infographic-creator/SKILL.md)，随包的 [原版资料](references/upstream.md) 和 [许可证](references/LICENSE.upstream.txt) 供核对。
执行以本文的 AllRice 工作步骤和当前授权为准。原版中的外部连接器、安装命令或辅助运行器只作查阅。
