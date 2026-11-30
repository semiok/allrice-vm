import { timingSafeEqual } from 'node:crypto';
import type {
  DEntryAccountHostKey,
  DEntryEmployeePresetSnapshot,
  DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import type { Context } from '@deepseek-ai/cordis';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { installAccountEmployeeToolGuard } from './account-employee-tool-guard.js';
import { createStageAAccountGuest } from './account-guest-runtime.js';

export const name = 'allrice-account-guest-control';
export const inject = [
  'agentPresets',
  'agents',
  'connection',
  'sessionController',
  'sessionProjections',
  'sessions',
  'tools',
  'workspaceController',
  'workspaceRegistry',
];

type Configuration = {
  host: DEntryAccountHostKey;
  employees: readonly string[];
  presets: readonly DEntryEmployeePresetSnapshot[];
  seal: { runtimeDigest: string; bwrapSha256: string };
  plugins: PresetDefinition['plugins'];
  reverseOrigin: string;
  egressCapability: string;
  secret: string;
};

type Facts = Readonly<{
  messageId: string;
  cursor: number;
  observedCursor: number;
  terminal: 'succeeded' | 'failed' | null;
}>;

export function nativeInboxFacts(
  inspection: Pick<
    Awaited<ReturnType<Context['sessionController']['inspect']>>,
    'events' | 'inheritedEventCount'
  >,
  wanted: Readonly<{
    messageId: string;
    source: 'prompt' | 'schedule' | 'recovery';
    requestId?: string;
  }>,
): Facts | null {
  // Seeded history belongs to another Session, even when it reuses the
  // original message id. The accepted cursor is the first actual splice.
  const events = inspection.events.slice(inspection.inheritedEventCount);
  type Event = (typeof events)[number];
  type Input = Extract<Event, { type: 'user/message' }>['data'];
  function matchesInput({ id, source }: Input) {
    if (id !== wanted.messageId) return false;
    // The runtime schedule plugin extends the native discriminator when loaded.
    const kind: string = String(source?.kind);
    if (wanted.source === 'schedule') return kind === 'schedule';
    if (wanted.source === 'recovery' && kind === 'schedule') return true;
    return (
      source?.kind === 'user' &&
      'rpcId' in source &&
      typeof source.rpcId === 'string' &&
      (wanted.requestId === undefined || source.rpcId === wanted.requestId)
    );
  }
  const insertion = events.find(
    (event) =>
      event.type === 'agent/inbox/spliced' &&
      event.data.inserted.some(matchesInput),
  );
  const input = events.find(
    (event) => event.type === 'user/message' && matchesInput(event.data),
  );
  const accepted = insertion ?? input;
  if (!accepted) return null;
  let terminal: Facts['terminal'] = null;
  if (input) {
    const start = events.findLast(
      (event) =>
        event.seq < input.seq &&
        (event.type === 'turn/start' || event.type === 'turn/end'),
    );
    const ended = events.find(
      (event) =>
        event.seq > input.seq &&
        (event.type === 'turn/start' || event.type === 'turn/end'),
    );
    if (
      start?.type === 'turn/start' &&
      ended?.type === 'turn/end' &&
      ended.data.turn === start.data.turn
    )
      terminal =
        ended.data.reason.kind === 'completed' ? 'succeeded' : 'failed';
  }
  return {
    messageId: wanted.messageId,
    cursor: accepted.seq,
    observedCursor: events.at(-1)!.seq,
    terminal,
  };
}

function matches(expected: string, supplied: string | null) {
  return (
    supplied !== null &&
    /^[0-9a-f]{64}$/.test(supplied) &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  );
}

export async function apply(ctx: Context, config: Configuration) {
  const linuxHome = '/run/allrice-stage-a/linux-account-guest.js';
  const linux: typeof LinuxAccount = await import(linuxHome);
  const closing = new AbortController();
  const { host, secret, reverseOrigin, egressCapability } = config;
  if (!/^[0-9a-f]{64}$/.test(secret))
    throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');

  function reverse(
    command: 'read-session' | 'register-child',
    args: object,
    signal: AbortSignal,
  ) {
    const active = AbortSignal.any([signal, closing.signal]);
    active.throwIfAborted();
    return fetch(new URL('/v1/account-control', reverseOrigin), {
      method: 'POST',
      redirect: 'error',
      signal: active,
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + egressCapability,
        'x-allrice-account-control': secret,
      },
      body: JSON.stringify({ generation: host.generation, command, args }),
    });
  }

  const guest = await createStageAAccountGuest(ctx, {
    binding: host,
    seal: config.seal,
    lifetime: closing.signal,
    linux,
    plugins: config.plugins,
    employees: config.employees,
    authority: {
      async readSession(id, signal) {
        const response = await reverse('read-session', { id }, signal);
        if (response.status === 404) return null;
        if (!response.ok) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        const binding = (await response.json()) as DEntryEmployeeSessionBinding;
        signal.throwIfAborted();
        return { binding, revoked: closing.signal };
      },
      // Employee directories are real A2 roots. This bridge grants no virtual
      // files unless the Worker supplies exact immutable per-operation files.
      async readCapabilityViews() {
        return [];
      },
    },
    async registerChild(parent, id, signal) {
      const response = await reverse('register-child', { parent, id }, signal);
      if (!response.ok) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      const binding = (await response.json()) as DEntryEmployeeSessionBinding;
      signal.throwIfAborted();
      return binding;
    },
  });
  installAccountEmployeeToolGuard(ctx);
  for (const preset of config.presets)
    await guest.sessions.ensurePreset(preset);

  const commands = {
    prove: async () => ({ host }),
    workspace: (args: { id: string }, signal: AbortSignal) =>
      guest.employeeWorkspace(args.id, signal),
    'ensure-preset': async (
      args: { preset: DEntryEmployeePresetSnapshot },
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      await guest.sessions.ensurePreset(args.preset);
      signal.throwIfAborted();
      return null;
    },
    'create-session': async (
      args: Parameters<typeof guest.sessions.create>[0],
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      const created = await guest.sessions.create(args);
      signal.throwIfAborted();
      return created;
    },
    'inspect-session': (
      args: { id: string; workspaceId: string },
      signal: AbortSignal,
    ) => guest.sessions.inspect(args.id, args.workspaceId, signal),
    'select-blank-preset': async (
      args: { id: string; preset: string },
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      await guest.sessions.selectBlankPreset(args.id, args.preset);
      signal.throwIfAborted();
      return null;
    },
    rename: async (
      args: { id: string; title: string },
      signal: AbortSignal,
    ) => {
      await guest.history.rename(args.id, args.title, signal);
      return null;
    },
    'read-title': async (args: { id: string }, signal: AbortSignal) =>
      (await guest.history.readTitle(args.id, signal)) ?? null,
    archive: async (
      args: { id: string; archived: boolean; stopActivity: boolean },
      signal: AbortSignal,
    ) => {
      await guest.history.archive(
        args.id,
        args.archived,
        args.stopActivity,
        signal,
      );
      return null;
    },
    'read-archived': (args: { id: string }, signal: AbortSignal) =>
      guest.history.readArchived(args.id, signal),
    'read-inbox': async (
      args: Parameters<typeof nativeInboxFacts>[1] & { id: string },
      signal: AbortSignal,
    ) => {
      const id = args.id as SessionId;
      const live = ctx.sessions.get(id);
      const snapshot = await ctx.sessionController.inspect(id, signal);
      const facts = nativeInboxFacts(snapshot, args);
      if (!facts) return null;
      if (
        live &&
        (!(await ctx.sessions.flush(live)) || live !== ctx.sessions.get(id))
      )
        throw Error('D_ENTRY_ACCOUNT_NATIVE_INBOX_UNCONFIRMED');
      signal.throwIfAborted();
      return facts;
    },
  };
  type Command = keyof typeof commands;

  ctx.connection.fetch.register({
    // rc.2 exact custom fetch routes run only for its authenticated Node peer.
    path: '/api/allrice-account/control',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (
        !matches(secret, request.headers.get('x-allrice-account-control')) ||
        closing.signal.aborted
      )
        return new Response(null, { status: 404 });
      const body: { generation?: unknown; command?: unknown; args?: unknown } =
        await request.json();
      if (
        body.generation !== host.generation ||
        typeof body.command !== 'string' ||
        !Object.hasOwn(commands, body.command) ||
        !body.args ||
        typeof body.args !== 'object'
      )
        return new Response(null, { status: 404 });
      const dispatch = commands[body.command as Command] as (
        args: Record<string, unknown>,
        signal: AbortSignal,
      ) => Promise<unknown>;
      const signal = AbortSignal.any([request.signal, closing.signal]);
      try {
        const value = await dispatch(
          body.args as Record<string, unknown>,
          signal,
        );
        signal.throwIfAborted();
        return Response.json({ value });
      } catch (error) {
        if (error instanceof Error && error.name === 'ApiSessionNotFound')
          return Response.json({ code: 'session/not-found' }, { status: 404 });
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'workspace/session-active' &&
          'details' in error
        )
          return Response.json(
            { code: error.code, details: error.details },
            { status: 409 },
          );
        return new Response(null, { status: 503 });
      }
    },
  });
  ctx.provide('allriceAccountGuestReady', true);
  ctx.effect(() => () => closing.abort());
}
