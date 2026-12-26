import type { VocationalGlyph } from './glyphs';
import type { VocationalPalette } from './palettes';

export type Pool = readonly [
  shapes: readonly [VocationalGlyph, ...VocationalGlyph[]],
  colors: readonly [VocationalPalette, ...VocationalPalette[]],
];

// Earlier rules win ties. Put narrow professional concepts before broad topics.
// Each field scores at most three distinct hits, with weights 8 / 4 / 1.
export const semanticRules = [
  [
    '公众号 微信 wechat',
    ['wechat-research', 'meeting-minutes'],
    ['green', 'teal'],
  ],
  [
    '浏览器 网页截图 browser playwright',
    ['browser-research', 'frontend-design'],
    ['teal', 'blue'],
  ],
  ['合同 合同风险审查 法务 条款 协议 contract', ['contract-review'], ['coral']],
  ['小红书 爆文 热帖 热榜 爆款 viral', ['viral-trend'], ['orange']],
  [
    '招聘 简历 履历 简历筛选 resume recruiting',
    ['resume-screening'],
    ['violet'],
  ],
  [
    '面试 候选人 招聘邀约 interview',
    ['interview', 'talent-search'],
    ['violet', 'plum'],
  ],
  [
    '组织架构 岗位树 人员架构 org_chart',
    ['org-chart', 'onboarding'],
    ['blue', 'violet'],
  ],
  [
    '入职 导师 培训 onboarding training',
    ['onboarding', 'training'],
    ['green', 'teal'],
  ],
  [
    '诉讼 案卷 法庭 判例 仲裁 litigation',
    ['legal-scales', 'case-folder'],
    ['slate', 'plum'],
  ],
  [
    '电子签 签署 签名 signature',
    ['signature', 'compliance-stamp'],
    ['plum', 'slate'],
  ],
  [
    '客户支持 客服 工单 support_ticket helpdesk',
    ['support-ticket', 'support-headset', 'service-clock'],
    ['teal', 'blue'],
  ],
  [
    '反馈 评价 满意度 投诉 feedback',
    ['feedback-rating', 'message-queue'],
    ['amber', 'rose'],
  ],
  [
    '仓库 仓储 库存 盘点 条码 warehouse inventory barcode',
    ['warehouse', 'inventory', 'barcode'],
    ['amber', 'slate', 'orange'],
  ],
  [
    '供应链 供应商 采购 物流 发货 快递 shipment logistics supplier',
    ['supplier-chain', 'delivery', 'parcel'],
    ['orange', 'blue', 'teal'],
  ],
  [
    '数据库 数据表 db database sql query',
    ['database', 'table-query'],
    ['teal', 'blue'],
  ],
  ['接口 api webhook 回调 网关', ['api', 'webhook'], ['teal', 'violet']],
  [
    'git 分支 合并 pull_request merge 分支合并',
    ['git-merge', 'git-pull-request', '_branch'],
    ['blue', 'teal', 'violet'],
  ],
  ['代码审查 代码评审 code_review', ['code-review'], ['green']],
  [
    '云同步 服务器 运维 server sync',
    ['server', 'cloud-sync'],
    ['teal', 'blue'],
  ],
  [
    '设计画板 画板 矢量 钢笔 figma artboard',
    ['artboard', 'vector-pen'],
    ['rose', 'violet'],
  ],
  ['配色 色板 调色 palette', ['color-swatches'], ['rose', 'plum']],
  ['尺寸 标尺 图层 layers ruler', ['layers', 'ruler'], ['violet', 'blue']],
  ['图片修图 修图 裁切 image', ['image-edit', 'camera'], ['rose', 'teal']],
  ['税票 税务 报税 增值税 tax', ['tax-invoice'], ['amber']],
  ['发票 开票 收据 invoice', ['invoice'], ['amber']],
  ['差旅报销 报销单 费用申请 expense', ['expense'], ['green']],
  [
    '现金流 汇兑 货币 外汇 cashflow currency',
    ['cash-flow', 'currency-exchange'],
    ['green', 'teal'],
  ],
  ['预算 总账 分录 budget ledger', ['budget', 'ledger'], ['green', 'lime']],
  ['提醒 通知 闹钟 reminder', ['bell', 'calendar'], ['amber', 'blue']],
  [
    '工期 甘特 里程碑 计时 gantt timer',
    ['gantt', 'stopwatch'],
    ['blue', 'teal'],
  ],
  ['播客 podcast', ['podcast'], ['plum']],
  [
    '麦克风 配音 音轨 音频 audio microphone',
    ['microphone', 'audio-wave'],
    ['violet', 'plum'],
  ],
  [
    '视频 剪辑 影像 字幕 video subtitle',
    ['video-edit', 'camera', 'subtitles'],
    ['coral', 'rose'],
  ],
  ['直播 直播间 livestream', ['livestream'], ['coral']],
  [
    '分享 转发 社媒 社交 social',
    ['social-share', 'hashtag-topic'],
    ['rose', 'orange'],
  ],
  ['受众 用户画像 粉丝 audience', ['audience-insights'], ['rose']],
  ['内容日历 发布日历 排期发布', ['content-calendar'], ['orange']],
  ['安全审计 安全 审计日志 安全检查 security', ['audit-shield'], ['green']],
  [
    '访问密钥 密钥 凭证 权限 访问控制 key credential',
    ['access-key', 'lock'],
    ['teal', 'blue'],
  ],
  ['事故 告警 应急 incident alert', ['incident-alert'], ['coral']],
  ['显微 显微镜 microscope', ['microscope'], ['teal']],
  ['移液 移液器 pipette', ['pipette'], ['blue']],
  ['离心 离心机 centrifuge', ['centrifuge'], ['violet']],
  ['温度 温控 thermometer', ['thermometer'], ['coral']],
  ['试管 比色管 test_tube', ['test-tubes'], ['green']],
  [
    '衍射 diffraction gsas',
    ['gsas2', 'mat-xrd-phase-rietveld'],
    ['orange', 'teal'],
  ],
  [
    '光谱 谱线 spectroscopy',
    ['spectra', 'mat-raman-spectroscopy'],
    ['teal', 'violet'],
  ],
  [
    '二元相图 相平衡 calphad',
    ['pycalphad', 'mat-pycalphad-phase-diagram'],
    ['coral', 'orange'],
  ],
  [
    '阻抗 等效电路 impedance eis',
    ['impedance-py', 'mat-eis-impedance-fit'],
    ['blue'],
  ],
  [
    '晶格 原胞 晶体结构 crystal',
    ['pymatgen', 'mat-pymatgen-analysis'],
    ['violet', 'green'],
  ],
  [
    '离线参考库 参考数据复核',
    ['oqmd-alexandria', 'mat-offline-refdb-verify'],
    ['blue', 'amber'],
  ],
  ['热力学 热力数据库 thermodynamics', ['materials-tdb'], ['coral']],
  ['材料接口 晶体接口 materials_project', ['mp-proxy'], ['violet']],
  ['群组 团队协作 协同分工', ['agent-team', 'org-chart'], ['blue', 'violet']],
  ['任务分派 并行子任务 多代理', ['subagent', 'webhook'], ['violet', 'teal']],
  [
    '品牌资产 品牌刊物 素材管理',
    ['allrice.brand-media', 'content-calendar'],
    ['orange', 'rose'],
  ],
  ['散点 相关性 scatter', ['scatter-plot'], ['teal']],
  ['直方 分布 histogram', ['histogram'], ['blue']],
  ['饼图 占比 pie_chart', ['pie-chart'], ['violet']],
  ['箱线 分位数 箱形 box_plot', ['box-plot'], ['teal']],
  [
    '仪表盘 看板 dashboard',
    ['dashboard', 'operations-review'],
    ['lime', 'teal'],
  ],
  [
    '证据 核验 引用 doi 溯源 事实核查',
    ['evidence-ledger-research', 'citation-l1-doi'],
    ['amber', 'green', 'teal'],
  ],
  [
    '公开调研 调研 论文 检索 研究 搜索 网页 文献 research',
    ['web-research', 'research-synthesis', 'target-company-research'],
    ['blue', 'teal', 'violet'],
  ],
  [
    '公文 印章 行文 审查',
    ['official-document', 'evidence-ledger-research'],
    ['coral', 'slate', 'plum'],
  ],
  [
    '对账 发票 审计 财务 收支 报销 费用 财务核对',
    [
      'business-reconciliation',
      'numeric-recompute',
      'spreadsheet-delivery-check',
    ],
    ['green', 'teal', 'blue'],
  ],
  [
    '会议 纪要 录音 转写 访谈',
    ['meeting-minutes', 'weekly-review'],
    ['violet', 'teal', 'orange'],
  ],
  [
    '日历 日程 计划 待办 排期 日报 周报 calendar',
    ['weekly-review', 'product-requirements'],
    ['blue', 'violet', 'amber'],
  ],
  [
    '表格 表单 xlsx excel csv 透视',
    ['spreadsheet-delivery-check', 'business-reconciliation'],
    ['green', 'lime', 'teal'],
  ],
  [
    '汇报 演讲 提案 ppt 幻灯 slides',
    ['chinese-briefing', 'competitive-landscape-deck'],
    ['orange', 'amber', 'coral'],
  ],
  [
    '文档 office word docx 文本 排版 pdf',
    ['office', 'doc-coauthoring', 'typeset-pdf', 'typography'],
    ['blue', 'violet', 'slate'],
  ],
  [
    '翻译 双语 译文 translate',
    ['article-translation', 'chinese-typography'],
    ['blue', 'teal'],
  ],
  [
    '邮件 邮箱 回信 mail email',
    ['_mail', 'message-queue'],
    ['blue', 'teal', 'rose'],
  ],
  [
    '文章 写作 稿件 撰写 润色 改写 摘要',
    ['social-content-writing', 'doc-coauthoring', 'plain-language-revision'],
    ['rose', 'plum', 'violet'],
  ],
  [
    '投放 选题 营销 市场 品牌 推广 活动 增长 运营',
    [
      'campaign-plan',
      'growth-campaign-copy',
      'brand-positioning-pr',
      'brand-topic',
    ],
    ['orange', 'amber', 'rose', 'coral'],
  ],
  [
    '代码 编程 测试 发布 python 开发 bug 部署',
    ['project-development', '_branch', 'qa-blackbox-testing'],
    ['teal', 'blue', 'violet'],
  ],
  [
    '设计 界面 原型 插画 海报 前端',
    ['frontend-design', 'artboard', 'antv-infographic'],
    ['rose', 'violet', 'plum'],
  ],
  [
    '实验 化学 分子 晶体 材料 科研',
    ['scientific-analysis', 'lammps', 'qe'],
    ['green', 'blue', 'teal'],
  ],
  [
    '分析 数据 可视化 图表 指标 统计 趋势',
    ['market-data', 'antv-infographic', 'operations-review', 'scatter-plot'],
    ['teal', 'blue', 'lime', 'violet'],
  ],
  [
    '股票 行情 证券 基金 投资',
    ['alphaear-stock', 'market-data'],
    ['green', 'coral', 'blue'],
  ],
  [
    '工具 助手 效率 快捷 自动化',
    ['_puzzle', 'skill-creator', '_compass'],
    ['teal', 'violet', 'green'],
  ],
] as const satisfies readonly [keywords: string, ...pool: Pool][];

