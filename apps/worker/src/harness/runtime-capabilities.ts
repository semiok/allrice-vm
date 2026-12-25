import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot';
import { listEmployeeToolAvailability } from '@allrice/database';
import {
  WorkerCapabilitySnapshotSchema,
  type WorkerCapabilitySnapshot,
} from '@allrice/contracts';

function installedVersion(
  specifier: string,
  anchor: string,
  localEntry?: string,
): string | null {
  const packageName = specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : specifier.split('/')[0];
  try {
    const fromProfile = createRequire(anchor);
    const fromEntry = localEntry
      ? createRequire(fromProfile.resolve(localEntry))
      : fromProfile;
    let directory = dirname(fromEntry.resolve(specifier));
    while (directory !== dirname(directory)) {
      try {
        const manifest = JSON.parse(
          readFileSync(resolve(directory, 'package.json'), 'utf8'),
        );
        if (
          manifest.name === packageName &&
          typeof manifest.version === 'string'
        )
          return manifest.version;
      } catch {
        /* The module entry may be several directories below its package. */
      }
      directory = dirname(directory);
    }
  } catch {
    /* Missing/unresolvable packages are reported, never counted as installed. */
  }
  return null;
}

export function readWorkerCapabilities(
  workerId: string,
  options: {
    profilePath?: string;
  } = {},
): WorkerCapabilitySnapshot {
  const env = process.env;
  const profilePath = resolve(
    options.profilePath ??
      env.ALLRICE_DSH_CORDIS_CONFIG ??
      resolve(import.meta.dirname, '../../dsh/allrice-restricted.cordis.yml'),
  );
  const snapshot: WorkerCapabilitySnapshot = {
    schemaVersion: 1,
    workerId,
    releaseSha: env.ALLRICE_RELEASE_SHA ?? null,
    version: installedVersion(
      '@deepseek-ai/dsh-sdk-jsonrpc-server',
      profilePath,
    ),
    profileDigest: null,
    profileStatus: 'read',
    components: [],
    tools: listEmployeeToolAvailability().map((tool) => ({
      name: tool.canonicalName,
      enabled: tool.released,
    })),
  };
  // A custom executable need not use this installation or this composition.
  if (env.ALLRICE_DSH_RUNTIME_COMMAND || env.ALLRICE_DSH_RUNTIME_ARGS) {
    return WorkerCapabilitySnapshotSchema.parse({
      ...snapshot,
      version: null,
      profileStatus: 'custom-runtime',
    });
  }
  try {
    snapshot.profileDigest = createHash('sha256')
      .update(readFileSync(profilePath))
      .digest('hex');
    // Reuse upstream's entry-list YAML parser. !!js stays an inert expression
    // node: reporting must never evaluate config, boot plugins or read secrets.
    const entries = loadOverlayPatches('allrice-capabilities', profilePath);
    const visit = (
      rows: unknown[],
      parent: 'configured' | 'disabled' | 'conditional' = 'configured',
      prefix = '',
    ) => {
      for (const [index, value] of rows.entries()) {
        if (!value || typeof value !== 'object') throw Error('invalid_entry');
        const entry = value as Record<string, unknown>;
        const id = `${prefix}${typeof entry.id === 'string' ? entry.id : index}`;
        const state =
          parent === 'disabled' || entry.disabled === true
            ? 'disabled'
            : parent === 'conditional' ||
                (entry.disabled !== undefined && entry.disabled !== false) ||
                entry.filter !== undefined
              ? 'conditional'
              : 'configured';
        if (entry.group && Array.isArray(entry.config)) {
          visit(entry.config, state, `${id}/`);
          continue;
        }
        if (typeof entry.name !== 'string') throw Error('invalid_entry_name');
        // The shipped local projection still uses the native LLM runtime.
        // Report the package identity and resolve its version without loading the plugin.
        const localEntry =
          id === 'llm' && entry.name === './allrice-mcp-model-projection.mjs'
            ? entry.name
            : undefined;
        const packageName = localEntry ? '@deepseek-ai/dsh-llm' : entry.name;
        if (!/^@?[a-z0-9][a-z0-9._/-]*$/i.test(packageName))
          throw Error('unsupported_entry');
        const version = installedVersion(packageName, profilePath, localEntry);
        snapshot.components.push({
          id,
          packageName,
          version,
          state: state === 'configured' && !version ? 'missing' : state,
        });
      }
    };
    visit(entries);
    // The stock JSON-RPC runtime imports the bounded reference adapter and
    // installs its admission hook directly, outside the Cordis profile. Resolve
    // its dependency from that runtime, not from a potentially external profile.
    const referencePackage = '@deepseek-ai/dsh-session-reference';
    const referenceVersion = installedVersion(
      referencePackage,
      resolve(import.meta.dirname, '../../dsh/allrice-jsonrpc-runtime.mjs'),
    );
    snapshot.components.push({
      id: 'allrice-session-reference',
      packageName: referencePackage,
      version: referenceVersion,
      state: referenceVersion ? 'configured' : 'missing',
    });
  } catch {
    snapshot.profileStatus = 'unavailable';
    snapshot.components = [];
  }
  return WorkerCapabilitySnapshotSchema.parse(snapshot);
}
