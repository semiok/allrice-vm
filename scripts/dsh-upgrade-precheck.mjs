import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { parse } from 'yaml';
import semver from 'semver';
import ts from 'typescript';
import { accountNativeProfileRestrictions } from '../packages/contracts/src/d-entry-account-workbench.ts';
import {
  isPageNativeMethod,
  sensitivePageUpgradeCapability,
} from '../packages/d-entry-principal/src/page-capability-policy.ts';
import {
  collectPrivateDshImports,
  distributionFacts,
} from './dsh-distribution-facts.mjs';
import {
  addedPageEndpoints,
  addedSensitivePageEndpoints,
  collectPageEndpoints,
} from './dsh-page-endpoint-inventory.mjs';
import { source as guestImage } from './person-vm-image/verify.mjs';
import {
  deniedProfileSurfacePatterns,
  normalizeProfileIdentity,
  verifyU4ReleaseEvidence,
} from './dsh-upgrade-release-evidence.mjs';
import {
  aliasTarget,
  readImporterManifests,
  verifyDshSingleGeneration,
} from './verify-dsh-single-generation.mjs';

const repo = resolve(import.meta.dirname, '..');
const worker = 'apps/worker/dsh';
const web = 'packages/dsh-web-composition';
const webPatch = `${web}/cordis.patch.yml`;
const versions = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/;
const digest = /^[a-f0-9]{64}$/;
const packageName = /^@deepseek-ai\/(?:dsh(?:-[\w-]+)?|cordis(?:-[\w-]+)?)$/;
const isDsh = (name) => /^@deepseek-ai\/dsh(?:-|$)/.test(name);
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const optional = async (promise) =>
  promise.catch((error) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  });
const entries = (map) =>
  Object.entries(map ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const sorted = (map) => Object.fromEntries(entries(map));
const unique = (values) => [...new Set(values)].sort();

const managedProfiles = [
  'allrice-restricted',
  'technical-employee',
  'ordinary-employee',
  'guest',
  'web-client',
  'worker',
  'person-vm',
];
const profileNames = ['upstream-default', ...managedProfiles];
const webProfiles = ['ordinary-employee', 'guest', 'web-client', 'person-vm'];
const accountProfiles = ['ordinary-employee', 'guest', 'person-vm'];
const managedGoalRows = ['command-goal', 'goal-round-driver'];
const presetGoalPackages = new Set(
  [...managedGoalRows, 'tool-goal'].map((id) => '@deepseek-ai/dsh-' + id),
);
const managedPresetExcludedPackages = new Set([
  ...presetGoalPackages,
  '@deepseek-ai/dsh-plugin-manager/tools',
]);
const stockNativePickerPackages = new Set([
  '@deepseek-ai/dsh-host-directory-picker-native',
  '@deepseek-ai/dsh-client-ui-directory-picker-native',
]);
const packageSections = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
];
const webBundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
const bundlePaths = (manifest) => [manifest?.dsh?.bundle?.patch ?? []].flat();
const validBundlePath = (path) =>
  typeof path === 'string' &&
  /^\.\/[\w./-]+\.ya?ml$/.test(path) &&
  !path.split('/').includes('..');
const artifactNames = [
  'worker',
  'web-client',
  'principal',
  'guest',
  'person-vm',
];
const capabilityKeys = [
  'tools',
  'promptSha256',
  'commands',
  'shortcuts',
  'rpc',
  'mcpProviders',
  'internalRequests',
];

// Keep a stable floor independent of the file being audited.
const originalDisabled = [
  'directory-picker',
  'ui-sidebar',
  'ui-reference',
  'ui-settings-models',
  'ui-agent-preset',
  'ui-permission',
  'ui-settings-agent-loop',
  'ui-settings-shell',
  'ui-settings-subagent',
  'ui-settings-web-search',
  'ui-settings-account',
  'ui-plugin-manager',
  'session-log-deepseek',
  'ui-settings-session-log',
  'goal',
  'goal-round-driver',
  'command-goal',
  'tool-goal',
  'ui-goal',
  'session-log-download',
  'command-feedback',
  'message-feedback',
  'ui-message-feedback',
  'ui-trajectory',
  'open-in-app',
  'ui-open-in-app',
  'client-hmr',
];
// RC.4 package identities are independent of the candidate's ID selectors.
const upgradeDisabled = new Map([
  ['ui-cua', '@deepseek-ai/dsh-cua'],
  ['cua-runtime', '@deepseek-ai/dsh-cua/runtime-group'],
  ['device-hub', '@deepseek-ai/dsh-device-hub'],
  ['ui-device-info', '@deepseek-ai/dsh-client-ui-device-info'],
  ['remote-connection', '@deepseek-ai/dsh-client-remote-connection'],
  ['shared-texture', '@deepseek-ai/dsh-shared-texture'],
  ['mcp-manager', '@deepseek-ai/dsh-mcp-manager'],
  ['tool-agent-team', '@deepseek-ai/dsh-tool-agent-team'],
  ['ui-agent-team', '@deepseek-ai/dsh-client-ui-agent-team'],
  ['tool-plugin-manager', '@deepseek-ai/dsh-plugin-manager/tools'],
  ['action-cards', '@deepseek-ai/dsh-action-cards'],
  ['client-ui-action-cards', '@deepseek-ai/dsh-client-ui-action-cards'],
  ['creation-recommendations', '@deepseek-ai/dsh-creation-recommendations'],
  [
    'client-ui-creation-recommendations',
    '@deepseek-ai/dsh-client-ui-creation-recommendations',
  ],
  ['plugin-recommendations', '@deepseek-ai/dsh-plugin-recommendations'],
  [
    'client-ui-plugin-recommendations',
    '@deepseek-ai/dsh-client-ui-plugin-recommendations',
  ],
  ['entry-customization', '@deepseek-ai/dsh-client-ui-entry-customization'],
  [
    'plugin-package-inventory-deepseek',
    '@deepseek-ai/dsh-plugin-package-inventory-deepseek',
  ],
  ['upstream-skills', '@deepseek-ai/dsh-upstream-skills'],
  ['skill-office', '@deepseek-ai/dsh-skill-office'],
  [
    'ui-account-notifications',
    '@deepseek-ai/dsh-client-ui-account-notifications',
  ],
]);

// Ordinary Web catalogs these definitions. They may still expose no active tool.
const stockPluginToolDefinitions = new Set([
  'preset-cordis/tool-plugin-manager',
  'preset-ptc/tool-plugin-manager',
  'preset-standard/tool-plugin-manager',
]);

const surfacePatterns = {
  ...deniedProfileSurfacePatterns,
  'log-upload': /\b(?:session[ -]?(?:log|telemetry)|log[ -]?upload)\b/i,
  feedback: /\bfeedback\b/i,
  telemetry:
    /\b(?:telemetry|metrics|otel|otlp|analytics|crash[ -]?report\w*)\b/i,
  'model-requests': /\b(?:llm|model[ -]?provider)\b/i,
  'tool-data': /\b(?:tools?|tool[ -]?broker)\b/i,
  'file-data': /\b(?:attachments?|uploads?|file[ -]?(?:preview|transfer))\b/i,
  'external-connectors': /\b(?:mcp|connector\w*)\b/i,
  'account-device': /\b(?:account|credentials|device)\b/i,
  'remote-transport':
    /\b(?:remote[ -]?access|api[ -]?remotes|gateway|connection)\b/i,
  'image-data': /\b(?:images?|screenshot\w*)\b/i,
  'updates-resources': /\b(?:update\w*|download\w*|resources?)\b/i,
};
const deniedSurfaces = Object.keys(deniedProfileSurfacePatterns);
const privateOutboundSurfaces = ['feedback', 'log-upload', 'telemetry'];
const monitored = [...Object.keys(surfacePatterns), 'other'];

function surfaces(...identities) {
  const names = normalizeProfileIdentity(identities.join(' '));
  return Object.keys(surfacePatterns).filter((key) =>
    surfacePatterns[key].test(names),
  );
}

function observedSurfaces(row) {
  return new Set([
    row.surface,
    ...surfaces(row.id, row.purpose),
    ...(row.fields.includes('dsh_plugin_packages') ? ['plugin-inventory'] : []),
  ]);
}

function delta(before, after) {
  const added = {},
    removed = {},
    changed = {};
  for (const key of unique([...Object.keys(before), ...Object.keys(after)])) {
    if (!Object.hasOwn(before, key)) added[key] = after[key];
    else if (!Object.hasOwn(after, key)) removed[key] = before[key];
    else if (!isDeepStrictEqual(before[key], after[key]))
      changed[key] = { before: before[key], after: after[key] };
  }
  return { added, removed, changed };
}

