import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { zstdDecompressSync } from 'node:zlib';
import type {
  DEntryAccountHostKey,
  DEntryEmployeeSessionBinding,
  RequestContext,
} from '@allrice/contracts';
import {
  getDatabase,
  listDEntryNativeRunCandidates,
  publishDEntryNativeRunTerminal,
  readPlatformModelSettings,
  withDEntryAccountFirstModelDispatch,
  withDEntryAccountModelPoolDispatch,
} from '@allrice/database';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import {
  createModelGateway,
  createNativeModelCallReferences,
  createOwnedModelTransport,
  createPostgresModelGatewayStore,
  type GatewayProvider,
} from '@allrice/model-gateway';
import { expect, vi } from 'vitest';
import {
  FixtureAdmission,
  nativeProviderFixture,
} from '../../../packages/model-gateway/src/gateway.fixture.ts';
import type { setupNativeWebFixture } from '../src/native-web/owner.native.fixture.js';
import { createProductionNativeModelExecution } from '../src/person-vm/production-native-model-execution.js';
import { createProductionPersonVmAuthority } from '../src/person-vm/production-authority.js';
import { dEntryNativeRunJournalSelection } from '../src/person-vm/retained-native-run-reader.js';

/** Only the provider response and physical VM are fixtures. Reference issuance,
 * model admission, first-write locks, usage receipts and A5 terminal are real. */
