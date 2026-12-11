import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SUITE_ROOT = path.resolve(THIS_DIR, '..');
export const DEFAULT_REPO_ROOT = path.resolve(DEFAULT_SUITE_ROOT, '../..');

/**
 * Validates a JSON value against the subset of JSON Schema 2020-12 used by
 * scripts/dev-regression/schema/module.schema.json (zero third-party deps).
 */
export function validateAgainstSchema(value, schema, pointer = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;

  if (schema.type) {
    const actualType = Array.isArray(value)
      ? 'array'
      : value === null
        ? 'null'
        : typeof value;
    if (schema.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        errors.push(`${pointer}: expected integer, got ${actualType}`);
        return errors;
      }
    } else if (actualType !== schema.type) {
      errors.push(`${pointer}: expected ${schema.type}, got ${actualType}`);
      return errors;
    }
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(
      `${pointer}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`,
    );
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(
        `${pointer}: string length ${value.length} < ${schema.minLength}`,
      );
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(
        `${pointer}: string length ${value.length} > ${schema.maxLength}`,
      );
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(
        `${pointer}: value ${JSON.stringify(value)} does not match ${schema.pattern}`,
      );
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${pointer}: ${value} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${pointer}: ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(
        `${pointer}: array length ${value.length} < ${schema.minItems}`,
      );
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        errors.push(
          ...validateAgainstSchema(value[i], schema.items, `${pointer}[${i}]`),
        );
      }
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, req)) {
          errors.push(`${pointer}: missing required property "${req}"`);
        }
      }
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) {
        errors.push(...validateAgainstSchema(v, props[k], `${pointer}.${k}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${pointer}: unexpected property "${k}"`);
      }
    }
  }

  return errors;
}

/**
 * Loads all two-level regression module manifests from modules/<mod>/module.json.
 */
export function loadRegistry(options = {}) {
  const suiteRoot = path.resolve(options.suiteRoot ?? DEFAULT_SUITE_ROOT);
  const modulesDir = path.join(suiteRoot, 'modules');
  if (!fs.existsSync(modulesDir)) {
    throw new Error(`Modules directory not found: ${modulesDir}`);
  }

  const dirs = fs
    .readdirSync(modulesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const modules = [];
  for (const dirName of dirs) {
    const manifestPath = path.join(modulesDir, dirName, 'module.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const moduleDir = path.join(modulesDir, dirName);
    const enrichedSubmodules = (manifest.submodules ?? []).map((sub) => ({
      ...sub,
      moduleId: manifest.id,
      moduleName: manifest.name,
      packId: manifest.packId ?? null,
      entryPath: path.resolve(moduleDir, sub.entry),
    }));
    modules.push({
      ...manifest,
      dirName,
      manifestPath,
      moduleDir,
      submodules: enrichedSubmodules,
    });
  }

  modules.sort(
    (a, b) => (a.order ?? 9999) - (b.order ?? 9999) || a.id.localeCompare(b.id),
  );

  const modulesById = new Map();
  const submodulesById = new Map();
  const aliases = new Map();
  const submodulesByPack = new Map();
  const submodulesByTag = new Map();

  for (const mod of modules) {
    if (modulesById.has(mod.id)) {
      throw new Error(`Duplicate top-level module id: ${mod.id}`);
    }
    modulesById.set(mod.id, mod);

    for (const sub of mod.submodules) {
      if (submodulesById.has(sub.id)) {
        throw new Error(`Duplicate submodule id: ${sub.id}`);
      }
      submodulesById.set(sub.id, sub);

      for (const alias of sub.aliases ?? []) {
        if (aliases.has(alias)) {
          throw new Error(
            `Duplicate alias "${alias}" on ${sub.id} (already owned by ${aliases.get(alias)})`,
          );
        }
        aliases.set(alias, sub.id);
      }

      if (mod.packId) {
        if (!submodulesByPack.has(mod.packId)) {
          submodulesByPack.set(mod.packId, []);
        }
        submodulesByPack.get(mod.packId).push(sub.id);
      }

      for (const tag of sub.tags ?? []) {
        if (!submodulesByTag.has(tag)) {
          submodulesByTag.set(tag, []);
        }
        submodulesByTag.get(tag).push(sub.id);
      }
    }
  }

  return {
    suiteRoot,
    modules,
    modulesById,
    submodulesById,
    aliases,
    submodulesByPack,
    submodulesByTag,
  };
}

function listFilesRecursive(dir, collected = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(fullPath, collected);
    } else {
      collected.push(fullPath);
    }
  }
  return collected;
}

