import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import type { ContextCheckpoint } from '@allrice/contracts';
import {
  EmployeeExecutionSnapshotV2Schema,
  EmployeePersonaPinSchema,
} from '@allrice/contracts';
import {
  employeeManifest,
  employeeManifestChecksum,
  runtimePolicyDigest,
} from '@allrice/database';

import {
  assembleEmployeeKernel,
  bootstrapConversationForCheckpoint,
  bootstrapContextForCheckpoint,
  employeeInstanceInstructions,
} from './employee-kernel.js';

it.each([
  ['custom', true, false, true],
  ['custom', true, true, true],
  ['custom', false, true, false],
  ['general', false, true, false],
] as const)(
  'routes Workflow authoring from frozen personalScenes (%s, personalScenes=%s, old method=%s)',
  (kind, personalScenes, hasMethodTool, expected) => {
    const snapshot = {
      schemaVersion: 2,
      instance: { kind, revision: 1, profile: {} },
      content: personalScenes ? { personalScenes: true } : undefined,
      capabilitySnapshot: {
        bindings: {
          toolNames: hasMethodTool ? ['workspace.employee.method.inspect'] : [],
        },
      },
    } as unknown as Parameters<typeof employeeInstanceInstructions>[0];
    const text = employeeInstanceInstructions(snapshot).join('\n');
    expect(text.includes('employee-customization Skill')).toBe(expected);
    if (!expected) return;
    expect(text).toContain('native skill tool before taking actions');
    expect(text).toContain('only to their creator and this employee instance');
    expect(text).toContain('exact preview/confirmation in employee details');
    expect(text).toContain('real human source checks');
    expect(text).toContain('only from a successful receipt');
    expect(text).not.toContain('retain their own authorized maintenance path');
    expect(text).not.toContain('First inspect(view=candidate)');
    expect(text).not.toContain('Do not ask for separate testing');
  },
);

it('does not reconstruct identity without PERSONA and directs persona edits to employee details', () => {
  const snapshot = {
    schemaVersion: 2,
    instance: {
      kind: 'custom',
      revision: 3,
      profile: {
        name: '小禾',
        expressionStyle: 'concise',
        role: 'DO_NOT_INJECT_LEGACY_ROLE',
        mission: 'DO_NOT_INJECT_MISSION',
        workStyle: 'DO_NOT_INJECT_WORK_STYLE',
      },
    },
    capabilitySnapshot: {
      bindings: { toolNames: ['workspace.employee.profile.update'] },
    },
  } as unknown as Parameters<typeof employeeInstanceInstructions>[0];
  const text = employeeInstanceInstructions(snapshot).join('\n');
  expect(text).not.toContain('"小禾"');
  expect(text).not.toContain('Keep answers concise');
  expect(text).toContain('Never call workspace_employee_profile_update.');
  expect(text).toContain('员工详情 → 编辑人设');
  expect(text).not.toContain('DO_NOT_INJECT');
  expect(employeeInstanceInstructions(null)).toEqual([]);
  if (snapshot?.schemaVersion !== 2)
    throw Error('expected v2 formatting fixture');
  const digest = `sha256:${'a'.repeat(64)}`;
  const version = {
    employeeVersionId: randomUUID(),
    configChecksum: digest,
    manifestDigest: digest,
    templateId: randomUUID(),
    templateRevisionId: randomUUID(),
    templateRevision: 1,
    templateChecksum: digest,
    packageChecksum: digest,
  };
  // Formatting-only fixture; the actual source/queue/kernel chain is covered
  // by employee-persona-freeze.integration.test.ts with real SQL admission.
  snapshot.persona = EmployeePersonaPinSchema.parse({
    schemaVersion: 1,
    source: {
      kind: 'employee_run',
      organizationId: randomUUID(),
      workspaceId: randomUUID(),
      employeeId: randomUUID(),
      assignmentId: randomUUID(),
      instanceId: randomUUID(),
      ownerId: randomUUID(),
      profileRevision: 3,
      profileEligibility: 'full_identity',
      basis: version,
      engine: version,
    },
    personaDigest: digest,
    systemDigest: digest,
  });
  const nativePersona = employeeInstanceInstructions(snapshot).join('\n');
  expect(nativePersona).not.toContain('"小禾"');
  expect(nativePersona).not.toContain('Keep answers concise');
  expect(nativePersona).not.toContain('DO_NOT_INJECT');
  expect(nativePersona).toContain(
    'Never call workspace_employee_profile_update.',
  );
  expect(nativePersona).toContain(
    'Use employee memory when available for durable preferences within the role.',
  );
  expect(nativePersona).toContain(
    'Confirm persistence only from a successful tool receipt',
  );
});

