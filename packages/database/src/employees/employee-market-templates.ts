import type { EmployeePaletteColor } from '@allrice/contracts';
import type { EmployeeMarketRoleId } from './employee-market-role-skills.ts';

export type MarketRole = {
  id: EmployeeMarketRoleId;
  name: string;
  badge: string;
  coordination: string;
  mission: string;
  workflow: readonly string[];
  accentColor: EmployeePaletteColor;
};

export type MarketTeam = {
  id: string;
  name: string;
  category: string;
  tagline: string;
  relay: string;
  leadRoleId: EmployeeMarketRoleId;
  requiresMaterialsScience: boolean;
  workflow: readonly { title: string; description: string }[];
  roles: readonly [MarketRole, MarketRole];
};

export const employeeMarketTemplateVersion = 1;

export const employeeMarketTeams: readonly MarketTeam[] = [
  {
    id: 'market',
    name: '市场团队',
    category: '市场',
    tagline: '从市场调研与内容生产，到品牌策略与传播提案。',
    relay:
      '自媒体内容官交付热点洞察和内容稿件，品牌策划师据此制定传播策略并完成提案。',
    leadRoleId: 'mkt-brand',
    requiresMaterialsScience: false,
    workflow: [
      {
        title: '调研与成稿',
        description:
          '自媒体内容官拆解热点与竞品，形成可引用的洞察素材和内容初稿。',
      },
      {
        title: '策略与提案',
        description:
          '品牌策划师复用调研证据，确定传播口径，交付营销提案与汇报材料。',
      },
      {
        title: '复核与交付',
        description:
          '两位成员核对提案口径与平台稿件，可按交付物接力，也可并行分工。',
      },
    ],
    roles: [
      {
        id: 'mkt-media',
        name: '自媒体内容官',
        badge: '调研 + 内容',
        coordination: '执行者',
        mission: '追踪全网与社媒热点，产出公众号、小红书文章及内容复盘。',
        workflow: [
          '多渠道搜热点与竞品内容',
          '提炼结构化洞察素材',
          '撰写适配平台文章并共享交付',
        ],
        accentColor: 'rose',
      },
      {
        id: 'mkt-brand',
        name: '品牌策划师',
        badge: '策略 + PPT',
        coordination: '协调者',
        mission: '梳理品牌调性与传播策略，交付营销提案、PR 稿与高管汇报 PPT。',
        workflow: [
          '对齐传播目标与受众',
          '吸收调研素材搭建策略框架',
          '交付营销提案与高管汇报 PPT',
        ],
        accentColor: 'orange',
      },
    ],
  },
  {
    id: 'science',
    name: '科研团队',
    category: '科研',
    tagline: '覆盖材料模拟计算、出版级制图、DOI 核验与科研报告。',
    relay:
      '计算专家提交复现包和图谱，文献与报告专员核验 DOI 并整理结论，两位成员共同回应评审批注。',
    leadRoleId: 'sci-review',
    requiresMaterialsScience: true,
    workflow: [
      {
        title: '计算与制图',
        description:
          '材料科研计算专家运行模型与复现脚本，提交数值表、300 dpi 图谱和复现包。',
      },
      {
        title: '核验与成文',
        description:
          '科研文献与报告专员核验 DOI，将图谱、数值与参考文献写入科研报告。',
      },
      {
        title: '评审与修订',
        description:
          '两位成员按批注复核计算结果并同步修改图谱和报告，保留修订记录。',
      },
    ],
    roles: [
      {
        id: 'sci-calc',
        name: '材料科研计算专家',
        badge: '计算 + 制图',
        coordination: '执行者',
        mission:
          '完成 XRD、EIS、相图与能带模拟，交付 300 dpi 出版级图谱与复现包。',
        workflow: [
          '建立物理模型与边界自洽校验',
          '运行复现脚本与数值表',
          '输出高清主图进入科研评审板',
        ],
        accentColor: 'blue',
      },
      {
        id: 'sci-review',
        name: '科研文献与报告专员',
        badge: '文献 + 报告',
        coordination: '协调者',
        mission:
          '核验真实 DOI 参考文献，串联实验图谱撰写中文报告并闭环评审修订。',
        workflow: [
          '检索权威文献并核验 DOI',
          '串联图谱撰写中文 Word 报告',
          '跟踪评审批注驱动 v2 返工',
        ],
        accentColor: 'teal',
      },
    ],
  },
  {
    id: 'product',
    name: '产品团队',
    category: '产品',
    tagline: '把竞品、用户反馈和业务约束整理为可执行的需求方案。',
    relay: '产品调研分析师交付机会清单，资深产品经理据此确定优先级并编写 PRD。',
    leadRoleId: 'prd-pm',
    requiresMaterialsScience: false,
    workflow: [
      {
        title: '收集证据',
        description:
          '产品调研分析师整理竞品与用户反馈，区分已验证问题和待核假设。',
      },
      {
        title: '定义需求',
        description:
          '资深产品经理明确范围、异常边界与优先级，形成业务流程和 PRD。',
      },
      {
        title: '评审与验收',
        description: '两位成员逐项核对需求依据和验收条件，补齐评审发现的证据。',
      },
    ],
    roles: [
      {
        id: 'prd-research',
        name: '产品调研分析师',
        badge: '竞品 + 访谈',
        coordination: '执行者',
        mission: '拆解竞品功能矩阵与用户反馈，提炼高优先级产品机会点。',
        workflow: [
          '收集竞品资料与用户原声',
          '整理功能对比矩阵',
          '提炼 MVP 核心机会点',
        ],
        accentColor: 'violet',
      },
      {
        id: 'prd-pm',
        name: '资深产品经理',
        badge: 'PRD + 规划',
        coordination: '协调者',
        mission: '梳理核心业务流程与边界条件，输出研发可直接落地的 PRD 文档。',
        workflow: [
          '梳理核心业务流程图',
          '编写可研发落地 PRD',
          '输出边界验收清单',
        ],
        accentColor: 'gray',
      },
    ],
  },
  {
    id: 'ops',
    name: '运营团队',
    category: '运营',
    tagline: '以经营数据识别增长机会，制定活动方案并复盘转化。',
    relay: '运营数据分析师标出漏斗异动，用户增长运营据此设计活动与触达计划。',
    leadRoleId: 'ops-growth',
    requiresMaterialsScience: false,
    workflow: [
      {
        title: '诊断漏斗',
        description:
          '运营数据分析师统一统计口径，定位新增、转化与留存中的异常环节。',
      },
      {
        title: '设计活动',
        description:
          '用户增长运营明确目标、渠道和人群，输出活动排期与触达话术。',
      },
      {
        title: '复盘效果',
        description:
          '活动结束后，双方对照目标与实绩，整理下一轮可验证的改进项。',
      },
    ],
    roles: [
      {
        id: 'ops-growth',
        name: '用户增长运营',
        badge: '活动 + 转化',
        coordination: '协调者',
        mission: '设计拉新促活活动方案，输出社群触达话术与执行排期表。',
        workflow: [
          '对齐核心增长目标',
          '设计活动玩法与触达话术',
          '输出活动执行排期表',
        ],
        accentColor: 'green',
      },
      {
        id: 'ops-data',
        name: '运营数据分析师',
        badge: '报表 + 复盘',
        coordination: '执行者',
        mission: '清洗业务表格数据，定位漏斗异动并输出经营复盘周报。',
        workflow: [
          '统一口径清洗原始数据',
          '绘制趋势与留存分析图',
          '输出经营复盘周报',
        ],
        accentColor: 'lime',
      },
    ],
  },
  {
    id: 'rd',
    name: '研发团队',
    category: '研发',
    tagline: '覆盖接口规格、代码实现与独立测试，形成可验收的交付。',
    relay: '全栈开发工程师交付接口与实现，质量保障工程师按契约验收并回传缺陷。',
    leadRoleId: 'rd-dev',
    requiresMaterialsScience: false,
    workflow: [
      {
        title: '设计与实现',
        description:
          '全栈开发工程师明确接口契约、输入边界和交付形式，产出可运行版本。',
      },
      {
        title: '独立验收',
        description: '质量保障工程师按接口契约编写黑盒用例，记录实际运行结果。',
      },
      {
        title: '修复与回归',
        description:
          '开发修复已定位问题，质量保障工程师回归相关用例并交付验收记录。',
      },
    ],
    roles: [
      {
        id: 'rd-dev',
        name: '全栈开发工程师',
        badge: '编码 + 排障',
        coordination: '协调者',
        mission: '编写清晰接口规格与业务脚本，交付可运行代码与排障方案。',
        workflow: [
          '先定义清晰接口契约',
          '完成模块化代码实现',
          '打包交付可运行脚本',
        ],
        accentColor: 'blue',
      },
      {
        id: 'rd-qa',
        name: '质量保障工程师',
        badge: '测试 + 验收',
        coordination: '执行者',
        mission: '编写边界与黑盒自动化测试，实跑验证并输出质量验收报告。',
        workflow: [
          '按契约梳理边界用例',
          '独立实跑自动化测试',
          '输出质量验收报告',
        ],
        accentColor: 'green',
      },
    ],
  },
];