function dependencyPins(value) {
  return sorted(
    Object.fromEntries(
      entries(value).map(([name, pin]) => [
        /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)
          ? name
          : `redacted-sha256:${sha256(name)}`,
        typeof pin === 'string' &&
        (semver.validRange(pin) || /^workspace:[*^~]$/.test(pin))
          ? pin
          : `redacted-sha256:${sha256(String(pin))}`,
      ]),
    ),
  );
}
function packageView(manifest) {
  return {
    version: manifest.version,
    node:
      manifest.engines?.node === undefined
        ? null
        : semver.validRange(manifest.engines.node)
          ? manifest.engines.node
          : `redacted-sha256:${sha256(String(manifest.engines.node))}`,
    exports: Object.keys(manifest.exports ?? {})
      .map((key) =>
        key === '.' || /^\.\/[\w./*-]+$/.test(key)
          ? key
          : `redacted-sha256:${sha256(key)}`,
      )
      .sort(),
    ...Object.fromEntries(
      packageSections.map((kind) => [kind, dependencyPins(manifest[kind])]),
    ),
  };
}

async function packageDirectories(parent) {
  const children =
    (await optional(readdir(parent, { withFileTypes: true }))) ?? [];
  return children
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map(({ name }) => join(parent, name))
    .sort();
}

async function loadPackages(directory, installedVersion) {
  const stores = [
    join(directory, 'node_modules/.pnpm'),
    join(directory, '.pnpm'),
    directory,
  ];
  const files = new Set();
  for (const store of stores) {
    for (const folder of await packageDirectories(store)) {
      const name = /\/(@deepseek-ai\+[^@]+)@/.exec(folder)?.[1];
      if (name) {
        const pkg = name.replace('+', '/');
        if (packageName.test(pkg))
          files.add(join(folder, 'node_modules', pkg, 'package.json'));
      }
    }
  }
  if (!installedVersion) {
    files.add(join(directory, 'package.json'));
    for (const folder of [
      directory,
      join(directory, '@deepseek-ai'),
      join(directory, 'node_modules/@deepseek-ai'),
    ])
      for (const dir of await packageDirectories(folder))
        files.add(join(dir, 'package.json'));
  }
  const packages = new Map();
  for (const file of [...files].sort()) {
    const meta = await optional(json(file));
    if (!packageName.test(meta?.name)) continue;
    if (!versions.test(meta.version))
      throw new Error('Invalid DSH package version: ' + meta.name);
    if (
      installedVersion &&
      isDsh(meta.name) &&
      meta.version !== installedVersion
    )
      continue;
    const key = `${meta.name}@${meta.version}`;
    if (!packages.has(key))
      packages.set(key, { meta, directory: dirname(file) });
  }
  return [...packages.values()];
}

function packageGraph(packages) {
  return sorted(
    Object.fromEntries(
      unique(packages.map(({ name }) => name)).map((name) => [
        name,
        packages
          .filter((pkg) => pkg.name === name)
          .map(packageView)
          .sort((a, b) =>
            a.version < b.version ? -1 : a.version > b.version ? 1 : 0,
          ),
      ]),
    ),
  );
}

const yamlEntries = (text) =>
  parse(text, {
    customTags: [
      {
        tag: 'tag:yaml.org,2002:js',
        resolve: (source) => ({ expression: source }),
      },
    ],
  });

async function candidateWebTemplate(packages) {
  const packageFor = (name) => packages.find(({ meta }) => meta.name === name);
  const owner =
    packageFor('@deepseek-ai/dsh-official-bundles') ??
    packageFor('@deepseek-ai/dsh-app-boot');
  const main = owner?.meta.main;
  if (
    typeof main !== 'string' ||
    !/^(?:\.\/)?[\w/-]+(?:\.[\w-]+)*\.(?:m?js|cjs)$/.test(main)
  )
    return;
  const bytes = await optional(readFile(join(owner.directory, main), 'utf8'));
  if (bytes === undefined) return;
  const file = ts.createSourceFile(main, bytes, ts.ScriptTarget.Latest);
  const template = file.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find(
      (declaration) => declaration.name.getText(file) === 'PROFILE_TEMPLATES',
    );
  const property = (node, key) =>
    node &&
    ts.isObjectLiteralExpression(node) &&
    node.properties.find(
      (prop) =>
        ts.isPropertyAssignment(prop) &&
        (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
        prop.name.text === key,
    )?.initializer;
  const bundles = property(property(template?.initializer, 'web'), 'bundles');
  if (
    bundles &&
    ts.isArrayLiteralExpression(bundles) &&
    bundles.elements.every(ts.isStringLiteral)
  )
    return bundles.elements.map(({ text }) => text);
}

async function bundleLayers(packages, names, sources, evidence) {
  const layers = [];
  for (const name of names) {
    const bundle = packages.find(({ meta }) => meta.name === name);
    const patches = bundlePaths(bundle?.meta);
    if (!patches.length) evidence.missingBundles.add(name);
    for (const path of patches) {
      if (!validBundlePath(path)) throw new Error('Invalid bundle patch path');
      const key = name + '/' + path.slice(2);
      const disk =
        bundle.directory &&
        (await optional(readFile(join(bundle.directory, path), 'utf8')));
      const content = bundle.directory ? disk : sources[key];
      if (disk !== undefined) evidence.diskBundleDigests[key] = sha256(disk);
      if (content === undefined) evidence.missingBundles.add(key);
      else {
        layers.push(yamlEntries(content));
        evidence.bundleDigests[key] = sha256(content);
      }
    }
  }
  return layers;
}

function profileRows(
  rows,
  parentState = 'enabled',
  parent = '',
  managed = false,
  parentCondition,
) {
  return rows.flatMap(({ id, name, disabled, group, config, inject }) => {
    const state =
      parentState === 'disabled' || disabled === true
        ? 'disabled'
        : parentState === 'conditional' ||
            (disabled != null && disabled !== false)
          ? 'conditional'
          : 'enabled';
    const path = [parent, id ?? name].filter(Boolean).join('/');
    const conditionSha256 =
      parentCondition || disabled?.expression || inject
        ? sha256(
            JSON.stringify([parentCondition, disabled?.expression, inject]),
          )
        : undefined;
    const row = {
      id: id ?? name,
      path,
      package: name,
      state,
      conditionSha256,
      ...(inject ? { inject } : {}),
      config: group ? undefined : config,
    };
    const preset = name === '@deepseek-ai/dsh-agent-preset';
    const pluginList = Array.isArray(config?.plugins)
      ? config.plugins.filter((entry) => typeof entry?.name === 'string')
      : [];
    const children = group && Array.isArray(config) ? config : pluginList;
    // Mirror the ordinary employee's native preset restrictions. Other nested
    // contributions still have to match the running profile.
    const selected =
      managed && preset
        ? children
            .filter(({ name }) => !managedPresetExcludedPackages.has(name))
            .map((entry) =>
              entry.name === '@deepseek-ai/dsh-skill-filesystem'
                ? { ...entry, disabled: true }
                : entry,
            )
        : children;
    return [
      row,
      ...profileRows(selected, state, path, managed, conditionSha256),
    ];
  });
}

function destination(value) {
  if (
    /^env:[A-Z][A-Z0-9_]*$/.test(value) ||
    ['local', 'unknown'].includes(value)
  )
    return value;
  try {
    const url = new URL(value);
    if (['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol))
      return (
        url.origin +
        (url.pathname === '/' ? '' : `#path-sha256=${sha256(url.pathname)}`)
      );
  } catch {
    /* No literal destination was supplied. */
  }
  return 'unknown';
}

function outboundConfig(config, prefix = '') {
  const fields = [],
    destinations = [],
    environment = [],
    controls = {};
  for (const [name, value] of entries(config)) {
    const part = /^[\w.-]{1,120}$/.test(name) ? name : `sha256-${sha256(name)}`;
    const field = [prefix, part].filter(Boolean).join('.');
    const expression = value?.expression;
    if (value && typeof value === 'object' && typeof expression !== 'string') {
      const child = outboundConfig(value, field);
      fields.push(...child.fields);
      destinations.push(...child.destinations);
      environment.push(...child.environment);
      Object.assign(controls, child.controls);
      continue;
    }
    const text = expression ?? (typeof value === 'string' ? value : '');
    const env = [...text.matchAll(/\bprocess\.env\.([A-Z][A-Z0-9_]*)\b/g)].map(
      (m) => m[1],
    );
    environment.push(...env);
    if (/url|endpoint|base|destin|dsn|(^|_)host$/i.test(name)) {
      destinations.push(...env.map((key) => destination(`env:${key}`)));
      destinations.push(
        ...[...text.matchAll(/(?:https?|wss?):\/\/[^\s'"`]+/g)].map(([url]) =>
          destination(url),
        ),
      );
    }
    if (
      /^(?:enabled|mode|consent|share|optOut|capture|samplingRate)$/i.test(name)
    )
      controls[field] =
        typeof value === 'boolean' || typeof value === 'number'
          ? value
          : sha256(text);
    fields.push(field);
  }
  return {
    fields: unique(fields),
    destinations: unique(destinations),
    environment: unique(environment),
    controls: sorted(controls),
  };
}

function profileIdentity(value) {
  if (
    typeof value === 'string' &&
    /(?:^|\/)(?:[/\\]|[a-z][a-z\d.+-]*:[/\\])/i.test(value)
  )
    return `local-path-sha256:${sha256(value)}`;
  return value;
}

function safeProfileLabel(value) {
  if (value === undefined) return;
  return label(value)
    ? profileIdentity(value)
    : `redacted-sha256:${sha256(String(value))}`;
}

const pluginPath = (row) => row.path ?? row.id;
const presetPaths = (plugins) =>
  plugins
    .filter((row) => row.package === '@deepseek-ai/dsh-agent-preset')
    .map(pluginPath)
    .sort((a, b) => b.length - a.length);
const containingPreset = (path, presets) =>
  presets.find((parent) => path.startsWith(parent + '/'));

function pluginSurfaces(row) {
  // The native Web owner uses this exact root entry for its existing token
  // exchange. Pairing is provided by remote-connection, device-hub and their UI.
  if (
    row.id === 'authentication-token' &&
    pluginPath(row) === row.id &&
    row.package === '@deepseek-ai/dsh-host-authentication-token'
  )
    return ['remote-transport'];
  return surfaces(row.id, row.package);
}

function pluginConflicts(plugins) {
  const presets = presetPaths(plugins);
  const groups = Map.groupBy(plugins, (row) =>
    JSON.stringify([containingPreset(pluginPath(row), presets), row.id]),
  );
  return [
    ...[...groups.values()].filter((rows) => rows.length > 1),
    ...[...Map.groupBy(plugins, pluginPath).values()].filter(
      (rows) => new Set(rows.map(({ id }) => id)).size > 1,
    ),
  ];
}

function configuredOutbound(profiles) {
  return sorted(
    Object.fromEntries(
      entries(profiles).flatMap(([profile, { plugins }]) =>
        plugins.flatMap((row) => {
          const labels = pluginSurfaces(row);
          const config = outboundConfig(row.config);
          if (!labels.length && !config.destinations.length) return [];
          return [
            [
              `${profile}:${profileIdentity(row.path)}`,
              {
                profile,
                state: row.state,
                conditionSha256: row.conditionSha256,
                surfaces: labels.length ? labels : ['other'],
                ...config,
              },
            ],
          ];
        }),
      ),
    ),
  );
}

function capabilityIdentity(kind, id) {
  if (
    (kind === 'commands' || kind === 'shortcuts') &&
    /^\/[a-z][\w-]*$/i.test(id)
  )
    return id.slice(1);
  return profileIdentity(id);
}

function capabilityView(capabilities) {
  if (!capabilities) return null;
  return {
    tools: capabilities.tools.map(({ name, schemaSha256 }) => ({
      name: profileIdentity(name),
      schemaSha256,
    })),
    ...Object.fromEntries(
      capabilityKeys
        .slice(1)
        .map((key) => [
          key,
          capabilities[key].map((id) => capabilityIdentity(key, id)),
        ]),
    ),
  };
}

function profileView(rows) {
  return Object.fromEntries(
    entries(rows).map(([name, profile]) => [
      name,
      {
        evidence: profile.evidence,
        accountGoalEnabled: profile.accountGoalEnabled,
        emptyCapabilities: profile.emptyCapabilities,
        contextSha256: profile.contextSha256,
        warnings: profile.warnings,
        plugins: sorted(
          Object.fromEntries(
            [...Map.groupBy(profile.plugins, pluginPath)].flatMap(
              ([key, matches]) => {
                if (matches.length > 1) return [];
                const [
                  { id, path, package: pkg, state, conditionSha256, inject },
                ] = matches;
                return [
                  [
                    safeProfileLabel(key),
                    {
                      id: safeProfileLabel(id),
                      path: safeProfileLabel(path),
                      package: safeProfileLabel(pkg),
                      state,
                      ...(profile.evidence !== 'isolated-runtime' && {
                        conditionSha256,
                        inject: Array.isArray(inject)
                          ? inject.map(profileIdentity)
                          : undefined,
                      }),
                    },
                  ],
                ];
              },
            ),
          ),
        ),
        capabilities: capabilityView(profile.capabilities),
      },
    ]),
  );
}

async function composeProfiles(
  packages,
  patch,
  root,
  {
    webTemplateBundles,
    bundlePatches = {},
    useWorkspaceProfile = !webTemplateBundles,
  } = {},
) {
  // Use the pinned installation's native Cordis patch algorithm on data.
  // Candidate JS and !!js expressions are never evaluated.
  const require = createRequire(join(root, web, 'package.json'));
  const boot = await import(
    pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot'))
  );
  const { composeEntries, resolveTelemetryPatch } = boot;
  // RC.2 exports the templates itself. RC.4 moved them to official-bundles.
  const templates =
    boot.PROFILE_TEMPLATES ??
    (
      await import(
        pathToFileURL(
          createRequire(
            require.resolve('@deepseek-ai/dsh-app-boot/package.json'),
          ).resolve('@deepseek-ai/dsh-official-bundles'),
        )
      )
    ).PROFILE_TEMPLATES;
  const profile = await json(
    join(root, web, 'profiles/allrice-web/package.json'),
  );
  const restrictions =
    root === repo
      ? accountNativeProfileRestrictions
      : (
          await import(
            pathToFileURL(
              join(root, 'packages/contracts/src/d-entry-account-workbench.ts'),
            )
          )
        ).accountNativeProfileRestrictions;
  const template = webTemplateBundles ?? templates.web.bundles;
  const evidence = {
    webTemplateBundles: template,
    missingBundles: new Set(),
    bundleDigests: {},
    diskBundleDigests: {},
  };
  const readBundles = (names) =>
    bundleLayers(packages, names, bundlePatches, evidence);
  const upstream = await readBundles(template);
  const allrice = useWorkspaceProfile
    ? await readBundles(profile.dsh.profile.bundles.filter(isDsh))
    : upstream;
  const assemble = (layers, managed = false) => {
    const warnings = [];
    const rows = composeEntries(layers, (message) =>
      warnings.push(
        message.replace(/"(?:[^"\\]|\\.)*"/g, (quoted) =>
          JSON.stringify(safeProfileLabel(JSON.parse(quoted))),
        ),
      ),
    );
    return {
      evidence: 'cordis-composition',
      plugins: profileRows(rows, 'enabled', '', managed),
      warnings: unique(warnings),
    };
  };
  const output = {};
  if (upstream.length) output['upstream-default'] = assemble(upstream);
  if (allrice.length) {
    const layers = [...allrice, patch];
    // Both artifact builders set DSH_TELEMETRY_DISABLED for the managed Web profile.
    const telemetry = resolveTelemetryPatch(
      '1',
      assemble(layers).plugins.some(
        ({ id }) => id === 'session-telemetry-otel',
      ),
    );
    if (telemetry) layers.push([telemetry]);
    output['web-client'] = assemble(layers);
    const account = assemble(
      [
        ...layers,
        restrictions,
        [
          { id: 'subprocess', disabled: true },
          { id: 'attachment-local', disabled: true },
        ],
      ],
      true,
    );
    for (const name of accountProfiles) output[name] = account;
  }
  const read = async (name) => ({
    evidence: 'cordis-config',
    plugins: profileRows(
      yamlEntries(await readFile(join(root, worker, name), 'utf8')),
    ),
  });
  output['allrice-restricted'] = await read('allrice-restricted.cordis.yml');
  output['technical-employee'] = await read('allrice-technical.cordis.yml');
  output.worker = output['allrice-restricted'];
  return { profiles: output, ...evidence };
}

async function privateAssets(packages, expected) {
  return sorted(
    Object.fromEntries(
      await Promise.all(
        entries(expected).map(async ([key, spec]) => {
          const { package: pkg, path, exports, sha256: expectedSha256 } = spec;
          const dir = packages.find(({ meta }) => meta.name === pkg)?.directory;
          const bytes = dir && (await optional(readFile(join(dir, path))));
          return [
            key,
            {
              package: pkg,
              path,
              exports,
              expectedSha256,
              sha256: bytes ? sha256(bytes) : null,
            },
          ];
        }),
      ),
    ),
  );
}

export function principalBuildVersion(source, installedVersion) {
  const file = ts.createSourceFile(
    'build.mjs',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const declarations = file.statements
    .filter(
      (statement) =>
        ts.isVariableStatement(statement) &&
        !!(statement.declarationList.flags & ts.NodeFlags.Const),
    )
    .flatMap((statement) => [...statement.declarationList.declarations])
    .filter(({ name }) => ts.isIdentifier(name) && name.text === 'dshVersion');
  if (declarations.length !== 1 || !declarations[0].initializer) return;
  return installedArtifactVersion(
    file,
    declarations[0].initializer,
    installedVersion,
  );
}

function installedArtifactVersion(file, initializer, installedVersion) {
  if (!initializer) return;
  if (ts.isStringLiteral(initializer)) return initializer.text;
  if (
    ts.isPropertyAccessExpression(initializer) &&
    ts.isIdentifier(initializer.expression) &&
    initializer.expression.text === 'DSH_INSTALLED_DISTRIBUTION' &&
    initializer.name.text === 'version' &&
    file.statements.some((statement) => {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.importClause?.isTypeOnly ||
        statement.moduleSpecifier.text !== '@allrice/contracts'
      )
        return false;
      const bindings = statement.importClause?.namedBindings;
      return (
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.some(
          ({ name, propertyName, isTypeOnly }) =>
            !isTypeOnly &&
            name.text === 'DSH_INSTALLED_DISTRIBUTION' &&
            (!propertyName || propertyName.text === name.text),
        )
      );
    })
  )
    return installedVersion;
}

export function personVmArtifactVersions(source, installedVersion) {
  const file = ts.createSourceFile(
    'readonly-artifact.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  return [
    ['createReadonlyDshDiskVerifier', 'source'],
    ['verifyReadonlyDshDirectory', 'descriptor'],
  ].map(([name, artifact]) => {
    const matches = file.statements.filter(
      (node) =>
        ts.isFunctionDeclaration(node) && node.name?.text === name && node.body,
    );
    if (matches.length !== 1) return;
    const declaration = matches[0];
    const checks = [];
    function visit(node) {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind ===
          ts.SyntaxKind.ExclamationEqualsEqualsToken &&
        ts.isPropertyAccessExpression(node.left) &&
        ts.isIdentifier(node.left.expression) &&
        node.left.expression.text === artifact &&
        node.left.name.text === 'dshVersion'
      )
        checks.push(node.right);
      ts.forEachChild(node, visit);
    }
    visit(declaration.body);
    if (checks.length !== 1) return;
    const check = checks[0];
    if (!ts.isIdentifier(check))
      return installedArtifactVersion(file, check, installedVersion);
    const parameter = declaration.parameters.find(
      (p) => ts.isIdentifier(p.name) && p.name.text === check.text,
    );
    return installedArtifactVersion(
      file,
      parameter?.initializer,
      installedVersion,
    );
  });
}

async function currentFacts(root) {
  const [
    distribution,
    compatibility,
    ledger,
    upstream,
    ui,
    patchSource,
    lock,
    workspace,
    principal,
    vm,
    nextConfig,
    importedPrivate,
    sealedGuest,
  ] = await Promise.all([
    ...['distribution', 'compatibility', 'patch-ledger', 'upstream'].map(
      (name) => json(join(root, worker, name + '.json')),
    ),
    json(join(root, 'apps/web/app/dsh-upstream/upstream.json')),
    readFile(join(root, webPatch), 'utf8'),
    readFile(join(root, 'pnpm-lock.yaml'), 'utf8').then(parse),
    readFile(join(root, 'pnpm-workspace.yaml'), 'utf8').then(parse),
    readFile(join(root, 'packages/d-entry-principal/build.mjs'), 'utf8'),
    readFile(join(root, 'packages/person-vm/src/readonly-artifact.ts'), 'utf8'),
    optional(readFile(join(root, 'apps/web/next.config.mjs'), 'utf8')).then(
      (config) =>
        config ?? readFile(join(root, 'apps/web/next.config.ts'), 'utf8'),
    ),
    collectPrivateDshImports(root),
    root === repo
      ? guestImage
      : import(
          pathToFileURL(join(root, 'scripts/person-vm-image/verify.mjs'))
        ).then((module) => module.source),
  ]);
  const { installed, candidate } = distributionFacts(distribution);
  const patch = yamlEntries(patchSource);
  const outboundApprovals = compatibility.approvedOutboundObservations ?? [];
  if (
    !Array.isArray(outboundApprovals) ||
    !outboundApprovals.every(outboundObservation)
  )
    throw new Error('Invalid installed outbound observation approvals');
  const principalOutput = await optional(
    json(
      join(
        root,
        'packages/d-entry-principal/lib/current-principal.manifest.json',
      ),
    ),
  );
  const version = installed.version;
  const packages = await loadPackages(root, version);
  const manifests = await readImporterManifests(root, lock);
  const lockInventory = await verifyDshSingleGeneration({
    root,
    workspace,
    lock,
    manifests,
    version,
  });
  const workspaceDependencies = sorted(
    Object.fromEntries(
      entries(manifests)
        .map(([path, pkg]) => [
          path,
          sorted(
            Object.fromEntries(
              [...packageSections, 'devDependencies'].flatMap((kind) =>
                entries(pkg[kind])
                  .filter(([name]) => packageName.test(name))
                  .map(([name, pin]) => [`${kind}:${name}`, pin]),
              ),
            ),
          ),
        ])
        .filter(([, deps]) => Object.keys(deps).length),
    ),
  );
  const assetPins = Object.fromEntries(
    ui.componentSets.flatMap(({ packages }) =>
      (packages ?? []).flatMap((pkg) =>
        (pkg.assets ?? []).map((asset) => [
          `${pkg.name}/${asset.path}`,
          { ...asset, package: pkg.name },
        ]),
      ),
    ),
  );
  const composition = await composeProfiles(packages, patch, root);
  const artifacts = {
    worker: { version: upstream.version, sha256: upstream.sourceArchiveSha256 },
    'web-client': { version: manifests[web]?.engines?.dsh },
    principal: {
      versions: [
        principalBuildVersion(principal, version),
        ...(principalOutput ? [principalOutput.dshVersion] : []),
      ],
    },
    guest: {
      version: sealedGuest.dshVersion,
      nodeVersion: sealedGuest.nodeVersion,
      sha256: sealedGuest.artifactSha256,
    },
    'person-vm': {
      versions: personVmArtifactVersions(vm, version),
      nodeVersions: [
        ...vm.matchAll(/(?:source|descriptor)\.nodeVersion !== '([^']+)'/g),
      ].map((m) => m[1]),
    },
  };
  const privateInterfaces = compatibility.privateInterfaces ?? [];
  const assetTraces = unique(
    [
      ...nextConfig.matchAll(
        /['"]\.\/node_modules\/(@deepseek-ai\/dsh[^'"]+\/lib\/client[^'"]*\.js)['"]/g,
      ),
    ].map((match) => match[1]),
  );
  const missingPrivateTargets = [...importedPrivate.keys()].filter(
    (key) =>
      !privateInterfaces.some(
        ({ upstreamInterface, adapter }) =>
          `${upstreamInterface} ${adapter}` === key,
      ),
  );
  for (const {
    upstreamInterface,
    upstreamVersion,
    ledgerId,
    adapter,
  } of privateInterfaces) {
    const match = packages.find(({ meta }) =>
      upstreamInterface.startsWith(meta.name + '/'),
    );
    const subpath =
      match && upstreamInterface.slice(match.meta.name.length + 1);
    const exported =
      match &&
      Object.keys(match.meta.exports ?? {}).some(
        (key) =>
          key === './' + subpath ||
          (key.endsWith('*') && ('./' + subpath).startsWith(key.slice(0, -1))),
      );
    if (
      !importedPrivate.has(`${upstreamInterface} ${adapter}`) ||
      !match ||
      (!exported && !(await optional(stat(join(match.directory, subpath))))) ||
      upstreamVersion !== version ||
      !ledger.patches.some((entry) => entry.id === ledgerId)
    )
      missingPrivateTargets.push(upstreamInterface);
  }
  return {
    version,
    installed,
    candidate,
    upstream,
    lockInventory,
    workspaceDependencies,
    packages: packages.map(({ meta }) => meta),
    ...composition,
    patch,
    patchSha256: sha256(patchSource),
    outboundApprovals,
    missingPrivateTargets,
    runtime: {
      endpoints: await collectPageEndpoints(
        join(root, 'node_modules/.pnpm'),
        version,
      ),
      privateInterfaces,
      artifacts,
      ledger: ledger.patches.map(
        ({ id, path, upstreamVersion, kind, review }) => ({
          id,
          path,
          upstreamVersion,
          kind,
          review,
        }),
      ),
      assets: await privateAssets(packages, assetPins),
      assetTraces,
      compatibility: {
        wireProtocol: compatibility.wireProtocol,
        sessionFormat: compatibility.sessionFormat,
        securityBoundaries: compatibility.securityBoundaries,
        goldenReplay: compatibility.goldenReplay.map(({ id }) => id),
      },
    },
  };
}