it('assembles each frozen common rule once and rejects conflicting implicit versions before a model call', () => {
  const assetId = randomUUID(),
    revisionId = randomUUID(),
    digest = `sha256:${'a'.repeat(64)}`;
  const input = {
    employeeAssignmentId: randomUUID(),
    employeeVersionId: randomUUID(),
    sessionId: randomUUID(),
    userMessageId: randomUUID(),
    assistantMessageId: randomUUID(),
    commonContent: [
      {
        reference: {
          sourceKind: 'company_rule',
          contentId: assetId,
          revisionId,
          digest,
        },
        available: true,
        title: 'Common',
        body: 'RULE_BODY_42',
      },
    ],
    resolved: {
      promptSnapshot: {
        systemPrompt: 'Platform',
        userRequest: 'Request',
        conversation: [],
        memories: [],
        companyAssets: {
          templates: [],
          rules: [
            {
              assetId,
              revision: {
                id: revisionId,
                digest,
                content: { title: 'Common', body: 'RULE_BODY_42' },
              },
            },
          ],
        },
      },
      executionSnapshot: null,
      grantedCapabilities: ['model:invoke'],
      nativeSkills: [],
    },
  } as unknown as Parameters<typeof assembleEmployeeKernel>[0];
  expect(
    assembleEmployeeKernel(input).systemInstructions.match(/RULE_BODY_42/g),
  ).toHaveLength(1);
  input.resolved.promptSnapshot.companyAssets!.rules[0]!.revision.id =
    randomUUID();
  expect(() => assembleEmployeeKernel(input)).toThrow(
    '共同要求与本次引用的规则版本不一致',
  );
});

