/**
 * Two-level selector & DAG dependency planner.
 * Supports:
 * - --all
 * - --modules core,base.team,team (top-level ID, exact module.submodule, or alias)
 * - --tag high-risk
 * - --pack allrice.materials-science
 * - --exclude materials.vm-volumes,mobile
 * - --tier fast | full
 */

function parseCsvList(input) {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input.flatMap((item) => parseCsvList(item));
  }
  return String(input)
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
}

function resolveTokenToSubmoduleIds(token, registry) {
  if (registry.modulesById.has(token)) {
    return registry.modulesById.get(token).submodules.map((sub) => sub.id);
  }
  if (registry.submodulesById.has(token)) {
    return [token];
  }
  if (registry.aliases.has(token)) {
    return [registry.aliases.get(token)];
  }
  const knownModules = [...registry.modulesById.keys()].join(', ');
  const knownAliases = [...registry.aliases.keys()].sort().join(', ');
  throw new Error(
    `Unknown selector "${token}". Use a module (${knownModules}), exact submodule (<module>.<submodule>), or alias (${knownAliases}).`,
  );
}

function topoSortIds(ids, registry) {
  const allowed = new Set(ids);
  const visited = new Set();
  const visiting = new Set();
  const ordered = [];

  // Preserve deterministic module order as baseline traversal order.
  const canonicalOrder = registry.modules.flatMap((mod) =>
    mod.submodules.map((sub) => sub.id),
  );
  const startList = canonicalOrder.filter((id) => allowed.has(id));

  function visit(id) {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new Error(`Circular dependency encountered at "${id}"`);
    }
    visiting.add(id);
    const sub = registry.submodulesById.get(id);
    for (const dep of sub?.dependsOn ?? []) {
      if (allowed.has(dep)) visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(id);
  }

  for (const id of startList) {
    visit(id);
  }
  return ordered;
}

export function selectSubmodules(registry, query = {}) {
  const tier = query.tier ?? 'fast';
  if (tier !== 'fast' && tier !== 'full') {
    throw new Error(`Invalid tier "${tier}". Expected "fast" or "full".`);
  }

  const moduleTokens = parseCsvList(query.modules);
  const tagTokens = parseCsvList(query.tags ?? query.tag);
  const packTokens = parseCsvList(query.packs ?? query.pack);
  const excludeTokens = parseCsvList(query.exclude);
  const useAll =
    Boolean(query.all) ||
    (moduleTokens.length === 0 &&
      tagTokens.length === 0 &&
      packTokens.length === 0);

  const selectedSet = new Set();

  if (useAll) {
    for (const mod of registry.modules) {
      for (const sub of mod.submodules) {
        selectedSet.add(sub.id);
      }
    }
  } else {
    for (const token of moduleTokens) {
      for (const id of resolveTokenToSubmoduleIds(token, registry)) {
        selectedSet.add(id);
      }
    }
    for (const tag of tagTokens) {
      const matches = registry.submodulesByTag.get(tag);
      if (!matches || matches.length === 0) {
        throw new Error(`Unknown tag "${tag}".`);
      }
      for (const id of matches) selectedSet.add(id);
    }
    for (const packId of packTokens) {
      const matches = registry.submodulesByPack.get(packId);
      if (!matches || matches.length === 0) {
        throw new Error(
          `Unknown industry pack "${packId}". Known packs: ${[...registry.submodulesByPack.keys()].join(', ') || '(none)'}.`,
        );
      }
      for (const id of matches) selectedSet.add(id);
    }
  }

  const excludedSet = new Set();
  for (const token of excludeTokens) {
    for (const id of resolveTokenToSubmoduleIds(token, registry)) {
      excludedSet.add(id);
      selectedSet.delete(id);
    }
  }

  // Gather transitive setup dependencies that were not explicitly selected.
  const setupSet = new Set();
  function collectDeps(id) {
    const sub = registry.submodulesById.get(id);
    for (const dep of sub?.dependsOn ?? []) {
      if (!selectedSet.has(dep) && !setupSet.has(dep)) {
        setupSet.add(dep);
        collectDeps(dep);
      }
    }
  }
  for (const id of selectedSet) {
    collectDeps(id);
  }

  const setupOrder = topoSortIds([...setupSet], registry);
  const selectedOrder = topoSortIds([...selectedSet], registry);
  const executionOrder = topoSortIds([...setupSet, ...selectedSet], registry);

  const selectedSubmodules = selectedOrder.map((id) =>
    registry.submodulesById.get(id),
  );
  const setupSubmodules = setupOrder.map((id) =>
    registry.submodulesById.get(id),
  );

  let estimatedRawSeconds = 0;
  for (const sub of selectedSubmodules) {
    if (sub.featureGate && tier === 'fast') {
      estimatedRawSeconds += 1;
    } else {
      estimatedRawSeconds += sub.estimatedSeconds?.[tier] ?? 10;
    }
  }

  return {
    tier,
    selectedIds: selectedOrder,
    setupIds: setupOrder,
    excludedIds: [...excludedSet],
    executionOrder,
    selectedSubmodules,
    setupSubmodules,
    estimatedRawSeconds,
  };
}