export async function openBrandMediaModelFixture(input: {
  context: RequestContext;
  host: DEntryAccountHostKey;
  binding: DEntryEmployeeSessionBinding;
  runId: string;
  fixture: Awaited<ReturnType<typeof setupNativeWebFixture>>;
  cleanup: (() => Promise<void>)[];
  origin: string;
  signal: AbortSignal;
  stream: GatewayProvider['stream'];
  verifyWireInput: (text: string, tools: unknown) => void;
}) {
  const { context, host, binding, runId, fixture, cleanup, signal } = input;
  const db = getDatabase();
  const settings = await readPlatformModelSettings(db);
  const { connectionId } = settings.configuration;
  const [slot] = await db<{ slot: 1 | 2; revision: string }[]>`
    select slot,extract(epoch from updated_at)::text as revision
    from allrice_codex_subscriptions where enabled`;
  if (!slot) throw Error('Missing test subscription');
  const codex = { ...slot, connectionId };
  const model = {
    provider: 'openai-codex',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
  } as const;
  const current = createProductionPersonVmAuthority(fixture.lifetime.signal);
  const execution = createProductionNativeModelExecution();
  const references = createNativeModelCallReferences(
    execution.authority,
    signal,
  );
  const store = createPostgresModelGatewayStore(db);
  const transport = createOwnedModelTransport('brand-media-provider-fixture');
  cleanup.push(
    () => current.close(),
    () => transport.close(),
  );
  const wireProvider = await nativeProviderFixture(input.origin, {
    api: 'openai-codex-responses',
    codexModel: model.model,
  });
  cleanup.push(() => wireProvider.close());
  const gateway = createModelGateway({
    ownerId: randomUUID(),
    authority: {
      ...execution.authority,
      async withAccountModelDispatch(
        call,
        caller,
        route,
        _effort,
        send,
        transaction,
      ) {
        if (!route?.codex) throw Error('Missing test Codex dispatch grant');
        const scope = { ...binding, codex: route.codex };
        await withDEntryAccountModelPoolDispatch(
          scope,
          {
            connectionId,
            model: call.model,
            reasoningEffort: model.reasoningEffort,
          },
          caller,
          (tx) =>
            withDEntryAccountFirstModelDispatch(
              context,
              scope,
              caller,
              (assertLoginCurrent) => send(transaction, assertLoginCurrent),
              tx,
              async (locked) => {
                try {
                  return await execution.authority.lockAccountExecution!(
                    call,
                    caller,
                    locked,
                  );
                } catch (error) {
                  console.error(
                    'BrandMedia fixture first-write authorization',
                    error,
                  );
                  throw error;
                }
              },
            ),
          transaction,
        );
      },
    },
    store,
    admission: new FixtureAdmission().injection,
    provider: {
      ...wireProvider.provider,
      fetchOwned: transport.fetchOwned,
      async assertDispatchCurrent(active) {
        active.throwIfAborted();
        return { codex, assertCurrent: () => active.throwIfAborted() };
      },
      async *stream(call, request, active, predispatch) {
        let completed = false;
        for await (const frame of wireProvider.provider.stream(
          call,
          request,
          active,
          predispatch,
        )) {
          if (frame.type === 'finish') completed = true;
        }
        expect(completed).toBe(true);
        yield* input.stream(call, request, active);
      },
    },
  });
  cleanup.push(() => gateway.close());
  const sessions: DEntryEmployeeSessionNativePort = {
    async ensurePreset() {},
    async create() {
      throw Error('Fixture root already exists');
    },
    async inspect(id) {
      if (id !== binding.nativeSessionId)
        throw Error('Unexpected fixture Session');
      return {
        ...binding,
        agentPreset: binding.preset.agentPreset,
        liveAgentPreset: binding.preset.agentPreset,
        started: false,
        subagent: false,
      };
    },
    async selectBlankPreset() {
      throw Error('Unexpected fixture preset change');
    },
  };
  const installed = await execution.attach(
    {
      current,
      lifetime: fixture.lifetime.signal,
      providers: {
        applicationBuild: { manifestDigest: 'brand-media-fixture' },
      },
      account: {
        runJournalOwners: () => [],
        async currentModel() {
          return {
            key: host,
            guest: fixture.owner,
            sessions,
            async readAcceptedMessage() {
              return null;
            },
          };
        },
      },
      issueReference: gateway.issueReference!.bind(gateway),
      reserveNativeModelCall: store.reserveNativeCall,
    } as unknown as Parameters<typeof execution.attach>[0],
    {
      route: { ...model, transport: 'sse', classify: () => null },
      routeRevoked: fixture.lifetime.signal,
      assertRouteCurrent: async () => fixture.lifetime.signal,
      bindReference() {},
      issueCall: references.issue,
      readModelMetadata: vi.fn(),
      confirmTransportStopped: vi.fn(),
      scoped: {
        accountModelSelection: { connectionId, reasoningEffort: 'high' },
        allowsAccountSelection: () => true,
        offersOpenAiSolHigh: () => false,
        accountModelPin: () => undefined,
        select: () => model,
        assertCurrent: async () => fixture.lifetime.signal,
        async observeCurrent(_call, signal, observe) {
          await observe(signal, async () => {});
          return fixture.lifetime.signal;
        },
        guestCatalog: vi.fn(),
        applies: () => false,
      },
    },
  );
  cleanup.push(() => installed.close());
  return {
    sessions,
    async handle(request: IncomingMessage, response: ServerResponse) {
      if (request.url === '/v1/codex/responses') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        const json =
          request.headers['content-encoding'] === 'zstd'
            ? zstdDecompressSync(bytes)
            : bytes;
        const body = JSON.parse(json.toString('utf8')) as {
          model?: unknown;
          input?: unknown;
          tools?: unknown;
        };
        expect(body.model).toBe(model.model);
        if (!Array.isArray(body.input) || !body.input.length)
          throw Error('Missing input at the test model endpoint');
        const declarations: unknown[] = [];
        if (body.tools !== undefined) {
          if (!Array.isArray(body.tools)) throw Error('Malformed model tools');
          declarations.push(...body.tools);
        }
        // Codex RC.4 can publish function declarations as developer input
        // items. Check the complete outbound list across both locations.
        for (const item of body.input) {
          if (item?.type !== 'additional_tools') continue;
          if (item.role !== 'developer' || !Array.isArray(item.tools))
            throw Error('Malformed Codex additional_tools item');
          declarations.push(...item.tools);
        }
        input.verifyWireInput(json.toString('utf8'), declarations);
        const event = JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_brand_media_fixture',
            status: 'completed',
            output: [],
            usage: { input_tokens: 7, output_tokens: 5, total_tokens: 12 },
          },
        });
        response
          .writeHead(200, { 'content-type': 'text/event-stream' })
          .end('data: ' + event + '\n\n');
        return;
      }
      const service = installed.references?.find(
        ({ path }) => path === request.url,
      );
      if (service?.resolve && request.url === '/v1/reference') {
        const resolved = await service.resolve(request, host, signal, () => {});
        try {
          await resolved.dispatch(response, signal);
        } finally {
          await resolved.close?.();
        }
        return;
      }
      if (request.url === '/v1/stream' && installed.redeem) {
        const call = await references.resolveCall(
          request.headers,
          host,
          signal,
        );
        installed.redeem(call, signal);
        await gateway.handle(request, response, call, signal);
        return;
      }
      response.writeHead(403).end();
    },
    async finish() {
      const owner = {
        ...host,
        vmInstanceId: host.instanceId,
        workspaceId: binding.workspaceId,
        employeeInstanceId: binding.employeeInstanceId,
        employeeRelease: binding.preset.employeeVersionId,
      };
      const { candidates } = await listDEntryNativeRunCandidates(owner);
      const latest = candidates.findLast(
        (candidate) =>
          candidate.runId === runId && candidate.attempt.kind === 'assistant',
      );
      if (!latest) throw Error('Missing BrandMedia model Run');
      const read = () =>
        fixture.owner.readPersistedRunTerminalFor(
          dEntryNativeRunJournalSelection(latest),
          (caller) => fixture.current(context, host, caller),
          signal,
        );
      await expect.poll(read, { timeout: 5_000 }).not.toBeNull();
      const terminal = await read();
      if (!terminal) throw Error('Missing BrandMedia tool turn terminal');
      expect(terminal.reason).toBe('completed');
      expect(
        await publishDEntryNativeRunTerminal(latest, terminal, signal, {
          owner,
        }),
      ).toBe(true);
      const ledger = await store.usage(host.personId, host.organizationId);
      expect(ledger.attemptCount).toBeGreaterThanOrEqual(1);
    },
  };
}