function patchChecks(patch, targets) {
  const states = new Map();
  for (const { id, name, disabled, insert } of patch)
    if (
      targets.has(id) &&
      !insert &&
      disabled !== undefined &&
      (!name || !targets.get(id) || name === targets.get(id))
    )
      states.set(
        id,
        disabled === true &&
          (id !== 'shared-texture' || name === targets.get(id)),
      );
  return Object.fromEntries(
    [...targets.keys()].sort().map((id) => [id, states.get(id) === true]),
  );
}

function hasProfileEvidence(profile, name) {
  if (
    profile?.evidence !== 'isolated-runtime' ||
    profile.plugins.some(({ state }) => state === 'conditional') ||
    !profile.plugins.some(
      ({ id, state }) => id === 'agent' && state !== 'disabled',
    )
  )
    return false;
  if (
    accountProfiles.includes(name) &&
    typeof profile.accountGoalEnabled !== 'boolean'
  )
    return false;
  const capabilities = profile.capabilities;
  if (!digest.test(profile.contextSha256)) return false;
  if (
    !capabilities ||
    !capabilityKeys.every(
      (key) =>
        Array.isArray(capabilities[key]) &&
        (capabilities[key].length || profile.emptyCapabilities?.includes(key)),
    )
  )
    return false;
  // These surfaces are known to exist on the native default and released Web profiles.
  return (
    capabilities.tools.length > 0 &&
    capabilities.promptSha256.length > 0 &&
    (!(name === 'upstream-default' || webProfiles.includes(name)) ||
      (capabilities.rpc.includes('session/list') &&
        capabilities.rpc.includes('commands/list')))
  );
}

