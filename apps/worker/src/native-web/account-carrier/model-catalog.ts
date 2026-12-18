import {
  ACCOUNT_OPENAI_SOL_HIGH,
  PLATFORM_WORK_MODEL_LABELS,
  accountDraftModelCatalogInput,
  accountDraftModelCatalogResult,
  type RequestContext,
} from '@allrice/contracts';
import {
  getDatabase,
  readDEntryAccountModelSelection,
  withDatabaseShortRead,
} from '@allrice/database';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import { awaitAccountAuthorityRead } from '../../d-entry/account-stream-authority.js';
import {
  captureDEntryAccountPublicationOwner,
  captureDEntryAccountPublicationSource,
} from '../../d-entry/account-workbench-http.js';
import { sameModelRoute } from '@allrice/model-gateway';
import {
  pinnedAccountModelRoute,
  readAccountModelChoices,
} from '../account-model-selection.js';

import {
  denied,
  rootSource,
  type AccountRoot,
  type NativeDocument,
} from './types.js';

export function createAccountModelCatalog(
  native: Pick<NativeDocument, 'adapter' | 'host' | 'jobId'>,
  workspaceId: string,
) {
  async function modelCatalog(
    value: JsonValue | undefined,
    target: AccountRoot,
  ) {
    const codec = TYPERT_REMOTE.methods['session/modelCatalog'].result.create();
    const catalog = codec.parse(value);
    const adapter = native.adapter;
    const option = adapter?.accountModelSelection;
    if (!option)
      return codec.parse({ ...catalog, groups: [], routableProviders: [] });
    const pin = pinnedAccountModelRoute(adapter, target.nativeSessionId);
    const defaultRoute = pin ?? {
      provider: adapter.provider,
      model: adapter.model,
    };
    const { choices, defaultModel } = pin
      ? { choices: [], defaultModel: undefined }
      : await readAccountModelChoices(target, option);
    const hasApi = choices.some(
      ({ provider }) => provider === ACCOUNT_OPENAI_SOL_HIGH.provider,
    );
    const groups = catalog.groups.flatMap((group) => {
      const models = group.models.flatMap((model) => {
        const key = { provider: group.id, model: model.id };
        const entry = choices.find((choice) => sameModelRoute(choice, key));
        if (!entry) return [];
        const efforts = model.reasoning?.efforts.filter(({ id }) =>
          entry.efforts.some((effort) => effort === id),
        );
        if (!efforts?.length) return [];
        return [
          {
            ...model,
            ...(hasApi &&
              model.id === ACCOUNT_OPENAI_SOL_HIGH.model && {
                name:
                  group.id === ACCOUNT_OPENAI_SOL_HIGH.provider
                    ? ACCOUNT_OPENAI_SOL_HIGH.label
                    : 'GPT-6.2 Sol · Codex OAuth',
              }),
            reasoning: { efforts, defaultEffort: entry.defaultEffort },
          },
        ];
      });
      return models.length ? [{ ...group, models }] : [];
    });
    const allowedDefault = defaultModel?.defaultEffort
      ? defaultModel
      : undefined;
    captureDEntryAccountPublicationSource(() => ({
      ...rootSource(target),
      modelRoutes: allowedDefault ? [...choices, allowedDefault] : choices,
    }));
    return codec.parse({
      ...catalog,
      default: allowedDefault
        ? {
            provider: allowedDefault.provider,
            model: allowedDefault.model,
            reasoningEffort: allowedDefault.defaultEffort,
          }
        : sameModelRoute(catalog.default, defaultRoute)
          ? catalog.default
          : defaultRoute,
      groups,
      routableProviders: groups.map(({ id }) => id),
    });
  }

  async function draftModelCatalog(
    context: RequestContext,
    args: unknown,
    signal: AbortSignal,
  ) {
    const target = accountDraftModelCatalogInput.parse(args);
    if (
      context.actor.type !== 'user' ||
      target.workspaceId !== workspaceId ||
      target.workspaceId !== context.workspaceId
    )
      throw denied();
    const option = native.adapter?.accountModelSelection;
    const source = {
      employeeInstanceId: target.employeeInstanceId,
      employeeVersionId: target.employeeVersionId,
    };
    captureDEntryAccountPublicationOwner(
      { host: native.host, jobId: native.jobId },
      source,
    );
    if (!option) {
      captureDEntryAccountPublicationSource(() => source);
      return { options: [], current: null };
    }
    const employee = {
      ...target,
      organizationId: context.organizationId,
      personId: context.actor.id,
    };
    const { choices, defaultModel, saved } = await awaitAccountAuthorityRead(
      signal,
      (active) =>
        withDatabaseShortRead(
          active,
          async (tx) => {
            const catalog = await readAccountModelChoices(employee, option, tx);
            const saved = await readDEntryAccountModelSelection(employee, tx);
            return { ...catalog, saved };
          },
          getDatabase(),
          { repeatableRead: true },
        ),
    );
    signal.throwIfAborted();
    const hasApi = choices.some(
      ({ provider }) => provider === ACCOUNT_OPENAI_SOL_HIGH.provider,
    );
    const current = saved
      ? choices.find(
          (choice) =>
            choice.connectionId === saved.connectionId &&
            sameModelRoute(choice, saved.selected) &&
            choice.defaultEffort === saved.selected.reasoningEffort,
        )
      : defaultModel && choices.includes(defaultModel)
        ? defaultModel
        : undefined;
    const display = ({
      provider,
      model,
      defaultEffort,
    }: (typeof choices)[number]) => ({
      provider,
      model,
      reasoningEffort: defaultEffort,
      label:
        provider === ACCOUNT_OPENAI_SOL_HIGH.provider
          ? ACCOUNT_OPENAI_SOL_HIGH.label
          : hasApi
            ? 'GPT-6.2 Sol · Codex OAuth'
            : PLATFORM_WORK_MODEL_LABELS[model],
    });
    captureDEntryAccountPublicationSource(() => ({
      ...source,
      modelRoutes: choices,
      modelSelectionRevision: saved?.revision ?? null,
    }));
    return accountDraftModelCatalogResult.parse({
      options: choices.map(display),
      current: current ? display(current) : null,
    });
  }

  return { modelCatalog, draftModelCatalog };
}
