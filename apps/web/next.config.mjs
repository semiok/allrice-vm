import { PHASE_PRODUCTION_BUILD } from 'next/constants.js';
import { accountDocumentRoutingHeader } from '@allrice/contracts';

import { dshClientSourceAliases } from './dsh-client-source-entries.mjs';

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  compress: true,
  experimental: {
    // A 50 MiB materials upload takes 69,905,068 bytes in Base64. Allow
    // the JSON envelope too; the publication handler enforces the file cap.
    proxyClientMaxBodySize: 70_100_000,
  },
  // The RC.4 package roots are Host entries. Next statically renders
  // these public React exports from the upstream client source entries,
  // the same resolution upstream uses for Node-based consumers.
  turbopack: {
    resolveAlias: dshClientSourceAliases,
  },
  transpilePackages: [
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-dockkit',
  ],
  serverExternalPackages: [
    '@allrice/office-runtime',
    '@deepseek-ai/dsh-office-kit',
    '@deepseek-ai/libreoffice-kit',
    '@deepseek-ai/cordis',
  ],
  outputFileTracingIncludes: {
    '/api/dsh-ui/terminal-gateway': [
      './node_modules/@deepseek-ai/dsh-api-gateway/lib/client.browser.js',
    ],
    '/api/dsh-ui/terminal-model': [
      './node_modules/@deepseek-ai/dsh-api-terminal-controller/lib/client.js',
    ],
    '/api/dsh-ui/terminal-screen': [
      './node_modules/@deepseek-ai/dsh-client-ui-sidebar-terminal/lib/client.terminal.js',
    ],
    '/api/dsh-ui/excel': [
      './node_modules/@deepseek-ai/dsh-client-ui-sidebar-documentpreview/lib/client.excel.js',
    ],
    '/api/dsh-ui/pdf': [
      './node_modules/@deepseek-ai/dsh-client-ui-sidebar-documentpreview/lib/client.pdf.js',
    ],
  },
  // The local development server is commonly opened through either loopback
  // hostname. Allow both so Next's HMR/dev resources do not get blocked when
  // the app is opened at http://127.0.0.1:3000.
  allowedDevOrigins: ['localhost', '127.0.0.1'],
  // Apply this after Proxy has checked the portal. A relative config rewrite
  // stays in the original request and keeps the HTTP publication context.
  async rewrites() {
    return {
      beforeFiles: [
        {
          source: '/',
          has: [
            { type: 'header', key: accountDocumentRoutingHeader, value: '1' },
          ],
          destination: '/chatflow/4.0/account',
        },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
};

/** @param {string} phase @returns {import('next').NextConfig} */
export default function configureNext(phase) {
  return phase === PHASE_PRODUCTION_BUILD
    ? {
        ...nextConfig,
        typescript: {
          ...nextConfig.typescript,
          tsconfigPath: 'tsconfig.next-build.json',
        },
      }
    : nextConfig;
}
