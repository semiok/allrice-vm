import { z } from 'zod';
import { TimestampSchema, UuidSchema } from './common.ts';
import { EmployeeModuleReleaseSchema } from './employee-modules.ts';
import {
  PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS,
  PersonVmArtifactDigestSchema,
  PersonVmIndustryArtifactIdSchema,
  PersonVmIndustryVolumeRoleSchema,
  PersonVmLaunchMemoryMiBSchema,
  type PersonVmIndustryVolumeRole,
} from './platform-person-vm-configuration.ts';

export const MATERIALS_SCIENCE_PACK_ID = 'allrice.materials-science' as const;
export const MATERIALS_SCIENCE_PACK_VERSION = '1.1.0' as const;
export const scienceReviewPackDisabledHeader =
  'x-allrice-science-pack-disabled';

export const IndustryPackIdSchema = z.enum([MATERIALS_SCIENCE_PACK_ID]);
export type IndustryPackId = z.infer<typeof IndustryPackIdSchema>;

export const IndustryPackMemoryTierSchema = z
  .union([z.literal(2048), z.literal(4096), z.literal(8192)])
  .refine((value) => PersonVmLaunchMemoryMiBSchema.safeParse(value).success);
export type IndustryPackMemoryTierMiB = z.infer<
  typeof IndustryPackMemoryTierSchema
>;

export const IndustryPackVolumeHealthSchema = z.enum([
  'mounted',
  'pending_host_probe',
  'degraded_missing_disk',
]);
export type IndustryPackVolumeHealth = z.infer<
  typeof IndustryPackVolumeHealthSchema
>;

export const SciencePackVolumeBindingSchema = z
  .object({
    artifactId: PersonVmIndustryArtifactIdSchema,
    role: PersonVmIndustryVolumeRoleSchema,
    guestMount: z.string().min(1).max(256),
    mountFlags: z.enum(['ro,nosuid,nodev', 'ro,noexec,nosuid,nodev']),
    imageName: z.string().min(1).max(160),
    digest: PersonVmArtifactDigestSchema,
    bytes: z.number().int().positive().safe(),
  })
  .strict()
  .refine(
    (volume) =>
      volume.guestMount ===
        `${PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS[volume.role]}/${volume.artifactId}` &&
      volume.mountFlags ===
        (volume.role === 'env' ? 'ro,nosuid,nodev' : 'ro,noexec,nosuid,nodev'),
  );
export type SciencePackVolumeBinding = z.infer<
  typeof SciencePackVolumeBindingSchema
>;

export const ScienceManifestTypeSchema = z.enum([
  'research-figure-bundle',
  'research-computation-bundle',
  'research-characterization-bundle',
  'research-report-delivery',
]);
export type ScienceManifestType = z.infer<typeof ScienceManifestTypeSchema>;

export const ScienceCitationVerdictSchema = z.enum([
  'not_applicable',
  'pass',
  'warn',
  'blocked',
]);
export type ScienceCitationVerdict = z.infer<
  typeof ScienceCitationVerdictSchema
>;

const NormalizedUnitSchema = z.number().min(0).max(1);

/** Pre-reserved annotation anchor contract for 4.2.5 PR-2 science review board. */
export const ScienceAnnotationAnchorSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('rect'),
      panelId: z.string().min(1).max(120),
      x0: NormalizedUnitSchema,
      y0: NormalizedUnitSchema,
      x1: NormalizedUnitSchema,
      y1: NormalizedUnitSchema,
      axisBounds: z
        .object({
          xMin: z.number().finite(),
          xMax: z.number().finite(),
          yMin: z.number().finite(),
          yMax: z.number().finite(),
        })
        .strict()
        .optional(),
    })
    .strict()
    .refine((rect) => rect.x1 >= rect.x0 && rect.y1 >= rect.y0),
  z
    .object({
      kind: z.literal('ellipse'),
      panelId: z.string().min(1).max(120),
      cx: NormalizedUnitSchema,
      cy: NormalizedUnitSchema,
      rx: NormalizedUnitSchema,
      ry: NormalizedUnitSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('axis_range'),
      panelId: z.string().min(1).max(120),
      xWindow: z.tuple([z.number().finite(), z.number().finite()]),
      unit: z.enum(['2theta_deg', 'eV', 'cm-1', 'Hz', 'eV_per_atom']),
      peakId: z.string().min(1).max(120).optional(),
    })
    .strict()
    .refine((range) => range.xWindow[1] >= range.xWindow[0]),
  z
    .object({
      kind: z.literal('peak'),
      spectrumId: z.string().min(1).max(120),
      position: z.number().finite(),
      unit: z.enum(['2theta_deg', 'eV', 'cm-1']),
      peakId: z.string().min(1).max(120).optional(),
    })
    .strict(),
]);
export type ScienceAnnotationAnchor = z.infer<
  typeof ScienceAnnotationAnchorSchema
>;

/** Pre-reserved read-only receipt projection matching 0281 table columns. */
export const ScienceDeliveryReceiptSummarySchema = z
  .object({
    id: UuidSchema,
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    ownerId: UuidSchema,
    threadId: UuidSchema,
    runId: UuidSchema,
    requestId: z.string().min(1).max(255),
    packId: IndustryPackIdSchema,
    packVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    manifestType: ScienceManifestTypeSchema,
    candidateDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    inputTreeDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    outputTreeDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    deliverableVersionId: UuidSchema.nullable(),
    draftObjectId: UuidSchema.nullable(),
    citationVerdict: ScienceCitationVerdictSchema,
    createdAt: TimestampSchema,
  })
  .strict();
export type ScienceDeliveryReceiptSummary = z.infer<
  typeof ScienceDeliveryReceiptSummarySchema
>;

/** Pre-reserved warning override input schema for 4.2.5 PR-2 L1 citation gate. */
export const ScienceGateOverrideInputSchema = z
  .object({
    workspaceId: UuidSchema,
    candidateDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    warningIds: z.array(z.string().min(1).max(120)).min(1).max(50),
    reason: z.string().trim().min(5).max(500),
  })
  .strict();
export type ScienceGateOverrideInput = z.infer<
  typeof ScienceGateOverrideInputSchema
>;

export const ScienceCatalogSoftwareItemSchema = z
  .object({
    id: z.string().min(1).max(80),
    name: z.string().min(1).max(120),
    version: z.string().min(1).max(80),
    envArtifactId: PersonVmIndustryArtifactIdSchema,
    memoryHintMiB: IndustryPackMemoryTierSchema,
    license: z.string().min(1).max(80),
    summary: z.string().min(1).max(400),
    aliases: z.array(z.string().min(1).max(80)).min(1).max(12),
    recommendedParams: z.string().min(1).max(240),
    requiresLocalVolume: z.boolean(),
  })
  .strict();