const closedMethods = new Set([
  'feedback',
  'sessionFeedback',
  'messageFeedback',
  'trajectory',
  'openInApp',
]);
const closedLogMethods = new Set(['export', 'upload', 'download', 'settings']);
const closedCommands = new Set([
  'export',
  'session-log-download',
  'plan',
  'compact',
]);
const goalTools = new Set(['get_goal', 'create_goal', 'update_goal']);

function legacyCapability(goalAllowed, kind, id, inventory) {
  if (kind === 'tools' && !goalAllowed && goalTools.has(id)) return true;
  if (kind === 'rpc' || kind === 'internalRequests') {
    const [namespace, method] = id.split('/');
    const declarations = inventory.get(id) ?? [
      { namespace, method, service: namespace },
    ];
    return declarations.some(
      (entry) =>
        closedMethods.has(entry.namespace) ||
        closedMethods.has(entry.service) ||
        (entry.namespace === 'sessionLog' &&
          closedLogMethods.has(entry.method)) ||
        sensitivePageUpgradeCapability(entry) === 'plugin-management' ||
        (!goalAllowed &&
          (entry.namespace === 'goals' || entry.service === 'goals') &&
          entry.method !== 'get'),
    );
  }
  const command = id.replace(/^\//, '');
  return (
    closedMethods.has(command) ||
    closedCommands.has(command) ||
    (!goalAllowed && command === 'goal')
  );
}

function deniedPluginSurface(row) {
  return pluginSurfaces(row).find((surface) =>
    deniedSurfaces.includes(surface),
  );
}

function requiredTargets(plugins, matches) {
  const presets = presetPaths(plugins);
  const targets = plugins.filter(
    (row) => matches(row) && !containingPreset(pluginPath(row), presets),
  );
  return new Map(
    targets
      .filter(
        (row) =>
          !targets.some((parent) =>
            pluginPath(row).startsWith(pluginPath(parent) + '/'),
          ),
      )
      .map((row) => [row.id, row.package]),
  );
}

function accountGoalPlugin(name, profile, row) {
  return (
    accountProfiles.includes(name) &&
    profile?.accountGoalEnabled === true &&
    pluginPath(row) === row.id &&
    managedGoalRows.includes(row.id) &&
    row.package === '@deepseek-ai/dsh-' + row.id
  );
}

function checkProfileInventory(profiles, source, blocks) {
  for (const [profile, evidence] of entries(profiles)) {
    for (const message of evidence.warnings ?? [])
      blocks.push({ code: 'cordis-compose-warning', profile, source, message });
    for (const rows of pluginConflicts(evidence.plugins))
      blocks.push({
        code: 'duplicate-plugin-id',
        profile,
        source,
        plugins: rows.map((row) => ({
          id: safeProfileLabel(row.id),
          path: safeProfileLabel(pluginPath(row)),
          package: safeProfileLabel(row.package),
        })),
      });
  }
}

// The configured inventory describes the available entries. Launch and
// platform predicates may further disable an entry. Account launches add
// local AllRice services and can explicitly re-enable their two Goal rows.
function reconcileProfile(name, configured, runtime, source, blocks) {
  if (!configured || runtime?.evidence !== 'isolated-runtime') return;
  const key = (row) =>
    JSON.stringify([
      profileIdentity(pluginPath(row)),
      row.id,
      profileIdentity(row.package),
    ]);
  const expected = new Map(configured.plugins.map((row) => [key(row), row]));
  const observed = new Map(runtime.plugins.map((row) => [key(row), row]));
  const webPresets =
    name === 'web-client' ? presetPaths(configured.plugins) : [];
  const stockPicker =
    name === 'upstream-default' &&
    [configured, runtime].every(({ plugins }) =>
      plugins.some(
        (row) =>
          row.id === 'directory-picker' &&
          pluginPath(row) === row.id &&
          row.package === '@deepseek-ai/dsh-host-directory-picker-auto' &&
          row.state === 'enabled',
      ),
    );
  const mismatch = (row, reason) =>
    blocks.push({
      code: 'profile-composition-mismatch',
      profile: name,
      source,
      id: safeProfileLabel(row.id),
      path: safeProfileLabel(pluginPath(row)),
      package: safeProfileLabel(row.package),
      reason,
    });
  for (const [identity, row] of expected)
    if (
      row.state !== 'disabled' &&
      !containingPreset(pluginPath(row), webPresets) &&
      !observed.has(identity)
    )
      mismatch(row, 'missing-runtime-entry');
  for (const [identity, row] of observed) {
    if (row.state === 'disabled') continue;
    const configuredRow = expected.get(identity);
    if (!configuredRow) {
      const launchService =
        name !== 'upstream-default' &&
        row.id.startsWith('allrice-') &&
        /^local-path-sha256:[a-f0-9]{64}$/.test(profileIdentity(row.package));
      // The stock picker loads its platform backend with a Cordis-generated
      // entry ID. Managed profiles use the explicitly configured browse picker.
      const platformPicker =
        stockPicker &&
        stockNativePickerPackages.has(row.package) &&
        /^[a-f0-9]{8}$/.test(row.id) &&
        pluginPath(row) === row.id;
      if (!launchService && !platformPicker)
        mismatch(row, 'unexpected-runtime-entry');
    } else if (
      configuredRow.state === 'disabled' &&
      !accountGoalPlugin(name, runtime, row)
    )
      mismatch(row, 'disabled-entry-active');
  }
}

export function verifiedReferenceRetirement(
  baselineVersion,
  current,
  name,
  { kind, id, surface },
) {
  const inventory =
    kind === 'plugin' &&
    id === 'plugin-package-inventory-deepseek' &&
    surface === 'plugin-inventory';
  const registry =
    name === 'web-client' &&
    kind === 'rpc' &&
    id === 'pluginRegistryProbe/fastest' &&
    surface === 'plugin-installation';
  const reference = current.reference?.profiles?.[name];
  const actual = current.profiles[name];
  const composition = current.composed?.[name];
  if (
    (!inventory && !registry) ||
    baselineVersion !== '0.2.1-rc.2' ||
    current.version !== '0.3.0-rc.4' ||
    !webProfiles.includes(name) ||
    !hasProfileEvidence(reference, name) ||
    !hasProfileEvidence(actual, name) ||
    reference.contextSha256 !== actual.contextSha256 ||
    [current.reference.outbound, current.outbound].some(
      (outbound) =>
        outbound?.coverage?.[name]?.[surface] !== 'none' ||
        outbound.observations.some(
          (row) =>
            row.profile === name &&
            row.state !== 'disabled' &&
            observedSurfaces(row).has(surface),
        ),
    )
  )
    return false;

  // These two RC.2 registrations were retired in RC.4. The reference must
  // still pass the outbound gate, including any observed inventory export.
  if (inventory)
    return [
      [reference, 'enabled'],
      [composition, 'disabled'],
      [actual, 'disabled'],
    ].every(([profile, state]) =>
      profile?.plugins.some(
        (row) =>
          row.id === id &&
          pluginPath(row) === id &&
          row.package ===
            '@deepseek-ai/dsh-plugin-package-inventory-deepseek' &&
          row.state === state,
      ),
    );

  return (
    !isPageNativeMethod(id) &&
    reference.capabilities.rpc.includes(id) &&
    !actual.capabilities.rpc.includes(id) &&
    !actual.capabilities.internalRequests.includes(id) &&
    composition?.plugins.some(
      (row) =>
        row.id === 'allrice-plugin-manager-host' &&
        pluginPath(row) === row.id &&
        row.package === '@allrice/dsh-web-composition/host/plugin-manager' &&
        row.state === 'enabled' &&
        row.config?.registryProbeEnabled === false,
    ) === true
  );
}

function pluginChecks(baseline, current, blocks, reviews, supplied) {
  const defaults = baseline.profiles['upstream-default']?.plugins ?? [];
  const installedNames = new Map(
    defaults.map(({ id, package: pkg }) => [id, pkg]),
  );
  const originals = new Set(
    originalDisabled.map((id) => installedNames.get(id)).filter(Boolean),
  );
  const legacyTarget = (row) =>
    originalDisabled.includes(row.id) || originals.has(row.package);
  const installedPatch = patchChecks(
    baseline.patch,
    new Map(originalDisabled.map((id) => [id, installedNames.get(id)])),
  );
  for (const [id, disabled] of entries(installedPatch))
    if (!disabled)
      blocks.push({ code: 'installed-plugin-disable-missing', id });

  const composed = current.composed ?? baseline.profiles;
  const upstream = composed['upstream-default']?.plugins ?? [];
  const currentPatch = supplied ? current.patch : baseline.patch;
  const nativeUpgradeRows = new Map(
    upstream
      .filter((row) => pluginPath(row) === row.id)
      .map((row) => [row.id, row.package]),
  );
  const upgradePackages = new Set([
    ...upgradeDisabled.values(),
    ...[...defaults, ...upstream]
      .filter((row) => upgradeDisabled.has(row.id) && row.package)
      .map((row) => row.package),
  ]);
  const upgradeTarget = (row) =>
    upgradeDisabled.has(row.id) ||
    upgradePackages.has(row.package) ||
    upgradePackages.has(row.package?.split('/').slice(0, 2).join('/'));
  const requiredUpgradeDisables = patchChecks(
    currentPatch,
    new Map(
      [...upgradeDisabled]
        // RC.4 requires these rows even when a native default is off.
        .filter(
          ([id]) =>
            current.version === '0.3.0-rc.4' || nativeUpgradeRows.has(id),
        )
        .map(([id, pkg]) => [id, nativeUpgradeRows.get(id) ?? pkg]),
    ),
  );
  for (const [id, disabled] of entries(requiredUpgradeDisables))
    if (!disabled)
      blocks.push({ code: 'required-upgrade-disable-missing', id });

  const patch = supplied
    ? patchChecks(current.patch, requiredTargets(upstream, legacyTarget))
    : installedPatch;
  const candidateDisables = patchChecks(
    currentPatch,
    requiredTargets(
      upstream,
      (row) => upgradeTarget(row) || deniedPluginSurface(row),
    ),
  );
  for (const [id, disabled] of entries(patch))
    if (!disabled) blocks.push({ code: 'required-plugin-disable-missing', id });
  for (const [id, disabled] of entries(candidateDisables))
    if (!disabled)
      blocks.push({ code: 'candidate-upgrade-disable-missing', id });
  const upstreamDefaults = [
    ...new Map(
      [...upstream, ...(current.profiles['upstream-default']?.plugins ?? [])]
        .filter((row) => row.state !== 'disabled' && deniedPluginSurface(row))
        .map((row) => [
          JSON.stringify([row.id, row.package]),
          {
            id: safeProfileLabel(row.id),
            package: safeProfileLabel(row.package),
          },
        ]),
    ).values(),
  ];
  checkProfileInventory(baseline.profiles, 'installed', blocks);
  if (supplied) {
    checkProfileInventory(composed, 'configured', blocks);
    checkProfileInventory(
      current.reference?.profiles ?? {},
      'reference',
      blocks,
    );
    checkProfileInventory(current.profiles, 'candidate', blocks);
  }
  const key = (row, configured) =>
    JSON.stringify([
      pluginPath(row),
      row.package,
      row.state,
      configured ? row.conditionSha256 : undefined,
    ]);
  const inventory = Map.groupBy(
    addedPageEndpoints(
      [],
      unique([
        ...baseline.runtime.endpoints,
        ...(current.diskEndpoints ?? current.runtime?.endpoints ?? []),
      ]),
    ),
    (endpoint) => endpoint.endpoint,
  );
  for (const name of profileNames) {
    const actual = current.profiles[name];
    const reference = current.reference?.profiles?.[name];
    const configured = composed[name];
    const installed = baseline.profiles[name];
    if (supplied) {
      reconcileProfile(name, installed, reference, 'reference', blocks);
      reconcileProfile(name, configured, actual, 'candidate', blocks);
      if (!hasProfileEvidence(reference, name))
        blocks.push({
          code: 'missing-reference-profile-evidence',
          profile: name,
        });
      if (!hasProfileEvidence(actual, name))
        blocks.push({
          code: 'missing-effective-profile-evidence',
          profile: name,
        });
      if (
        accountProfiles.includes(name) &&
        actual?.accountGoalEnabled !== reference?.accountGoalEnabled
      )
        blocks.push({ code: 'profile-launch-context-mismatch', profile: name });
      if (accountProfiles.includes(name)) {
        for (const [source, profile] of [
          ['reference', reference],
          ['candidate', actual],
        ]) {
          if (profile?.accountGoalEnabled !== true) continue;
          for (const id of managedGoalRows)
            if (
              !profile.plugins.some(
                (entry) =>
                  entry.id === id &&
                  (entry.path ?? id) === id &&
                  entry.package === '@deepseek-ai/dsh-' + id &&
                  entry.state === 'enabled',
              )
            )
              blocks.push({
                code: 'account-goal-runtime-mismatch',
                profile: name,
                source,
                id,
              });
        }
      }
      if (reference?.contextSha256 !== actual?.contextSha256)
        blocks.push({
          code: 'profile-runtime-context-mismatch',
          profile: name,
        });
      const prior = reference?.capabilities;
      if (
        prior &&
        actual?.capabilities &&
        !isDeepStrictEqual(
          capabilityView(prior),
          capabilityView(actual.capabilities),
        )
      )
        reviews.push({ code: 'effective-capabilities-changed', profile: name });
      if (prior?.tools.length && actual?.capabilities?.tools.length === 0)
        blocks.push({ code: 'effective-tools-missing', profile: name });
    }
    if (name === 'upstream-default') continue;
    const goalAllowed =
      accountProfiles.includes(name) &&
      actual?.accountGoalEnabled === true &&
      reference?.accountGoalEnabled === true;
    for (const [source, profile, priorProfile] of [
      ['configured', configured, installed],
      ...(supplied
        ? [
            ['reference', reference, null],
            ['candidate', actual, reference],
          ]
        : []),
    ]) {
      const isConfigured = source === 'configured';
      const rc2Reference =
        source === 'reference' && baseline.version === '0.2.1-rc.2';
      const prior = new Set(
        (priorProfile?.plugins ?? []).map((row) => key(row, isConfigured)),
      );
      const plugins = profile?.plugins ?? [];
      const presets = presetPaths(plugins);
      for (const row of plugins) {
        if (row.state === 'disabled') continue;
        const denied = deniedPluginSurface(row);
        // The ordinary Web build catalogs stock presets. Its effective
        // commands and RPC are checked separately from those definitions.
        const webGoalDefinition =
          name === 'web-client' &&
          presetGoalPackages.has(row.package) &&
          containingPreset(pluginPath(row), presets);
        const legacy =
          webProfiles.includes(name) &&
          legacyTarget(row) &&
          !webGoalDefinition &&
          !(
            source !== 'configured' &&
            goalAllowed &&
            accountGoalPlugin(name, profile, row)
          );
        const stockWebDefinition =
          name === 'web-client' &&
          isConfigured &&
          row.id === 'tool-plugin-manager' &&
          row.package === upgradeDisabled.get(row.id) &&
          row.state === 'conditional' &&
          stockPluginToolDefinitions.has(pluginPath(row)) &&
          containingPreset(pluginPath(row), presets);
        const upgrade =
          !rc2Reference && upgradeTarget(row) && !stockWebDefinition;
        const detail = {
          profile: name,
          source,
          id: safeProfileLabel(row.id),
          package: safeProfileLabel(row.package),
        };
        const retiredReference =
          source === 'reference' &&
          current.releaseEvidence !== undefined &&
          row.state === 'enabled' &&
          pluginPath(row) === row.id &&
          row.package ===
            '@deepseek-ai/dsh-plugin-package-inventory-deepseek' &&
          verifiedReferenceRetirement(baseline.version, current, name, {
            kind: 'plugin',
            id: row.id,
            surface: denied,
          });
        if (retiredReference)
          reviews.push({
            code: 'retired-reference-plugin',
            ...detail,
            surface: denied,
          });
        else if (denied || legacy)
          blocks.push({
            code: denied ? 'unauthorized-plugin' : 'legacy-plugin-reopened',
            ...detail,
            surface: denied,
          });
        else if (upgrade)
          blocks.push({
            code: 'required-upgrade-plugin-active',
            ...detail,
            path: safeProfileLabel(pluginPath(row)),
          });
        else if (supplied && priorProfile && !prior.has(key(row, isConfigured)))
          reviews.push({ code: 'new-profile-plugin', ...detail });
      }
      for (const kind of capabilityKeys.filter((key) => key !== 'promptSha256'))
        for (const entry of profile?.capabilities?.[kind] ?? []) {
          const id = typeof entry === 'string' ? entry : entry.name;
          const denied =
            kind === 'tools' && id === 'plugin_manager'
              ? 'plugin-installation'
              : surfaces(id).find((surface) =>
                  deniedSurfaces.includes(surface),
                );
          if (!denied && !legacyCapability(goalAllowed, kind, id, inventory))
            continue;
          if (
            source === 'reference' &&
            current.releaseEvidence !== undefined &&
            verifiedReferenceRetirement(baseline.version, current, name, {
              kind,
              id,
              surface: denied,
            })
          ) {
            reviews.push({
              code: 'retired-reference-capability',
              profile: name,
              source,
              kind,
              id,
              surface: denied,
            });
            continue;
          }
          blocks.push({
            code: denied
              ? 'unauthorized-capability'
              : 'legacy-capability-reopened',
            profile: name,
            source,
            kind,
            id: capabilityIdentity(kind, id),
            surface: denied,
          });
        }
    }
  }
  return {
    installedDisables: installedPatch,
    requiredDisables: patch,
    candidateDisables,
    requiredUpgradeDisables,
    installedPatchSha256: baseline.patchSha256,
    candidatePatch: supplied ? current.patchEvidence : null,
    upstreamDefaults,
  };
}

function observedOutbound(outbound) {
  if (!outbound) return null;
  return {
    coverage: outbound.coverage,
    observations: outbound.observations
      .map(
        ({
          profile,
          id,
          surface,
          purpose,
          state,
          fields,
          destinations,
          conditions,
        }) => ({
          profile,
          id,
          surface,
          purpose,
          state,
          fields: unique(fields),
          destinations: unique(destinations.map(destination)),
          conditions: unique(conditions),
        }),
      )
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), 'en')),
  };
}

