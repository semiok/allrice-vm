import type { ReactNode } from 'react';

export type ShowcaseTeamId = 'market' | 'science' | 'product' | 'rd';

type ShowcaseMember = {
  avatar: string;
  role: string;
  working: string;
  done: string;
};

export const showcaseTeams: Record<
  ShowcaseTeamId,
  {
    label: string;
    members: readonly [ShowcaseMember, ShowcaseMember];
    title: string;
    format: string;
    sample: ReactNode;
  }
> = {
  market: {
    label: '市场团队',
    members: [
      {
        avatar: 'rose',
        role: '自媒体内容官',
        working: '调研全网热点',
        done: '已共享选题与素材',
      },
      {
        avatar: 'orange',
        role: '品牌策划师',
        working: '制作品牌提案',
        done: '已完成提案排版',
      },
    ],
    title: '春季品牌提案',
    format: 'PPTX · 5 页',
    sample: (
      <>
        <strong>让通勤，轻一点</strong>
        <p>春季轻行系列，围绕「每天出门带什么」做一组真实的装包演示。</p>
        <dl>
          <dt>选题</dt>
          <dd>通勤人群既关心背包自重，也关心随身物品能否各归其位。</dd>
          <dt>长文</dt>
          <dd>用电脑、雨伞和水杯，拍一份可照着收纳的通勤清单。</dd>
          <dt>短片</dt>
          <dd>从早高峰单手取卡的场景出发，演示侧袋和肩带设计。</dd>
        </dl>
      </>
    ),
  },
  science: {
    label: '科研团队',
    members: [
      {
        avatar: 'blue',
        role: '材料科研计算专家',
        working: '拟合阻抗数据',
        done: '已共享图谱与复现包',
      },
      {
        avatar: 'cyan',
        role: '科研文献与报告专员',
        working: '核验 DOI 并撰写报告',
        done: '已核对引用与图表',
      },
    ],
    title: '固态电解质研究报告',
    format: 'DOCX · 12 页',
    sample: (
      <>
        <strong>固态电解质离子传输特性</strong>
        <span
          className="auth-team-plot"
          role="img"
          aria-label="阻抗拟合与温度变化示意图"
        />
        <p>
          将两个低温点单列，比较拟合斜率。修订图例位置后，补入文献核验记录和复算附件。图表为演示数据。
        </p>
      </>
    ),
  },
  product: {
    label: '产品团队',
    members: [
      {
        avatar: 'iris',
        role: '产品调研分析师',
        working: '梳理用户访谈',
        done: '已共享需求清单',
      },
      {
        avatar: 'graphite',
        role: '资深产品经理',
        working: '编写产品需求文档',
        done: '已确定需求与验收条件',
      },
    ],
    title: '共享空间需求文档',
    format: 'PRD · 8 页',
    sample: (
      <>
        <strong>团队共享空间</strong>
        <p>成员交付文件后，同事可以在项目内直接取用最新版本。</p>
        <dl>
          <dt>核心需求</dt>
          <dd>交付文件显示来源、提交人和修订时间。</dd>
          <dt>优先级</dt>
          <dd>先支持在任务中引用文件，再补充版本对照。</dd>
          <dt>验收条件</dt>
          <dd>第二位成员能找到并引用最新稿，保留上一版记录。</dd>
        </dl>
      </>
    ),
  },
  rd: {
    label: '研发团队',
    members: [
      {
        avatar: 'blue',
        role: '全栈开发工程师',
        working: '实现文件共享功能',
        done: '已提交代码与接口说明',
      },
      {
        avatar: 'mint',
        role: '质量保障工程师',
        working: '独立执行黑盒测试',
        done: '25 项用例全部通过',
      },
    ],
    title: '研发验收报告',
    format: 'MD · 25 项用例',
    sample: (
      <>
        <strong>共享空间 · 版本验收</strong>
        <p>
          全栈开发工程师提交实现与接口说明，质量保障工程师独立复核。25
          项用例全部通过。
        </p>
        <dl>
          <dt>文件交付&#x3000;8/8</dt>
          <dd>上传、命名和归档结果符合约定。</dd>
          <dt>团队共享&#x3000;6/6</dt>
          <dd>同事能从项目中找到并引用文件。</dd>
          <dt>版本追溯&#x3000;5/5</dt>
          <dd>新稿可见，历史版本完整保留。</dd>
          <dt>异常处理&#x3000;6/6</dt>
          <dd>中断后重试，文件不会重复创建。</dd>
        </dl>
      </>
    ),
  },
};
