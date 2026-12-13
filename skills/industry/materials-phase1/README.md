# AllRice 4.2.5 材料科研一期行业技能包（`materials-science-phase1`）

本目录交付 AllRice 4.2.5 材料科研行业包一期的 **10 条核心精品技能**、固定上游原件与许可证、标准化计算/表征交付契约及可复现 Linux ARM64 基准脚本。

包 1.1.0 的所有绘图任务共用只读 `/opt/refdata/materials-fonts/NotoSansCJKsc-Regular.otf`。通用计算和绘图用 crystal，EIS 用 electrochemical-impedance。diffraction 与 spectra 分别负责精修和光谱处理，传表回 crystal 绘图。表内仅另列学科数据盘。

### 隔离 ARM64 挂盘验收

在本版干净仓库按项目工具链构建 contracts、database、person-vm 及其依赖。使用独立的绝对路径 `QA_HOME` 和其下的 `msb-config.json`、已拉取的 Linux ARM64 镜像（含 `@sha256:…`）、已审核挂载探针摘要和只读制品根。根目录按 `<artifactId>/<digest>/volume.ext4` 存放 17 个批准的封签卷，另有 `.mount-probe/<digest>/volume.ext4`。只用隔离副本，禁止传共享 Dev、正式账号目录或工作盘。`$OUTPUT` 必须为全新目录。

```bash
SKIP_UNMOUNTED_SOLVERS=1 node --experimental-strip-types scripts/person-vm-image/run-materials-benchmark.mjs \
  "$MSB_ABSOLUTE" "$QA_HOME" "$QA_ARTIFACT_ROOT" "$PROBE_SHA256" "$IMAGE_REF" "$OUTPUT"
```

`QA_HOME` 取实际目录路径。配置的 `home` 必须指向它，`cache`、`sandboxes`、`volumes`、`snapshots`、`logs`、`secrets` 分别指向其中同名的独立子目录。命令固定这套 QA 环境，不沿用父进程的 HOME、MSB_HOME 或 MSB_CONFIG_PATH。

仅在明确允许跳过本版待挂载求解器时设置上面的跳过变量。Host 先按封签卷和技能的环境、数据依赖决定本次清单。缺少已声明的 pending 依赖时，允许跳过才记入跳过清单，否则中止。未选中的脚本不传入 Guest。Host 复用正式卷解析器验裸盘和探针，创建独立断网测试 VM。运行前后核对相同启动身份、实际 msb 配置及 Guest 块设备、挂点与标志，取回并比对结果包摘要，确认本轮实例已释放后才签发总回执并输出 `PASS`。保留 `launch.json`、`plan.json`、`attempt.json`、`cleanup.json`、两组 inspect、mounts 与 identity、`guest.log`、`results.tar.gz` 和 `receipt.json`，分列 7 项通过与 3 项 `SKIP`。目录含 Host 路径，仅限 QA 私存。只清理本次新建的 VM，保留首败。若清理报错，核对该 QA 配置下本次实例名称、镜像与创建时间，确认状态后才能处理残留。不得依据名称前缀批量删除。此步骤不证明生产账号切换或留存盘重建。

Host 为离线验盘及后续创建与计算分别预留 180 秒。收到 SIGINT、SIGTERM 或计算超时会终止并等待在途命令退出，随后独立核对本轮实例。数值阶段出错或取消时，回收前分别重查实例身份、读取已有日志和部分结果，每项含身份核对独立限时 12 秒。查看 `failed.log`、`failed.tar.gz` 和已收到的 `failed.stdout.log`。提取失败单列在 `diagnosticErrors`，已收到的不完整数据标为 `.partial`，仅作排障。回收最多三次查状态、一次停止和一次删除，每条命令独立限时 12 秒。中断、超时或回收出错均拒绝签发成功回执。查看 `cleanup.json` 的首败、清理错误、末态与最后确认状态。若断电、进程被强杀或末态不明，保留原 QA 目录，通过 `attempt.json`、原配置和创建证据核对实例身份后再由当班人员处理。整个过程中请独占 QA 登记目录，不移动目录或替换配置。

Guest 的 `scripts/run-materials-phase1-arm64-benchmarks.sh` 仅对 Host 指定的项目输出 `CHECKED`，独立运行不能取得挂盘通过凭据。仅用本版正式路径，缺必需输入、错误字体、无效显式求解器或任一检查失败即拒绝。ASE 和 pymatgen 使用解析晶体夹具。XRD 仅覆盖 GSAS-II 核心导入、矿物实谱寻峰和 SciPy 合成谱拟合，未执行 MAT18 求解。真实精修须另备同一实测谱的仪器参数和相结构并回读 GSAS-II 工程、收敛与残差证据。EIS 保留同谱双权重对照。回执用 `validityMethod` 区分 Lin-KK 与 RC 测量模型替代检验，对应 `linKKWithin2Pct` 或 `rcFallbackWithin2Pct`，两者均要求最大相对残差严格小于 2%。每份通过的 `checks/receipt.json` 记录 `chartFont`，回读 `manifest.json` 核对转换后的 SVG 字形与文件摘要。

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

## 集成与验证

- `packages/skill-import/src/materials-phase1-skills.test.ts` 经真实 DSH 导入器校验十项技能。Worker 以清单原始字节摘要校验正文和资源。`m5TestEnvPrefix` 仅作基准测试记录。
- 按 [独立发布附录](../../../docs/runbooks/4.1-cutover.md) 对齐公开合同、私有 Host 策略与组织版本。只挂 sealed 卷，pending 项不可作为已安装环境。
