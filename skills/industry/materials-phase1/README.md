# AllRice 4.2.5 材料科研一期行业技能包（`materials-science-phase1`）

本目录交付 AllRice 4.2.5 材料科研行业包一期的 **10 条核心精品技能**、固定上游原件与许可证、标准化计算/表征交付契约及可复现 Linux ARM64 基准脚本。

## 技能矩阵（10 条覆盖高频材料科研闭环）

| # | MAT 编号 | 技能名 | 环境挂载点 (`/opt/science/...`) | 数据挂载点 (`/opt/refdata/...`) | 推荐内存档 | 交付对象 | 上游许可 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `MAT12` | `mat-ase-structures` | `/opt/science/materials-crystal/crystal` | `/opt/refdata/materials-reference`, `/opt/refdata/materials-cod` | 4 GiB | `research-computation-bundle` | MIT (`jkitchin/skillz`) |
| 2 | `MAT11` | `mat-pymatgen-analysis` | `/opt/science/materials-crystal/crystal` | `/opt/refdata/materials-reference`, `/opt/refdata/materials-cod` | 4 GiB | `research-computation-bundle` | MIT (`K-Dense-AI`) |
| 3 | `MAT01` | `mat-qe-dft-convergence` | `/opt/science/chem-qe` (待传盘) | `/opt/refdata/materials-reference/sssp` | 4 GiB / 8 GiB | `research-computation-bundle` | MIT (`SFETNI`) |
| 4 | `MAT05` | `mat-lammps-elastic-md` | `/opt/science/chem-lammps` (待传盘) | `/opt/refdata/chem-eam` (待传盘) | 4 GiB / 8 GiB | `research-computation-bundle` | MIT (`SFETNI`; 排除 JCLiu CC-BY-NC-4.0) |
| 5 | `MAT08/10` | `mat-mlip-mace-chgnet` | `/opt/science/chem-mlip-cpu` (待传盘) / `/opt/science/materials-mattersim/mattersim-cpu` | `/opt/refdata/materials-phase1-models` | 8 GiB (4 GiB 小单点) | `research-computation-bundle` | MIT (`learningmatter-mit`) + Apache-2.0 (`mindspore-ai`, 已适配 CPU) |
| 6 | `MAT17/18` | `mat-xrd-phase-rietveld` | `/opt/science/materials-characterization-env/diffraction` | `/opt/refdata/materials-powder-xrd` | 4 GiB | `research-characterization-bundle` | MIT (`R3ze959` 严格锁定 v2.1.0) |
| 7 | `MAT25` | `mat-pycalphad-phase-diagram` | `/opt/science/materials-phase-equilibrium/phase-equilibrium-portable` | `/opt/refdata/materials-tdb` | 4 GiB | `research-computation-bundle` | MIT (`K-Dense-AI`) |
| 8 | `MAT14–16` | `mat-offline-refdb-verify` | `/opt/science/materials-cod-query/cod-query` | `/opt/refdata/materials-{cod,oqmd,characterization,alexandria}` | 4 GiB | `research-computation-bundle` | MIT (`K-Dense-AI` + `axscience`) |
| 9 | `MAT20` | `mat-raman-spectroscopy` | `/opt/science/materials-characterization-env/spectra` | `/opt/refdata/materials-raman-sers` | 4 GiB (2 GiB 可跑) | `research-characterization-bundle` | MIT (`axscience`) |
| 10 | `MAT26` | `mat-eis-impedance-fit` | `/opt/science/materials-phase1-native/electrochemical-impedance` | `/opt/refdata/materials-eis-example` | 4 GiB (2 GiB 可跑) | `research-characterization-bundle` | MIT (`charlesxjyang`) |

## 合规与来源追溯

- 所有技能严格遵循 MET-301 §§5–6：禁止抄袭 ClawsGO 改写版，仅从公开可核验的 MIT / Apache-2.0 上游固定提交适配；
- `MAT05` 明确排除南开 `JCLiuGroup/AI-Computational-Chemist`（经核原仓 `LICENSE` 为 `CC BY-NC 4.0` 非商用许可），零抄录其文本，改用 MIT 许可的 `SFETNI/Deep-Matter-Chem-Skills`；
- `MAT17/18` 严格锁定 `R3ze959` MIT v2.1.0（`6638e54e5161173ddb3a4bedc8854827b7c8ab67`），隔离 v2.2.0+ PolyForm Noncommercial；
- 完整出处、40 位 commit SHA、原件 SHA-256 与许可映射见 [SOURCES-LICENSES.tsv](SOURCES-LICENSES.tsv) 与 [pack-manifest.json](pack-manifest.json)。

## 集成与零碰撞边界

- 本目录为独立行业技能包产物，不修改 `skills/catalog.json`、`skills/vocational/`、`packages/person-vm/**` 或 `apps/worker/src/person-vm/**`；
- 自动化校验测试位于 `packages/skill-import/src/materials-phase1-skills.test.ts`，直接通过 `@allrice/skill-import` 的真实 DSH rc.2 `FileSystemSkillProvider` 解析器验证全部 10 条技能。
- 待 4.2 行业 VM 底座（`role: 'env' | 'data'` 卷挂载与 `IndustryPackRelease` 后台注册）合流后，可直接按 `pack-manifest.json` 挂载整包注册。
