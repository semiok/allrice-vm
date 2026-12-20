import { legacyRuntimePackageFixture as buildEmployeeRuntimePackage } from '../platform-employees/legacy-runtime-package.fixture.ts';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EmployeeDefinitionSchema,
  EmployeeExecutionSnapshotSchema,
  EmployeeRuntimePackageSchema,
  localCommandToolchainImageV1,
  PlatformEmployeeDefinitionSchema,
  SessionModelSnapshotSchema,
  withEmployeeCustomizationTools,
  allRiceToolManifest,
  employeeToolConfigurationErrors,
  freezeMemoryIndexToolNames,
  type EmployeeDefinition,
} from '@allrice/contracts';
import {
  employeeManifest,
  employeeManifestChecksum,
} from '../employees/employee-config.ts';
import { runtimePackageChecksum } from '../platform-employees/runtime-package.ts';
import { skillBundleChecksum, skillBytesChecksum } from '../skill-bundles.ts';
import {
  personaRuntimePackageChecksum,
  type PersonaRuntimePackagePayload,
} from '../platform-employees/runtime-package-signature.ts';
import {
  assertCurrentEmployeeChatOrigin,
  assertEmployeeRunExecutionBinding,
  checkDshGenerationCompatibility,
  CurrentEmployeeChatOriginSchema,
  EmployeeExecutionSourceSchema,
  EmployeeExecutionSourcePolicySchema,
  employeeExecutionSourceFamily,
  EmployeeRunExecutionBindingSchema,
  freezeEmployeeRunExecutionBinding,
  nativeRootDigest,
  newCurrentEmployeeChatOrigin,
  newNativeGeneration,
  validateEmployeeExecutionSource,
  validateCurrentDeclarativeRuntimePackage,
  type EmployeeExecutionSourceInput,
  type EmployeeRunExecutionBindingInput,
} from './current-execution-binding.ts';

const artifact = `sha256:${'a'.repeat(64)}`;
const timestamp = '2026-10-01T00:00:00.000Z';

