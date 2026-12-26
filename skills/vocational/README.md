# 新增职业技能和目录能力

官方通用技能登记在 [catalog.json](catalog.json) 或 [managed-catalog.json](managed-catalog.json)。新增应用插件、MCP 服务或行业包时，先在其各自的发布目录登记。应用插件的工作台目录和单测共用 [插件注册表](../../packages/dsh-web-composition/src/employee-vocational-plugin-catalog.ts)。卡片与详情由 [AllRice Icon Engine](../../docs/development/allrice-vocational-skill-icons.md) 选图。

1. 提供稳定 ID、标题、分类、简介和目录契约支持的标签。先运行引擎单测，确认新条目命中显式映射、登记品牌或具体语义词条，亮暗色对比达标。分类池和哈希兜底用于未登记的条目。
2. 通过职业技能页预览对应卡片及详情。使用已安装 DSH 的浏览器夹具时，将新条目放进实际目录响应，检查 1440px 和 390px、亮暗主题、标题长度及打开详情后的同图形与同色系。
3. 需要固定某个现有造型时，编辑引擎的 [icon-map.ts](../../packages/dsh-web-composition/src/vocational-skill-icons/icon-map.ts)。通用技能按官方 UUID 和稳定 `name`，应用插件按 `moduleId`，MCP 按 `appKey`，行业包按 `packId`。包内条目使用带资源类型前缀的 ID，例如 `software:qe`。映射值是一对图形键和色板键。
4. 现有图形无法表达新领域，或新增旗舰行业能力包时，按设计规范补造型。新增本地矢量、匹配词和需要的分类池，继续用原有 12 组色板。保留已发布的哈希候选顺序和长度。卡片和详情直接传稳定身份给引擎。

在仓库根目录验证：

```bash
pnpm --filter @allrice/contracts build
pnpm exec vitest run --maxWorkers=1 packages/dsh-web-composition/tests/vocational-skill-icon-engine.test.ts
m5-test HEAD --on m5 --browser -e ALLRICE_RUN_VOCATIONAL_EVIDENCE=vocational-icons -- \
  --maxWorkers=1 packages/dsh-web-composition/tests/vocational-skill-icons.browser.test.ts
```

M5 使用已提交版本。截图目录由 Chromium 用例输出，包含受测 SHA、浏览器版本和 DPR。
