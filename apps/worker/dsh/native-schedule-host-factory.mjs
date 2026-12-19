// AllRice control-only adapter, loaded solely from the exact approved artifact.
// No credentials-local, provider, webserver, database or arbitrary module import.
import { mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
// Measured literal dependency roots; the approved loader consumes this same map.
export const nativeScheduleModuleMap = {
  cordis: { specifier: '@deepseek-ai/cordis', anchor: 'factory' },
  llm: { specifier: '@deepseek-ai/dsh-llm', anchor: 'factory' },
  sessions: { specifier: '@deepseek-ai/dsh-session', anchor: 'factory' },
  sessionStore: {
    specifier: '@deepseek-ai/dsh-session-store',
    anchor: 'factory',
  },
  sessionData: {
    specifier: '@deepseek-ai/dsh-session-data-persisted',
    anchor: 'factory',
  },
  nativeTools: {
    specifier: '@deepseek-ai/dsh-tool-registry-native',
    anchor: 'factory',
  },
  projections: {
    specifier: '@deepseek-ai/dsh-session-projection',
    anchor: 'factory',
  },
  systemPrompt: {
    specifier: '@deepseek-ai/dsh-system-prompt',
    anchor: 'factory',
  },
  files: { specifier: '@deepseek-ai/dsh-fs-local', anchor: 'factory' },
  directory: {
    specifier: '@deepseek-ai/dsh-working-directory',
    anchor: 'factory',
  },
  tools: { specifier: '@deepseek-ai/dsh-tools', anchor: 'factory' },
  agents: { specifier: '@deepseek-ai/dsh-agent', anchor: 'factory' },
  loop: { specifier: '@deepseek-ai/dsh-agent-loop', anchor: 'factory' },
  jsonl: {
    specifier: '@deepseek-ai/dsh-session-persistence-jsonl',
    anchor: 'factory',
  },
  storage: { specifier: '@deepseek-ai/dsh-storage', anchor: 'factory' },
  domain: { specifier: '@deepseek-ai/dsh-storage-domain', anchor: 'factory' },
  workspace: { specifier: '@deepseek-ai/dsh-workspace', anchor: 'factory' },
  typert: { specifier: '@deepseek-ai/dsh-typert-registry', anchor: 'factory' },
  defaultModel: {
    specifier: '@deepseek-ai/dsh-agent-default-model',
    anchor: 'factory',
  },
  credentials: { specifier: '@deepseek-ai/dsh-credentials', anchor: 'factory' },
  commands: { specifier: '@deepseek-ai/dsh-commands', anchor: 'controller' },
  connection: {
    specifier: '@deepseek-ai/dsh-client-connection',
    anchor: 'controller',
  },
  attachment: {
    specifier: '@deepseek-ai/dsh-attachment-local',
    anchor: 'factory',
  },
  upload: {
    specifier: '@deepseek-ai/dsh-client-file-upload',
    anchor: 'factory',
  },
  query: {
    specifier: '@deepseek-ai/dsh-session-query-sqlite',
    anchor: 'factory',
  },
  controller: {
    specifier: '@deepseek-ai/dsh-api-session-controller',
    anchor: 'factory',
  },
  sdk: { specifier: '@deepseek-ai/dsh-sdk-jsonrpc-server', anchor: 'factory' },
  schedule: { specifier: '@deepseek-ai/dsh-schedule', anchor: 'factory' },
};
const TITLE = 'AllRice once control';
const PROMPT = 'Synthetic schedule control only. Never execute business work.';
const INIT = 'Initialize isolated once control. No business execution.';
const PROVIDER = 'allrice-schedule-control-denied';
const MODEL = 'denied';
const BACKEND = 'allrice-native-once';
export async function openNativeScheduleControlHost(
  input,
  NativeScheduleOnceError,
) {
  return openControlHost(input, NativeScheduleOnceError);
}

export async function openNativeScheduleV2ControlHost(
  input,
  NativeScheduleOnceError,
  codec,
) {
  return openControlHost(input, NativeScheduleOnceError, codec);
}

async function openControlHost(
  { source, backend, auxiliaryBackend, stats },
  NativeScheduleOnceError,
  v2Codec,
) {
  const m = await source.loadModules();
  if (Boolean(v2Codec) !== (m.schedule.scheduleDomain.version === 2))
    throw new NativeScheduleOnceError('binding_invalid');
  const ctx = new m.cordis.Context();
  let server;
  let scheduleFiber;
  let bootTask, mountTask, closing;
  let stopping = false;
  const live = () => {
    if (stopping) throw new NativeScheduleOnceError('closed');
  };
  // These gates live for the entire context, including initialization and replay.
  ctx.on('agent/pre-step', async () => {
    stats.preStepDenials++;
    return { kind: 'reject' };
  });
  // eslint-disable-next-line require-yield -- Control streams always reject before producing a chunk.
  ctx.on('llm/stream', async function* () {
    stats.modelGateDenials++;
    throw new NativeScheduleOnceError('closed');
  });
  class DeniedAdapter extends m.llm.LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model };
    }
    // eslint-disable-next-line require-yield -- The denied adapter never produces a model chunk.
    async *stream() {
      stats.adapterCalls++;
      throw new NativeScheduleOnceError('closed');
    }
  }
  // The local credentials plugin falls back to process.env/.env. Control does
  // not mount it. Only the carrier's ephemeral browser-session signing record
  // is allowed in memory; no web server, provider credentials or ambient lookup.
  const browserKey = m.credentials.credentialKey(
    'client-connection',
    'browser-session',
  );
  class ControlCredentials extends m.credentials.CredentialProvider {
    browserRecord;
    changes = Promise.resolve();
    async resolve() {
      return undefined;
    }
    async describe() {
      return { configured: false, writable: false };
    }
    async set() {
      throw new NativeScheduleOnceError('closed');
    }
    async unset() {
      throw new NativeScheduleOnceError('closed');
    }
    async readRecord(key) {
      return key === browserKey
        ? globalThis.structuredClone(this.browserRecord)
        : undefined;
    }
    async describeRecord(key) {
      return {
        configured: key === browserKey && !!this.browserRecord,
        writable: key === browserKey,
      };
    }
    async listRecords() {
      return this.browserRecord
        ? [{ key: browserKey, kind: this.browserRecord.kind }]
        : [];
    }
    modifyRecord(key, mutate) {
      const operation = this.changes.then(async () => {
        live();
        if (key !== browserKey) throw new NativeScheduleOnceError('closed');
        const replacement = await mutate(
          globalThis.structuredClone(this.browserRecord),
        );
        if (replacement !== undefined) {
          if (replacement.kind !== 'grant')
            throw new NativeScheduleOnceError('closed');
          this.browserRecord = globalThis.structuredClone(replacement);
        }
        return globalThis.structuredClone(this.browserRecord);
      });
      this.changes = operation.catch(() => undefined);
      return operation;
    }
    async deleteRecord() {
      throw new NativeScheduleOnceError('closed');
    }
  }
  const sdk = () => {
    live();
    if (!server) throw new NativeScheduleOnceError('host_failed');
    return server;
  };
  const v2 =
    v2Codec &&
    createNativeScheduleV2HostOperations(
      () => ctx.schedule,
      NativeScheduleOnceError,
    );
  return {
    boot() {
      bootTask ??= (async () => {
        live();
        const root = source.reference.stateRoot;
        if (!isAbsolute(root))
          throw new NativeScheduleOnceError('binding_invalid');
        await mkdir(root, { recursive: true, mode: 0o700 });
        live();
        await ctx.plugin(m.llm.default);
        await ctx.plugin(v2 ? m.sessionStore.default : m.sessions.default);
        await ctx.plugin(m.jsonl, {
          root: join(root, 'sessions'),
          compression: 'none',
        });
        if (v2) await ctx.plugin(m.sessionData.default);
        await ctx.plugin(m.projections.default);
        await ctx.plugin(m.systemPrompt.default, {});
        await ctx.plugin(m.files.default);
        await ctx.plugin(m.directory.default);
        await ctx.plugin(m.tools.default, {});
        if (v2) await ctx.plugin(m.nativeTools, { allow: [] });
        ctx.tools.guard(() => {
          stats.toolDenials++;
          return 'NATIVE_SCHEDULE_CONTROL_TOOLS_DENIED';
        });
        await ctx.plugin(m.agents.default);
        await ctx.plugin(m.loop.default, { agents: [] });
        live();
        await ctx.plugin(m.storage.default);
        ctx.storage.backend.register(BACKEND, backend);
        ctx.provide(m.storage.storageBackendServiceKey(BACKEND), backend);
        ctx.storage.backend.register(
          'allrice-native-once-auxiliary',
          auxiliaryBackend,
        );
        ctx.provide(
          m.storage.storageBackendServiceKey('allrice-native-once-auxiliary'),
          auxiliaryBackend,
        );
        await ctx.plugin(m.domain, {
          backend: 'allrice-native-once-auxiliary',
          routes: { schedule: BACKEND },
        });
        await ctx.plugin(m.workspace.default);
        await ctx.plugin(m.typert.default);
        class DenyRemoteAccess extends m.cordis.Service {
          constructor(ctx) {
            super(ctx, 'remoteAccess');
          }
          allows() {
            return false;
          }
          require() {
            throw new NativeScheduleOnceError('closed');
          }
        }
        await ctx.plugin(DenyRemoteAccess);
        await ctx.plugin(m.defaultModel.default, {
          provider: PROVIDER,
          model: MODEL,
        });
        await ctx.plugin(ControlCredentials);
        await ctx.plugin(m.commands.default);
        await ctx.plugin(m.connection);
        await ctx.plugin(m.attachment.default, { dshHome: root });
        await ctx.plugin(m.upload.default);
        await ctx.plugin(m.query.default, {
          path: ':memory:',
          openAt: 'never',
        });
        await ctx.plugin(m.controller.default, { nativeOpen: false });
        live();
        ctx.llm.registerAdapter([PROVIDER], new DeniedAdapter());
        server = new m.sdk.HarnessSdkJsonRpcServer(ctx, {
          notify() {},
          request() {
            throw new NativeScheduleOnceError('closed');
          },
        });
        await server.initialize({
          cwd: root,
          provider: PROVIDER,
          model: MODEL,
        });
        live();
      })();
      return bootTask;
    },
    decodeTask(value) {
      if (v2Codec) return v2Codec.decodeControlTask(value);
      return m.schedule.scheduleDomain.tables.tasks.valueSchema.parse(value);
    },
    async initializeSession(sessionId) {
      const owned = sdk();
      await owned.getWorkingDirectory({ sessionId });
      live();
      await owned.prompt({
        sessionId,
        contentBlocks: [{ type: 'text', text: INIT }],
      });
      await owned.wait({ sessionId });
      live();
      const session = ctx.sessions.get(m.sessions.SessionId(sessionId));
      if (!session || !(await ctx.sessions.flush(session)))
        throw new NativeScheduleOnceError('history_missing');
      live();
    },
    async resumeSession(sessionId) {
      await sdk().resume({ sessionId });
      live();
    },
    mountSchedule() {
      mountTask ??= (async () => {
        live();
        scheduleFiber = await ctx.plugin(m.schedule.default, {});
        await ctx.schedule.catalog();
        live();
      })();
      return mountTask;
    },
    async catalog() {
      live();
      return v2 ? v2.catalog() : ctx.schedule.catalog();
    },
    async createOnce(sessionId, at) {
      live();
      if (v2) return v2.create(sessionId, { kind: 'at', at });
      try {
        return await ctx.schedule.create(m.sessions.SessionId(sessionId), {
          title: TITLE,
          prompt: PROMPT,
          at,
        });
      } catch (error) {
        if (
          error instanceof m.schedule.ScheduleInputError &&
          error.code === 'not_future'
        )
          throw new NativeScheduleOnceError('target_not_future');
        throw error;
      }
    },
    async createRecurring(sessionId, rule) {
      live();
      const timing = recurringTiming(rule, NativeScheduleOnceError);
      if (v2) return v2.create(sessionId, timing);
      return ctx.schedule.create(m.sessions.SessionId(sessionId), {
        title: TITLE,
        prompt: PROMPT,
        ...(timing.kind === 'every'
          ? { every_seconds: timing.every_seconds }
          : timing.kind === 'weekly'
            ? { weekly: timing.weekly }
            : { daily: timing.daily }),
      });
    },
    async updateRecurring(sessionId, id, expected, rule, expectedUpdatedAt) {
      live();
      const timing = recurringTiming(rule, NativeScheduleOnceError);
      if (v2)
        return v2.update(sessionId, id, expected, timing, expectedUpdatedAt);
      const result = await ctx.schedule.update({
        sessionId: m.sessions.SessionId(sessionId),
        id: m.schedule.ScheduleId(id),
        expected: globalThis.structuredClone(expected),
        change: timing,
        title: TITLE,
        prompt: PROMPT,
      });
      if ('record' in result) return result.record;
      if ('code' in result && result.code === 'schedule_conflict') return null;
      throw new NativeScheduleOnceError('task_invalid');
    },
    async deleteOnce(sessionId, id) {
      live();
      if (v2) return v2.delete(sessionId, id);
      await ctx.schedule.delete({
        sessionId: m.sessions.SessionId(sessionId),
        id: m.schedule.ScheduleId(id),
      });
    },
    close() {
      stopping = true;
      closing ??= (async () => {
        await bootTask?.catch(() => undefined);
        await mountTask?.catch(() => undefined);
        const failures = [];
        // Root disposal is concurrent; public consumers must drain before it.
        for (const end of [
          () => scheduleFiber?.dispose(),
          () => server?.shutdown(),
          () => ctx.fiber.dispose(),
        ])
          try {
            await end();
          } catch (error) {
            failures.push(error);
          }
        if (failures.length)
          throw new NativeScheduleOnceError('shutdown_failed');
      })();
      return closing;
    },
  };
}