it('requires a direct, exact-profile journal replay edge and a proven birth', () => {
  const g2 = 'dsh-0.2.1-rc.2-687f282';
  const rc4 = 'dsh-0.3.0-rc.4-22a53e1';
  const g3 = 'dsh-0.3.0-3333333';
  const g4 = 'dsh-0.4.0-4444444';
  const g5 = 'dsh-0.5.0-5555555';
  for (const profileId of ['restricted', 'account'] as const) {
    const edge = (
      birthGeneration: string,
      runtimeGeneration: string,
      journalContract: number,
    ) => ({
      birthGeneration,
      runtimeGeneration,
      profileId,
      birthJournalContract: journalContract - 1,
      journalContract,
      replayEvidence: artifact,
    });
    const sameContract = { ...edge(rc4, g3, 2), birthJournalContract: 2 };
    const reviews = [
      edge(g2, g3, 2),
      sameContract,
      edge(g3, g4, 3),
      edge(g4, g5, 4),
    ];
    const check = (
      birthGeneration: string | null,
      runtimeGeneration: string,
      journalContract = 2,
    ) =>
      checkDshGenerationCompatibility(
        { birthGeneration, runtimeGeneration, profileId, journalContract },
        reviews,
      );
    expect(check(g2, g3)).toBe('compatible');
    expect(check(rc4, g3)).toBe('compatible');
    expect(check(g3, rc4)).toBe('unreviewed_generation_transition');
    expect(check(rc4, g4, 3)).toBe('unreviewed_generation_transition');
    expect(check(g3, g4, 3)).toBe('compatible');
    expect(check(g4, g3)).toBe('unreviewed_generation_transition');
    expect(check(g3, g5, 4)).toBe('unreviewed_generation_transition');
    expect(check(g3, g4, 2)).toBe('unreviewed_generation_transition');
    expect(
      checkDshGenerationCompatibility(
        {
          birthGeneration: g2,
          runtimeGeneration: g3,
          profileId,
          journalContract: 2,
          journalReadsFrom: 2,
        },
        reviews,
      ),
    ).toBe('unreviewed_generation_transition');
    expect(
      checkDshGenerationCompatibility(
        {
          birthGeneration: g3,
          runtimeGeneration: g4,
          profileId,
          journalContract: 3,
        },
        [{ ...edge(g3, g4, 3), birthJournalContract: 4 }],
      ),
    ).toBe('unreviewed_generation_transition');
    expect(check(null, g4)).toBe('missing_birth_generation');
    expect(check('4.0', g4)).toBe('missing_birth_generation');
    expect(check(randomUUID(), g4)).toBe('missing_birth_generation');
    expect(
      checkDshGenerationCompatibility(
        {
          birthGeneration: g3,
          runtimeGeneration: g4,
          profileId: 'technical',
          journalContract: 3,
        },
        reviews,
      ),
    ).toBe('unreviewed_generation_transition');
  }
});
beforeEach(() => {
  vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', artifact);
});
afterEach(() => vi.unstubAllEnvs());
function definitionOnly(): EmployeeExecutionSourceInput {
  const manifest = employeeManifest({
    key: 'current-binding-fixture',
    name: 'Synthetic binding',
    description: 'Deterministic test fixture only',
    toolNames: ['workspace.skill.read'],
    runtimePolicy: {
      harness: 'dsh',
      provider: 'openai-codex',
      model: 'synthetic',
      reasoningEffort: 'high',
      timeoutMs: 300000,
      fallbackModels: [],
      credentialReference: 'deployment:synthetic',
      baseUrl: null,
    },
    securityPolicy: {
      dataScopes: ['workspace'],
      connectorIdentityModes: [],
      approvalPolicy: 'confirm_side_effects',
      deniedCapabilities: [],
    },
  });
  return {
    employeeVersionId: randomUUID(),
    configChecksum: employeeManifestChecksum(manifest),
    manifest,
  };
}
function reseal(pkg: ReturnType<typeof buildEmployeeRuntimePackage>) {
  // Match the immutable publisher's original field order, including files.
  // A parsed/JSONB object's enumeration order is not its signed payload.
  pkg.checksum = runtimePackageChecksum({
    schemaVersion: pkg.schemaVersion,
    packageVersion: pkg.packageVersion,
    capabilityFingerprint: pkg.capabilityFingerprint,
    files: {
      identityMd: pkg.files.identityMd,
      soulMd: pkg.files.soulMd,
      userMd: pkg.files.userMd,
      agentsMd: pkg.files.agentsMd,
    },
    skills: pkg.skills,
    runtimeManifest: pkg.runtimeManifest,
  });
  return pkg;
}
function fingerprint(pkg: ReturnType<typeof buildEmployeeRuntimePackage>) {
  const p = pkg.runtimeManifest;
  pkg.capabilityFingerprint = runtimePackageChecksum({
    distributionGeneration: p.distributionGeneration,
    provider: p.provider,
    model: p.model,
    tools: [...p.toolNames].sort(),
    skills: pkg.skills.map((skill) => ({
      name: skill.name,
      checksum: skill.checksum,
      requiredToolRefs: [...skill.requiredToolRefs].sort(),
      ...(skill.bundle ? { bundleChecksum: skill.bundle.checksum } : {}),
    })),
    deniedCapabilities: [...p.deniedCapabilities].sort(),
  });
  return reseal(pkg);
}
function packaged(
  generation: string = newNativeGeneration,
  format: 'bundled' | 'plain' | 'empty' = 'bundled',
): EmployeeExecutionSourceInput {
  const input = definitionOnly();
  const manifest = EmployeeDefinitionSchema.parse(input.manifest);
  const content = '# Synthetic task\nRead the reviewed resource.\n';
  const bytes = Buffer.from('synthetic-only\n');
  const bundlePayload = {
    schemaVersion: 1 as const,
    version: '1.0.0',
    contentChecksum: skillBytesChecksum(content),
    sourceRef: 'https://example.test/reviewed-source',
    license: 'Apache-2.0',
    reviewedBy: 'fixture-reviewer',
    resources: [
      {
        path: 'references/rules.txt',
        mediaType: 'text/plain',
        byteLength: bytes.length,
        checksum: skillBytesChecksum(bytes),
        contentBase64: bytes.toString('base64'),
      },
    ],
    dependencies: [
      { kind: 'tool' as const, name: 'workspace.skill.read' },
      {
        kind: 'runtime' as const,
        name: 'node' as const,
        version: '22.23.2' as const,
        imageDigest: localCommandToolchainImageV1,
      },
    ],
  };
  const { harness: unusedHarness, ...modelPolicy } = manifest.runtimePolicy;
  void unusedHarness;
  const definition = PlatformEmployeeDefinitionSchema.parse({
    schemaVersion: 1,
    key: manifest.key,
    name: manifest.name,
    description: manifest.description,
    appearance: manifest.appearance,
    identity: {
      ...manifest.identity,
      expressionStyle: 'structured',
      outputLanguage: 'zh-CN',
    },
    systemPrompt: manifest.systemPrompt,
    modelPolicy,
    capabilities: {
      nativeSkillIds: [],
      workflowRevisionIds: [],
      knowledgeRevisionIds: [],
      toolNames: manifest.capabilityBindings.toolNames,
      connectorRefs: [],
    },
    securityPolicy: { ...manifest.securityPolicy, bridgeAccess: 'none' },
  });
  const pkg = buildEmployeeRuntimePackage({
    revision: 1,
    definition,
    skills:
      format === 'empty'
        ? []
        : [
            {
              id: randomUUID(),
              name: 'synthetic-reference',
              description: 'Synthetic resource fixture',
              content,
              checksum: skillBytesChecksum(content),
              model_invocable: true,
              user_invocable: true,
              required_tool_refs: ['workspace.skill.read'],
              source: 'allrice',
              source_ref: bundlePayload.sourceRef,
              version: bundlePayload.version,
              license: bundlePayload.license,
              review_status: 'reviewed',
              reviewed_by_label: bundlePayload.reviewedBy,
              reviewed_at: new Date(timestamp),
              ...(format === 'bundled'
                ? {
                    bundle: {
                      ...bundlePayload,
                      checksum: skillBundleChecksum(bundlePayload),
                    },
                  }
                : {}),
            },
          ],
  });
  pkg.runtimeManifest.distributionGeneration = generation;
  fingerprint(pkg);
  manifest.runtimePackage = pkg;
  return { ...input, manifest, configChecksum: pkg.checksum };
}
function manifestOf(source: EmployeeExecutionSourceInput): EmployeeDefinition {
  return source.manifest as EmployeeDefinition;
}
function packageOf(source: EmployeeExecutionSourceInput) {
  const pkg = manifestOf(source).runtimePackage!;
  if (pkg.schemaVersion === 3) throw Error('fixture_legacy_package_required');
  return pkg;
}
function jsonbOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonbOrder);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([k, v]) => [k, jsonbOrder(v)]),
    );
  return value;
}
function chat(source = definitionOnly()) {
  const input = {
    organizationId: randomUUID(),
    workspaceId: randomUUID(),
    ownerId: randomUUID(),
    sessionId: randomUUID(),
    source,
  };
  return { input, origin: newCurrentEmployeeChatOrigin(input) };
}
function run(
  source = definitionOnly(),
  existing = chat(source),
): EmployeeRunExecutionBindingInput {
  const manifest = EmployeeDefinitionSchema.parse(source.manifest);
  const scope = {
    organizationId: existing.input.organizationId,
    workspaceId: existing.input.workspaceId,
    ownerId: existing.input.ownerId,
    sessionId: existing.input.sessionId,
    runId: randomUUID(),
  };
  const executionSnapshot = EmployeeExecutionSnapshotSchema.parse({
    schemaVersion: 2,
    employee: {
      id: randomUUID(),
      key: manifest.key,
      versionId: source.employeeVersionId,
      revision: 1,
      definitionChecksum: source.configChecksum,
      definition: manifest,
    },
    assignment: {
      id: randomUUID(),
      userId: scope.ownerId,
      assignedBy: null,
      assignedAt: timestamp,
    },
    runtimePolicy: manifest.runtimePolicy,
    capabilitySnapshot: {
      declaredCapabilities: manifest.capabilities,
      grantedCapabilities: manifest.capabilities.filter(
        (item) => !manifest.securityPolicy.deniedCapabilities.includes(item),
      ),
      bindings: manifest.capabilityBindings,
      skillBindings: [],
      agentSkills: [],
      workflows: [],
      knowledge: [],
      resolvedForActorId: scope.ownerId,
    },
    tenantContext: {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      actorId: scope.ownerId,
      policySnapshotId: randomUUID(),
    },
    userProfile: { schemaVersion: 1, displayName: null, preferences: {} },
    createdAt: timestamp,
  });
  return { origin: existing.origin, scope, source, executionSnapshot };
}

