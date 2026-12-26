import type { VocationalGlyph } from './glyphs';
import type { VocationalPalette } from './palettes';

export type IconChoice = readonly [VocationalGlyph, VocationalPalette];

export const officialSkills = {
  office: ['7f3d020e-0c92-4d3e-96f3-a8e1510bfaba', ['office', 'blue']],
  'web-research': [
    'c037049c-4892-403e-84c5-cf14fe07805d',
    ['web-research', 'blue'],
  ],
  'skill-creator': [
    '9de5cebd-f7f1-5031-8358-25e1a86bc409',
    ['skill-creator', 'plum'],
  ],
  'doc-coauthoring': [
    '8999f199-95b5-526d-bc6f-e4d82f3cdd6f',
    ['doc-coauthoring', 'violet'],
  ],
  'research-synthesis': [
    '8de2b7b4-dd0d-4ce3-a90d-44d9c2e576ca',
    ['research-synthesis', 'violet'],
  ],
  'frontend-design': [
    'd4890c19-f73c-5875-83a3-13c09135e2df',
    ['frontend-design', 'rose'],
  ],
  'product-requirements': [
    '173be25e-47b1-5fc8-b97e-5b1f1483fe16',
    ['product-requirements', 'blue'],
  ],
  'competitive-landscape-deck': [
    '31b1acde-0cee-5105-8ce1-a519d6922792',
    ['competitive-landscape-deck', 'slate'],
  ],
  'campaign-plan': [
    '1265247d-465b-5857-9fc4-2549bbc50cb4',
    ['campaign-plan', 'orange'],
  ],
  'target-company-research': [
    'c962a688-8661-5e2f-b8d4-ef23381bfb26',
    ['target-company-research', 'blue'],
  ],
  'chinese-typography': [
    '20763a34-5574-55f5-89fa-e46cf45648cb',
    ['chinese-typography', 'slate'],
  ],
  'official-document': [
    '2166d8c2-a88f-51cb-a0a0-e445e1b1eee8',
    ['official-document', 'coral'],
  ],
  'plain-language-revision': [
    '9895d739-560d-5de3-8729-3c4bd6c66c71',
    ['plain-language-revision', 'green'],
  ],
  'article-translation': [
    '17ae980d-955c-5cbe-a50d-b95eb87fcc8f',
    ['article-translation', 'blue'],
  ],
  'chinese-briefing': [
    'bdbd7bdb-b698-5e7f-87d4-0b8e51c6ab3f',
    ['chinese-briefing', 'orange'],
  ],
  'antv-infographic': [
    '079ad668-6476-5055-89a3-0c69b1e0dbc2',
    ['antv-infographic', 'violet'],
  ],
  'drawio-flowchart': [
    'a521471f-0df9-5f22-9cd1-dbcb386c04e8',
    ['drawio-flowchart', 'teal'],
  ],
  'typeset-pdf': [
    'b1f7315e-38f6-57bb-8a55-2df1ec7e6b85',
    ['typeset-pdf', 'coral'],
  ],
  'meeting-minutes': [
    '3b62465a-2dd5-5d4c-8df7-63dc6f40831e',
    ['meeting-minutes', 'violet'],
  ],
  'weekly-review': [
    '96d7c250-cdd0-5229-8506-5b4cb3aeae8e',
    ['weekly-review', 'blue'],
  ],
  'spreadsheet-delivery-check': [
    '9b5250a3-419c-58d8-b640-74077454e7c6',
    ['spreadsheet-delivery-check', 'green'],
  ],
  'ask-before-acting': [
    'f782a08c-b84b-5fee-b69e-341b52d06247',
    ['ask-before-acting', 'amber'],
  ],
  'evidence-ledger-research': [
    'a3c737ce-56a5-5642-816c-d056b17f6299',
    ['evidence-ledger-research', 'amber'],
  ],
  'alphaear-stock': [
    '80243689-106e-56ee-9119-6c84818a245b',
    ['alphaear-stock', 'coral'],
  ],
  'brand-topic': [
    '33180eaf-3bdc-5806-ace9-89adc5d6ffd9',
    ['brand-topic', 'amber'],
  ],
  'social-content-writing': [
    '1684f720-b4d9-5dba-b5e9-c359bfac9158',
    ['social-content-writing', 'rose'],
  ],
  'brand-positioning-pr': [
    'b3742b76-2576-5c7f-81b6-7e889b5d08db',
    ['brand-positioning-pr', 'coral'],
  ],
  'growth-campaign-copy': [
    'cc4618f1-10a2-59bf-92e2-7702b0e3eda4',
    ['growth-campaign-copy', 'orange'],
  ],
  'qa-blackbox-testing': [
    '1e8628fa-6931-5457-9779-2a1acf01c4fe',
    ['qa-blackbox-testing', 'gray'],
  ],
  'wechat-research': [
    'f5a5dc62-8209-4f76-9822-7a6157958722',
    ['wechat-research', 'green'],
  ],
  'browser-research': [
    'f23bc35e-2c1b-4aca-89e3-f6ca8e2b37e8',
    ['browser-research', 'teal'],
  ],
  'scientific-analysis': [
    'b9a98b27-c04d-4d1d-a45d-c072fed4d6ca',
    ['scientific-analysis', 'teal'],
  ],
  'operations-review': [
    '023f6252-1ecc-54af-adcf-d0ea5e54e89d',
    ['operations-review', 'lime'],
  ],
  'business-reconciliation': [
    'b04a0000-0019-4000-8000-000000000001',
    ['business-reconciliation', 'green'],
  ],
  'market-data': [
    '63b0d77f-7356-4c1a-a6ae-682d7f58e429',
    ['market-data', 'blue'],
  ],
  'project-development': [
    'cd2f1428-dba3-57ea-bb4d-d7296c678d1b',
    ['project-development', 'teal'],
  ],
} satisfies Readonly<Record<string, readonly [id: string, icon: IconChoice]>>;