it('keeps V2 root facts and memory out of child policy while preserving knowledge and the task PERSONA', () => {
  const source = (sourceKind: string, body: string) => ({
    reference: {
      sourceKind,
      contentId: randomUUID(),
      revisionId: randomUUID(),
      digest: `sha256:${'a'.repeat(64)}`,
    },
    available: true,
    title: sourceKind,
    body,
  });
  const input = {
    employeeAssignmentId: randomUUID(),
    employeeVersionId: randomUUID(),
    sessionId: randomUUID(),
    userMessageId: randomUUID(),
    assistantMessageId: randomUUID(),
    commonContent: [source('knowledge', 'COMPANY_KNOWLEDGE')],
    resolved: {
      promptSnapshot: {
        systemPrompt: 'PLATFORM_BOUNDARY',
        userRequest: '核对部门资料',
        conversation: [],
        organizationContext: { companyName: 'ORG_FACT' },
        memories: [],
      },
      executionSnapshot: null,
      grantedCapabilities: ['model:invoke'],
      nativeSkills: [],
    },
  } as unknown as Parameters<typeof assembleEmployeeKernel>[0];
  const old = assembleEmployeeKernel(input);
  input.resolved.promptSnapshot.employeeDocuments = {
    schemaVersion: 2 as const,
    user: '# USER.md\nORG_FACT',
    memory: '# MEMORY.md\nCONFIRMED_MEMORY',
  };
  const current = assembleEmployeeKernel(input);
  expect(current.systemInstructions).toBe(old.systemInstructions);
  expect(current.rootSystemInstructions).toContain('COMPANY_KNOWLEDGE');
  expect(current.rootSystemInstructions).toContain('PLATFORM_BOUNDARY');
  expect(current.rootSystemInstructions).not.toContain('ORG_FACT');
  expect(current.authorizedMemoryContext).toBe('');
  expect(current.systemInstructions).not.toContain('CONFIRMED_MEMORY');
  expect(current.employeeDocuments).toEqual(
    input.resolved.promptSnapshot.employeeDocuments,
  );
  // Task provenance was independently checked at enqueue/resolve. Both kernel
  // scopes exclude legacy memory content while preserving PERSONA and knowledge.
  const digest = `sha256:${'a'.repeat(64)}`;
  const definition = employeeManifest({
    key: 'task-kernel-fixture',
    name: 'Synthetic task engine',
    description: 'Frozen task kernel fixture',
    toolNames: [],
  });
  if (definition.schemaVersion !== 2) throw Error('expected v2 task engine');
  const checksum = employeeManifestChecksum(definition),
    employeeId = randomUUID(),
    organizationId = randomUUID(),
    workspaceId = randomUUID(),
    ownerId = randomUUID(),
    at = '2026-10-01T00:00:00.000Z';
  const version = {
    employeeVersionId: input.employeeVersionId,
    kind: 'tenant_version',
    configChecksum: checksum,
    manifestDigest: runtimePolicyDigest(definition),
  };
  input.resolved.executionSnapshot = EmployeeExecutionSnapshotV2Schema.parse({
    schemaVersion: 2,
    employee: {
      id: employeeId,
      key: definition.key,
      versionId: input.employeeVersionId,
      revision: 1,
      definitionChecksum: checksum,
      definition,
    },
    assignment: {
      id: input.employeeAssignmentId,
      userId: ownerId,
      assignedBy: null,
      assignedAt: at,
    },
    runtimePolicy: definition.runtimePolicy,
    capabilitySnapshot: {
      declaredCapabilities: definition.capabilities,
      grantedCapabilities: input.resolved.grantedCapabilities,
      bindings: definition.capabilityBindings,
      skillBindings: [],
      agentSkills: [],
      workflows: [],
      knowledge: [],
      resolvedForActorId: ownerId,
    },
    tenantContext: {
      organizationId,
      workspaceId,
      actorId: ownerId,
      policySnapshotId: randomUUID(),
    },
    userProfile: { schemaVersion: 1, displayName: null, preferences: {} },
    createdAt: at,
    persona: EmployeePersonaPinSchema.parse({
      schemaVersion: 1,
      personaDigest: digest,
      systemDigest: digest,
      source: {
        kind: 'employee_run',
        organizationId,
        workspaceId,
        employeeId,
        assignmentId: input.employeeAssignmentId,
        instanceId: randomUUID(),
        ownerId,
        profileRevision: 1,
        profileEligibility: 'expression_only',
        basis: version,
        engine: version,
        task: {
          kind: 'automation_manual',
          id: randomUUID(),
          sessionId: input.sessionId,
          userMessageId: input.userMessageId,
        },
      },
    }),
  });
  input.resolved.promptSnapshot.employeeDocuments = {
    persona: 'TASK_LITERAL {{missing}}',
    user: '# USER.md\nORG_FACT',
    memory: '',
  };
  const task = assembleEmployeeKernel(input);
  expect(task.systemInstructions).toBe(task.rootSystemInstructions);
  expect(task.systemInstructions).toContain('frozen actual task engine');
  expect(task.systemInstructions).toContain('COMPANY_KNOWLEDGE');
  expect(task.systemInstructions).toContain(
    'This internal task has empty MEMORY.md and no personal memory tools.',
  );
  expect(task.systemInstructions).not.toContain('facts or confirmed memories');
  for (const literal of ['ORG_FACT', 'CONFIRMED_MEMORY', 'TASK_LITERAL'])
    expect(task.systemInstructions).not.toContain(literal);
  expect(task.employeeDocuments?.persona).toBe('TASK_LITERAL {{missing}}');
  expect(task.authorizedMemoryContext).toBe('');
  expect(task.employeeDocuments?.memory).toBe('');
  expect(task.employeeDocuments).not.toHaveProperty('schemaVersion');
  expect(task.grantedCapabilities).toEqual(current.grantedCapabilities);
});