describe('current employee source policy: immutable original identities', () => {
  it('the standard Rice publication declares only current tools', async () => {
    const standard = PlatformEmployeeDefinitionSchema.parse(
      JSON.parse(
        await readFile(
          new URL('../../../../scripts/m1/rice-standard.json', import.meta.url),
          'utf8',
        ),
      ),
    );
    const known = new Set<string>(
      allRiceToolManifest.map((tool) => tool.canonicalName),
    );
    for (const name of [
      ...standard.capabilities.toolNames,
      ...(standard.capabilities.explicitToolNames ?? []),
    ])
      expect(known.has(name), name).toBe(true);
    expect(employeeToolConfigurationErrors(standard)).toEqual([]);
  });

  it.each(['definition', 'plain', 'bundled'] as const)(
    'reads signed pre-A2 %s declarations without granting retired memory tools',
    (format) => {
      // Original publication bytes: the names were valid before A2 removed
      // their catalog entries. Do not repair or re-sign them in the reader.
      const retired = ['workspace.memory.search', 'workspace.experience.read'];
      const source =
        format === 'definition'
          ? definitionOnly()
          : packaged(newNativeGeneration, format);
      const manifest = manifestOf(source);
      manifest.capabilityBindings.toolNames.push(...retired);
      if (manifest.runtimePackage) {
        const pkg = packageOf(source);
        pkg.runtimeManifest.toolNames.push(...retired);
        pkg.skills[0]!.requiredToolRefs.push(...retired);
        const bundle = pkg.skills[0]!.bundle;
        if (bundle) {
          bundle.dependencies.push(
            ...retired.map((name) => ({ kind: 'tool' as const, name })),
          );
          const { checksum: _checksum, ...payload } = bundle;
          void _checksum;
          bundle.checksum = skillBundleChecksum(payload);
        }
        fingerprint(pkg);
        source.configChecksum = pkg.checksum;
      } else source.configChecksum = employeeManifestChecksum(manifest);
      const original = structuredClone(source);
      const existing = chat(source);
      const input = run(source, existing);
      const snapshot = EmployeeExecutionSnapshotSchema.parse(
        input.executionSnapshot,
      );
      snapshot.capabilitySnapshot.bindings.toolNames =
        freezeMemoryIndexToolNames(
          snapshot.capabilitySnapshot.bindings.toolNames,
          snapshot.capabilitySnapshot.grantedCapabilities,
          undefined,
        );
      input.executionSnapshot = snapshot;
      const binding = freezeEmployeeRunExecutionBinding(input);
      expect(binding.source).toEqual(existing.origin.birthSource);
      expect(assertEmployeeRunExecutionBinding(binding, input)).toEqual(
        binding,
      );
      expect(source).toEqual(original);
      const unknown = structuredClone(source);
      manifestOf(unknown).capabilityBindings.toolNames.push(
        'unknown.never_registered',
      );
      if (manifestOf(unknown).runtimePackage) {
        const pkg = packageOf(unknown);
        pkg.runtimeManifest.toolNames.push('unknown.never_registered');
        fingerprint(pkg);
        unknown.configChecksum = pkg.checksum;
      } else
        unknown.configChecksum = employeeManifestChecksum(manifestOf(unknown));
      expect(() => validateEmployeeExecutionSource(unknown)).toThrow(
        'CURRENT_EXECUTION_SOURCE_TOOL_INVALID',
      );
      for (const name of [...retired, 'workspace.memory.read'])
        expect(snapshot.capabilitySnapshot.bindings.toolNames).not.toContain(
          name,
        );

      snapshot.capabilitySnapshot.bindings.toolNames.push(retired[0]!);
      expect(() => freezeEmployeeRunExecutionBinding(input)).toThrow(
        'CURRENT_EMPLOYEE_EXECUTION_RETIRED_TOOL',
      );
    },
  );

  it.each([null, newNativeGeneration])(
    'validates original source %s without rewriting it or fabricating a package',
    (generation) => {
      const input =
        generation === null ? definitionOnly() : packaged(generation);
      const before = structuredClone(input);
      const { source, sourcePolicy } = validateEmployeeExecutionSource(input);
      expect(input).toEqual(before);
      expect(source).toMatchObject({
        employeeVersionId: input.employeeVersionId,
        configChecksum: input.configChecksum,
        manifestDigest: nativeRootDigest(input.manifest),
        declaredGeneration: generation,
        packageSchema: generation === null ? null : 2,
        packageChecksum: generation === null ? null : input.configChecksum,
      });
      expect(sourcePolicy.variant).toBe(
        generation === null
          ? 'definition_only'
          : generation === newNativeGeneration
            ? 'current_published_package_v2'
            : 'legacy_published_package_v2',
      );
      expect(chat(input).origin.artifactId).toBe(artifact);
      expect(chat(input).origin.distributionGeneration).toBe(
        newNativeGeneration,
      );
    },
  );
  it.each([
    [newNativeGeneration, 'plain'],
    [newNativeGeneration, 'empty'],
  ] as const)(
    'accepts real schema1 builder output for %s / %s with immutable provenance and current execution',
    (generation, format) => {
      const input = packaged(generation, format),
        before = structuredClone(input),
        pkg = packageOf(input);
      expect(pkg.schemaVersion).toBe(1);
      expect(pkg.skills).toHaveLength(format === 'plain' ? 1 : 0);
      expect(pkg.skills.every((skill) => skill.bundle === undefined)).toBe(
        true,
      );
      const validated = validateEmployeeExecutionSource(input);
      expect(validated.source).toMatchObject({
        employeeVersionId: input.employeeVersionId,
        configChecksum: input.configChecksum,
        manifestDigest: nativeRootDigest(input.manifest),
        declaredGeneration: generation,
        packageSchema: 1,
        packageChecksum: pkg.checksum,
      });
      expect(validated.sourcePolicy.variant).toBe(
        generation === newNativeGeneration
          ? 'current_published_package_v1'
          : 'legacy_published_package_v1',
      );
      expect(
        validateEmployeeExecutionSource({
          ...input,
          manifest: jsonbOrder(input.manifest),
        }),
      ).toEqual(validated);
      const birth = chat(input),
        execution = run(input, birth),
        binding = freezeEmployeeRunExecutionBinding(execution);
      expect(birth.origin.birthSource).toEqual(validated.source);
      expect(binding.execution).toEqual({
        artifactId: artifact,
        generation: newNativeGeneration,
        profileId: 'restricted',
      });
      expect(assertEmployeeRunExecutionBinding(binding, execution)).toEqual(
        binding,
      );
      expect(input).toEqual(before);
    },
  );
  it.each([false, true])(
    'keeps config/package checksums valid after JSONB object key reorder (packaged %s)',
    (hasPackage) => {
      const input = hasPackage
        ? packaged(newNativeGeneration)
        : definitionOnly();
      expect(
        validateEmployeeExecutionSource({
          ...input,
          manifest: jsonbOrder(input.manifest),
        }),
      ).toEqual(validateEmployeeExecutionSource(input));
    },
  );
  it('distinguishes canonical raw missing package from explicit null without creating content', () => {
    const input = definitionOnly(),
      raw = { ...manifestOf(input) };
    delete (raw as Partial<EmployeeDefinition>).runtimePackage;
    const left = validateEmployeeExecutionSource(input),
      right = validateEmployeeExecutionSource({ ...input, manifest: raw });
    expect(left.sourcePolicy).toEqual(right.sourcePolicy);
    expect(left.source.manifestDigest).not.toBe(right.source.manifestDigest);
    expect(right.source.packageChecksum).toBeNull();
    expect(right.source.configChecksum).toBe(input.configChecksum);
  });
  it('does not accept a forged config hash or silently discard unknown source keys', () => {
    const input = definitionOnly();
    expect(() =>
      validateEmployeeExecutionSource({ ...input, configChecksum: artifact }),
    ).toThrow('CHECKSUM_MISMATCH');
    expect(() =>
      validateEmployeeExecutionSource({
        ...input,
        manifest: { ...manifestOf(input), executable: '/host/path' },
      }),
    ).toThrow();
    expect(() =>
      validateEmployeeExecutionSource({
        ...input,
        manifest: { ...manifestOf(input), schemaVersion: 1 },
      }),
    ).toThrow();
  });
  it('rejects schema1 packages containing resource bundles even when validly rehashed', () => {
    const source = packaged();
    packageOf(source).schemaVersion = 1;
    source.configChecksum = reseal(packageOf(source)).checksum;
    expect(() => validateEmployeeExecutionSource(source)).toThrow(
      'legacy_package_contains_bundle',
    );
  });
  it.each(['bundled', 'plain', 'empty'] as const)(
    'rejects an unreviewed generation in a validly rehashed %s package',
    (format) => {
      expect(() =>
        validateEmployeeExecutionSource(packaged('dsh-unreviewed', format)),
      ).toThrow('GENERATION_UNSUPPORTED');
    },
  );
  it.each(['bundled', 'plain', 'empty'] as const)(
    'requires the original %s package hash, declaration and capability fingerprint to agree',
    (format) => {
      const hash = packaged(newNativeGeneration, format);
      manifestOf(hash).runtimePackage!.checksum = artifact;
      hash.configChecksum = artifact;
      expect(() => validateEmployeeExecutionSource(hash)).toThrow(
        'CHECKSUM_MISMATCH',
      );
      const declaration = packaged(newNativeGeneration, format);
      manifestOf(declaration).capabilityBindings.toolNames = [];
      expect(() => validateEmployeeExecutionSource(declaration)).toThrow(
        'DECLARATION_MISMATCH',
      );
      const capability = packaged(newNativeGeneration, format);
      packageOf(capability).capabilityFingerprint = artifact;
      capability.configChecksum = reseal(packageOf(capability)).checksum;
      expect(() => validateEmployeeExecutionSource(capability)).toThrow(
        'CAPABILITY_FINGERPRINT_MISMATCH',
      );
    },
  );
  it.each(['content', 'governance', 'unknown-tool'] as const)(
    'rejects schema1 plain-skill %s tampering after resealing its outer package',
    (change) => {
      const input = packaged(newNativeGeneration, 'plain'),
        pkg = packageOf(input);
      if (change === 'content') pkg.skills[0]!.content += 'unreviewed change';
      if (change === 'governance')
        pkg.runtimeManifest.skillGovernance[0]!.name = 'wrong-source';
      if (change === 'unknown-tool')
        pkg.skills[0]!.requiredToolRefs = ['workspace.not-a-real-tool'];
      input.configChecksum = fingerprint(pkg).checksum;
      expect(() => validateEmployeeExecutionSource(input)).toThrow();
    },
  );
  it.each([
    'unknown-tool',
    'bad-resource',
    'bad-runtime',
    'bad-governance',
    'bad-path',
  ] as const)('rejects %s even with a resigned outer package', (change) => {
    const input = packaged(),
      pkg = packageOf(input),
      skill = pkg.skills[0]!,
      bundle = skill.bundle!;
    if (change === 'unknown-tool')
      skill.requiredToolRefs = ['workspace.not-a-real-tool'];
    if (change === 'bad-resource')
      bundle.resources[0]!.contentBase64 =
        Buffer.from('changed').toString('base64');
    if (change === 'bad-runtime')
      bundle.dependencies = [
        {
          kind: 'runtime',
          name: 'node',
          version: '22.23.2',
          imageDigest: artifact,
        },
      ];
    if (change === 'bad-governance')
      pkg.runtimeManifest.skillGovernance[0]!.name = 'other-name';
    if (change === 'bad-path')
      bundle.resources[0]!.path = 'references/../private';
    const { checksum: unused, ...payload } = bundle;
    void unused;
    bundle.checksum = skillBundleChecksum(payload);
    input.configChecksum = fingerprint(pkg).checksum;
    expect(() => validateEmployeeExecutionSource(input)).toThrow();
  });
  it('rejects duplicate skill/governance identities instead of picking the first match', () => {
    const input = packaged(),
      pkg = packageOf(input);
    pkg.runtimeManifest.skillGovernance.push(
      structuredClone(pkg.runtimeManifest.skillGovernance[0]!),
    );
    input.configChecksum = reseal(pkg).checksum;
    expect(() => validateEmployeeExecutionSource(input)).toThrow(
      'GOVERNANCE_INVALID',
    );
  });
});

