import { describe, expect, it } from 'vitest';
import { estimateConversationTokens } from '@allrice/database';
import { employeeRunModelInput } from './employee-run.js';
import {
  assertInitialModelInputBudget,
  modelAdmissionTokenEstimate,
} from '../model-result-budget.js';
import { mcpCatalogAdmissionInstructions } from '../harness/dsh/native-tools.js';
import {
  EmployeeDocumentsSchema,
  renderMemoryIndexV2,
} from '@allrice/contracts';

const currentKernel = {
  systemInstructions: 'GENERIC_POLICY',
  rootSystemInstructions: 'ROOT_POLICY',
  employeeDocuments: {
    schemaVersion: 2 as const,
    user: '# USER.md\nUSER_FACTS',
    memory: '# MEMORY.md\nCONFIRMED_MEMORY',
  },
  bootstrapConversation: 'HISTORY',
  authorizedMemoryContext: 'AUTHORIZED_REFERENCES',
  userRequest: 'CURRENT_REQUEST',
};

describe('employee first-call input estimates', () => {
  it('accounts for V2 USER/MEMORY input bytes when persona is absent or empty', () => {
    const original =
      'ROOT_POLICY\n# USER.md\nUSER_FACTS\n# MEMORY.md\nCONFIRMED_MEMORY\nHISTORY\nAUTHORIZED_REFERENCES\nCURRENT_REQUEST';
    expect(employeeRunModelInput(currentKernel)).toBe(original);
    expect(
      employeeRunModelInput({
        ...currentKernel,
        employeeDocuments: { ...currentKernel.employeeDocuments, persona: '' },
      }),
    ).toBe(original);
    expect(
      employeeRunModelInput({
        ...currentKernel,
        rootSystemInstructions: undefined,
      }),
    ).toBe(original.replace('ROOT_POLICY', 'GENERIC_POLICY'));
  });

  it('includes the full literal PERSONA in admission telemetry without restoring old input limits', () => {
    const persona = '# PERSONA.md\n' + '人设 {{literal}}\n'.repeat(200);
    const input = employeeRunModelInput({
      ...currentKernel,
      employeeDocuments: { ...currentKernel.employeeDocuments, persona },
    });
    expect(input).toContain(persona);
    expect(input.indexOf('# PERSONA.md')).toBeLessThan(
      input.indexOf('# USER.md'),
    );
    expect(input.indexOf('# USER.md')).toBeLessThan(
      input.indexOf('# MEMORY.md'),
    );
    const estimatedInputTokens = estimateConversationTokens(input);
    const legacyTokens = estimateConversationTokens(
      employeeRunModelInput(currentKernel),
    );
    expect(estimatedInputTokens).toBeGreaterThan(legacyTokens);
    const scope = {
      verifiedSubscription: false,
      workflow: false,
      limits: {
        timeoutMs: 60000,
        maxInputTokens: 1,
        maxOutputTokens: 100,
        maxTotalTokens: 101,
        maxCostCents: 1,
      },
      estimatedInputTokens,
    };
    expect(modelAdmissionTokenEstimate(scope)).toBe(estimatedInputTokens + 100);
    expect(() => assertInitialModelInputBudget(scope)).not.toThrow();
  });

  it('keeps persona, routed root policy, MCP guidance and authorized references in the routed estimate', () => {
    const persona = '# PERSONA.md\nFROZEN_PERSONA {{literal}}';
    const mcpToolCatalog = [
      {
        connectionId: '00000000-0000-4000-8000-000000000001',
        name: 'read_case',
        description: 'Read the authorized case',
        inputSchema: { type: 'object' },
        risk: 'read_only' as const,
      },
    ];
    const routed = employeeRunModelInput({
      ...currentKernel,
      systemInstructions: 'GENERIC_POLICY\nROUTE',
      rootSystemInstructions: 'ROOT_POLICY\nROUTE',
      employeeDocuments: { ...currentKernel.employeeDocuments, persona },
      authorizedMemoryContext: 'AUTHORIZED_REFERENCES\nKNOWLEDGE',
      mcpToolCatalog,
    });
    expect(routed).toContain('ROOT_POLICY\nROUTE\n' + persona);
    expect(routed).not.toContain('GENERIC_POLICY');
    expect(routed).toContain(mcpCatalogAdmissionInstructions(mcpToolCatalog));
    expect(routed).toContain(
      'AUTHORIZED_REFERENCES\nKNOWLEDGE\nCURRENT_REQUEST',
    );
    expect(estimateConversationTokens(routed)).toBeGreaterThan(
      estimateConversationTokens(employeeRunModelInput(currentKernel)),
    );
  });

  it('includes the independent maximum PERSONA and full V2 index in the real model input estimate', () => {
    const memory = renderMemoryIndexV2(
      Array.from({ length: 100 }, (_, i) =>
        i === 0
          ? { summary: '🧑'.repeat(40), details: 'complete' }
          : { summary: '🧑'.repeat(40), hasDetails: true },
      ),
    );
    const persona =
      '# PERSONA.md\n' + 'p'.repeat(16384 - '# PERSONA.md\n'.length);
    const employeeDocuments = EmployeeDocumentsSchema.parse({
      schemaVersion: 2,
      persona,
      user: 'u'.repeat(2048),
      memory,
    });
    const withoutPersona = employeeRunModelInput({
      ...currentKernel,
      employeeDocuments: { ...employeeDocuments, persona: undefined },
    });
    const input = employeeRunModelInput({
      ...currentKernel,
      employeeDocuments,
    });
    expect(Buffer.byteLength(memory)).toBe(18303);
    expect(Buffer.byteLength(persona)).toBe(16384);
    expect(input).toContain(persona);
    expect(input).toContain(memory);
    expect(input).toContain('u'.repeat(2048));
    expect(estimateConversationTokens(input)).toBeGreaterThan(
      estimateConversationTokens(withoutPersona),
    );
    expect(
      modelAdmissionTokenEstimate({
        verifiedSubscription: false,
        workflow: false,
        limits: {
          timeoutMs: 60000,
          maxInputTokens: 1,
          maxOutputTokens: 100,
          maxTotalTokens: 101,
          maxCostCents: 1,
        },
        estimatedInputTokens: estimateConversationTokens(input),
      }),
    ).toBe(estimateConversationTokens(input) + 100);
  });
});