it('bootstraps authorized messages and V2 documents without reviving automatic summary injection', () => {
  const messageId = randomUUID();
  const input = {
    employeeAssignmentId: randomUUID(),
    employeeVersionId: randomUUID(),
    sessionId: randomUUID(),
    userMessageId: randomUUID(),
    assistantMessageId: randomUUID(),
    resolved: {
      promptSnapshot: {
        systemPrompt: 'Platform',
        userRequest: 'Continue',
        conversation: [
          { id: messageId, role: 'user', text: 'AUTHORIZED_HISTORY' },
        ],
        memories: [],
        employeeDocuments: {
          schemaVersion: 2,
          user: '',
          memory: '# MEMORY.md\nCONFIRMED_MEMORY',
        },
      },
      executionSnapshot: null,
      grantedCapabilities: ['model:invoke'],
      nativeSkills: [],
    },
    // Old callers cannot revive summary injection through an extra property.
    checkpoint: {
      coveredThroughMessageId: messageId,
      summary: 'RETIRED_SUMMARY',
      summaryVersion: 'extractive-v1',
      generation: 1,
    },
  } as unknown as Parameters<typeof assembleEmployeeKernel>[0];
  const kernel = assembleEmployeeKernel(input);
  expect(kernel.bootstrapConversation).toBe('user: AUTHORIZED_HISTORY');
  expect(kernel.bootstrapContext?.segments).toEqual([
    expect.objectContaining({
      key: `user:${messageId}`,
      text: 'user: AUTHORIZED_HISTORY',
    }),
  ]);
  expect(kernel.authorizedMemoryContext).toBe('');
  expect(kernel.employeeDocuments?.memory).toContain('CONFIRMED_MEMORY');
  expect(JSON.stringify(kernel)).not.toContain('RETIRED_SUMMARY');
});

describe('Historical checkpoint journal encoding', () => {
  it('injects a verified checkpoint and only the uncovered message window', () => {
    const checkpoint = {
      summaryVersion: 'extractive-v1',
      generation: 3,
      coveredThroughMessageId: '00000000-0000-4000-8000-000000000002',
      summary: '目标：完成框架升级；决定：先使用 Codex Adapter。',
    } as ContextCheckpoint;
    const bootstrap = bootstrapConversationForCheckpoint(
      [
        {
          id: '00000000-0000-4000-8000-000000000001',
          role: 'user',
          text: '旧消息',
        },
        {
          id: '00000000-0000-4000-8000-000000000002',
          role: 'assistant',
          text: '已覆盖消息',
        },
        {
          id: '00000000-0000-4000-8000-000000000003',
          role: 'user',
          text: '继续做流式输出',
        },
      ],
      checkpoint,
    );
    expect(bootstrap).toContain('目标：完成框架升级');
    expect(bootstrap).toContain('继续做流式输出');
    expect(bootstrap).not.toContain('旧消息');
    expect(bootstrap).not.toContain('已覆盖消息');
  });
});

it('preserves the frozen general persona and uses memory for eligible preferences', () => {
  const snapshot = {
    schemaVersion: 2,
    instance: {
      kind: 'general',
      revision: 2,
      profile: {
        name: 'LEGACY_NAME',
        mission: 'LEGACY_MISSION',
        expressionStyle: 'concise',
      },
    },
    capabilitySnapshot: {
      bindings: { toolNames: ['workspace.employee.profile.update'] },
    },
  } as unknown as Parameters<typeof employeeInstanceInstructions>[0];
  const text = employeeInstanceInstructions(snapshot).join('\n');
  expect(text).not.toContain('Keep answers concise');
  expect(text).toContain('Never call workspace_employee_profile_update.');
  expect(text).toContain('Use employee memory when available');
  expect(text).not.toContain('LEGACY_');
  expect(text).not.toContain('workspace_employee_method_');
});

it.each(['general', 'custom'] as const)(
  'routes explicit personal Skill installation separately from %s profile and method edits',
  (kind) => {
    const snapshot = {
      schemaVersion: 2,
      instance: { kind, revision: 1, profile: {} },
      capabilitySnapshot: {
        bindings: {
          toolNames: [
            'workspace.employee.profile.update',
            'workspace.personal_skill.install',
          ],
        },
      },
    } as unknown as Parameters<typeof employeeInstanceInstructions>[0];
    const text = employeeInstanceInstructions(snapshot).join('\n');
    expect(text).toContain('workspace_personal_skill_install');
    expect(text).toContain('original current-message source');
    expect(text).toContain('new-direct-message contract');
    expect(text).toContain('do not browse, clone, rewrite or auto-select');
    expect(text).toContain('effective next task');
    expect(text).toContain('Only status:installed is installation success');
  },
);