describe('current employee v2 birth and per-Run binding', () => {
  it.each(['definition', 'plain', 'bundled'] as const)(
    'rejects a rehashed replacement for the original %s birth source',
    (format) => {
      const source =
        format === 'definition'
          ? definitionOnly()
          : packaged(newNativeGeneration, format);
      const { input, origin } = chat(source);
      const changed = structuredClone(source);
      manifestOf(changed).systemPrompt += '\nChanged after birth.';
      if (format === 'definition')
        changed.configChecksum = employeeManifestChecksum(manifestOf(changed));
      else {
        packageOf(changed).files.agentsMd += '\nChanged after birth.';
        changed.configChecksum = reseal(packageOf(changed)).checksum;
      }
      expect(() =>
        assertCurrentEmployeeChatOrigin(origin, {
          ...input,
          source: changed,
        }),
      ).toThrow('CURRENT_EMPLOYEE_ORIGIN_SOURCE_MISMATCH');
      expect(assertCurrentEmployeeChatOrigin(origin, input)).toEqual(origin);
    },
  );
  it.each(['assistant.delegate', 'unknown.never_registered'])(
    'does not grant %s through a new birth or Run binding',
    (tool) => {
      const source = definitionOnly();
      const original = chat(source);
      manifestOf(source).capabilityBindings.toolNames.push(tool);
      source.configChecksum = employeeManifestChecksum(manifestOf(source));
      expect(() => chat(source)).toThrow(
        'CURRENT_EXECUTION_SOURCE_TOOL_INVALID',
      );
      expect(() =>
        freezeEmployeeRunExecutionBinding(run(source, original)),
      ).toThrow('CURRENT_EXECUTION_SOURCE_TOOL_INVALID');
    },
  );
  it.each(['primary-missing', 'primary-malformed'] as const)(
    'requires the exact release primary: %s',
    (change) => {
      vi.stubEnv(
        'ALLRICE_DSH_NATIVE_ARTIFACT_ID',
        change === 'primary-missing' ? undefined : 'sha256:not-a-digest',
      );
      expect(() => chat()).toThrow();
    },
  );
  // MET-221: the birth records this release's primary as provenance only; the
  // retired new-root ID is neither read nor required.
  it.each([undefined, `sha256:${'b'.repeat(64)}`])(
    'records only the release primary as birth provenance (retired new-root ID %s)',
    (retired) => {
      vi.stubEnv('ALLRICE_DSH_NEW_ROOT_ARTIFACT_ID', retired);
      expect(chat().origin.artifactId).toBe(artifact);
      expect(
        freezeEmployeeRunExecutionBinding(run()).execution.artifactId,
      ).toBe(artifact);
    },
  );
  it('keeps a birth source immutable and validates original scope and provenance', () => {
    const { input, origin } = chat(packaged(newNativeGeneration));
    expect(assertCurrentEmployeeChatOrigin(jsonbOrder(origin), input)).toEqual(
      origin,
    );
    expect(() =>
      assertCurrentEmployeeChatOrigin(origin, {
        ...input,
        ownerId: randomUUID(),
      }),
    ).toThrow('SOURCE_MISMATCH');
    expect(() =>
      assertCurrentEmployeeChatOrigin(origin, {
        ...input,
        source: { ...input.source, employeeVersionId: randomUUID() },
      }),
    ).toThrow('SOURCE_MISMATCH');
    expect(() =>
      CurrentEmployeeChatOriginSchema.parse({
        ...origin,
        frozenIdentity: { kind: 'employee_package', checksum: artifact },
      }),
    ).toThrow();
    expect(() =>
      CurrentEmployeeChatOriginSchema.parse({
        ...origin,
        sourcePolicy: { ...origin.sourcePolicy, digest: artifact },
      }),
    ).toThrow();
    expect(() =>
      CurrentEmployeeChatOriginSchema.parse({
        ...origin,
        birthSource: { ...origin.birthSource, configChecksum: artifact },
      }),
    ).toThrow('CHECKSUM_MISMATCH');
  });
  it('allows all reviewed source formats on later Runs without changing the birth tuple/source', () => {
    const birth = chat(packaged(newNativeGeneration)),
      original = structuredClone(birth.origin);
    for (const source of [
      definitionOnly(),
      packaged(),
      packaged(newNativeGeneration),
      packaged(newNativeGeneration, 'plain'),
      packaged(newNativeGeneration, 'empty'),
      packaged(newNativeGeneration, 'plain'),
      packaged(newNativeGeneration, 'empty'),
    ]) {
      const input = run(source, birth),
        binding = freezeEmployeeRunExecutionBinding(input);
      expect(binding.source.employeeVersionId).toBe(source.employeeVersionId);
      expect(binding.execution.artifactId).toBe(original.artifactId);
      expect(binding.originDigest).toBe(nativeRootDigest(original));
      expect(binding.sourcePolicy.family).toBe(original.sourcePolicy.family);
      expect(
        assertEmployeeRunExecutionBinding(jsonbOrder(binding), input),
      ).toEqual(binding);
    }
    expect(birth.origin).toEqual(original);
  });
  it('binds actual Run scope and snapshot but keeps policy/execution reusable across Runs', () => {
    const input = run(),
      first = freezeEmployeeRunExecutionBinding(input);
    const second = freezeEmployeeRunExecutionBinding({
      ...input,
      scope: { ...input.scope, runId: randomUUID() },
    });
    expect(first.digest).not.toBe(second.digest);
    expect(first.sourcePolicy).toEqual(second.sourcePolicy);
    expect(first.execution).toEqual(second.execution);
    expect(first.source).toEqual(second.source);
    expect(() =>
      assertEmployeeRunExecutionBinding(first, {
        ...input,
        scope: second.scope,
      }),
    ).toThrow('BINDING_MISMATCH');
  });
  it('preserves an independently frozen model selection without rewriting the original source model', () => {
    const input = run(packaged(newNativeGeneration));
    const original = freezeEmployeeRunExecutionBinding(input);
    const snapshot = EmployeeExecutionSnapshotSchema.parse(
      input.executionSnapshot,
    );
    const modelSnapshot = SessionModelSnapshotSchema.parse({
      schemaVersion: 1,
      sessionId: input.scope.sessionId,
      employeeId: snapshot.employee.id,
      policyRevision: 2,
      connectionId: randomUUID(),
      modelCatalogEntryId: randomUUID(),
      harness: 'dsh',
      provider: 'openai-compatible',
      authMode: 'api_key',
      model: 'synthetic-selected-model',
      reasoningEffort: 'low',
      credentialReference: 'deployment:synthetic-selection',
      baseUrl: 'https://example.test/model',
      fallbackPolicy: 'disabled',
      fallbackTargets: [],
      frozenAt: timestamp,
    });
    const updated = {
      ...input,
      executionSnapshot: {
        ...snapshot,
        runtimePolicy: {
          ...snapshot.runtimePolicy,
          provider: modelSnapshot.provider,
          model: modelSnapshot.model,
          reasoningEffort: modelSnapshot.reasoningEffort,
          credentialReference: modelSnapshot.credentialReference,
          baseUrl: modelSnapshot.baseUrl,
        },
        modelSnapshot,
      },
    };
    const frozen = freezeEmployeeRunExecutionBinding(updated);
    expect(frozen.source).toEqual(original.source);
    expect(frozen.execution).toEqual(original.execution);
    expect(frozen.executionSnapshotDigest).not.toBe(
      original.executionSnapshotDigest,
    );
    expect(assertEmployeeRunExecutionBinding(frozen, updated)).toEqual(frozen);
    expect(packageOf(input.source).runtimeManifest.model).toBe('synthetic');
    expect(() => assertEmployeeRunExecutionBinding(original, updated)).toThrow(
      'BINDING_MISMATCH',
    );
  });
  it('preserves narrowed grants and server-frozen intrinsic tools and personal skill pins', () => {
    const input = run();
    const original = freezeEmployeeRunExecutionBinding(input);
    const snapshot = EmployeeExecutionSnapshotSchema.parse(
      input.executionSnapshot,
    );
    const grantedCapabilities = [
      'model:invoke',
      'storage:read',
      'storage:write',
    ] as const;
    const instanceId = randomUUID();
    const personalIndex = {
      schemaVersion: 1,
      instanceId,
      skills: [
        {
          organizationId: input.scope.organizationId,
          ownerId: input.scope.ownerId,
          instanceId,
          installationId: randomUUID(),
          versionId: randomUUID(),
          bindingId: randomUUID(),
          bindingEpoch: 1,
          definitionChecksum: nativeRootDigest({ synthetic: 'personal-skill' }),
        },
      ],
    };
    const toolNames = withEmployeeCustomizationTools(
      snapshot.capabilitySnapshot.bindings.toolNames,
      grantedCapabilities,
      'custom',
    );
    expect(
      toolNames.filter((name) => name.startsWith('workspace.employee.method.')),
    ).toEqual([]);
    const updated = {
      ...input,
      executionSnapshot: {
        ...snapshot,
        personalSkills: {
          ...personalIndex,
          checksum: nativeRootDigest(personalIndex),
        },
        capabilitySnapshot: {
          ...snapshot.capabilitySnapshot,
          grantedCapabilities: [...grantedCapabilities],
          bindings: { ...snapshot.capabilitySnapshot.bindings, toolNames },
        },
      },
    };
    const frozen = freezeEmployeeRunExecutionBinding(updated);
    expect(frozen.source).toEqual(original.source);
    expect(frozen.sourcePolicy).toEqual(original.sourcePolicy);
    expect(frozen.executionSnapshotDigest).not.toBe(
      original.executionSnapshotDigest,
    );
    expect(assertEmployeeRunExecutionBinding(frozen, updated)).toEqual(frozen);
    expect(() => assertEmployeeRunExecutionBinding(original, updated)).toThrow(
      'BINDING_MISMATCH',
    );
  });
  it.each(['organizationId', 'workspaceId', 'ownerId', 'sessionId'] as const)(
    'rejects foreign %s before returning a binding',
    (key) => {
      const input = run();
      expect(() =>
        freezeEmployeeRunExecutionBinding({
          ...input,
          scope: { ...input.scope, [key]: randomUUID() },
        }),
      ).toThrow('SCOPE_MISMATCH');
    },
  );
  it.each(['source', 'tuple', 'policy', 'snapshot', 'scope'] as const)(
    'rejects tampered %s even after recomputing the outer digest',
    (key) => {
      const input = run(),
        binding = freezeEmployeeRunExecutionBinding(input);
      if (key === 'source') binding.source.employeeVersionId = randomUUID();
      if (key === 'tuple')
        binding.execution.artifactId = `sha256:${'b'.repeat(64)}`;
      if (key === 'policy') binding.sourcePolicy.digest = artifact;
      if (key === 'snapshot') binding.executionSnapshotDigest = artifact;
      if (key === 'scope') binding.scope.runId = randomUUID();
      const { digest: unused, ...payload } = binding;
      void unused;
      binding.digest = nativeRootDigest(payload);
      expect(() => assertEmployeeRunExecutionBinding(binding, input)).toThrow();
    },
  );
  it('refuses missing bindings and NULL/v1 origins rather than inventing current ownership', () => {
    const input = run();
    expect(() => assertEmployeeRunExecutionBinding(null, input)).toThrow();
    expect(() =>
      freezeEmployeeRunExecutionBinding({ ...input, origin: null }),
    ).toThrow();
    expect(() =>
      freezeEmployeeRunExecutionBinding({
        ...input,
        origin: { ...(input.origin as object), schemaVersion: 1 },
      }),
    ).toThrow();
    expect(() => EmployeeRunExecutionBindingSchema.parse({})).toThrow();
  });
  it.each(['definition', 'plain', 'empty'] as const)(
    'rejects a changed frozen definition, foreign actor, or augmented grants for %s',
    (format) => {
      const source =
        format === 'definition'
          ? definitionOnly()
          : packaged(newNativeGeneration, format);
      const input = run(source);
      const original = EmployeeExecutionSnapshotSchema.parse(
        input.executionSnapshot,
      );
      expect(() =>
        freezeEmployeeRunExecutionBinding({
          ...input,
          executionSnapshot: {
            ...original,
            employee: { ...original.employee, definitionChecksum: artifact },
          },
        }),
      ).toThrow('SNAPSHOT_SOURCE_MISMATCH');
      expect(() =>
        freezeEmployeeRunExecutionBinding({
          ...input,
          executionSnapshot: {
            ...original,
            tenantContext: { ...original.tenantContext, actorId: randomUUID() },
          },
        }),
      ).toThrow('SCOPE_MISMATCH');
      manifestOf(source).securityPolicy.deniedCapabilities = ['secret:use'];
      if (format === 'definition')
        source.configChecksum = employeeManifestChecksum(manifestOf(source));
      else {
        packageOf(source).runtimeManifest.deniedCapabilities = ['secret:use'];
        source.configChecksum = fingerprint(packageOf(source)).checksum;
      }
      const denied = run(source),
        snap = EmployeeExecutionSnapshotSchema.parse(denied.executionSnapshot);
      expect(() =>
        freezeEmployeeRunExecutionBinding({
          ...denied,
          executionSnapshot: {
            ...snap,
            capabilitySnapshot: {
              ...snap.capabilitySnapshot,
              grantedCapabilities: ['secret:use'],
            },
          },
        }),
      ).toThrow('CAPABILITIES_MISMATCH');
    },
  );
  it('does not silently retarget a persisted origin when deployment approval changes', () => {
    const input = run(),
      binding = freezeEmployeeRunExecutionBinding(input);
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', `sha256:${'b'.repeat(64)}`);
    expect(
      assertEmployeeRunExecutionBinding(binding, input).execution.artifactId,
    ).toBe(artifact);
  });
});

