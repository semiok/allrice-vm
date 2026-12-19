import { expect, it } from 'vitest';
import {
  EmployeeProfileChatInputSchema,
  brandMediaTools,
} from '@allrice/contracts';
import { employeeInstanceInstructions } from '../employee-kernel.js';
import { riceToolDefinitions } from '../tool-broker/definitions.js';
import { nativeBrokerRoundtrip } from './dsh-native-broker.fixture.js';

it.each(['rice', 'custom', 'professional'] as const)(
  'sends consistent persona and memory guidance alongside the retained %s profile schema',
  async (identity) => {
    const personalName = identity !== 'professional';
    const nativeTools = [
      'workspace.employee.profile.update',
      'workspace.memory.remember',
    ];
    const snapshot = {
      schemaVersion: 2,
      employee: {
        key: identity === 'professional' ? 'professional' : 'default-assistant',
        versionId: 'version',
        definition: {
          schemaVersion: 2,
          key: 'default-assistant',
          isDefaultRice: true,
        },
      },
      instance: {
        kind: identity === 'custom' ? 'custom' : 'general',
        source: { kind: 'platform', employeeVersionId: 'version' },
        revision: 1,
        // Even a professional employee called Rice must remain style-only.
        profile: { name: 'Rice' },
      },
      capabilitySnapshot: {
        bindings: { toolNames: nativeTools },
      },
    } as unknown as Parameters<typeof employeeInstanceInstructions>[0];
    const systemPrompt = employeeInstanceInstructions(snapshot).join('\n');
    expect(systemPrompt).toContain(
      'Never call workspace_employee_profile_update.',
    );
    expect(systemPrompt).toContain('员工详情 → 编辑人设');
    expect(systemPrompt).toContain(
      'Use employee memory when available for durable preferences within the role.',
    );
    const args = {
      expectedRevision: 1,
      ...(personalName ? { name: '小米' } : {}),
      expressionStyle: 'concise',
    };
    await nativeBrokerRoundtrip({
      systemPrompt,
      nativeTools,
      canonicalName: 'workspace.employee.profile.update',
      wireName: 'workspace_employee_profile_update',
      args,
      invalidArgs: { ...args, ownerId: '00000000-0000-4000-8000-000000000001' },
      inspectSchema(schema) {
        expect(Object.keys(schema.properties as object).sort()).toEqual([
          'expectedRevision',
          'expressionStyle',
          'name',
        ]);
      },
      inspectTool(tool) {
        // Inspect what the real DSH runtime sent to the loopback provider,
        // not a duplicate tool definition or just the kernel string.
        expect(tool.description).toContain(
          'the employee name and default expression style',
        );
        expect(tool.description).toContain('Never call it.');
        expect(tool.description).toContain('员工详情 → 编辑人设');
        expect(tool.description).toContain(
          'server authorization remain authoritative',
        );
        const properties = tool.parameters!.properties as Record<
          string,
          { description: string }
        >;
        expect(properties.name!.description).toContain(
          'basic Rice instance or personal custom AI employee',
        );
        expect(properties.name!.description).toContain(
          'frozen instance identity and source',
        );
        expect(properties.expressionStyle!.description).toBe(
          'Employee persona default expression style (简洁、结构化、探索式).',
        );
        const broker = riceToolDefinitions.find(
          (tool) => tool.name === 'workspace.employee.profile.update',
        )!;
        expect(broker.description).toBe(tool.description);
      },
      inspectRequests(requests) {
        const first = requests[0]!;
        expect(first.tools).toContainEqual(
          expect.objectContaining({
            function: expect.objectContaining({
              name: 'workspace_memory_remember',
              description: expect.stringContaining(
                'even without a request to remember',
              ),
            }),
          }),
        );
        const messages = JSON.stringify(first.messages);
        expect(messages).toContain('Employee persona outranks memory.');
        expect(messages).toContain('never write it to memory.');
      },
      onToolCall: async (call) => {
        expect(EmployeeProfileChatInputSchema.parse(call.arguments)).toEqual(
          args,
        );
        return {
          modelContent: JSON.stringify({
            revision: 2,
            effectiveFrom: 'next_task',
          }),
          summary: 'Personal profile updated',
        };
      },
    });
  },
  45000,
);

it.each(brandMediaTools)(
  'projects the one $canonicalName definition through the real DSH native tool seam',
  async (tool) => {
    const args =
      tool.handlerRef === 'read'
        ? { view: 'topics' }
        : tool.handlerRef === 'candidates'
          ? { candidates: [{ title: '原生候选', summary: '受控native夹具' }] }
          : {
              articleId: 'b7bcff06-d6cb-4bbc-80db-0c70f0983961',
              expectedRevision: 3,
              title: '原生正文',
              body: '纯文本正文',
            };
    await nativeBrokerRoundtrip({
      canonicalName: tool.canonicalName,
      wireName: tool.dshWireName,
      args,
      invalidArgs: { ...args, ownerId: '00000000-0000-4000-8000-000000000001' },
      inspectTool(native) {
        expect(native.description).toBe(tool.description);
      },
      inspectSchema(schema) {
        expect(Object.keys(schema.properties as object).sort()).toEqual(
          Object.keys(
            riceToolDefinitions.find(
              (entry) => entry.name === tool.canonicalName,
            )!.inputSchema.properties!,
          ).sort(),
        );
      },
      onToolCall: async (call) => {
        expect(tool.input.parse(call.arguments)).toEqual(args);
        return {
          modelContent: JSON.stringify({ received: true }),
          summary: '受控原生接缝回执',
        };
      },
    });
  },
  45000,
);