export type ScienceCatalogSoftwareItem = z.infer<
  typeof ScienceCatalogSoftwareItemSchema
>;

export const ScienceCatalogDatasetItemSchema = z
  .object({
    id: z.string().min(1).max(80),
    name: z.string().min(1).max(120),
    version: z.string().min(1).max(80),
    license: z.string().min(1).max(80),
    mode: z.enum(['local-ro', 'host-proxy']),
    volumeArtifactId: PersonVmIndustryArtifactIdSchema.optional(),
    mountSubpath: z.string().min(1).max(160).optional(),
    sha256: PersonVmArtifactDigestSchema.optional(),
    summary: z.string().min(1).max(400),
    aliases: z.array(z.string().min(1).max(80)).min(1).max(12),
    requiresLocalVolume: z.boolean(),
  })
  .strict();
export type ScienceCatalogDatasetItem = z.infer<
  typeof ScienceCatalogDatasetItemSchema
>;

export const ScienceCatalogModelItemSchema = z
  .object({
    id: z.string().min(1).max(80),
    name: z.string().min(1).max(120),
    version: z.string().min(1).max(80),
    license: z.string().min(1).max(80),
    memoryHintMiB: IndustryPackMemoryTierSchema,
    volumeArtifactId: PersonVmIndustryArtifactIdSchema,
    sha256: PersonVmArtifactDigestSchema,
    summary: z.string().min(1).max(400),
    aliases: z.array(z.string().min(1).max(80)).min(1).max(12),
    recommendedParams: z.string().min(1).max(240),
    requiresLocalVolume: z.literal(true),
  })
  .strict();
export type ScienceCatalogModelItem = z.infer<
  typeof ScienceCatalogModelItemSchema
>;

export const ScienceCatalogSkillItemSchema = z
  .object({
    id: z.string().min(1).max(80),
    skillUuid: UuidSchema,
    name: z.string().min(1).max(120),
    matIds: z.array(z.string().min(1).max(24)).min(1).max(6),
    title: z.string().min(1).max(120),
    category: z.string().min(1).max(80),
    deliverableType: ScienceManifestTypeSchema,
    envArtifactId: PersonVmIndustryArtifactIdSchema,
    recommendedMemoryMiB: IndustryPackMemoryTierSchema,
    summary: z.string().min(1).max(400),
    tags: z.array(z.string().min(1).max(60)).min(1).max(10),
    exampleTask: z.string().min(1).max(500),
    requiresLocalVolume: z.literal(true),
  })
  .strict();
export type ScienceCatalogSkillItem = z.infer<
  typeof ScienceCatalogSkillItemSchema
>;

export const ScienceCatalogQualityRuleSchema = z
  .object({
    id: z.string().min(1).max(80),
    name: z.string().min(1).max(120),
    level: z.string().min(1).max(120),
    scope: z.string().min(1).max(160),
    summary: z.string().min(1).max(400),
  })
  .strict();
export type ScienceCatalogQualityRule = z.infer<
  typeof ScienceCatalogQualityRuleSchema
>;

export const ScienceCatalogExampleItemSchema = z
  .object({
    id: z.string().min(1).max(80),
    skillId: z.string().min(1).max(80),
    matId: z.string().min(1).max(24),
    title: z.string().min(1).max(120),
    deliverableType: ScienceManifestTypeSchema,
    envArtifactId: PersonVmIndustryArtifactIdSchema,
    summary: z.string().min(1).max(300),
    recommendedParams: z.string().min(1).max(240),
    draftPrompt: z.string().min(1).max(1000),
    aliases: z.array(z.string().min(1).max(80)).min(1).max(12),
    requiresLocalVolume: z.literal(true),
  })
  .strict();
export type ScienceCatalogExampleItem = z.infer<
  typeof ScienceCatalogExampleItemSchema
>;

export const SciencePackCatalogSchema = z
  .object({
    software: z.array(ScienceCatalogSoftwareItemSchema).min(1),
    datasets: z.array(ScienceCatalogDatasetItemSchema).min(1),
    models: z.array(ScienceCatalogModelItemSchema).min(1),
    skills: z.array(ScienceCatalogSkillItemSchema).min(1),
    qualityRules: z.array(ScienceCatalogQualityRuleSchema).min(1),
    examples: z.array(ScienceCatalogExampleItemSchema).min(1),
  })
  .strict();
export type SciencePackCatalog = z.infer<typeof SciencePackCatalogSchema>;

function makeVolume(input: {
  artifactId: string;
  role: PersonVmIndustryVolumeRole;
  imageName: string;
  digest: string;
  bytes: number;
}): SciencePackVolumeBinding {
  return {
    artifactId: input.artifactId,
    role: input.role,
    guestMount: `${PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS[input.role]}/${input.artifactId}`,
    mountFlags:
      input.role === 'env' ? 'ro,nosuid,nodev' : 'ro,noexec,nosuid,nodev',
    imageName: input.imageName,
    digest: input.digest,
    bytes: input.bytes,
  };
}