// These are synthetic binding-contract checks, not artifact approval or actual
// native history compatibility. No registry installation or native process.

describe('PERSONA package declaration readiness', () => {
  function personaSource() {
    const input = packaged(newNativeGeneration, 'bundled');
    const manifest = manifestOf(input);
    const legacy = packageOf(input);
    const { instructionPrecedence, ...runtimeManifest } =
      legacy.runtimeManifest;
    void instructionPrecedence;
    const payload = {
      schemaVersion: 3,
      packageVersion: legacy.packageVersion,
      capabilityFingerprint: legacy.capabilityFingerprint,
      foundation: manifest.personaSource!.foundation,
      platformPolicy: manifest.personaSource!.platformPolicy,
      skills: legacy.skills,
      runtimeManifest,
    } satisfies PersonaRuntimePackagePayload;
    const pkg = EmployeeRuntimePackageSchema.parse({
      ...payload,
      checksum: personaRuntimePackageChecksum(payload),
    });
    if (pkg.schemaVersion !== 3)
      throw Error('fixture_persona_package_required');
    manifest.runtimePackage = pkg;
    input.configChecksum = pkg.checksum;
    return { input, manifest, pkg };
  }

  it('issues schema-3 sources only after checking declarations, resources and the clean projection', () => {
    const { input, manifest, pkg } = personaSource();
    const before = structuredClone(input);
    expect(
      validateCurrentDeclarativeRuntimePackage({
        runtimePackage: pkg,
        expectedChecksum: pkg.checksum,
        declaration: {
          provider: manifest.runtimePolicy.provider,
          model: manifest.runtimePolicy.model,
          toolNames: manifest.capabilityBindings.toolNames,
          deniedCapabilities: manifest.securityPolicy.deniedCapabilities,
        },
      }),
    ).toEqual(pkg.skills);
    expect(validateEmployeeExecutionSource(input).source.packageSchema).toBe(3);
    expect(chat(input).origin.birthSource.packageSchema).toBe(3);
    manifest.systemPrompt += '\nsubstituted policy';
    expect(() => validateEmployeeExecutionSource(input)).toThrow(
      'employee_persona_source_projection_mismatch',
    );
    manifest.systemPrompt = (
      before.manifest as EmployeeDefinition
    ).systemPrompt;
    expect(input).toEqual(before);
  });

  it('retains declaration and fingerprint checks for schema-3 execution', () => {
    const { input, manifest, pkg } = personaSource();
    manifest.runtimePolicy.model = 'substituted';
    expect(() => validateEmployeeExecutionSource(input)).toThrow(
      'CURRENT_EXECUTION_SOURCE_DECLARATION_MISMATCH',
    );
    manifest.runtimePolicy.model = pkg.runtimeManifest.model;
    pkg.capabilityFingerprint = artifact;
    pkg.checksum = personaRuntimePackageChecksum(pkg);
    input.configChecksum = pkg.checksum;
    expect(() => validateEmployeeExecutionSource(input)).toThrow(
      'CURRENT_EXECUTION_SOURCE_CAPABILITY_FINGERPRINT_MISMATCH',
    );
  });

  it.each(['plain', 'bundled'] as const)(
    'keeps the exact prior %s source-policy digest contract',
    (format) => {
      const { source, sourcePolicy } = validateEmployeeExecutionSource(
        packaged(newNativeGeneration, format),
      );
      const version = format === 'plain' ? 1 : 2;
      expect(source.packageSchema).toBe(version);
      expect(sourcePolicy.digest).toBe(
        nativeRootDigest({
          family: 'allrice_declarative_employee_v1',
          variant:
            version === 1
              ? 'current_published_package_v1'
              : 'current_published_package_v2',
          manifestSchema: 2,
          packageSchema: version,
          declaredGeneration: newNativeGeneration,
          executionGeneration: newNativeGeneration,
          profileId: 'restricted',
          validation:
            'original-checksums-known-tools-reviewed-frozen-bundles-v1',
        }),
      );
    },
  );

  it('recognizes schema-3 provenance without relabeling it as schema 2 or granting execution', () => {
    const old = validateEmployeeExecutionSource(
      packaged(newNativeGeneration, 'bundled'),
    );
    const source = EmployeeExecutionSourceSchema.parse({
      ...old.source,
      packageSchema: 3,
    });
    const policy = EmployeeExecutionSourcePolicySchema.parse({
      family: employeeExecutionSourceFamily,
      variant: 'current_published_package_v3',
      digest: nativeRootDigest({
        family: employeeExecutionSourceFamily,
        variant: 'current_published_package_v3',
        manifestSchema: 2,
        packageSchema: 3,
        declaredGeneration: newNativeGeneration,
        executionGeneration: newNativeGeneration,
        profileId: 'restricted',
        validation: 'original-checksums-known-tools-reviewed-frozen-bundles-v1',
      }),
    });
    expect(source.packageSchema).toBe(3);
    expect(policy.variant).toBe('current_published_package_v3');
    expect(
      EmployeeExecutionSourcePolicySchema.safeParse({
        ...policy,
        digest: old.sourcePolicy.digest,
      }).success,
    ).toBe(false);
    expect(
      CurrentEmployeeChatOriginSchema.safeParse({
        ...chat().origin,
        birthSource: source,
        sourcePolicy: old.sourcePolicy,
      }).success,
    ).toBe(false);
  });
});