/** Control-side RPC translation for the public V2 service. Business catalog
 * and account inbox RPCs retain their separate authorization boundaries. */
export function createNativeScheduleV2HostOperations(service, ErrorClass) {
  const invalid = () => {
    throw new ErrorClass('task_invalid');
  };
  function inspect(entry, sessionId) {
    const { target, status, involvedSessionIds, updatedAt, lastDelivery } =
      entry;
    if (
      target?.kind !== 'session' ||
      !target.sessionId ||
      (sessionId !== undefined && target.sessionId !== sessionId) ||
      !isDeepStrictEqual(involvedSessionIds, [target.sessionId]) ||
      !['active', 'paused', 'ended'].includes(status) ||
      (lastDelivery && lastDelivery.targetSessionId !== target.sessionId)
    )
      return invalid();
    const record = { ...entry };
    for (const field of [
      'target',
      'status',
      'involvedSessionIds',
      'createdAt',
      'updatedAt',
      'executionActive',
      'deliveryFloorEndsAt',
      'lastDelivery',
    ])
      delete record[field];
    const receipt = lastDelivery && {
      scheduledAt: lastDelivery.scheduledAt,
      deliveredAt: lastDelivery.deliveredAt,
      messageId: lastDelivery.messageId,
    };
    return {
      record,
      // This internal catalog is used to reconcile the retained PG task.
      // The public V2 domain above still exposes paused and ended distinctly.
      status: status === 'ended' ? 'inactive' : 'active',
      sessionId: target.sessionId,
      updatedAt,
      receipt,
    };
  }
  return {
    async catalog() {
      return (await service().catalog()).map((entry) => {
        const { record, status, sessionId, updatedAt, receipt } =
          inspect(entry);
        return {
          ...record,
          status,
          sessionId,
          ...(updatedAt === undefined ? {} : { updatedAt }),
          ...(receipt === undefined ? {} : { lastDelivery: receipt }),
        };
      });
    },
    async create(sessionId, timing) {
      try {
        const entry = await service().create({
          title: TITLE,
          prompt: PROMPT,
          target: { kind: 'session', sessionId },
          timing,
        });
        return inspect(entry, sessionId).record;
      } catch (error) {
        if (error?.code === 'not_future')
          throw new ErrorClass('target_not_future');
        throw error;
      }
    },
    async update(sessionId, id, expected, timing, expectedUpdatedAt) {
      const current = inspect(await service().view({ id }), sessionId);
      if (!isDeepStrictEqual(current.record, expected)) return null;
      const result = await service().edit({
        id,
        action: 'update',
        expectedUpdatedAt,
        patch: { timing, title: TITLE, prompt: PROMPT },
      });
      if (result.code === 'schedule_conflict') return null;
      return inspect(result, sessionId).record;
    },
    async delete(sessionId, id) {
      inspect(await service().view({ id }), sessionId);
      // A delivery finishing ahead of this edit may advance updatedAt. The
      // stable native id and PG's exact delete command still authorize it.
      const result = await service().edit({
        id,
        action: 'delete',
      });
      if (result.id !== id || result.deleted !== true) return invalid();
    },
  };
}