/** Sealed volume bindings aligned with #186 industry VM volume roles and M1/M5 ext4 artifacts. */
const materialsScienceVolumes: readonly SciencePackVolumeBinding[] = [
  makeVolume({
    artifactId: 'materials-crystal',
    role: 'env',
    imageName: 'materials-env-test-crystal-20261130.ext4',
    digest: '1ee7215bdc1ca8c0c6e154458d96af43ab4536ee1ad5b38294af09b0ebbf2004',
    bytes: 1_827_370_796,
  }),
  makeVolume({
    artifactId: 'materials-phase1-native',
    role: 'env',
    imageName: 'materials-env-test-phase1-native-verified-arm64-20261201.ext4',
    digest: '561c9abaed411b93f55d9eaa65cfc5f25780845b9bf552babcfb2f87f8f95eb9',
    bytes: 7_965_481_266,
  }),
  makeVolume({
    artifactId: 'materials-characterization-env',
    role: 'env',
    imageName: 'materials-env-test-characterization-arm64-20261130.ext4',
    digest: '72a1edffe4d16ad5725e9cc21b78c82b57ab19e54dea2fa04c214bbc3ad27760',
    bytes: 3_582_262_999,
  }),
  makeVolume({
    artifactId: 'materials-phase-equilibrium',
    role: 'env',
    imageName: 'materials-env-test-phase-arm64-20261130.ext4',
    digest: 'f527a4b959e385ec641ac94bd56205c06b42464f2a2b083194979f05a99bf5cc',
    bytes: 2_736_319_523,
  }),
  makeVolume({
    artifactId: 'materials-cod-query',
    role: 'env',
    imageName: 'materials-env-test-cod-query-20261130.ext4',
    digest: 'f25b78d3f689b055daa6cace7cfc079c27210ec3e65b981c2a87b078aa01c898',
    bytes: 476_646_895,
  }),
  makeVolume({
    artifactId: 'materials-mattersim',
    role: 'env',
    imageName: 'materials-env-test-mattersim-v122-arm64-20261201.ext4',
    digest: '1891b63eb53f12b2f7085d2e15c1db99f1e3abe3b0eab2fa387f50e15e2b04d3',
    bytes: 7_385_346_810,
  }),
  makeVolume({
    artifactId: 'materials-reference',
    role: 'data',
    imageName: 'materials-data-test-reference-20261130.ext4',
    digest: '22815ea7b9baa7bdb47fff94c79a3cedba4cd6cb428c462c74d246418dacc760',
    bytes: 578_229_671,
  }),
  makeVolume({
    artifactId: 'materials-cod',
    role: 'data',
    imageName: 'materials-data-cod-2026-07-06-7d0b1c92.ext4',
    digest: 'db87c06a027f9ed6a4280c50e1c4f1ee586dbb2aeb54b556a9b548c46cf1684c',
    bytes: 39_550_794_764,
  }),
  makeVolume({
    artifactId: 'materials-phase1-models',
    role: 'data',
    imageName: 'materials-data-phase1-open-potentials-20261201.ext4',
    digest: '0b43f17ad3ebb99a2240693da29fe4f1c724f31e4d347f101c8e59ec2c301d3b',
    bytes: 371_482_341,
  }),
  makeVolume({
    artifactId: 'materials-tdb',
    role: 'data',
    imageName: 'materials-data-tdb-alzn-sgte-2025.ext4',
    digest: '3f5cbdfa9bd309f49ee527f10219a96aa83a8a4ff338d5281fce94908d8db4e8',
    bytes: 67_108_864,
  }),
  makeVolume({
    artifactId: 'materials-oqmd',
    role: 'data',
    imageName: 'materials-data-oqmd-1.8-2026-02.ext4',
    digest: '0c228fe660f2a441a67e45ce0de0da721d4e46c74395a8143680bde9ac53e395',
    bytes: 253_454_773,
  }),
  makeVolume({
    artifactId: 'materials-alexandria',
    role: 'data',
    imageName: 'materials-data-alexandria-pbe-3d-2025-07-02.ext4',
    digest: 'f9d2c098dbcf369c33e38a4df76926d5eeac3ed273361576dea3aabbd4a3fc0c',
    bytes: 4_891_763_102,
  }),
  makeVolume({
    artifactId: 'materials-powder-xrd',
    role: 'data',
    imageName: 'materials-data-mineral-xrd-zenodo-20032690.ext4',
    digest: 'b03ccdae652c3f7a8288986f706f761e99372fa0448b21021d4d8de814f3a7f7',
    bytes: 67_108_864,
  }),
  makeVolume({
    artifactId: 'materials-raman-sers',
    role: 'data',
    imageName: 'materials-data-sers-interlab-zenodo-3572359.ext4',
    digest: '992d310dd2fcfc6e1cbb49661ed4157005e5acd338ea7fa5637bf4ee6a39a094',
    bytes: 108_120_112,
  }),
  makeVolume({
    artifactId: 'materials-eis-example',
    role: 'data',
    imageName: 'materials-data-test-eis-example-impedance-171.ext4',
    digest: 'f725e4edd6e42fb2cab8360d67041619a8230517bfe979fa9b04f789726877d2',
    bytes: 67_108_864,
  }),
  makeVolume({
    artifactId: 'materials-characterization',
    role: 'data',
    imageName: 'materials-data-test-characterization-reference-20261130.ext4',
    digest: '692399b568e774f2fd0386dbb9eb3418daa8f74a70cf4f4792479d575b8428a5',
    bytes: 107_484_926,
  }),
  makeVolume({
    artifactId: 'materials-fonts',
    role: 'data',
    imageName: 'materials-data-fonts-noto-sans-cjk-sc-2.004.ext4',
    digest: '828f78a63649287077ad0f7b522000c596af94662ae2ed96fe9cba3806f997b3',
    bytes: 25_165_824,
  }),
];

const pendingInputPrompts = {
  qe: 'QE 待挂载。请准备硅原胞的 SCF 输入，列出截断能与 k 点网格扫描计划，核对 SSSP 赝势摘要。仅交输入和计划，暂不求解。',
  lammps:
    'LAMMPS 与 EAM 势文件待挂载。请准备 108 原子 FCC 铝超胞和 ±2% 体积应变输入，核对单位并列出所需势文件。暂不计算体积模量。',
  mlip: '请准备可回读的扩展 XYZ 晶体结构输入，核对元素与周期性，列出 MACE 和 CHGNet 对照条件。计算环境待挂载，暂不推断或松弛，不替换模型。',
} as const;

