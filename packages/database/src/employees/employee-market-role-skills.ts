/** Official vocational skill names for the first employee market templates. */
export const employeeMarketRoleSkills = {
  'sci-calc': ['scientific-analysis'],
  'sci-review': ['research-synthesis', 'doc-coauthoring'],
  'mkt-media': ['wechat-research', 'social-content-writing', 'brand-topic'],
  'mkt-brand': [
    'brand-positioning-pr',
    'campaign-plan',
    'competitive-landscape-deck',
  ],
  'prd-research': [
    'research-synthesis',
    'competitive-landscape-deck',
    'target-company-research',
  ],
  'prd-pm': ['product-requirements', 'drawio-flowchart', 'doc-coauthoring'],
  'ops-data': ['operations-review', 'spreadsheet-delivery-check'],
  'ops-growth': ['growth-campaign-copy', 'campaign-plan'],
  'rd-dev': ['project-development', 'frontend-design'],
  'rd-qa': ['qa-blackbox-testing', 'doc-coauthoring'],
} as const;

export type EmployeeMarketRoleId = keyof typeof employeeMarketRoleSkills;