// Select by immutable ID over several distinct shapes so sorting, filtering
// and opening a detail use the same result, without positional recoloring.
export const categoryPools: Readonly<Record<string, Pool>> = {
  文档办公: [
    ['office', 'doc-coauthoring', 'signature', 'typeset-pdf', 'case-folder'],
    ['blue', 'slate', 'violet'],
  ],
  研究与证据: [
    [
      'web-research',
      'research-synthesis',
      'evidence-ledger-research',
      'citation-l1-doi',
      '_compass',
    ],
    ['teal', 'blue', 'amber'],
  ],
  技能与工作法: [
    ['skill-creator', '_puzzle', '_flag', 'product-requirements', 'training'],
    ['violet', 'plum', 'teal'],
  ],
  产品与研发: [
    [
      'product-requirements',
      'project-development',
      'api',
      'git-merge',
      'frontend-design',
    ],
    ['blue', 'teal', 'violet'],
  ],
  商业与咨询: [
    [
      'competitive-landscape-deck',
      'target-company-research',
      'operations-review',
      'audience-insights',
      '_compass',
    ],
    ['blue', 'slate', 'amber'],
  ],
  市场营销: [
    [
      'campaign-plan',
      'brand-topic',
      'viral-trend',
      'social-share',
      'content-calendar',
      'growth-campaign-copy',
    ],
    ['orange', 'rose', 'amber'],
  ],
  中文写作与公文: [
    [
      'chinese-typography',
      'official-document',
      'plain-language-revision',
      'article-translation',
      'typography',
    ],
    ['slate', 'rose', 'coral'],
  ],
  汇报与可视化: [
    [
      'chinese-briefing',
      'antv-infographic',
      'drawio-flowchart',
      'dashboard',
      'pie-chart',
    ],
    ['orange', 'violet', 'teal'],
  ],
  职场日常与质检: [
    [
      'meeting-minutes',
      'weekly-review',
      'spreadsheet-delivery-check',
      'ask-before-acting',
      'audit-shield',
    ],
    ['teal', 'blue', 'green'],
  ],
  数据分析: [
    [
      'database',
      'scatter-plot',
      'histogram',
      'box-plot',
      'market-data',
      'table-query',
    ],
    ['teal', 'blue', 'lime'],
  ],
  开发设计: [
    [
      'qa-blackbox-testing',
      'code-review',
      'git-pull-request',
      'artboard',
      'vector-pen',
    ],
    ['blue', 'violet', 'gray'],
  ],
  经营分析: [
    [
      'operations-review',
      'cash-flow',
      'business-reconciliation',
      'ledger',
      'budget',
    ],
    ['green', 'lime', 'blue'],
  ],
  工作台面板: [
    ['layers', 'dashboard', 'livestream', 'artboard', 'color-swatches'],
    ['orange', 'teal', 'violet'],
  ],
  对话能力: [
    ['org-chart', 'message-queue', 'interview', 'podcast', 'support-headset'],
    ['blue', 'teal', 'violet'],
  ],
  collaboration_docs: [
    ['doc-coauthoring', 'message-queue', 'case-folder', '_pin', 'social-share'],
    ['teal', 'blue', 'slate'],
  ],
  engineering_projects: [
    [
      'git-merge',
      'project-development',
      'product-requirements',
      'api',
      'webhook',
    ],
    ['violet', 'teal', 'blue'],
  ],
  email: [
    ['_mail', 'message-queue', 'support-ticket', 'feedback-rating'],
    ['blue', 'teal', 'rose'],
  ],
  软件与计算环境: [
    [
      'server',
      'scientific-analysis',
      'project-development',
      'microscope',
      'centrifuge',
    ],
    ['teal', 'blue', 'violet'],
  ],
  参考数据集与赝势库: [
    [
      'database',
      'research-synthesis',
      'cod-snapshot',
      'sssp-ref',
      'table-query',
    ],
    ['teal', 'slate', 'blue'],
  ],
  机器学习势模型: [
    [
      'mattersim-1m',
      'mace-mp0-small',
      'chgnet',
      'mat-mlip-mace-chgnet',
      'lammps',
    ],
    ['violet', 'teal', 'plum'],
  ],
  专用技能: [
    [
      'qe',
      'mat-ase-structures',
      'mat-raman-spectroscopy',
      'test-tubes',
      'scientific-analysis',
    ],
    ['teal', 'blue', 'violet'],
  ],
  交付质检规则: [
    [
      'citation-l1-doi',
      'numeric-recompute',
      'scientific-fidelity',
      'audit-shield',
      'spreadsheet-delivery-check',
    ],
    ['green', 'plum', 'blue'],
  ],
  示例任务: [
    [
      'mat-qe-dft-convergence',
      'mat-lammps-elastic-md',
      'mat-pymatgen-analysis',
      'mat-xrd-phase-rietveld',
      'mat-raman-spectroscopy',
    ],
    ['teal', 'violet', 'orange'],
  ],
  行业能力: [
    [
      'allrice.materials-science',
      'warehouse',
      'legal-scales',
      'ruler',
      'microscope',
    ],
    ['teal', 'amber', 'slate'],
  ],
};

// voc1 is a compatibility contract. Keep these orders and lengths when growing
// the library so existing unclassified IDs keep both picks.
export const fallbackPool = [
  [
    '_puzzle',
    '_gem',
    '_compass',
    '_pin',
    '_flag',
    'skill-creator',
    'research-synthesis',
    '_branch',
  ],
  [
    'blue',
    'teal',
    'green',
    'lime',
    'amber',
    'orange',
    'coral',
    'rose',
    'violet',
    'plum',
  ],
] as const satisfies Pool;