const materialsScienceCatalog: SciencePackCatalog = {
  software: [
    {
      id: 'qe',
      name: 'Quantum ESPRESSO',
      version: '7.5',
      envArtifactId: 'chem-qe',
      memoryHintMiB: 4096,
      license: 'GPL-2.0',
      summary:
        'chem-qe 待挂载。第一性原理平面波 DFT 求解器（pw.x），支持截断能与 k 点网格独立收敛、表面吸附与 SCF 弛豫。',
      aliases: [
        'Quantum ESPRESSO',
        'QE',
        'pw.x',
        'DFT',
        '第一性原理',
        '截断能',
      ],
      recommendedParams:
        'ecutwfc=36/48 Ry · k-mesh=4×4×4 · 2 threads @ 4096 MiB',
      requiresLocalVolume: true,
    },
    {
      id: 'lammps',
      name: 'LAMMPS',
      version: 'stable_22Jul2025',
      envArtifactId: 'chem-lammps',
      memoryHintMiB: 4096,
      license: 'GPL-2.0',
      summary:
        'chem-lammps 和 chem-eam 待挂载。经典分子动力学与力学松弛引擎，支持 EAM 合金势弹性模量、应力-应变与能量曲率交叉复算。',
      aliases: ['LAMMPS', 'EAM', 'MD', '分子动力学', '弹性应变', '体积模量'],
      recommendedParams: 'units=metal · pair_style=eam/alloy · 2-4 threads',
      requiresLocalVolume: true,
    },
    {
      id: 'pymatgen',
      name: 'pymatgen + ASE',
      version: '2026.10.24 / 3.30.0',
      envArtifactId: 'materials-crystal',
      memoryHintMiB: 2048,
      license: 'MIT / LGPL-2.1',
      summary:
        '晶体结构标准化、空间群对称性容差扫描、StructureMatcher 对齐、超胞构建与 CIF/extxyz 往返校验。',
      aliases: ['pymatgen', 'ASE', 'CIF', 'extxyz', '晶体', '超胞', '空间群'],
      recommendedParams: 'symprec=1e-2 · StructureMatcher(ltol=0.2, stol=0.3)',
      requiresLocalVolume: true,
    },
    {
      id: 'gsas2',
      name: 'GSAS-II',
      version: 'pinned-85b763',
      envArtifactId: 'materials-characterization-env',
      memoryHintMiB: 4096,
      license: 'BSD-3',
      summary:
        '粉末 XRD 衍射峰提取、Cu Kα 晶面间距物相候选检索与分阶段 Rietveld 全谱精修。',
      aliases: ['GSAS-II', 'GSAS2', 'XRD', 'Rietveld', '粉末衍射', '物相鉴定'],
      recommendedParams: 'Cu Kα 1.5406 Å · 2θ 20°–80° · 6/10 阶背景对比',
      requiresLocalVolume: true,
    },
    {
      id: 'spectra',
      name: 'SciPy / lmfit / pybaselines',
      version: '1.15.3 / 1.3.3 / 1.2.1',
      envArtifactId: 'materials-characterization-env',
      memoryHintMiB: 2048,
      license: 'BSD-3',
      summary:
        '拉曼宇宙射线去尖峰、AsLS 基线校正、XPS Shirley 背景扣除与 Voigt 谱峰拟合残差校验。',
      aliases: [
        'SciPy',
        'lmfit',
        'pybaselines',
        'Raman',
        'XPS',
        '拉曼',
        'Shirley',
        'Voigt',
      ],
      recommendedParams: 'AsLS lam=1e5 p=0.01 · Voigt 分峰 + 残差输出',
      requiresLocalVolume: true,
    },
    {
      id: 'pycalphad',
      name: 'pycalphad',
      version: '0.11',
      envArtifactId: 'materials-phase-equilibrium',
      memoryHintMiB: 2048,
      license: 'MIT',
      summary:
        'CALPHAD 热力学相图与平衡相分数计算，支持二元/多元 TDB 液相线、固相线与杠杆规则复算。',
      aliases: ['pycalphad', 'CALPHAD', 'TDB', '相图', '热力学'],
      recommendedParams: 'pdens=2000 · TDB 体系成分守恒复算',
      requiresLocalVolume: true,
    },
    {
      id: 'impedance-py',
      name: 'impedance.py',
      version: '1.7.1',
      envArtifactId: 'materials-phase1-native',
      memoryHintMiB: 2048,
      license: 'MIT',
      summary:
        '电化学阻抗谱（EIS）Lin-KK 因果/线性一致性检验、等效电路建模与留出集交叉验证。',
      aliases: ['impedance.py', 'EIS', '阻抗谱', 'Lin-KK', 'PyBaMM'],
      recommendedParams: 'Lin-KK 检验 + 留出 20% 频点交叉复验',
      requiresLocalVolume: true,
    },
  ],
  datasets: [
    {
      id: 'sssp-ref',
      name: 'SSSP 赝势与材料基础参考集',
      version: '2026-11-30',
      license: 'CC BY 4.0 / GPL',
      mode: 'local-ro',
      volumeArtifactId: 'materials-reference',
      mountSubpath: 'sssp',
      sha256:
        '22815ea7b9baa7bdb47fff94c79a3cedba4cd6cb428c462c74d246418dacc760',
      summary: '固定摘要的 SSSP 赝势与 GPAW 数据，用于 QE 收敛与离线复核。',
      aliases: ['SSSP', 'UPF', '赝势', 'Si', 'reference'],
      requiresLocalVolume: true,
    },
    {
      id: 'cod-snapshot',
      name: 'COD 晶体结构离线快照',
      version: '2026-07-06',
      license: 'CC0',
      mode: 'local-ro',
      volumeArtifactId: 'materials-cod',
      mountSubpath: 'cod_full.parquet',
      sha256:
        'db87c06a027f9ed6a4280c50e1c4f1ee586dbb2aeb54b556a9b548c46cf1684c',
      summary:
        'Crystallography Open Database 离线只读镜像，支持零外网 CIF 检索与 XRD 物相初筛。',
      aliases: ['COD', 'CIF', '晶体数据库', '物相'],
      requiresLocalVolume: true,
    },
    {
      id: 'oqmd-alexandria',
      name: 'OQMD 1.8 + Alexandria PBE 3D 离线快照',
      version: '2026-02 / 2025-07',
      license: 'CC BY 4.0',
      mode: 'local-ro',
      volumeArtifactId: 'materials-oqmd',
      mountSubpath: 'formation-energy.sqlite',
      sha256:
        '0c228fe660f2a441a67e45ce0de0da721d4e46c74395a8143680bde9ac53e395',
      summary:
        '离线形成能与 PBE 3D 结构参考库，支持带隙缺测 null 忠实保留与多库交叉核对。',
      aliases: ['OQMD', 'Alexandria', 'JARVIS', '形成能', '带隙'],
      requiresLocalVolume: true,
    },
    {
      id: 'materials-tdb',
      name: 'CALPHAD TDB 热力学数据库（Al-Zn SGTE）',
      version: '2025-SGTE',
      license: 'MIT / 学术公开',
      mode: 'local-ro',
      volumeArtifactId: 'materials-tdb',
      sha256:
        '3f5cbdfa9bd309f49ee527f10219a96aa83a8a4ff338d5281fce94908d8db4e8',
      summary:
        'Al-Zn 二元热力学 TDB 评估数据，用于有限温度相平衡与系联线验证。',
      aliases: ['TDB', 'SGTE', 'Al-Zn', '热力学', 'CALPHAD'],
      requiresLocalVolume: true,
    },
    {
      id: 'mp-proxy',
      name: 'Materials Project API（宿主代理）',
      version: 'v2025',
      license: 'CC BY 4.0',
      mode: 'host-proxy',
      summary:
        '经由宿主受控出网代理访问公开 Materials Project 元数据，客户私钥不进沙箱。',
      aliases: ['Materials Project', 'MP', 'API', '宿主代理'],
      requiresLocalVolume: false,
    },
  ],
  models: [
    {
      id: 'mace-mp0-small',
      name: 'MACE-MP-0 small',
      version: '0.3.13',
      license: 'MIT',
      memoryHintMiB: 8192,
      volumeArtifactId: 'materials-phase1-models',
      sha256:
        '0b43f17ad3ebb99a2240693da29fe4f1c724f31e4d347f101c8e59ec2c301d3b',
      summary:
        'chem-mlip-cpu 待挂载。通用无机晶体等变机器学习原子间势（已核 MIT 权重许可），支持 ARM64 CPU 能量/受力推断。',
      aliases: ['MACE', 'MACE-MP-0', 'MLIP', '机器学习势'],
      recommendedParams: 'device=cpu · default_dtype=float64 · 8192 MiB 档',
      requiresLocalVolume: true,
    },
    {
      id: 'mattersim-1m',
      name: 'MatterSim-v1 1M',
      version: '1.2.2',
      license: 'MIT',
      memoryHintMiB: 8192,
      volumeArtifactId: 'materials-mattersim',
      sha256:
        '1891b63eb53f12b2f7085d2e15c1db99f1e3abe3b0eab2fa387f50e15e2b04d3',
      summary:
        '跨元素温度/压力范围通用机器学习原子间势，适合快速初猜松弛与批量筛选。',
      aliases: ['MatterSim', 'MatterSim-v1', 'MLIP', '通用势'],
      recommendedParams: 'device=cpu · fmax=0.02 eV/Å · 8192 MiB 档',
      requiresLocalVolume: true,
    },
    {
      id: 'chgnet',
      name: 'CHGNet',
      version: '0.4.2',
      license: 'Modified BSD',
      memoryHintMiB: 8192,
      volumeArtifactId: 'materials-phase1-models',
      sha256:
        '0b43f17ad3ebb99a2240693da29fe4f1c724f31e4d347f101c8e59ec2c301d3b',
      summary:
        'chem-mlip-cpu 待挂载。所示 SHA-256 为材料模型数据卷摘要，CHGNet 检查点随计算环境核验。',
      aliases: ['CHGNet', 'MLIP', '电荷态', '电池正极', '松弛'],
      recommendedParams: 'device=cpu · fmax=0.05 eV/Å · steps<=50',
      requiresLocalVolume: true,
    },
  ],
  skills: [
    {
      id: 'mat-qe-dft-convergence',
      skillUuid: '36765408-9b97-575c-95ab-efbd6ccb307f',
      name: 'mat-qe-dft-convergence',
      matIds: ['MAT01'],
      title: 'MAT01 · Quantum ESPRESSO DFT 收敛与基础算例',
      category: '第一性原理计算',
      deliverableType: 'research-computation-bundle',
      envArtifactId: 'chem-qe',
      recommendedMemoryMiB: 4096,
      summary:
        'chem-qe 待挂载。执行平面波 DFT 截断能与 k 点网格独立收敛测试及基础 SCF/弛豫，固定赝势摘要并交付标准计算包。',
      tags: ['Quantum ESPRESSO', 'DFT', '截断能', 'k点收敛'],
      exampleTask: pendingInputPrompts.qe,
      requiresLocalVolume: true,
    },
    {
      id: 'mat-lammps-elastic-md',
      skillUuid: 'b5d19462-265c-55b7-a953-e31978be53c7',
      name: 'mat-lammps-elastic-md',
      matIds: ['MAT05'],
      title: 'MAT05 · LAMMPS 分子动力学与弹性模拟',
      category: '分子动力学与力学',
      deliverableType: 'research-computation-bundle',
      envArtifactId: 'chem-lammps',
      recommendedMemoryMiB: 4096,
      summary:
        'chem-lammps 和 chem-eam 待挂载。执行经典分子动力学与准静态弹性/体积模量模拟，核对单位制、力场摘要与应力-应变交叉验证。',
      tags: ['LAMMPS', 'EAM', '体积模量', '分子动力学'],
      exampleTask: pendingInputPrompts.lammps,
      requiresLocalVolume: true,
    },
    {
      id: 'mat-mlip-mace-chgnet',
      skillUuid: 'fe2486c1-2552-532f-a303-7a33275c37ec',
      name: 'mat-mlip-mace-chgnet',
      matIds: ['MAT08', 'MAT10'],
      title: 'MAT08/10 · 机器学习原子势推断与松弛（MACE / CHGNet）',
      category: '机器学习原子势',
      deliverableType: 'research-computation-bundle',
      envArtifactId: 'chem-mlip-cpu',
      recommendedMemoryMiB: 8192,
      summary:
        'chem-mlip-cpu 待挂载。在 ARM64 CPU 上用 MACE-MP-0 与 CHGNet 执行能量/受力/应力推断与受限步数结构松弛。',
      tags: ['MACE', 'CHGNet', 'MLIP', '结构松弛'],
      exampleTask: pendingInputPrompts.mlip,
      requiresLocalVolume: true,
    },
    {
      id: 'mat-pymatgen-analysis',
      skillUuid: 'e882b6f5-0c90-5ac3-91b9-764daf7f926e',
      name: 'mat-pymatgen-analysis',
      matIds: ['MAT11'],
      title: 'MAT11 · pymatgen 晶体结构与性质分析',
      category: '晶体建模与预处理',
      deliverableType: 'research-computation-bundle',
      envArtifactId: 'materials-crystal',
      recommendedMemoryMiB: 4096,
      summary:
        '完成晶体结构校验、对称性容差扫描、原胞/常规胞标准化、StructureMatcher 对齐与局域配位分析。',
      tags: ['pymatgen', '空间群', 'StructureMatcher', '标准化'],
      exampleTask:
        '读取同一 NaCl 结构的原胞与常规胞两种表示，扫描对称性容差并执行 StructureMatcher 对齐，输出标准化 CIF 与计算包。',
      requiresLocalVolume: true,
    },
    {
      id: 'mat-ase-structures',
      skillUuid: 'f3d95b59-3ea9-5375-aff0-3c80f683fdbe',
      name: 'mat-ase-structures',
      matIds: ['MAT12'],
      title: 'MAT12 · ASE 结构格式与超胞变换',
      category: '晶体建模与预处理',
      deliverableType: 'research-computation-bundle',
      envArtifactId: 'materials-crystal',
      recommendedMemoryMiB: 4096,
      summary:
        '构建、转换与校验晶体/超胞/表面原子结构，核对 CIF 与扩展 XYZ 往返一致性与晶格矩阵。',
      tags: ['ASE', 'CIF', 'extxyz', '超胞'],
      exampleTask:
        '把硅 CIF 转为扩展 XYZ，构建 2×2×1 超胞，反向读回并核对格矢、原子数、周期性与丢失字段，交付计算包。',
      requiresLocalVolume: true,
    },
    {
      id: 'mat-offline-refdb-verify',
      skillUuid: 'c18a84dc-ee55-5e31-8448-3e6016012036',
      name: 'mat-offline-refdb-verify',
      matIds: ['MAT14', 'MAT15', 'MAT16'],
      title: 'MAT14-16 · 离线材料参考库复核（COD / OQMD / Alexandria）',
      category: '参考数据与文献取证',
      deliverableType: 'research-computation-bundle',
      envArtifactId: 'materials-cod-query',
      recommendedMemoryMiB: 4096,
      summary:
        '从离线只读参考盘复核 COD、OQMD、JARVIS-DFT 与 Alexandria 记录，校验 CIF 摘要与带隙缺失策略。',
      tags: ['COD', 'OQMD', 'JARVIS', 'Alexandria'],
      exampleTask:
        '离线核验 COD NaCl CIF 摘要、OQMD SiC 形成能、JARVIS-DFT Si 多泛函带隙与 Alexandria PBE 3D 分片条目，保留缺测值为 null 并交付计算包。',
      requiresLocalVolume: true,
    },
    {
      id: 'mat-xrd-phase-rietveld',
      skillUuid: 'ff163965-9ca2-5a64-8dfa-0f3d1b67adb3',
      name: 'mat-xrd-phase-rietveld',
      matIds: ['MAT17', 'MAT18'],
      title: 'MAT17/18 · 粉末 XRD 物相鉴定与 Rietveld 精修',
      category: '材料表征与谱图分析',
      deliverableType: 'research-characterization-bundle',
      envArtifactId: 'materials-characterization-env',
      recommendedMemoryMiB: 4096,
      summary:
        '执行粉末 XRD 衍射峰提取、Cu Kα 晶面间距换算与 COD 物相初筛，以及 GSAS-II 分阶段 Rietveld 精修。',
      tags: ['XRD', 'GSAS-II', 'Rietveld', '物相鉴定'],
      exampleTask:
        '对 Si+NaCl 混合 Cu Kα 粉末 XRD 谱提取 20°–80° 衍射峰并匹配候选物相，对比 6 阶与 10 阶背景的分阶段 Rietveld 精修并输出残差叠图与表征包。',
      requiresLocalVolume: true,
    },
    {
      id: 'mat-raman-spectroscopy',
      skillUuid: '11b09abd-a1cc-5076-939e-c695335508b8',
      name: 'mat-raman-spectroscopy',
      matIds: ['MAT20'],
      title: 'MAT20 · 拉曼光谱基线校正与峰位拟合',
      category: '材料表征与谱图分析',
      deliverableType: 'research-characterization-bundle',
      envArtifactId: 'materials-characterization-env',
      recommendedMemoryMiB: 4096,
      summary:
        '用 SciPy、pybaselines 与 lmfit 执行拉曼光谱去尖峰、AsLS 基线校正与 Voigt 峰位/峰宽拟合。',
      tags: ['Raman', 'AsLS', 'Voigt', '光谱拟合'],
      exampleTask:
        '对 490–550 cm⁻¹ 硅拉曼谱去除宇宙射线尖峰、执行 AsLS 基线校正与 Voigt 主峰拟合，比对应变峰位位移与基线敏感度并交付表征包。',
      requiresLocalVolume: true,
    },
    {
      id: 'mat-pycalphad-phase-diagram',
      skillUuid: '3da37959-dc87-520f-9661-e3539bd483a7',
      name: 'mat-pycalphad-phase-diagram',
      matIds: ['MAT25'],
      title: 'MAT25 · pycalphad 相平衡与相图计算',
      category: '热力学与相图',
      deliverableType: 'research-computation-bundle',
      envArtifactId: 'materials-phase-equilibrium',
      recommendedMemoryMiB: 4096,
      summary:
        '基于热力学 TDB 数据库计算有限温度 CALPHAD 相平衡、相分数、系联线与杠杆规则验证。',
      tags: ['pycalphad', 'CALPHAD', 'TDB', '相平衡'],
      exampleTask:
        '用 pycalphad 复算 Al–Zn 双 TDB 在 500 K 的 FCC/HCP 系联线与杠杆规则，并核对 700 K 理想混合解析 Gibbs 能与 pdens 加倍稳定性。',
      requiresLocalVolume: true,
    },
    {
      id: 'mat-eis-impedance-fit',
      skillUuid: '074477e9-e370-57d1-a51f-d99240f2dc27',
      name: 'mat-eis-impedance-fit',
      matIds: ['MAT26'],
      title: 'MAT26 · 电化学阻抗谱等效电路拟合（EIS）',
      category: '材料表征与谱图分析',
      deliverableType: 'research-characterization-bundle',
      envArtifactId: 'materials-phase1-native',
      recommendedMemoryMiB: 4096,
      summary:
        '用 impedance.py 执行 EIS 预处理、Lin-KK 因果/线性检验、等效电路非线性复数拟合与留出验证。',
      tags: ['EIS', 'impedance.py', 'Lin-KK', '等效电路'],
      exampleTask:
        '对 0.1 Hz–100 kHz 的 64 点阻抗谱运行 Lin-KK 检验并用 R0-p(R1,C1) 模量加权复数拟合，校验 20% 留出残差并交付 Nyquist/Bode 表征包。',
      requiresLocalVolume: true,
    },
  ],
  qualityRules: [
    {
      id: 'citation-l1-doi',
      name: 'L1 自动引用与撤稿核验',
      level: '硬阻断（伪造/撤稿）· 警告（429/超时）',
      scope: '全部含引文的交付报告与综述',
      summary:
        '后端宿主代理通过 CrossRef、OpenAlex 与 Retraction Watch 核验 DOI 真伪与撤稿状态，伪造或撤稿物理禁止发布正式版本。',
    },
    {
      id: 'numeric-recompute',
      name: '图表关键指标复算核对',
      level: '硬阻断（超容差）',
      scope: '图表包（research-figure-bundle）',
      summary:
        '核对图表标注数值与源 CSV 复算结果一致性，并固定渲染脚本版本与数据源 SHA-256。',
    },
    {
      id: 'scientific-fidelity',
      name: '收敛终态与拟合残差忠实度校验',
      level: '硬阻断（瞒报/删段）',
      scope: '计算包 / 表征数据包',
      summary:
        '要求忠实保留未收敛标记、停止原因、赝势/力场 SHA-256 与全区间残差曲线，禁止截断不利数据段。',
    },
  ],
  examples: [
    {
      id: 'example-mat01-qe',
      skillId: 'mat-qe-dft-convergence',
      matId: 'MAT01',
      title: 'MAT01 · QE 硅原胞截断能与 k 点收敛',
      deliverableType: 'research-computation-bundle',
      envArtifactId: 'chem-qe',
      summary:
        'chem-qe 待挂载。固定 SSSP Si 赝势独立扫描截断能与 k 网格，输出收敛曲线计算包。',
      recommendedParams:
        'ecutwfc=24/36/48 Ry · k-mesh=2×2×2..6×6×6 · 阈值 5 meV/atom',
      draftPrompt: pendingInputPrompts.qe,
      aliases: ['MAT01', 'QE', 'Quantum ESPRESSO', 'DFT', '截断能', 'k点收敛'],
      requiresLocalVolume: true,
    },
    {
      id: 'example-mat05-lammps',
      skillId: 'mat-lammps-elastic-md',
      matId: 'MAT05',
      title: 'MAT05 · LAMMPS FCC 铝弹性应变趋势',
      deliverableType: 'research-computation-bundle',
      envArtifactId: 'chem-lammps',
      summary:
        'chem-lammps 和 chem-eam 待挂载。对 Al 超胞施加体积应变，从压力斜率与能量曲率交叉复算体积模量。',
      recommendedParams: '108 atoms FCC Al · ±2% 体积应变 · EAM/alloy',
      draftPrompt: pendingInputPrompts.lammps,
      aliases: ['MAT05', 'LAMMPS', 'EAM', '弹性应变', '体积模量', 'MD'],
      requiresLocalVolume: true,
    },
    {
      id: 'example-mat11-pymatgen',
      skillId: 'mat-pymatgen-analysis',
      matId: 'MAT11',
      title: 'MAT11 · pymatgen NaCl 原胞与常规胞对齐',
      deliverableType: 'research-computation-bundle',
      envArtifactId: 'materials-crystal',
      summary: '扫描对称性容差并执行 StructureMatcher 对齐，输出标准化 CIF。',
      recommendedParams: 'symprec=1e-3..1e-1 · StructureMatcher',
      draftPrompt:
        '请使用材料科研环境中的 pymatgen 读取同一 NaCl 结构的原胞与常规胞两种表示，扫描对称性容差并执行 StructureMatcher 对齐，输出标准化 CIF 与可追溯计算包。',
      aliases: ['MAT11', 'pymatgen', 'ASE', 'NaCl', '晶体对齐', 'CIF'],
      requiresLocalVolume: true,
    },
    {
      id: 'example-mat18-xrd',
      skillId: 'mat-xrd-phase-rietveld',
      matId: 'MAT18',
      title: 'MAT18 · 粉末 XRD 物相初筛与 Rietveld 精修',
      deliverableType: 'research-characterization-bundle',
      envArtifactId: 'materials-characterization-env',
      summary:
        'Cu Kα 20°–80° 峰位提取、COD 物相匹配与双背景阶数 Rietveld 对比。',
      recommendedParams: 'Cu Kα 1.5406 Å · 2θ 20°–80° · 6 阶 vs 10 阶背景',
      draftPrompt:
        '请使用材料科研环境中的 GSAS-II 与离线 COD 快照，对 Si+NaCl 混合 Cu Kα 粉末 XRD 谱提取 20°–80° 衍射峰并匹配候选物相，对比 6 阶与 10 阶背景的分阶段 Rietveld 精修，输出含残差子图的表征数据包。',
      aliases: ['MAT18', 'XRD', 'GSAS-II', 'Rietveld', '表征'],
      requiresLocalVolume: true,
    },
    {
      id: 'example-mat20-raman',
      skillId: 'mat-raman-spectroscopy',
      matId: 'MAT20',
      title: 'MAT20 · 硅拉曼光谱 AsLS 基线与 Voigt 拟合',
      deliverableType: 'research-characterization-bundle',
      envArtifactId: 'materials-characterization-env',
      summary: '去宇宙射线尖峰、AsLS 基线校正与 Voigt 主峰拟合残差分析。',
      recommendedParams: '490–550 cm⁻¹ · AsLS + Voigt',
      draftPrompt:
        '请使用材料科研环境中的 SciPy、pybaselines 与 lmfit 对 490–550 cm⁻¹ 硅拉曼谱去除宇宙射线尖峰、执行 AsLS 基线校正与 Voigt 主峰拟合，比对应变峰位位移与基线敏感度并交付表征数据包。',
      aliases: ['MAT20', 'Raman', '拉曼', 'AsLS', 'Voigt', '光谱'],
      requiresLocalVolume: true,
    },
    {
      id: 'example-mat08-mlip',
      skillId: 'mat-mlip-mace-chgnet',
      matId: 'MAT08',
      title: 'MAT08 · MACE-MP-0 与 CHGNet 晶体松弛对比',
      deliverableType: 'research-computation-bundle',
      envArtifactId: 'chem-mlip-cpu',
      summary:
        'chem-mlip-cpu 待挂载。用封签 MIT MACE-MP-0 small 与 CHGNet 执行单点推断与受限步数松弛。',
      recommendedParams: 'ARM64 CPU · 8192 MiB 档 · MACE-MP-0 small + CHGNet',
      draftPrompt: pendingInputPrompts.mlip,
      aliases: ['MAT08', 'MACE', 'CHGNet', 'MLIP', '机器学习势', '松弛'],
      requiresLocalVolume: true,
    },
  ],
};