it('keeps independent checkpoint and exact uncovered message receipts, and declines unidentified legacy history', () => {
  const id = randomUUID();
  const messages = [{ id, role: 'user' as const, text: 'same text' }];
  const first = bootstrapContextForCheckpoint(messages)!;
  expect(first.segments).toHaveLength(1);
  expect(
    bootstrapContextForCheckpoint([{ ...messages[0]!, text: 'changed' }])!
      .segments[0]!.digest,
  ).not.toBe(first.segments[0]!.digest);
  expect(
    bootstrapContextForCheckpoint([{ role: 'user', text: 'legacy' }]),
  ).toBeUndefined();
  const checkpoint = {
    summaryVersion: 'extractive-v1',
    generation: 1,
    coveredThroughMessageId: id,
    summary: 'retained facts',
  } as ContextCheckpoint;
  const covered = bootstrapContextForCheckpoint(messages, checkpoint)!;
  expect(covered.segments).toHaveLength(1);
  expect(covered.segments[0]!.key).toBe('checkpoint');
  expect(covered.segments[0]!.text).toContain('retained facts');
  expect(
    bootstrapContextForCheckpoint(messages, {
      ...checkpoint,
      summary: 'new fact',
    })!.segments[0]!.digest,
  ).not.toBe(covered.segments[0]!.digest);
});

it('E3 projects the frozen basic Rice name/style and allows personal Skills and scene packages without altering professional general instructions', () => {
  const snapshot = {
    schemaVersion: 2,
    employee: {
      key: 'default-assistant',
      versionId: 'version',
      definition: {
        schemaVersion: 2,
        key: 'default-assistant',
        isDefaultRice: true,
      },
    },
    content: { personalScenes: true },
    instance: {
      kind: 'general',
      source: { kind: 'platform', employeeVersionId: 'version' },
      revision: 3,
      profile: {
        name: '小米',
        expressionStyle: 'concise',
        mission: 'DO_NOT_INJECT',
      },
    },
    capabilitySnapshot: {
      bindings: {
        toolNames: [
          'workspace.employee.profile.update',
          'workspace.personal_skill.install',
          'workspace.personal_skill.version',
        ],
      },
    },
  } as unknown as Parameters<typeof employeeInstanceInstructions>[0];
  const frozen = JSON.stringify(snapshot);
  const text = employeeInstanceInstructions(snapshot).join('\n');
  expect(text).not.toContain('"小米"');
  expect(text).not.toContain('Keep answers concise');
  expect(text).toContain(
    'Its owner can edit name, description, appearance and identity in employee details',
  );
  expect(text).toContain('Never call workspace_employee_profile_update.');
  expect(text).toContain(
    'personal Workflows use exact file preview and confirmation',
  );
  expect(text).toContain('workspace_personal_skill_install');
  expect(text).toContain('workspace_personal_skill_version');
  expect(text).toContain('employee-customization Skill');
  expect(text).not.toContain('Legacy text methods');
  expect(text).not.toContain('three method tools');
  expect(text).not.toContain('DO_NOT_INJECT');
  expect(JSON.stringify(snapshot)).toBe(frozen);
  if (snapshot?.schemaVersion !== 2) throw Error('fixture');
  const professional = {
    ...snapshot,
    content: undefined,
    employee: { ...snapshot.employee, key: 'professional' },
  };
  const other = employeeInstanceInstructions(professional).join('\n');
  expect(other).toContain('workspace_personal_skill_install');
  expect(other).toContain('workspace_personal_skill_version');
  expect(other).toContain('Never call workspace_employee_profile_update.');
  expect(other).not.toContain('"小米"');
  expect(other).not.toContain(
    'personal Workflows use exact file preview and confirmation',
  );
});