function matchesOutbound(row, prior) {
  return (
    prior.profile === row.profile &&
    prior.surface === row.surface &&
    prior.id === row.id &&
    prior.purpose === row.purpose &&
    prior.state === row.state &&
    isDeepStrictEqual(prior.conditions, row.conditions) &&
    row.destinations.length > 0 &&
    !row.destinations.includes('unknown') &&
    ['destinations', 'fields'].every((key) =>
      row[key].every((value) => prior[key].includes(value)),
    )
  );
}

function outboundChecks(baseline, current, blocks, supplied) {
  const before = configuredOutbound(baseline.profiles);
  const after = configuredOutbound(current.composed ?? current.profiles);
  const changes = delta(before, after);
  const reference = observedOutbound(current.reference?.outbound);
  const observed = observedOutbound(current.outbound);
  const watched = [...deniedSurfaces, ...privateOutboundSurfaces];
  const approvals = observedOutbound({
    observations: baseline.outboundApprovals,
  }).observations;
  if (supplied) {
    const modelProfiles = new Set([
      'worker',
      'ordinary-employee',
      'technical-employee',
      'allrice-restricted',
    ]);
    for (const [source, proof] of [
      ['reference', reference],
      ['candidate', observed],
    ]) {
      for (const profile of profileNames) {
        const checked = monitored.every((surface) => {
          const seen = proof?.observations.some(
            (item) =>
              item.profile === profile &&
              item.surface === surface &&
              item.state !== 'disabled' &&
              (!(surface === 'model-requests' && modelProfiles.has(profile)) ||
                (item.fields.length > 0 &&
                  item.conditions.length > 0 &&
                  item.destinations.length > 0 &&
                  !item.destinations.includes('unknown'))),
          );
          const outcome = proof?.coverage?.[profile]?.[surface];
          return outcome === 'observed'
            ? seen
            : outcome === 'none' &&
                !seen &&
                !(surface === 'model-requests' && modelProfiles.has(profile));
        });
        if (!checked)
          blocks.push({ code: 'missing-outbound-evidence', profile, source });
      }
    }
    const differences = {
      ...changes.added,
      ...Object.fromEntries(
        entries(changes.changed).map(([id, change]) => [id, change.after]),
      ),
    };
    for (const [id, row] of entries(differences)) {
      if (
        row.profile !== 'upstream-default' &&
        row.state !== 'disabled' &&
        row.surfaces.some((surface) => watched.includes(surface))
      )
        blocks.push({
          code: 'changed-sensitive-outbound-config',
          id,
          surfaces: row.surfaces,
        });
    }
  }
  for (const [source, proof, profiles] of [
    ['reference', reference, current.reference?.profiles],
    ['candidate', observed, current.profiles],
  ]) {
    for (const row of proof?.observations ?? []) {
      const { profile, id, state, surface } = row;
      if (state === 'disabled') continue;
      const isolated = profiles?.[profile];
      const plugins =
        isolated?.evidence === 'isolated-runtime'
          ? isolated.plugins.filter((plugin) => plugin.id === id)
          : [];
      const direct = plugins.find((plugin) => pluginPath(plugin) === id);
      const matching = direct ? [direct] : plugins;
      const inconsistent =
        surface === 'model-requests'
          ? !matching.some((plugin) => plugin.state === 'enabled')
          : matching.length > 0 &&
            matching.every((plugin) => plugin.state === 'disabled');
      if (inconsistent)
        blocks.push({
          code: 'outbound-profile-state-mismatch',
          source,
          profile,
          id,
          surface,
        });
      if (profile === 'upstream-default') continue;
      const labels = observedSurfaces(row);
      const denied = deniedSurfaces.some((key) => labels.has(key));
      const sensitive = privateOutboundSurfaces.some((key) => labels.has(key));
      const approved = approvals.some((prior) => matchesOutbound(row, prior));
      const prior = reference?.observations.some((item) =>
        matchesOutbound(row, item),
      );
      if (
        denied ||
        (sensitive && !approved) ||
        (source === 'reference' &&
          before[`${profile}:${id}`]?.state === 'disabled') ||
        (source === 'candidate' && !prior && !approved)
      )
        blocks.push({
          code: 'unapproved-outbound-surface',
          source,
          profile,
          id,
          surface,
        });
    }
  }
  const observedById = (proof) =>
    Object.fromEntries(
      (proof?.observations ?? []).map((row) => [
        `${row.profile}:${row.surface}:${row.id}:${row.purpose}`,
        row,
      ]),
    );
  return {
    coverageRequired: monitored,
    configured: { before, after, ...changes },
    observed: {
      before: reference,
      after: observed,
      ...delta(observedById(reference), observedById(observed)),
    },
  };
}