/** Canonical descriptor payload hashed to lock the exact immutable release digest. */
export const materialsSciencePackCanonicalDescriptor = {
  packId: MATERIALS_SCIENCE_PACK_ID,
  contractVersion: 1 as const,
  contentVersion: MATERIALS_SCIENCE_PACK_VERSION,
  displayName: '材料科研行业解决方案',
  shortName: '材料科研',
  description:
    '面向材料计算与表征科研场景的整包行业能力：包含封签只读计算环境盘、Noto Sans CJK SC 中文字体、离线晶体/赝势/热力学参考库、机器学习原子势模型、10 项材料科研专用技能与 L1 自动引用质检规范。',
  defaultMemoryTierMiB: 4096 as const,
  supportedMemoryTiersMiB: [2048, 4096, 8192] as const,
  volumes: materialsScienceVolumes,
  catalog: materialsScienceCatalog,
} as const;

/** SHA-256 of JSON.stringify(materialsSciencePackCanonicalDescriptor), verified by unit test. */
export const MATERIALS_SCIENCE_PACK_RELEASE_DIGEST =
  'sha256:a196fa85bd0c8b2aa8932e911b6cceed1418f06218da67b527cff5f4c6e10b37' as const;

export const materialsSciencePackRelease = {
  ...materialsSciencePackCanonicalDescriptor,
  releaseDigest: MATERIALS_SCIENCE_PACK_RELEASE_DIGEST,
} as const;