export const plugins = {
  'allrice.brand-media': ['allrice.brand-media', 'orange'],
  'agent-team': ['agent-team', 'blue'],
  subagent: ['subagent', 'violet'],
} satisfies Readonly<Record<string, IconChoice>>;

export const mcp = {
  feishu: ['feishu', 'teal'],
  notion: ['notion', 'slate'],
  github: ['github', 'gray'],
  linear: ['linear', 'violet'],
  gmail: ['gmail', 'coral'],
} satisfies Readonly<Record<string, IconChoice>>;

export const packs = {
  'allrice.materials-science': ['allrice.materials-science', 'teal'],
} satisfies Readonly<Record<string, IconChoice>>;

export const materialsMembers = {
  'software:qe': ['qe', 'blue'],
  'software:lammps': ['lammps', 'green'],
  'software:pymatgen': ['pymatgen', 'violet'],
  'software:gsas2': ['gsas2', 'orange'],
  'software:spectra': ['spectra', 'teal'],
  'software:pycalphad': ['pycalphad', 'coral'],
  'software:impedance-py': ['impedance-py', 'blue'],
  'dataset:sssp-ref': ['sssp-ref', 'slate'],
  'dataset:cod-snapshot': ['cod-snapshot', 'teal'],
  'dataset:oqmd-alexandria': ['oqmd-alexandria', 'blue'],
  'dataset:materials-tdb': ['materials-tdb', 'coral'],
  'dataset:mp-proxy': ['mp-proxy', 'violet'],
  'model:mace-mp0-small': ['mace-mp0-small', 'violet'],
  'model:mattersim-1m': ['mattersim-1m', 'teal'],
  'model:chgnet': ['chgnet', 'plum'],
  'skill:mat-qe-dft-convergence': ['mat-qe-dft-convergence', 'blue'],
  'skill:mat-lammps-elastic-md': ['mat-lammps-elastic-md', 'teal'],
  'skill:mat-mlip-mace-chgnet': ['mat-mlip-mace-chgnet', 'violet'],
  'skill:mat-pymatgen-analysis': ['mat-pymatgen-analysis', 'green'],
  'skill:mat-ase-structures': ['mat-ase-structures', 'blue'],
  'skill:mat-offline-refdb-verify': ['mat-offline-refdb-verify', 'amber'],
  'skill:mat-xrd-phase-rietveld': ['mat-xrd-phase-rietveld', 'orange'],
  'skill:mat-raman-spectroscopy': ['mat-raman-spectroscopy', 'teal'],
  'skill:mat-pycalphad-phase-diagram': ['mat-pycalphad-phase-diagram', 'coral'],
  'skill:mat-eis-impedance-fit': ['mat-eis-impedance-fit', 'blue'],
  'rule:citation-l1-doi': ['citation-l1-doi', 'green'],
  'rule:numeric-recompute': ['numeric-recompute', 'blue'],
  'rule:scientific-fidelity': ['scientific-fidelity', 'plum'],
  'example:example-mat01-qe': ['example-mat01-qe', 'blue'],
  'example:example-mat05-lammps': ['example-mat05-lammps', 'green'],
  'example:example-mat11-pymatgen': ['example-mat11-pymatgen', 'violet'],
  'example:example-mat18-xrd': ['example-mat18-xrd', 'orange'],
  'example:example-mat20-raman': ['example-mat20-raman', 'teal'],
  'example:example-mat08-mlip': ['example-mat08-mlip', 'plum'],
} satisfies Readonly<Record<string, IconChoice>>;

export const packMembers: Readonly<
  Record<string, Readonly<Record<string, IconChoice>>>
> = {
  'allrice.materials-science': materialsMembers,
};
