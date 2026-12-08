import { createHash } from 'node:crypto';
import type { LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm';
import type { ModelCallBinding, ModelRouteKey } from './contract.ts';

type AttemptKind = NonNullable<ModelCallBinding['native']['attemptKind']>;

export type ScopedModelRule = ModelRouteKey &
  Readonly<{
    sessionId?: string;
    parentSessionId?: string;
    scope?: 'root' | 'subagent';
    attempt?: AttemptKind;
  }>;

export function sameModelRoute(a: ModelRouteKey, b: ModelRouteKey) {
  return a.provider === b.provider && a.model === b.model;
}

/** Rules are host-approved and in operator precedence order. Guest callers may
 * mirror the choice for native model metadata; only the host authorizes it. */
export function selectScopedModel(
  rules: readonly ScopedModelRule[],
  native: Pick<
    ModelCallBinding['native'],
    'sessionId' | 'parentSessionId' | 'attemptKind' | 'accountSubagent'
  >,
  fallback: ModelRouteKey,
): ModelRouteKey {
  const rule = rules.find(
    (rule) =>
      (rule.sessionId === undefined || rule.sessionId === native.sessionId) &&
      (rule.parentSessionId === undefined ||
        rule.parentSessionId === native.parentSessionId) &&
      (rule.scope === undefined ||
        rule.scope ===
          (native.parentSessionId === null ? 'root' : 'subagent')) &&
      (rule.attempt === undefined || rule.attempt === native.attemptKind),
  );
  if (rule) return { provider: rule.provider, model: rule.model };
  if (native.accountSubagent && native.parentSessionId !== null) {
    return selectScopedModel(
      rules,
      {
        sessionId: native.parentSessionId,
        parentSessionId: null,
        attemptKind: native.attemptKind,
      },
      fallback,
    );
  }
  return fallback;
}

type RootModel = ModelRouteKey & {
  modelInfo: LlmResolvedModelInfo;
};

/** Compare the installed and current assistant routing for every account root.
 * Outside the explicit Session IDs, one projection covers all future roots. */
export function accountRootModelRoutingProof(
  adapter: RootModel & {
    scoped?: {
      rules: readonly ScopedModelRule[];
      models: readonly RootModel[];
    };
  },
  picker: boolean,
) {
  const { provider, model, modelInfo, scoped } = adapter;
  const rules = scoped?.rules ?? [];
  const models = [adapter, ...(scoped?.models ?? [])];
  const defaultEffort = modelInfo.reasoning?.defaultEffort;
  const project = (sessionId: string) => {
    const pin = selectScopedModel(
      rules,
      { sessionId, parentSessionId: null, attemptKind: 'assistant' },
      { provider: '', model: '' },
    );
    if (!pin.provider && picker) return 'picker';
    const route = pin.provider ? pin : adapter;
    return JSON.stringify([
      scoped || defaultEffort !== undefined ? 'fixed' : 'native-default',
      route.provider,
      route.model,
      models.find((entry) => sameModelRoute(entry, route))?.modelInfo.reasoning
        ?.defaultEffort,
    ]);
  };
  const ordinary = project('');
  const sessionIds = new Set(
    rules.flatMap(({ sessionId }) =>
      sessionId === undefined ? [] : [sessionId],
    ),
  );
  const overrides = [...sessionIds]
    .sort()
    .map((sessionId) => [sessionId, project(sessionId)])
    .filter(([, route]) => route !== ordinary);
  const pickerCatalog = picker
    ? models
        .map(({ provider, model, modelInfo }) =>
          JSON.stringify([provider, model, modelInfo.reasoning?.defaultEffort]),
        )
        .sort()
    : undefined;
  return createHash('sha256')
    .update(
      JSON.stringify([
        1,
        provider,
        model,
        defaultEffort,
        ordinary,
        overrides,
        pickerCatalog,
      ]),
    )
    .digest('hex');
}