export const materialsSciencePackModuleRelease =
  EmployeeModuleReleaseSchema.parse({
    moduleId: materialsSciencePackRelease.packId,
    contractVersion: materialsSciencePackRelease.contractVersion,
    contentVersion: materialsSciencePackRelease.contentVersion,
    digest: materialsSciencePackRelease.releaseDigest,
  });

export const INDUSTRY_PACK_RELEASES = Object.freeze({
  [MATERIALS_SCIENCE_PACK_ID]: materialsSciencePackRelease,
} as const);

export function getIndustryPackRelease(packId: IndustryPackId) {
  return INDUSTRY_PACK_RELEASES[packId];
}

export const ScienceMentionItemKindSchema = z.enum([
  'software',
  'dataset',
  'model',
  'skill',
  'example',
]);
export type ScienceMentionItemKind = z.infer<
  typeof ScienceMentionItemKindSchema
>;

/** Stable locator only. Never embeds host filesystem paths or secrets. */
export const ScienceMentionSchema = z
  .object({
    packId: IndustryPackIdSchema,
    packVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    releaseDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    itemKind: ScienceMentionItemKindSchema,
    itemId: z.string().min(1).max(120),
    label: z.string().min(1).max(160),
  })
  .strict();
export type ScienceMention = z.infer<typeof ScienceMentionSchema>;