function runtimeChecks(baseline, current, blocks, reviews, supplied) {
  const { version, runtime } = current;
  const before = baseline.runtime;
  const after = runtime ?? {};
  const proposedEndpoints = current.diskEndpoints ?? after.endpoints ?? [];
  const endpointChanges = delta(
    Object.fromEntries(before.endpoints.map((row) => [row, true])),
    Object.fromEntries(proposedEndpoints.map((row) => [row, true])),
  );
  const newSensitiveEndpoints = addedSensitivePageEndpoints(
    before.endpoints,
    proposedEndpoints,
  );
  for (const entry of addedPageEndpoints(before.endpoints, proposedEndpoints)) {
    const surface = surfaces(
      entry.endpoint,
      entry.service,
      entry.packageId,
    ).find((key) => deniedSurfaces.includes(key));
    if (surface)
      reviews.push({ code: 'new-restricted-host-endpoint', surface, ...entry });
  }
  for (const entry of newSensitiveEndpoints)
    reviews.push({ code: 'new-sensitive-endpoint', ...entry });
  if (!after.endpoints?.length)
    blocks.push({ code: 'missing-endpoint-inventory' });
  else if (
    current.diskEndpoints &&
    !isDeepStrictEqual(unique(after.endpoints), unique(current.diskEndpoints))
  )
    blocks.push({ code: 'candidate-endpoint-inventory-mismatch' });
  if (proposedEndpoints.length && Object.keys(endpointChanges.removed).length)
    reviews.push({
      code: 'removed-endpoint-contracts',
      count: Object.keys(endpointChanges.removed).length,
    });
  if (Object.keys(before.assets).length !== 5)
    blocks.push({
      code: 'private-asset-baseline-count',
      expected: 5,
      actual: Object.keys(before.assets).length,
    });
  if (!isDeepStrictEqual(Object.keys(before.assets), before.assetTraces))
    blocks.push({
      code: 'private-asset-tracing-mismatch',
      traced: before.assetTraces,
    });
  for (const [key, pinned] of entries(before.assets)) {
    const asset = after.assets?.[key];
    if (
      !asset ||
      asset.package !== pinned.package ||
      asset.path !== pinned.path ||
      !digest.test(asset.sha256) ||
      asset.sha256 !== asset.expectedSha256 ||
      (asset.diskSha256 !== undefined && asset.diskSha256 !== asset.sha256) ||
      !pinned.exports.every((symbol) => asset.exports?.includes(symbol))
    )
      blocks.push({ code: 'private-asset-mismatch', asset: key });
  }
  const declared = (after.privateInterfaces ?? []).map(
    (entry) => entry.upstreamInterface,
  );
  for (const asset of Object.keys(after.assets ?? {}))
    if (!Object.hasOwn(before.assets, asset))
      blocks.push({ code: 'new-private-asset', asset });
  const removedLedgerIds = before.ledger
    .filter(({ id }) => !after.ledger?.some((item) => id === item.id))
    .map(({ id }) => id);
  if (supplied && removedLedgerIds.length)
    blocks.push({
      code: 'unverified-patch-ledger-retirement',
      ids: removedLedgerIds,
    });
  for (const specifier of current.missingPrivateTargets ?? [])
    blocks.push({ code: 'private-subpath-missing', specifier });
  if (
    !Array.isArray(after.privateInterfaces) ||
    !Array.isArray(after.ledger) ||
    !after.compatibility
  )
    blocks.push({ code: 'missing-runtime-contract-evidence' });
  for (const item of after.ledger ?? [])
    if (item.upstreamVersion !== version)
      blocks.push({ code: 'patch-ledger-version-mismatch', id: item.id });
  for (const item of after.privateInterfaces ?? [])
    if (
      item.upstreamVersion !== version ||
      !after.ledger?.some(
        ({ id, path }) => id === item.ledgerId && path === item.adapter,
      ) ||
      !before.privateInterfaces.some(
        ({ upstreamInterface, adapter }) =>
          upstreamInterface === item.upstreamInterface &&
          adapter === item.adapter,
      ) ||
      !current.packages.some(
        (pkg) =>
          item.upstreamInterface.startsWith(pkg.name + '/') &&
          Object.hasOwn(
            pkg.exports ?? {},
            './' + item.upstreamInterface.slice(pkg.name.length + 1),
          ),
      )
    )
      blocks.push({
        code: 'unowned-private-subpath',
        specifier: item.upstreamInterface,
      });
  if (
    after.compatibility?.sessionFormat !==
      before.compatibility.sessionFormat.replace(/@[^@]+$/, '@' + version) ||
    after.compatibility.wireProtocol !== before.compatibility.wireProtocol ||
    !isDeepStrictEqual(
      after.compatibility.securityBoundaries,
      before.compatibility.securityBoundaries,
    ) ||
    before.compatibility.goldenReplay.some(
      (id) => !after.compatibility.goldenReplay?.includes(id),
    )
  )
    blocks.push({ code: 'runtime-compatibility-mismatch' });
  for (const name of artifactNames) {
    const artifact = after.artifacts?.[name];
    const releasePins = (!supplied && artifact?.versions) || [
      artifact?.version,
    ];
    const nodePins = (!supplied && artifact?.nodeVersions) || [
      artifact?.nodeVersion,
    ];
    if (
      !releasePins.length ||
      releasePins.some((pin) => pin !== version) ||
      (['guest', 'person-vm'].includes(name) &&
        (!nodePins.length ||
          nodePins.some((pin) => pin !== guestImage.nodeVersion))) ||
      (supplied && !digest.test(artifact?.sha256))
    )
      blocks.push({ code: 'artifact-pin-mismatch', artifact: name });
  }
  return {
    endpoints: {
      before: before.endpoints,
      after: proposedEndpoints,
      ...endpointChanges,
      newSensitive: newSensitiveEndpoints,
    },
    privateSubpaths: {
      before: before.privateInterfaces,
      after: after.privateInterfaces ?? null,
      declared,
    },
    privateAssets: {
      nextTraces: before.assetTraces,
      before: before.assets,
      after: after.assets ?? null,
      ...delta(before.assets, after.assets ?? {}),
    },
    artifacts: { before: before.artifacts, after: after.artifacts ?? null },
    compatibility: {
      before: before.compatibility,
      after: after.compatibility ?? null,
    },
    patchLedger: { before: before.ledger, after: after.ledger ?? null },
  };
}

const label = (value) =>
  typeof value === 'string' && /^[\w.@/+:-]{1,240}$/.test(value);
const endpoint =
  /^@deepseek-ai\/dsh[\w-]*\t[^\s/]+\/[^\s/]+\t[^\s/]+\t(?:stream|unary)$/;