function extractDeclaredCases(sourceText) {
  const ids = [];
  const regex = /\bctx\.case\(\s*(['"`])([a-z][a-z0-9-]{2,72})\1/g;
  for (const match of sourceText.matchAll(regex)) {
    ids.push(match[2]);
  }
  return ids;
}

function detectDependencyCycles(submodulesById) {
  const state = new Map(); // 0/undef=unvisited, 1=visiting, 2=visited
  const cycles = [];

  function dfs(id, trail) {
    state.set(id, 1);
    const sub = submodulesById.get(id);
    for (const dep of sub?.dependsOn ?? []) {
      if (!submodulesById.has(dep)) continue;
      if (state.get(dep) === 1) {
        const start = trail.indexOf(dep);
        cycles.push([...trail.slice(start), dep].join(' -> '));
      } else if (!state.get(dep)) {
        dfs(dep, [...trail, dep]);
      }
    }
    state.set(id, 2);
  }

  for (const id of submodulesById.keys()) {
    if (!state.get(id)) dfs(id, [id]);
  }
  return cycles;
}

const PROTECTED_IDENTITY_TOKENS = ['snowshen', 'hana'];
const FORBIDDEN_BYPASS_PATTERNS = [
  {
    label: 'direct PostgreSQL driver import',
    pattern:
      /from\s+['"](?:pg|postgres)['"]|require\(\s*['"](?:pg|postgres)['"]\s*\)|import\(\s*['"](?:pg|postgres)['"]\s*\)/,
  },
  {
    label: 'direct psql CLI bypass',
    pattern:
      /(?:execFile|execFileSync|spawn|spawnSync|exec|execSync)\(\s*['"`]\s*(?:\/[^\s'"]*\/)?psql(?:\s|['"`])/,
  },
  {
    label: 'direct msb/hdiutil VM CLI bypass',
    pattern:
      /(?:execFile|execFileSync|spawn|spawnSync|exec|execSync)\(\s*['"`]\s*(?:\/[^\s'"]*\/)?(?:msb|hdiutil)(?:\s|['"`])/,
  },
  {
    label: 'direct SQL FOR UPDATE lock mutation',
    pattern: /\bSELECT\b[\s\S]{0,120}\bFOR\s+UPDATE\b/i,
  },
  {
    label: 'hardcoded private key PEM',
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  },
];

/**
 * Runs all 7 static validation checks across scripts/dev-regression/.
 */
export function validateSuite(options = {}) {
  const suiteRoot = path.resolve(options.suiteRoot ?? DEFAULT_SUITE_ROOT);
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const schemaPath = path.join(suiteRoot, 'schema/module.schema.json');
  const errors = [];
  const warnings = [];

  if (!fs.existsSync(schemaPath)) {
    return {
      ok: false,
      errors: [`Missing schema file: ${schemaPath}`],
      warnings,
      stats: { modules: 0, submodules: 0, cases: 0 },
    };
  }

  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  const modulesDir = path.join(suiteRoot, 'modules');
  if (!fs.existsSync(modulesDir)) {
    return {
      ok: false,
      errors: [`Missing modules directory: ${modulesDir}`],
      warnings,
      stats: { modules: 0, submodules: 0, cases: 0 },
    };
  }

  const dirs = fs
    .readdirSync(modulesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const seenModules = new Set();
  const seenSubmodules = new Map();
  const seenAliases = new Map();
  const seenCaseIds = new Map();
  let totalCases = 0;

  for (const dirName of dirs) {
    const manifestPath = path.join(modulesDir, dirName, 'module.json');
    if (!fs.existsSync(manifestPath)) {
      errors.push(`modules/${dirName}: missing module.json`);
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      errors.push(
        `modules/${dirName}/module.json: invalid JSON (${error.message})`,
      );
      continue;
    }

    // Check 1: JSON Schema compliance
    const schemaErrors = validateAgainstSchema(
      manifest,
      schema,
      `modules/${dirName}/module.json`,
    );
    errors.push(...schemaErrors);

    // Check 2: Naming & uniqueness
    if (manifest.id !== dirName) {
      errors.push(
        `modules/${dirName}/module.json: id "${manifest.id}" must match directory "${dirName}"`,
      );
    }
    if (seenModules.has(manifest.id)) {
      errors.push(`Duplicate top-level module id: "${manifest.id}"`);
    }
    seenModules.add(manifest.id);

    for (const sub of manifest.submodules ?? []) {
      if (!String(sub.id ?? '').startsWith(`${manifest.id}.`)) {
        errors.push(
          `modules/${dirName}/module.json: submodule "${sub.id}" must start with "${manifest.id}."`,
        );
      }
      if (seenSubmodules.has(sub.id)) {
        errors.push(`Duplicate submodule id: "${sub.id}"`);
      }
      seenSubmodules.set(sub.id, {
        ...sub,
        moduleId: manifest.id,
        moduleDir: path.join(modulesDir, dirName),
      });

      for (const alias of sub.aliases ?? []) {
        if (seenAliases.has(alias)) {
          errors.push(
            `Alias collision "${alias}": declared in both ${seenAliases.get(alias)} and ${sub.id}`,
          );
        }
        seenAliases.set(alias, sub.id);
      }

      // Check 7: cleanupPolicy mandatory & sane
      if (!sub.cleanupPolicy) {
        errors.push(`${sub.id}: missing mandatory cleanupPolicy`);
      }

      // Check 3: Entry existence, export signature, 1:1 case mapping
      const entryAbs = path.resolve(modulesDir, dirName, sub.entry ?? '');
      if (!fs.existsSync(entryAbs)) {
        errors.push(`${sub.id}: entry file not found (${sub.entry})`);
      } else {
        const entrySource = fs.readFileSync(entryAbs, 'utf8');
        if (!/export\s+async\s+function\s+run\s*\(/.test(entrySource)) {
          errors.push(
            `${sub.id}: entry ${sub.entry} must export "export async function run(ctx)"`,
          );
        }
        const scriptCaseIds = extractDeclaredCases(entrySource);
        const manifestCaseIds = (sub.cases ?? []).map((c) => c.id);
        const scriptSet = new Set(scriptCaseIds);
        const manifestSet = new Set(manifestCaseIds);

        if (scriptSet.size !== scriptCaseIds.length) {
          errors.push(
            `${sub.id}: duplicate ctx.case() registration in ${sub.entry}`,
          );
        }
        if (manifestSet.size !== manifestCaseIds.length) {
          errors.push(`${sub.id}: duplicate case id in module.json`);
        }
        for (const cid of manifestCaseIds) {
          if (!scriptSet.has(cid)) {
            errors.push(
              `${sub.id}: case "${cid}" declared in module.json but missing ctx.case('${cid}', ...) in ${sub.entry}`,
            );
          }
        }
        for (const cid of scriptCaseIds) {
          if (!manifestSet.has(cid)) {
            errors.push(
              `${sub.id}: ctx.case('${cid}', ...) in ${sub.entry} is not declared in module.json`,
            );
          }
        }
      }

      for (const item of sub.cases ?? []) {
        totalCases += 1;
        if (seenCaseIds.has(item.id)) {
          errors.push(
            `Duplicate global case id "${item.id}" in ${seenCaseIds.get(item.id)} and ${sub.id}`,
          );
        }
        seenCaseIds.set(item.id, sub.id);

        // Check 5: Source refs exist for non-gated submodules
        if (!sub.featureGate) {
          for (const ref of item.sourceRefs ?? []) {
            const refAbs = path.resolve(repoRoot, ref);
            if (!fs.existsSync(refAbs)) {
              errors.push(
                `${sub.id}#${item.id}: missing sourceRef "${ref}" in repository`,
              );
            }
          }
        }
      }
    }
  }

  // Ensure aliases do not collide with any moduleId or submoduleId
  for (const [alias, owner] of seenAliases.entries()) {
    if (seenModules.has(alias)) {
      errors.push(
        `Alias "${alias}" on ${owner} conflicts with top-level module id "${alias}"`,
      );
    }
    if (seenSubmodules.has(alias)) {
      errors.push(
        `Alias "${alias}" on ${owner} conflicts with submodule id "${alias}"`,
      );
    }
  }

  // Check 4: DAG dependsOn existence & cycle detection
  for (const [subId, sub] of seenSubmodules.entries()) {
    for (const dep of sub.dependsOn ?? []) {
      if (!seenSubmodules.has(dep)) {
        errors.push(`${subId}: dependsOn unknown submodule "${dep}"`);
      }
      if (dep === subId) {
        errors.push(`${subId}: cannot depend on itself`);
      }
    }
  }
  for (const cycle of detectDependencyCycles(seenSubmodules)) {
    errors.push(`Dependency cycle detected: ${cycle}`);
  }

  // Check 6: Privacy & security static redline scan across suite files
  const allFiles = listFilesRecursive(suiteRoot);
  for (const filePath of allFiles) {
    const rel = path.relative(suiteRoot, filePath).replaceAll('\\', '/');
    if (
      rel.endsWith('.png') ||
      rel.endsWith('.jpg') ||
      rel.endsWith('.pdf') ||
      rel.endsWith('.md') ||
      rel.endsWith('.tmpl')
    ) {
      continue;
    }
    const isTestFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel);
    const isSafetyGuardFile = rel === 'core/sandbox-tenant.mjs';
    const isRegistryValidatorFile = rel === 'core/registry.mjs';
    const content = fs.readFileSync(filePath, 'utf8');

    if (!isTestFile && !isRegistryValidatorFile) {
      for (const { label, pattern } of FORBIDDEN_BYPASS_PATTERNS) {
        if (pattern.test(content)) {
          errors.push(`Security redline in ${rel}: ${label}`);
        }
      }
    }

    if (!isTestFile && !isSafetyGuardFile && !isRegistryValidatorFile) {
      const lowered = content.toLowerCase();
      for (const token of PROTECTED_IDENTITY_TOKENS) {
        if (lowered.includes(token)) {
          errors.push(
            `Privacy redline in ${rel}: forbidden real-colleague identifier "${token}" outside safety guard denylist`,
          );
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      modules: seenModules.size,
      submodules: seenSubmodules.size,
      cases: totalCases,
    },
  };
}