export const scienceMentionPrefix = '[allrice-science:v1:';

export function encodeScienceMention(input: ScienceMention): string {
  return (
    scienceMentionPrefix +
    encodeURIComponent(JSON.stringify(ScienceMentionSchema.parse(input))) +
    ']'
  );
}

export function decodeScienceMention(line: string): ScienceMention | undefined {
  if (!line.startsWith(scienceMentionPrefix)) return undefined;
  if (!line.endsWith(']') || line.length > 2_048)
    throw Error('Invalid science pack reference');
  return ScienceMentionSchema.parse(
    JSON.parse(decodeURIComponent(line.slice(scienceMentionPrefix.length, -1))),
  );
}

/** Read/output projection for platform admin console. Never mutate published output schemas. */
export const AdminOrganizationIndustryPackSchema = z
  .object({
    organizationId: UuidSchema,
    packId: IndustryPackIdSchema,
    displayName: z.string().min(1),
    shortName: z.string().min(1),
    description: z.string().min(1),
    contentVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    releaseDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    enabled: z.boolean(),
    memoryTierMiB: IndustryPackMemoryTierSchema,
    supportedMemoryTiersMiB: z.array(IndustryPackMemoryTierSchema).min(1),
    revision: z.number().int().nonnegative(),
    updatedBy: UuidSchema.nullable(),
    reason: z.string().nullable(),
    updatedAt: TimestampSchema.nullable(),
    volumeHealth: IndustryPackVolumeHealthSchema,
    volumeCount: z.number().int().nonnegative(),
    employeeSummary: z
      .object({
        totalEmployees: z.number().int().nonnegative(),
        enabledEmployees: z.number().int().nonnegative(),
        optedOutEmployees: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type AdminOrganizationIndustryPack = z.infer<
  typeof AdminOrganizationIndustryPackSchema
>;

export const AdminOrganizationIndustryPacksResponseSchema = z
  .object({
    organizationId: UuidSchema,
    packs: z.array(AdminOrganizationIndustryPackSchema),
  })
  .strict();
export type AdminOrganizationIndustryPacksResponse = z.infer<
  typeof AdminOrganizationIndustryPacksResponseSchema
>;

/** Separate write input schema (playbook §5.2: never mutate output schema for write checks). */
export const AdminUpdateIndustryPackInputSchema = z
  .object({
    packId: IndustryPackIdSchema,
    enabled: z.boolean(),
    memoryTierMiB: IndustryPackMemoryTierSchema.optional(),
    expectedRevision: z.number().int().nonnegative(),
    reason: z.string().trim().min(5).max(500),
  })
  .strict();
export type AdminUpdateIndustryPackInput = z.infer<
  typeof AdminUpdateIndustryPackInputSchema
>;

export const MeIndustryPackEmployeeStateSchema = z
  .object({
    instanceId: UuidSchema,
    enabled: z.boolean(),
    optedOut: z.boolean(),
    bindingRevision: z.number().int().positive().nullable(),
    revokedAt: TimestampSchema.nullable(),
  })
  .strict();
export type MeIndustryPackEmployeeState = z.infer<
  typeof MeIndustryPackEmployeeStateSchema
>;

export const MeIndustryPackViewSchema = z
  .object({
    packId: IndustryPackIdSchema,
    displayName: z.string().min(1),
    shortName: z.string().min(1),
    description: z.string().min(1),
    contentVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    contractVersion: z.literal(1),
    releaseDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    memoryTierMiB: IndustryPackMemoryTierSchema,
    revision: z.number().int().positive(),
    volumeHealth: IndustryPackVolumeHealthSchema,
    volumes: z.array(SciencePackVolumeBindingSchema),
    catalog: SciencePackCatalogSchema,
    employees: z.array(MeIndustryPackEmployeeStateSchema),
    canManage: z.boolean(),
  })
  .strict();
export type MeIndustryPackView = z.infer<typeof MeIndustryPackViewSchema>;

export const MeIndustryPacksResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    packs: z.array(MeIndustryPackViewSchema),
  })
  .strict();
export type MeIndustryPacksResponse = z.infer<
  typeof MeIndustryPacksResponseSchema
>;

export const UpdateIndustryPackEmployeesInputSchema = z
  .object({
    workspaceId: UuidSchema.transform((v) => v.toLowerCase()),
    employeeIds: z
      .array(UuidSchema.transform((v) => v.toLowerCase()))
      .min(1)
      .max(200),
    enabled: z.boolean(),
    expectedRevision: z.number().int().positive().optional(),
  })
  .strict();
export type UpdateIndustryPackEmployeesInput = z.infer<
  typeof UpdateIndustryPackEmployeesInputSchema
>;

export const UpdateIndustryPackEmployeesResponseSchema = z
  .object({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    packId: IndustryPackIdSchema,
    revision: z.number().int().positive(),
    employees: z.array(MeIndustryPackEmployeeStateSchema),
  })
  .strict();
export type UpdateIndustryPackEmployeesResponse = z.infer<
  typeof UpdateIndustryPackEmployeesResponseSchema
>;

export const ScienceCitationRecheckEntrySchema = z.strictObject({
  entryIndex: z.int().nonnegative(),
  doi: z.string().min(1).max(256),
});
export type ScienceCitationRecheckEntry = z.infer<
  typeof ScienceCitationRecheckEntrySchema
>;

export const ScienceCitationRecheckInputSchema = z.strictObject({
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
  seriesId: UuidSchema,
  versionId: UuidSchema,
  receiptId: UuidSchema,
  entries: z
    .array(ScienceCitationRecheckEntrySchema)
    .min(1)
    .max(200)
    .refine(
      (entries) =>
        new Set(entries.map(({ entryIndex }) => entryIndex)).size ===
        entries.length,
    ),
});

export const ScienceCitationRecheckResultSchema = z.strictObject({
  organizationId: UuidSchema,
  workspaceId: UuidSchema,
  viewerId: UuidSchema,
  employeeInstanceId: UuidSchema,
  seriesId: UuidSchema,
  versionId: UuidSchema,
  receiptId: UuidSchema,
  items: z
    .array(
      ScienceCitationRecheckEntrySchema.extend({
        verdict: z.enum([
          'verified',
          'warn_unverified',
          'blocked_retracted',
          'blocked_fabricated',
        ]),
        detail: z.string().max(400).optional(),
      }),
    )
    .max(200),
});