const object = (value) =>
  value && typeof value === 'object' && !Array.isArray(value);
const metadataNames = (list) =>
  Array.isArray(list) &&
  list.every(
    (value) =>
      typeof value === 'string' && /^[A-Za-z_][\w.-]{0,119}$/.test(value),
  );
const repoPath = (path) =>
  typeof path === 'string' &&
  /^(?:apps|packages|scripts)\/[\w./-]+$/.test(path) &&
  !path.split('/').includes('..');
const labels = (list) =>
  Array.isArray(list) &&
  list.every((value) => typeof value === 'string' && label(value));

const validWebTemplate = (names) =>
  Array.isArray(names) &&
  names.every((name) => packageName.test(name) && isDsh(name)) &&
  names.length === new Set(names).size &&
  webBundles.every((name) => names.includes(name));

const outboundObservation = (row) =>
  profileNames.includes(row?.profile) &&
  metadataNames([row.id, row.purpose]) &&
  monitored.includes(row.surface) &&
  ['enabled', 'disabled', 'conditional'].includes(row.state) &&
  metadataNames(row.fields) &&
  metadataNames(row.conditions) &&
  Array.isArray(row.destinations) &&
  row.destinations.every((value) => typeof value === 'string');

function validateSnapshot(snapshot) {
  const require = (ok, section) => {
    if (!ok) throw new Error(`Invalid candidate snapshot ${section}`);
  };
  require(snapshot?.schemaVersion === 1 &&
    versions.test(snapshot.version), 'schema/version');
  if (snapshot.packages !== undefined) {
    require(Array.isArray(snapshot.packages) &&
      snapshot.packages.every(
        (pkg) =>
          packageName.test(pkg?.name) &&
          versions.test(pkg.version) &&
          packageSections.every(
            (section) =>
              pkg[section] === undefined ||
              (object(pkg[section]) &&
                Object.values(pkg[section]).every(
                  (pin) => typeof pin === 'string',
                )),
          ),
      ), 'packages');
    require(new Set(
      snapshot.packages.map(({ name, version }) => `${name}@${version}`),
    ).size === snapshot.packages.length, 'duplicate packages');
  }
  if (snapshot.bundlePatchSha256 !== undefined)
    require(object(snapshot.bundlePatchSha256) &&
      entries(snapshot.bundlePatchSha256).every(
        ([key, value]) => label(key) && digest.test(value),
      ), 'bundle patch digests');
  if (snapshot.bundlePatches !== undefined)
    require(object(snapshot.bundlePatches) &&
      entries(snapshot.bundlePatches).every(
        ([key, value]) => label(key) && typeof value === 'string',
      ), 'bundle patch bytes');
  if (snapshot.webTemplateBundles !== undefined)
    require(validWebTemplate(
      snapshot.webTemplateBundles,
    ), 'Web template bundles');
  if (snapshot.cordisPatch !== undefined)
    require(typeof snapshot.cordisPatch === 'string', 'Cordis patch bytes');
  if (snapshot.cordisPatchSha256 !== undefined)
    require(digest.test(snapshot.cordisPatchSha256), 'Cordis patch digest');
  if (snapshot.profiles !== undefined) {
    require(object(snapshot.profiles), 'profiles');
    for (const [profile, value] of entries(snapshot.profiles)) {
      require(profileNames.includes(profile) &&
        ['isolated-runtime', 'cordis-composition'].includes(value?.evidence) &&
        Array.isArray(value.plugins) &&
        value.plugins.every(
          (row) =>
            label(row?.id) &&
            label(row.package) &&
            ['enabled', 'disabled', 'conditional'].includes(row.state) &&
            (row.path === undefined || label(row.path)),
        ), 'profile plugin rows');
      require(value.accountGoalEnabled === undefined ||
        typeof value.accountGoalEnabled ===
          'boolean', 'profile launch context');
      require(value.contextSha256 === undefined ||
        digest.test(value.contextSha256), 'profile context digest');
      require(value.emptyCapabilities === undefined ||
        (labels(value.emptyCapabilities) &&
          value.emptyCapabilities.every(
            (key) =>
              capabilityKeys.includes(key) &&
              value.capabilities?.[key]?.length === 0,
          )), 'profile negative capability evidence');
      if (value.capabilities !== undefined) {
        const { tools, promptSha256, ...rest } = value.capabilities;
        require(Array.isArray(tools) &&
          tools.every(
            (tool) => label(tool?.name) && digest.test(tool.schemaSha256),
          ) &&
          Array.isArray(promptSha256) &&
          promptSha256.every((sum) => digest.test(sum)) &&
          capabilityKeys
            .slice(2)
            .every((key) => labels(rest[key])), 'profile capability evidence');
      }
    }
  }
  if (snapshot.outbound !== undefined) {
    const outbound = snapshot.outbound;
    require(object(outbound?.coverage) &&
      entries(outbound.coverage).every(
        ([profile, checked]) =>
          profileNames.includes(profile) &&
          object(checked) &&
          entries(checked).every(
            ([surface, state]) =>
              monitored.includes(surface) &&
              ['observed', 'none'].includes(state),
          ),
      ) &&
      Array.isArray(outbound.observations) &&
      outbound.observations.every(outboundObservation), 'outbound metadata');
    require(new Set(
      outbound.observations.map(
        ({ profile, surface, id, purpose }) =>
          `${profile}:${surface}:${id}:${purpose}`,
      ),
    ).size === outbound.observations.length, 'duplicate outbound observations');
  }
  if (snapshot.runtime?.endpoints !== undefined)
    require(Array.isArray(snapshot.runtime.endpoints) &&
      snapshot.runtime.endpoints.every((row) => endpoint.test(row)) &&
      new Set(snapshot.runtime.endpoints).size ===
        snapshot.runtime.endpoints.length, 'Typert endpoint rows');
  const runtime = snapshot.runtime;
  if (runtime?.assets !== undefined)
    require(object(runtime.assets) &&
      entries(runtime.assets).every(
        ([key, asset]) =>
          object(asset) &&
          key === asset.package + '/' + asset.path &&
          packageName.test(asset.package) &&
          /^lib\/client[\w.-]*\.js$/.test(asset.path) &&
          digest.test(asset.sha256) &&
          digest.test(asset.expectedSha256) &&
          labels(asset.exports),
      ), 'runtime asset identities');
  if (runtime?.privateInterfaces !== undefined)
    require(Array.isArray(runtime.privateInterfaces) &&
      runtime.privateInterfaces.every(
        (item) =>
          label(item?.upstreamInterface) &&
          repoPath(item.adapter) &&
          label(item.ledgerId) &&
          versions.test(item.upstreamVersion),
      ), 'runtime private interfaces');
  if (runtime?.ledger !== undefined)
    require(Array.isArray(runtime.ledger) &&
      runtime.ledger.every(
        (item) =>
          label(item?.id) &&
          repoPath(item.path) &&
          versions.test(item.upstreamVersion),
      ), 'runtime patch ledger');
  if (runtime?.artifacts !== undefined)
    require(object(runtime.artifacts) &&
      entries(runtime.artifacts).every(
        ([name, artifact]) =>
          artifactNames.includes(name) &&
          versions.test(artifact?.version) &&
          digest.test(artifact.sha256) &&
          (artifact.nodeVersion === undefined ||
            versions.test(artifact.nodeVersion)),
      ), 'runtime artifact receipts');
  if (runtime?.compatibility !== undefined)
    require(metadataNames([runtime.compatibility?.wireProtocol]) &&
      /^[a-z][\w.-]+@\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(
        runtime.compatibility.sessionFormat,
      ) &&
      object(runtime.compatibility.securityBoundaries) &&
      entries(runtime.compatibility.securityBoundaries).every(
        ([name, value]) => metadataNames([name]) && typeof value === 'boolean',
      ) &&
      labels(
        runtime.compatibility.goldenReplay,
      ), 'runtime compatibility contract');
}

function runtimeEvidence(runtime) {
  if (!runtime) return;
  const pick = (item, fields) =>
    Object.fromEntries(fields.map((key) => [key, item[key]]));
  const project = (items, fields) => items?.map((item) => pick(item, fields));
  const projectMap = (items, fields) =>
    items &&
    Object.fromEntries(
      entries(items).map(([key, item]) => [key, pick(item, fields)]),
    );
  return {
    endpoints: runtime.endpoints?.slice().sort(),
    privateInterfaces: project(runtime.privateInterfaces, [
      'upstreamInterface',
      'upstreamVersion',
      'adapter',
      'ledgerId',
    ]),
    ledger: project(runtime.ledger, ['id', 'path', 'upstreamVersion']),
    artifacts: projectMap(runtime.artifacts, [
      'version',
      'sha256',
      'nodeVersion',
    ]),
    assets: projectMap(runtime.assets, [
      'package',
      'path',
      'exports',
      'sha256',
      'expectedSha256',
    ]),
    compatibility:
      runtime.compatibility &&
      pick(runtime.compatibility, [
        'wireProtocol',
        'sessionFormat',
        'securityBoundaries',
        'goldenReplay',
      ]),
  };
}

function candidateDependencies(packages, version, issues) {
  const names = new Set(packages.map(({ name }) => name));
  for (const name of webBundles)
    if (!names.has(name))
      issues.push({ code: 'required-package-missing', package: name });
  for (const pkg of packages) {
    if (
      pkg.engines?.node !== undefined &&
      !semver.satisfies(guestImage.nodeVersion, pkg.engines.node)
    )
      issues.push({
        code: 'candidate-node-incompatible',
        package: pkg.name,
        nodeVersion: guestImage.nodeVersion,
      });
    for (const section of packageSections)
      for (const [dependency, range] of entries(pkg[section])) {
        const aliased = aliasTarget(range);
        if (isDsh(aliased ?? '')) {
          issues.push({
            code: 'candidate-dsh-dependency-alias',
            package: pkg.name,
            dependency: aliased,
            section,
          });
          continue;
        }
        if (!isDsh(dependency)) continue;
        if (!semver.satisfies(version, range, { includePrerelease: true }))
          issues.push({
            code: 'candidate-dependency-generation-mismatch',
            package: pkg.name,
            dependency,
            section,
          });
        const optional =
          section === 'optionalDependencies' ||
          pkg.peerDependenciesMeta?.[dependency]?.optional;
        if (!optional && !names.has(dependency))
          issues.push({
            code: 'candidate-dependency-missing',
            package: pkg.name,
            dependency,
            section,
          });
      }
  }
}