export function recurringTiming(rule, NativeScheduleOnceError) {
  if (
    rule?.kind === 'every' &&
    Object.keys(rule).sort().join(',') === 'kind,seconds' &&
    Number.isSafeInteger(rule.seconds) &&
    rule.seconds >= 60 &&
    rule.seconds <= 31_536_000
  )
    return { kind: 'every', every_seconds: rule.seconds };
  if (
    ['daily', 'weekly'].includes(rule?.kind) &&
    Object.keys(rule).sort().join(',') ===
      (rule.kind === 'weekly'
        ? 'kind,time,timezone,weekdays'
        : 'kind,time,timezone') &&
    /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(rule.time) &&
    typeof rule.timezone === 'string' &&
    rule.timezone.length <= 64
  ) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: rule.timezone });
    } catch {
      throw new NativeScheduleOnceError('binding_invalid');
    }
    if (rule.kind === 'weekly') {
      if (
        !Array.isArray(rule.weekdays) ||
        rule.weekdays.length < 1 ||
        rule.weekdays.length > 7 ||
        !Array.from(rule.weekdays).every(
          (day, i, days) =>
            Number.isInteger(day) &&
            day >= 1 &&
            day <= 7 &&
            (i === 0 || day > days[i - 1]),
        )
      )
        throw new NativeScheduleOnceError('binding_invalid');
      return {
        kind: 'weekly',
        weekly: {
          time: rule.time,
          time_zone: rule.timezone,
          weekdays: [...rule.weekdays],
        },
      };
    }
    return {
      kind: 'daily',
      daily: { time: rule.time, time_zone: rule.timezone },
    };
  }
  throw new NativeScheduleOnceError('binding_invalid');
}
