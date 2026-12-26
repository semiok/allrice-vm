import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { defineConfig } from 'vitest/config';
import { dshClientSourceAliases } from './apps/web/dsh-client-source-entries.mjs';
import { testTags } from './scripts/ci-integration-tests.mjs';
import { principalFixtureTransform } from './packages/d-entry-principal/test/fixture-transform.js';

const webRequire = createRequire(
  new URL('./apps/web/package.json', import.meta.url),
);
const nativeUiSources = Object.entries(dshClientSourceAliases).map(
  ([find, entry]) => ({
    find: new RegExp(`^${find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
    replacement: webRequire.resolve(entry),
  }),
);

export default defineConfig({
  plugins: [principalFixtureTransform],
  test: {
    setupFiles: ['./scripts/test-proxy.setup.mjs'],
    tags: testTags(),
    // Transform official UI ESM dependencies so Node suites stub their CSS modules.
    server: {
      deps: { inline: [/@deepseek-ai\/dsh-client-ui-(dockkit|primitives)/] },
    },
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/.local/**',
      'scripts/ci-integration-tests.node.test.mjs',
    ],
  },
  resolve: {
    alias: [
      ...nativeUiSources,
      ...Object.entries({
        '@allrice/model-gateway/platform-model-catalog': fileURLToPath(
          new URL(
            './packages/model-gateway/src/platform-model-catalog.ts',
            import.meta.url,
          ),
        ),
        '@allrice/database/platform-model-api': fileURLToPath(
          new URL(
            './packages/database/src/providers/platform-model-api.ts',
            import.meta.url,
          ),
        ),
        '@allrice/model-gateway': fileURLToPath(
          new URL('./packages/model-gateway/src/index.ts', import.meta.url),
        ),
        '@allrice/person-vm/admission': fileURLToPath(
          new URL('./packages/person-vm/src/admission.ts', import.meta.url),
        ),
        '@allrice/person-vm': fileURLToPath(
          new URL('./packages/person-vm/src/index.ts', import.meta.url),
        ),
        '@allrice/egress-gateway': fileURLToPath(
          new URL('./packages/egress-gateway/src/index.ts', import.meta.url),
        ),
        '@allrice/vm-memory/guest-plan': fileURLToPath(
          new URL('./packages/vm-memory/src/guest-config.ts', import.meta.url),
        ),
        '@allrice/skill-import/personal-skill-import': fileURLToPath(
          new URL(
            './packages/skill-import/src/personal-skill-import.ts',
            import.meta.url,
          ),
        ),
        '@allrice/skill-import/personal-skill-package': fileURLToPath(
          new URL(
            './packages/skill-import/src/personal-skill-package.ts',
            import.meta.url,
          ),
        ),
        '@allrice/skill-import/personal-skill-github': fileURLToPath(
          new URL(
            './packages/skill-import/src/personal-skill-github.ts',
            import.meta.url,
          ),
        ),
        '@allrice/skill-import': fileURLToPath(
          new URL('./packages/skill-import/src/index.ts', import.meta.url),
        ),
        '@allrice/file-archives': fileURLToPath(
          new URL('./packages/file-archives/src/index.ts', import.meta.url),
        ),
        '@allrice/project-runtime': fileURLToPath(
          new URL('./packages/project-runtime/src/index.ts', import.meta.url),
        ),
        '@allrice/office-runtime/pdf-reader': fileURLToPath(
          new URL(
            './packages/office-runtime/src/pdf-reader.ts',
            import.meta.url,
          ),
        ),
        '@allrice/office-runtime/preview': fileURLToPath(
          new URL('./packages/office-runtime/src/preview.ts', import.meta.url),
        ),
        '@allrice/office-runtime': fileURLToPath(
          new URL('./packages/office-runtime/src/index.ts', import.meta.url),
        ),
        '@allrice/browser-control': fileURLToPath(
          new URL('./packages/browser-control/src/index.ts', import.meta.url),
        ),
        '@allrice/contracts/platform-model-api': fileURLToPath(
          new URL(
            './packages/contracts/src/platform-model-api.ts',
            import.meta.url,
          ),
        ),
        '@allrice/contracts/native-runtime': fileURLToPath(
          new URL(
            './packages/contracts/src/native-runtime.ts',
            import.meta.url,
          ),
        ),
        '@allrice/contracts/d-entry-delegation-tool': fileURLToPath(
          new URL(
            './packages/contracts/src/d-entry-delegation-tool.ts',
            import.meta.url,
          ),
        ),
        '@allrice/contracts/team-task-plugin': fileURLToPath(
          new URL(
            './packages/contracts/src/team-task-plugin.ts',
            import.meta.url,
          ),
        ),
        '@allrice/contracts/employee-application-plugin': fileURLToPath(
          new URL(
            './packages/contracts/src/employee-application-plugin.ts',
            import.meta.url,
          ),
        ),
        '@allrice/contracts/d-entry-model-disclosure-wire': fileURLToPath(
          new URL(
            './packages/contracts/src/d-entry-model-disclosure-wire.ts',
            import.meta.url,
          ),
        ),
        '@allrice/contracts/portal-hosts': fileURLToPath(
          new URL('./packages/contracts/src/portal-hosts.ts', import.meta.url),
        ),
        '@allrice/contracts/mcp-services': fileURLToPath(
          new URL('./packages/contracts/src/mcp-services.ts', import.meta.url),
        ),
        '@allrice/contracts/deployment': fileURLToPath(
          new URL('./packages/contracts/src/deployment.ts', import.meta.url),
        ),
        '@allrice/contracts': fileURLToPath(
          new URL('./packages/contracts/src/index.ts', import.meta.url),
        ),
        '@allrice/d-entry-principal/types': fileURLToPath(
          new URL('./packages/d-entry-principal/src/types.ts', import.meta.url),
        ),
        '@allrice/database/technical-contracts': fileURLToPath(
          new URL(
            './packages/database/src/platform-technical-contracts.ts',
            import.meta.url,
          ),
        ),
        '@allrice/database/team-task-plugin': fileURLToPath(
          new URL(
            './packages/database/src/team-task-plugin.ts',
            import.meta.url,
          ),
        ),
        '@allrice/database/subagent-plugin': fileURLToPath(
          new URL(
            './packages/database/src/subagent-plugin.ts',
            import.meta.url,
          ),
        ),
        '@allrice/database/mcp-services': fileURLToPath(
          new URL(
            './packages/database/src/mcp-services/index.ts',
            import.meta.url,
          ),
        ),
        '@allrice/database': fileURLToPath(
          new URL('./packages/database/src/index.ts', import.meta.url),
        ),
        '@allrice/storage': fileURLToPath(
          new URL('./packages/storage/src/index.ts', import.meta.url),
        ),
      }).map(([find, replacement]) => ({ find, replacement })),
    ],
  },
});
