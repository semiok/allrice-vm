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
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-settings-controller/remote';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import { awaitAccountAuthorityRead } from '../../d-entry/account-stream-authority.js';
import {
  captureDEntryAccountPublicationOwner,
  captureDEntryAccountPublicationSource,
} from '../../d-entry/account-workbench-http.js';
import { sameModelRoute } from '@allrice/model-gateway';
import {
  isPlatformModelApiProvider,
  platformModelApiProviders,
} from '@allrice/contracts/platform-model-api';
import { readPlatformModelCatalog } from '@allrice/model-gateway/platform-model-catalog';
import { nativeAccountEffort } from '../account-capabilities/model-wire.js';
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
    signal: AbortSignal,
  ) {
    const codec = TYPERT_REMOTE.methods['models/catalog'].result.create();
    const catalog = codec.parse(value);
    const adapter = native.adapter;
    const option = adapter?.accountModelSelection;
    if (!option)
      return codec.parse({
        default: { provider: '', model: '' },
        groups: [],
        routableProviders: [],
        failures: [],
      });
    const pin = pinnedAccountModelRoute(adapter, target.nativeSessionId);
    const codexAvailable = await option.codexAvailable?.(signal);
    const preferred = {
      provider: adapter.provider,
      model: adapter.model,
      reasoningEffort: adapter.modelInfo?.reasoning?.defaultEffort,
    };
    const { choices, modelRoutes, defaultModel, defaultReasoningEffort } = pin
      ? {
          choices: [],
          modelRoutes: [],
          defaultModel: undefined,
          defaultReasoningEffort: undefined,
        }
      : await readAccountModelChoices(
          target,
          option,
          undefined,
          codexAvailable,
          preferred,
        );
    const directory = option.platformApi
      ? (await readPlatformModelCatalog()).models
      : undefined;
    const legacyApi = choices.some(
      (choice) => choice.connectionId === ACCOUNT_OPENAI_SOL_HIGH.connectionId,
    );
    const visibleGroups = catalog.groups.map((group) => ({
      ...group,
      models: group.models.filter((model) =>
        choices.some(
          (choice) =>
            choice.credentialRevision === undefined &&
            sameModelRoute(choice, { provider: group.id, model: model.id }),
        ),
      ),
    }));
    for (const provider of new Set(
      choices
        .filter((choice) => choice.credentialRevision !== undefined)
        .map((choice) => choice.provider),
    )) {
      if (!isPlatformModelApiProvider(provider)) continue;
      const models =
        directory
          ?.get(provider)
          ?.filter((model) =>
            choices.some((choice) =>
              sameModelRoute(choice, { provider, model: model.id }),
            ),
          ) ?? [];
      if (models.length)
        visibleGroups.push({
          id: provider,
          name: platformModelApiProviders[provider],
          models,
        });
    }
    const groups = visibleGroups.flatMap((group) => {
      const models = group.models.flatMap((model) => {
        const entry = choices.find((choice) =>
          sameModelRoute(choice, { provider: group.id, model: model.id }),
        );
        if (!entry) return [];
        const { reasoning, ...metadata } = model;
        const efforts = reasoning?.efforts.filter(({ id }) =>
          entry.efforts.includes(id),
        );
        // The top-level selection carries any configured platform default.
        const nativeDefault =
          entry.credentialRevision === undefined
            ? nativeAccountEffort(entry.defaultEffort)
            : reasoning?.defaultEffort;
        const defaultEffort = efforts?.find(
          ({ id }) => id === nativeDefault,
        )?.id;
        return [
          {
            ...metadata,
            ...(legacyApi &&
              model.id === ACCOUNT_OPENAI_SOL_HIGH.model && {
                name:
                  group.id === ACCOUNT_OPENAI_SOL_HIGH.provider
                    ? ACCOUNT_OPENAI_SOL_HIGH.label
                    : 'GPT-6.2 Sol · Codex OAuth',
              }),
            ...(efforts?.length && {
              reasoning: {
                efforts,
                ...(defaultEffort && { defaultEffort }),
              },
            }),
          },
        ];
      });
      return models.length ? [{ ...group, models }] : [];
    });
    const allowedDefault =
      defaultModel &&
      groups.some(
        (group) =>
          group.id === defaultModel.provider &&
          group.models.some((model) => model.id === defaultModel.model),
      )
        ? defaultModel
        : undefined;
    captureDEntryAccountPublicationSource(() => ({
      ...rootSource(target),
      modelRoutes,
    }));
    const reasoningEffort = nativeAccountEffort(defaultReasoningEffort);
    return codec.parse({
      ...catalog,
      default: allowedDefault
        ? {
            provider: allowedDefault.provider,
            model: allowedDefault.model,
            ...(reasoningEffort && { reasoningEffort }),
          }
        : { provider: '', model: '' },
      groups,
      failures: [],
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
    const adapter = native.adapter;
    const option = adapter?.accountModelSelection;
    const source = {
      employeeInstanceId: target.employeeInstanceId,
      employeeVersionId: target.employeeVersionId,
    };
    captureDEntryAccountPublicationOwner(
      { host: native.host, jobId: native.jobId },
      source,
    );
    if (!adapter || !option) {
      captureDEntryAccountPublicationSource(() => source);
      return { options: [], current: null };
    }
    const employee = {
      ...target,
      organizationId: context.organizationId,
      personId: context.actor.id,
    };
    const codexAvailable = await option.codexAvailable?.(signal);
    const {
      choices,
      modelRoutes,
      defaultModel,
      defaultReasoningEffort,
      saved,
    } = await awaitAccountAuthorityRead(signal, (active) =>
      withDatabaseShortRead(
        active,
        async (tx) => {
          const catalog = await readAccountModelChoices(
            employee,
            option,
            tx,
            codexAvailable,
            {
              provider: adapter.provider,
              model: adapter.model,
              reasoningEffort: adapter.modelInfo?.reasoning?.defaultEffort,
            },
          );
          const saved = await readDEntryAccountModelSelection(employee, tx);
          return { ...catalog, saved };
        },
        getDatabase(),
        { repeatableRead: true },
      ),
    );
    signal.throwIfAborted();
    const hasApi = choices.some(
      ({ connectionId }) =>
        connectionId === ACCOUNT_OPENAI_SOL_HIGH.connectionId,
    );
    const current = saved
      ? choices.find(
          (choice) =>
            choice.connectionId === saved.connectionId &&
            sameModelRoute(choice, saved.selected) &&
            choice.efforts.includes(saved.selected.reasoningEffort),
        )
      : defaultModel && choices.includes(defaultModel)
        ? defaultModel
        : undefined;
    const display = ({
      provider,
      model,
      defaultEffort,
      label,
    }: (typeof choices)[number]) => ({
      provider,
      model,
      reasoningEffort: defaultEffort,
      label:
        label ??
        (provider === ACCOUNT_OPENAI_SOL_HIGH.provider
          ? ACCOUNT_OPENAI_SOL_HIGH.label
          : hasApi && model === ACCOUNT_OPENAI_SOL_HIGH.model
            ? 'GPT-6.2 Sol · Codex OAuth'
            : PLATFORM_WORK_MODEL_LABELS[
                model as keyof typeof PLATFORM_WORK_MODEL_LABELS
              ]),
    });
    captureDEntryAccountPublicationSource(() => ({
      ...source,
      modelRoutes,
      modelSelectionRevision: saved?.revision ?? null,
    }));
    return accountDraftModelCatalogResult.parse({
      options: choices.map(display),
      current: current
        ? display({
            ...current,
            defaultEffort:
              saved?.selected.reasoningEffort ??
              defaultReasoningEffort ??
              current.defaultEffort,
          })
        : null,
    });
  }

  return { modelCatalog, draftModelCatalog };
}