async function candidateFacts(path, baseline, root, evidence) {
  const directory = (await stat(path)).isDirectory() ? path : null;
  const workspace =
    directory &&
    (await optional(stat(join(directory, worker, 'distribution.json'))))
      ? directory
      : undefined;
  if (evidence && !directory)
    throw new Error('An evidence file requires a candidate directory');
  const snapshot = evidence
    ? await json(evidence)
    : directory
      ? await optional(json(join(directory, 'precheck-snapshot.json')))
      : await json(path);
  if (snapshot !== undefined) validateSnapshot(snapshot);
  if (snapshot?.reference !== undefined) validateSnapshot(snapshot.reference);
  const packages = directory ? await loadPackages(directory) : [];
  const manifests = packages.map(({ meta }) => meta);
  const versionsFound = unique(
    manifests.filter(({ name }) => isDsh(name)).map(({ version }) => version),
  );
  const version =
    snapshot?.version ?? (versionsFound.length === 1 ? versionsFound[0] : null);
  const issues = [];
  const diskEndpoints =
    workspace && version
      ? await collectPageEndpoints(
          join(workspace, 'node_modules/.pnpm'),
          version,
        )
      : undefined;
  const pluginIssues = [];
  const candidatePackages = directory ? manifests : (snapshot?.packages ?? []);
  const diskPatch = directory
    ? await optional(
        readFile(
          join(directory, workspace ? webPatch : 'cordis.patch.yml'),
          'utf8',
        ),
      )
    : undefined;
  const patchSource = directory ? diskPatch : snapshot?.cordisPatch;
  const patchSha256 = patchSource ? sha256(patchSource) : null;
  const patch = patchSource ? yamlEntries(patchSource) : [];
  const patchEvidence = {
    sha256: patchSha256,
    runtimeSha256: snapshot?.cordisPatchSha256 ?? null,
  };
  if (!patchSha256)
    pluginIssues.push({ code: 'missing-candidate-cordis-patch' });
  if (
    (snapshot && patchEvidence.runtimeSha256 !== patchSha256) ||
    (diskPatch !== undefined &&
      snapshot?.cordisPatch !== undefined &&
      diskPatch !== snapshot.cordisPatch)
  )
    pluginIssues.push({ code: 'candidate-cordis-patch-digest-mismatch' });

  const diskTemplate = await candidateWebTemplate(packages);
  const template = directory ? diskTemplate : snapshot?.webTemplateBundles;
  if (!validWebTemplate(template))
    issues.push({ code: 'candidate-web-template-missing' });
  if (
    diskTemplate &&
    snapshot &&
    !isDeepStrictEqual(diskTemplate, snapshot.webTemplateBundles)
  )
    issues.push({ code: 'candidate-web-template-mismatch' });
  const composition = await composeProfiles(
    directory ? packages : candidatePackages.map((meta) => ({ meta })),
    patch,
    workspace ?? root,
    {
      webTemplateBundles: validWebTemplate(template) ? template : [],
      bundlePatches: directory ? undefined : snapshot?.bundlePatches,
      ...(workspace && { useWorkspaceProfile: true }),
    },
  );
  for (const path of composition.missingBundles)
    issues.push({ code: 'candidate-bundle-layer-missing', path });
  for (const name of unique([
    ...webBundles,
    ...composition.webTemplateBundles,
  ])) {
    const bundle = candidatePackages.find((pkg) => pkg.name === name);
    if (!bundle) continue;
    const paths = bundlePaths(bundle);
    if (!paths.length || !paths.every(validBundlePath)) {
      issues.push({ code: 'candidate-bundle-metadata-missing', package: name });
      continue;
    }
    for (const path of paths) {
      const key = name + '/' + path.slice(2);
      const composed = composition.bundleDigests[key];
      const observed = snapshot?.bundlePatchSha256?.[key];
      const embedded = snapshot?.bundlePatches?.[key];
      if (!composed || (snapshot && !observed))
        issues.push({ code: 'candidate-bundle-evidence-missing', path: key });
      else if (
        (observed && composed !== observed) ||
        (embedded !== undefined && composed !== sha256(embedded))
      )
        issues.push({ code: 'candidate-bundle-digest-mismatch', path: key });
    }
  }
  const runtime = runtimeEvidence(snapshot?.runtime);
  const reference = snapshot?.reference;
  if (
    reference &&
    (reference.version !== baseline.version ||
      reference.distributionCommit !== baseline.installed.commit ||
      reference.cordisPatchSha256 !== baseline.patchSha256 ||
      !isDeepStrictEqual(reference.bundlePatchSha256, baseline.bundleDigests) ||
      !isDeepStrictEqual(
        reference.webTemplateBundles,
        baseline.webTemplateBundles,
      ))
  )
    issues.push({ code: 'reference-distribution-mismatch' });
  candidateDependencies(candidatePackages, version, issues);
  if (
    manifests.length &&
    snapshot?.packages &&
    !isDeepStrictEqual(packageGraph(manifests), packageGraph(snapshot.packages))
  )
    issues.push({ code: 'snapshot-package-graph-mismatch' });
  let assets = runtime?.assets;
  if (packages.length) {
    const disk = await privateAssets(packages, {
      ...baseline.runtime.assets,
      ...assets,
    });
    const reconciled = await Promise.all(
      entries(disk).map(async ([key, file]) => {
        const proof = assets?.[key];
        const pkg = packages.find(({ meta }) => meta.name === file.package);
        const installed =
          pkg && (await optional(stat(join(pkg.directory, 'lib'))));
        return [
          key,
          {
            ...file,
            ...proof,
            sha256: proof?.sha256 ?? null,
            ...(installed && { diskSha256: file.sha256 }),
          },
        ];
      }),
    );
    assets = Object.fromEntries(reconciled);
  }
  return {
    version,
    diskEndpoints,
    packages: candidatePackages,
    profiles: snapshot?.profiles ?? {},
    composed: composition.profiles,
    patch,
    patchEvidence,
    pluginIssues,
    issues,
    bundleDigests: {
      observed: snapshot?.bundlePatchSha256 ?? {},
      disk: composition.diskBundleDigests,
      composed: composition.bundleDigests,
      webTemplateBundles: composition.webTemplateBundles,
    },
    outbound: snapshot?.outbound,
    reference,
    runtime: runtime || assets ? { ...runtime, assets } : undefined,
  };
}

export async function runPrecheck({
  root = repo,
  candidate,
  evidence,
  releaseEvidence,
  out,
} = {}) {
  if (candidate !== undefined && !candidate.trim())
    throw new Error('Candidate path is empty');
  if (evidence && !candidate)
    throw new Error('An evidence file requires a candidate directory');
  const baseline = await currentFacts(resolve(root));
  const current = candidate
    ? await candidateFacts(
        resolve(candidate),
        baseline,
        resolve(root),
        evidence,
      )
    : baseline;
  const supplied = Boolean(candidate);
  const distributionBlocks = [...(current.issues ?? [])];
  if (releaseEvidence) {
    try {
      current.releaseEvidence = await verifyU4ReleaseEvidence({
        releaseEvidence,
        root,
        candidate,
        evidence,
        baseline,
        current,
      });
    } catch (error) {
      distributionBlocks.push({
        code: 'release-evidence-mismatch',
        message: error.message.split('\n', 1)[0],
      });
    }
  }
  const pluginBlocks = [...(current.pluginIssues ?? [])],
    outboundBlocks = [],
    runtimeBlocks = [];
  const pluginReviews = [],
    runtimeReviews = [];
  const before = packageGraph(baseline.packages),
    after = packageGraph(current.packages);
  const installedEvidence =
    baseline.upstream.version === baseline.version &&
    baseline.upstream.commit === baseline.installed.commit &&
    baseline.upstream.sourceArchiveSha256 ===
      baseline.installed.sourceArchiveSha256;
  if (!installedEvidence)
    distributionBlocks.push({ code: 'installed-distribution-pin-mismatch' });
  if (
    !current.version ||
    !Object.keys(after).some(isDsh) ||
    Object.entries(after).some(
      ([name, packages]) =>
        isDsh(name) &&
        packages.some(({ version }) => version !== current.version),
    )
  )
    distributionBlocks.push({ code: 'candidate-single-generation-required' });

  const report = (findings, detail, reviews = []) => ({
    schemaVersion: 1,
    installedVersion: baseline.version,
    candidateVersion: current.version,
    mode: supplied ? 'candidate' : 'installed',
    status: findings.length ? 'blocked' : reviews.length ? 'review' : 'pass',
    findings,
    reviews,
    ...detail,
  });
  const installedComposition = profileView(baseline.profiles);
  const profilesBefore = supplied
    ? profileView(current.reference?.profiles ?? {})
    : installedComposition;
  const profilesAfter = profileView(current.profiles);
  const checks = pluginChecks(
    baseline,
    current,
    pluginBlocks,
    pluginReviews,
    supplied,
  );
  for (const path of baseline.missingBundles)
    pluginBlocks.push({ code: 'installed-bundle-layer-missing', path });
  for (const name of profileNames)
    if (!baseline.profiles[name]?.plugins.length)
      pluginBlocks.push({ code: 'missing-installed-profile', profile: name });
  const outbound = outboundChecks(baseline, current, outboundBlocks, supplied);
  const runtime = runtimeChecks(
    baseline,
    current,
    runtimeBlocks,
    runtimeReviews,
    supplied,
  );
  const reports = {
    'distribution-diff': report(distributionBlocks, {
      ...(current.releaseEvidence && {
        releaseEvidence: current.releaseEvidence,
      }),
      installed: baseline.installed,
      configuredCandidate: baseline.candidate,
      installedLock: baseline.lockInventory,
      workspaceDependencies: baseline.workspaceDependencies,
      bundlePatches: {
        installed: baseline.bundleDigests,
        installedWebTemplateBundles: baseline.webTemplateBundles,
        candidate: supplied ? current.bundleDigests : null,
      },
      packages: { before, after, ...delta(before, after) },
    }),
    'plugin-profile-diff': report(
      pluginBlocks,
      {
        ...checks,
        installedComposition,
        profiles: {
          before: profilesBefore,
          after: profilesAfter,
          ...delta(profilesBefore, profilesAfter),
        },
        candidateComposition:
          supplied && current.composed ? profileView(current.composed) : null,
      },
      pluginReviews,
    ),
    'outbound-surface-diff': report(outboundBlocks, outbound),
    'runtime-contract-diff': report(runtimeBlocks, runtime, runtimeReviews),
  };
  if (out) {
    await mkdir(out, { recursive: true });
    for (const [name, value] of Object.entries(reports))
      await writeFile(
        join(out, name + '.json'),
        JSON.stringify(value, null, 2) + '\n',
      );
  }
  return reports;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const { values } = parseArgs({
      options: {
        baseline: { type: 'string' },
        candidate: { type: 'string' },
        evidence: { type: 'string' },
        'release-evidence': { type: 'string' },
        out: {
          type: 'string',
          default: join(repo, '.local/dsh-upgrade-precheck'),
        },
      },
    });
    if (values.baseline && !values.candidate)
      throw new Error('A separate baseline requires a candidate');
    const reports = await runPrecheck({
      ...values,
      root: values.baseline,
      releaseEvidence: values['release-evidence'],
    });
    for (const [name, { status, findings, reviews }] of Object.entries(reports))
      console.log(
        `${name}.json ${status} (${findings.length} blocking, ${reviews.length} review)`,
      );
    console.log(`Reports: ${resolve(values.out)}`);
    process.exitCode = Number(
      Object.values(reports).some(({ findings }) => findings.length > 0),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
