---
name: drawio-flowchart
description: "把流程、责任人和分支整理成可以在 draw.io 编辑的图。"
metadata:
  displayName: "draw.io 流程图"
  version: "1.0.0"
---

# draw.io 流程图

从流程事实中列节点 ID、责任角色、输入、结点及异常分支。先画起始、结束和主路径。判断边都加短标签，回退线避开主轴。跨团队时按责任划泳道，对需人工确认的动作和自动动作分别标清。

交付普通可编辑的 `.drawio` XML，优先朴素 mxGraph 单页格式。每条边的 source 和 target 指向某个现有节点，geometry 固定在图纸范围。自由文本用 XML 转义，不引入外部资源、脚本或 HTML 挂件。参考 [流程图短例](assets/approval.drawio)。

若有受管编辑器或预览，可打开确认可编辑、连线无悬空，再导出 PDF 或图片。条件不足时交源文件、检查结果及预览状态。保留原文件版本。

## 上游来源

作者 bahayonghang（李永航），许可 MIT。
固定版 [上游源文件](https://github.com/bahayonghang/drawio-skills/blob/2aa612ef9d5b65179eeebe7ab33f97f39d2315b4/skills/drawio/SKILL.md)，随包的 [原版资料](references/upstream.md) 和 [许可证](references/LICENSE.upstream.txt) 供核对。
执行以本文的 AllRice 工作步骤和当前授权为准。原版中的外部连接器、安装命令或辅助运行器只作查阅。
