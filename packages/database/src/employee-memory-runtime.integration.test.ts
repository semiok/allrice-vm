/** Actual PG transactions, original memory writers and 990 caller lifecycle.
 * ONLY the missing module/B/call/human-source/first-admission producers are represented
 * by the explicitly named owner contract fixture below. Its relation and
 * private assembly mock are never installed in production or a public port. */
import { randomUUID } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';
import type { Sql, TransactionSql } from 'postgres';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  AdoptedHumanSourceProjectionSchema,
  CurrentEmployeeBusinessProjectionSchema,
  DefaultPartnerProfile,
  LogicalExecutionBindingProjectionSchema,
  RunMemoryContextV2StateSchema,
  renderMemoryDetailV2,
  type ActualNativeCallSelectorProjection,
  type AdoptedHumanSourceProjection,
  type EmployeeBusinessTargetProjection,
  type PersonalMemoryPair,
  type RequestContext,
} from '@allrice/contracts';
import { z } from 'zod';
import * as client from './core/client.ts';
import { traceMemory, seedIndex, sizes } from './memory-performance.fixture.ts';
import { contextCheckpointChecksum } from './conversation/conversation-checkpoint.ts';
import {
  createStorageMetadata,
  DataAccessError,
  markStorageReady,
} from './data.ts';
import {
  createEmployeeMemoryPort,
  EmployeeMemoryWriteOutcomeUnknown,
} from './employee-memory-port.ts';
import {
  NativeMemoryReconcileTargetSchema,
  type NativeMemoryTarget,
} from './employee-memory-runtime.ts';
import { nativeMemorySource } from './memory-native-source.ts';
import { readLockedNativeMemoryCurrent } from './memory-runtime-current.ts';
import { withDedicatedCallerTransaction } from './business-runtime/caller-transaction.ts';
import { readApplicationBuiltinModules } from './builtin-modules.ts';
import { updateDEntryReleasePolicy } from './d-entry-release-policy.ts';
import { authorizeFixturePlatformAdministrator } from './platform-authority.fixture.ts';
import { approveSyntheticCurrentEmployeeExecution } from './current-execution.fixture.ts';
import type * as MemoryRuntimeBinding from './memory-runtime-binding.ts';
import {
  MemoryRuntimeModuleOriginSchema,
  type MemoryRuntimeAssembly,
  type MemoryRuntimeOwnerReads,
} from './memory-runtime-binding.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
} from './identity.ts';
import { ensureGeneralEmployeeInstance } from './employees/employee-instances.ts';
import {
  createEmployee,
  manageEmployeeAssignments,
  updateEmployeeStatus,
} from './employees/employeehub.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import { seedLegacy3xRolloutPolicy } from './d-entry-release-policy.fixture.ts';
import {
  createChatSession,
  ensureDefaultEmployee,
  updateChatSession,
} from './workspace/service.ts';
import { insertEmployeeMemoryPair } from './workspace/employee-memory-mutation.ts';
import type { EmployeeMemoryScope } from './workspace/employee-memory.ts';

const ownerFixture = vi.hoisted(() => ({
  assembly: null as MemoryRuntimeAssembly | null,
}));
vi.mock('./memory-runtime-binding.ts', async (original) => {
  const actual = await original<typeof MemoryRuntimeBinding>();
  return {
    ...actual,
    requireMemoryRuntimeAssembly: () =>
      ownerFixture.assembly ?? actual.requireMemoryRuntimeAssembly(),
  };
});

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
const live = () => new AbortController().signal;
function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const memoryModule = {
  kind: 'builtin' as const,
  moduleId: 'employee-memory' as const,
};
// Explicit contract-fake current policy; different from the original captured
// app below so a current build cannot accidentally become historical origin.
const fixtureApplicationModules = {
  schemaVersion: 1 as const,
  policy: 'all-enabled' as const,
  applicationBuild: {
    sourceSha: 'd'.repeat(40),
    sourceTree: 'e'.repeat(40),
    manifestDigest: `sha256:${'f'.repeat(64)}`,
    webBuildId: 'fixture-current-app',
  },
  builtinModules: {
    deliverables: true as const,
    'enterprise-materials': true as const,
    'employee-memory': true as const,
    capabilities: true as const,
  },
};
const ExecutionSchema = z
  .object({
    binding: LogicalExecutionBindingProjectionSchema,
    nativeOwnerRef: z.string(),
    nativeProfileRef: z.string(),
    nativeSessionRef: z.string(),
    parentSessionRef: z.string().nullable(),
    moduleConfigRevisionRef: z.string(),
    moduleOrigin: MemoryRuntimeModuleOriginSchema,
  })
  .strict();
type AuthorityRow = {
  allowed: boolean;
  source_allowed: boolean;
  execution_live: boolean;
  revision: number;
  config_ref: string;
  facts: unknown;
  observations: unknown;
  revoked_sources: string[];
  first_allowed: boolean;
  source_revision: number;
};

suite(
  'native memory owner transactions under an explicit producer contract fixture',
  () => {
    let database: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    const releases: (() => void)[] = [],
      pending: Promise<unknown>[] = [];
    const track = <T>(promise: Promise<T>) => {
      pending.push(promise);
      void promise.catch(() => {});
      return promise;
    };
    beforeAll(async () => {
      vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '1');
      database = await createRuntimeFixtureDatabase();
      await seedLegacy3xRolloutPolicy(database.db);
      vi.spyOn(client, 'getDatabase').mockReturnValue(database.db);
      await database.db`create table memory_runtime_owner_contract_fixture(
      id uuid primary key,owner_id uuid not null,allowed boolean not null default true,
      execution_live boolean not null default true,
      revision integer not null default 1,config_ref text not null,
      facts jsonb not null,observations jsonb not null,
      first_allowed boolean not null default true,reject_receipt boolean not null default false,receipt_gate text,commit_gate text,context_gate text)`;
      await database.db`create table memory_runtime_source_contract_fixture(
      id uuid primary key references memory_runtime_owner_contract_fixture(id),
      source_allowed boolean not null default true,revoked_sources text[] not null default '{}',revision integer not null default 1)`;
      await database.db`create function memory_runtime_contract_reject_receipt() returns trigger language plpgsql as $$
      declare gate_key text;
      begin
        select receipt_gate into gate_key from memory_runtime_owner_contract_fixture where owner_id=new.owner_id;
        if gate_key is not null then perform pg_advisory_xact_lock(hashtextextended(gate_key,0)); end if;
        if exists(select 1 from memory_runtime_owner_contract_fixture f where f.owner_id=new.owner_id and f.reject_receipt)
          then raise exception 'fixture_receipt_rejected' using errcode='P0001'; end if;
        return new;
      end $$`;
      await database.db`create trigger memory_runtime_contract_reject_receipt before insert on allrice_employee_memory_operations
      for each row execute function memory_runtime_contract_reject_receipt()`;
      await database.db`create function memory_runtime_contract_commit_gate() returns trigger language plpgsql as $$
      declare gate_key text;
      begin
        select commit_gate into gate_key from memory_runtime_owner_contract_fixture where owner_id=new.owner_id;
        if gate_key is not null then perform pg_advisory_xact_lock(hashtextextended(gate_key,0)); end if;
        return new;
      end $$`;
      await database.db`create constraint trigger memory_runtime_contract_commit_gate after insert on allrice_employee_memory_operations
      deferrable initially deferred for each row execute function memory_runtime_contract_commit_gate()`;
      await database.db`create function memory_runtime_contract_context_gate() returns trigger language plpgsql as $$
      declare gate_key text;
      begin
        select context_gate into gate_key from memory_runtime_owner_contract_fixture where owner_id=new.owner_id;
        if gate_key is not null then perform pg_advisory_xact_lock(hashtextextended(gate_key,0)); end if;
        return new;
      end $$`;
      await database.db`create trigger memory_runtime_contract_context_gate before update on allrice_employee_memory_contexts
      for each row execute function memory_runtime_contract_context_gate()`;
    }, 120000);
    beforeEach(async () => {
      await seedLegacy3xRolloutPolicy(database.db);
    });
    afterEach(async () => {
      for (const releaseGate of releases.splice(0)) releaseGate();
      await Promise.allSettled(pending.splice(0));
      ownerFixture.assembly = null;
      vi.restoreAllMocks();
      vi.spyOn(client, 'getDatabase').mockReturnValue(database.db);
    }, 30000);
    afterAll(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await database?.close();
    }, 30000);

    class MissingProducerOwnerContractFixture implements MemoryRuntimeAssembly {
      readonly id = randomUUID();
      readonly threadId = randomUUID();
      readonly rootRequest = `fixture-root-request:${randomUUID()}`;
      readonly rememberRequest = `fixture-remember-request:${randomUUID()}`;
      readonly readRequest = `fixture-read-request:${randomUUID()}`;
      readonly childRequest = `fixture-child-request:${randomUUID()}`;
      readonly applicationName = `memory-runtime-contract:${randomUUID()}`;
      readonly pids: number[] = [];
      readonly steeringCalls = new Set<string>();
      readonly businessScope;
      readonly root: z.infer<typeof ExecutionSchema>;
      readonly observations: Record<string, z.infer<typeof ExecutionSchema>>;
      readonly port = createEmployeeMemoryPort({
        qualification: {
          requireCurrentAccess: async (_context, _target, signal) => {
            await this.row(database.db, false, signal);
          },
        },
      });
      constructor(
        readonly context: RequestContext,
        readonly scope: EmployeeMemoryScope,
      ) {
        this.businessScope = {
          organizationId: scope.organizationId,
          workspaceId: scope.workspaceId,
          ownerId: scope.ownerId,
          employeeInstanceId: scope.instanceId,
          employeeId: scope.employeeId,
        };
        const rootSessionRef = `fixture-root:${randomUUID()}`;
        this.root = {
          binding: {
            scope: this.businessScope,
            threadId: this.threadId,
            executionGeneration: '4.0',
            b: `fixture-B:${randomUUID()}`,
            executionBoundaryRef: `fixture-boundary:${randomUUID()}`,
            rootOriginRef: `fixture-root-origin:${randomUUID()}`,
            rootSessionRef,
            nativeCall: null,
          },
          nativeOwnerRef: `fixture-original-owner:${randomUUID()}`,
          nativeProfileRef: `fixture-original-profile:${randomUUID()}`,
          nativeSessionRef: rootSessionRef,
          parentSessionRef: null,
          moduleConfigRevisionRef: 'fixture-config-1',
          moduleOrigin: {
            kind: 'builtin',
            moduleId: 'employee-memory',
            applicationBuild: {
              sourceSha: 'a'.repeat(40),
              sourceTree: 'b'.repeat(40),
              manifestDigest: `sha256:${'c'.repeat(64)}`,
              webBuildId: 'fixture-original-app',
            },
          },
        };
        const call = {
          rootSessionRef,
          parentSessionRef: null,
          sessionRef: rootSessionRef,
          callRef: `fixture-call:${randomUUID()}`,
          toolId: 'memory_remember',
          toolVersion: 'fixture-native-v1',
        };
        const childSessionRef = `fixture-child:${randomUUID()}`;
        this.observations = {
          [this.rootRequest]: this.root,
          [this.rememberRequest]: {
            ...this.root,
            binding: { ...this.root.binding, nativeCall: call },
          },
          [this.readRequest]: {
            ...this.root,
            binding: {
              ...this.root.binding,
              nativeCall: {
                ...call,
                callRef: `fixture-read:${randomUUID()}`,
                toolId: 'memory_read',
              },
            },
          },
          [this.childRequest]: {
            ...this.root,
            nativeSessionRef: childSessionRef,
            parentSessionRef: rootSessionRef,
            binding: {
              ...this.root.binding,
              nativeCall: {
                ...call,
                parentSessionRef: rootSessionRef,
                sessionRef: childSessionRef,
                callRef: `fixture-child-read:${randomUUID()}`,
                toolId: 'memory_read',
              },
            },
          },
        };
      }
      async install() {
        await database.db`insert into memory_runtime_owner_contract_fixture(id,owner_id,config_ref,facts,observations)
        values(${this.id},${this.scope.ownerId},'fixture-config-1',${database.db.json(this.root)},${database.db.json(this.observations)})`;
        await database.db`insert into memory_runtime_source_contract_fixture(id) values(${this.id})`;
        ownerFixture.assembly = this;
        return this;
      }
      async row(tx: Sql | TransactionSql, lock: boolean, signal: AbortSignal) {
        const [row] = await tx<
          AuthorityRow[]
        >`select f.*,s.source_allowed,s.revoked_sources,s.revision source_revision
        from memory_runtime_owner_contract_fixture f join memory_runtime_source_contract_fixture s on s.id=f.id
        where f.id=${this.id} ${lock ? tx`for share of f` : tx``}`;
        signal.throwIfAborted();
        if (!row?.allowed) throw Error('fixture_current_module_denied');
        return row;
      }
      projection(target: EmployeeBusinessTargetProjection, row: AuthorityRow) {
        if (
          target.workspaceId !== this.scope.workspaceId ||
          target.employeeInstanceId !== this.scope.instanceId ||
          target.threadId !== this.threadId ||
          (target.module.kind !== 'not-applicable' &&
            (target.module.kind !== 'builtin' ||
              target.module.moduleId !== 'employee-memory'))
        )
          throw Error('fixture_current_target_denied');
        return CurrentEmployeeBusinessProjectionSchema.parse({
          scope: this.businessScope,
          threadId: target.threadId,
          access: target.access,
          identityRevisionRef: `fixture-current-${row.revision}`,
          executionGeneration: '4.0',
          module:
            target.module.kind === 'not-applicable'
              ? { kind: 'not-applicable' }
              : {
                  ...memoryModule,
                  applicationModules: fixtureApplicationModules,
                },
        });
      }
      async current(
        _context: RequestContext,
        target: EmployeeBusinessTargetProjection,
        signal: AbortSignal,
      ) {
        const { module } = this.projection(
          target,
          await this.row(database.db, false, signal),
        );
        if (module.kind !== 'builtin') throw Error('expected builtin');
        return module.applicationModules;
      }
      source(
        call: ActualNativeCallSelectorProjection,
        row: AuthorityRow,
      ): AdoptedHumanSourceProjection {
        const observations = z
          .record(z.string(), ExecutionSchema)
          .parse(row.observations);
        if (
          !row.source_allowed ||
          !Object.values(observations).some(
            (observation) =>
              JSON.stringify(observation.binding.nativeCall) ===
              JSON.stringify(call.nativeCall),
          ) ||
          call.nativeCall.toolId !== 'memory_remember' ||
          JSON.stringify(call.scope) !== JSON.stringify(this.businessScope) ||
          call.b !== this.root.binding.b ||
          call.threadId !== this.threadId ||
          call.executionBoundaryRef !==
            this.root.binding.executionBoundaryRef ||
          call.rootOriginRef !== this.root.binding.rootOriginRef
        )
          throw Error('fixture_actual_human_source_denied');
        const sourceRef = `fixture-human:${call.nativeCall.callRef}`;
        if (row.revoked_sources.includes(sourceRef))
          throw Error('fixture_current_source_revoked');
        return AdoptedHumanSourceProjectionSchema.parse({
          ...call,
          sourceRef,
          proof: {
            version: 'fixture-proof-v1',
            digest: `fixture-proof:${call.nativeCall.callRef}`,
          },
          accessRevisionRef: `fixture-access-${row.source_revision}`,
          ...(this.steeringCalls.has(call.nativeCall.callRef)
            ? { kind: 'adopted-steering', adoptedByExecution: true }
            : { kind: 'ordinary-human-message' }),
        });
      }
      async bind(
        tx: Sql | TransactionSql,
        _context: RequestContext,
        target: EmployeeBusinessTargetProjection,
        signal: AbortSignal,
      ): Promise<MemoryRuntimeOwnerReads> {
        const [identity] = await tx<
          { pid: number }[]
        >`select set_config('application_name',${this.applicationName},true),pg_backend_pid() pid`;
        this.pids.push(identity!.pid);
        const read = () => this.row(tx, true, signal);
        // Distinct current/module and human-source owners preserve the declared
        // lock order. Source sessions are acquired before memory-order.
        const readSource = async () => {
          const row = await this.row(tx, false, signal);
          const [source] = await tx<
            {
              source_allowed: boolean;
              revoked_sources: string[];
              source_revision: number;
            }[]
          >`
          select source_allowed,revoked_sources,revision source_revision from memory_runtime_source_contract_fixture where id=${this.id} for share`;
          return { ...row, ...source! };
        };
        return {
          current: async () => this.projection(target, await read()),
          firstContext: async (selector) => {
            const row = await read();
            if (
              !row.execution_live ||
              !row.first_allowed ||
              selector.workspaceId !== this.scope.workspaceId ||
              selector.employeeInstanceId !== this.scope.instanceId ||
              selector.threadId !== this.threadId ||
              selector.nativeRequestRef !== this.rootRequest
            )
              throw new DataAccessError('authorization_denied');
            const observations = z
              .record(z.string(), ExecutionSchema)
              .parse(row.observations);
            return ExecutionSchema.parse(
              observations[selector.nativeRequestRef],
            );
          },
          actual: async (selector) => {
            const row = await read(),
              observations = z
                .record(z.string(), ExecutionSchema)
                .parse(row.observations);
            if (
              !row.execution_live ||
              selector.workspaceId !== this.scope.workspaceId ||
              selector.employeeInstanceId !== this.scope.instanceId ||
              selector.threadId !== this.threadId
            )
              throw Error('fixture_actual_execution_denied');
            const execution = observations[selector.nativeRequestRef];
            if (!execution) throw Error('fixture_actual_request_unknown');
            return { ...execution, moduleConfigRevisionRef: row.config_ref };
          },
          stored: async (selector) => {
            const row = await read();
            if (
              selector.workspaceId !== this.scope.workspaceId ||
              selector.employeeInstanceId !== this.scope.instanceId ||
              selector.threadId !== this.threadId ||
              selector.b !== this.root.binding.b
            )
              throw Error('fixture_stored_execution_denied');
            return ExecutionSchema.parse(row.facts);
          },
          adopted: async (selector) => {
            const row = await readSource();
            if (!row.execution_live)
              throw Error('fixture_actual_execution_denied');
            return this.source(selector, row);
          },
          qualifyStoredSources: async (origins) => {
            const row = await readSource();
            const allowed = new Set<string>();
            for (const origin of origins) {
              const stored = nativeMemorySource(origin.metadata, true);
              if (!stored) continue;
              const resolved = this.source(
                {
                  scope: stored.scope,
                  threadId: stored.threadId,
                  b: stored.b,
                  executionBoundaryRef: stored.executionBoundaryRef,
                  rootOriginRef: stored.rootOriginRef,
                  nativeCall: stored.nativeCall,
                },
                row,
              );
              if (
                resolved.sourceRef === stored.sourceRef &&
                resolved.kind === stored.kind &&
                resolved.proof.version === stored.proof.version &&
                resolved.proof.digest === stored.proof.digest
              )
                allowed.add(origin.id);
            }
            return { allowed };
          },
          storedSource: async (selector) => {
            // Deliberately independent of execution_live. Current source and
            // original call association still have to be present and match.
            const result = this.source(selector, await readSource());
            if (result.sourceRef !== selector.sourceRef)
              throw Error('fixture_stored_source_mismatch');
            return result;
          },
        };
      }
      target(nativeRequestRef = this.rootRequest): NativeMemoryTarget {
        return {
          workspaceId: this.scope.workspaceId,
          employeeInstanceId: this.scope.instanceId,
          threadId: this.threadId,
          nativeRequestRef,
          module: memoryModule,
        };
      }
      issue(signal = live()) {
        return this.port.issueContext(this.context, this.target(), signal);
      }
      restore(signal = live(), b = this.root.binding.b) {
        return this.port.restoreContext(
          this.context,
          {
            workspaceId: this.scope.workspaceId,
            employeeInstanceId: this.scope.instanceId,
            threadId: this.threadId,
            b,
            module: memoryModule,
          },
          signal,
        );
      }
      read(number: number, signal = live(), request = this.readRequest) {
        return this.port.readOrdinal(
          this.context,
          this.target(request),
          { number },
          signal,
        );
      }
      async remember(
        input: unknown = { summary: '原始候选', details: '原始完整说明' },
        signal = live(),
        request = this.rememberRequest,
      ) {
        const result = await this.port.remember(
          this.context,
          this.target(request),
          { action: 'remember', ...(input as object) },
          signal,
        );
        expect(result).not.toHaveProperty('summary');
        const [row] =
          await database.db`select memory_id from allrice_employee_memory_operations where owner_id=${this.scope.ownerId} and operation_key=${result.operationKey}`;
        return { ...result, id: row!.memory_id as string };
      }
      async reconcile(request = this.rememberRequest) {
        const row = await this.row(database.db, false, live()),
          observation = this.observations[request];
        if (!observation?.binding.nativeCall)
          throw Error('fixture_real_call_required');
        const b = observation.binding,
          source = this.source(
            {
              scope: b.scope,
              threadId: b.threadId,
              b: b.b,
              executionBoundaryRef: b.executionBoundaryRef,
              rootOriginRef: b.rootOriginRef,
              nativeCall: observation.binding.nativeCall,
            },
            row,
          );
        return this.port.reconcileRemember(
          this.context,
          NativeMemoryReconcileTargetSchema.parse({
            scope: source.scope,
            threadId: source.threadId,
            b: source.b,
            executionBoundaryRef: source.executionBoundaryRef,
            rootOriginRef: source.rootOriginRef,
            nativeCall: source.nativeCall,
            sourceRef: source.sourceRef,
            module: memoryModule,
          }),
          live(),
        );
      }
      async state() {
        const [row] = await database.db<
          {
            id: string;
            document: string;
            state: unknown;
            module_config_revision_ref: string;
            module_release: unknown;
          }[]
        >`
        select id,document,state,module_config_revision_ref,module_release from allrice_employee_memory_contexts
        where organization_id=${this.scope.organizationId} and workspace_id=${this.scope.workspaceId}
          and owner_id=${this.scope.ownerId} and instance_id=${this.scope.instanceId} and budget_ref=${this.root.binding.b}`;
        return row
          ? { ...row, state: RunMemoryContextV2StateSchema.parse(row.state) }
          : null;
      }
      async change(
        fields: Partial<{
          allowed: boolean;
          source_allowed: boolean;
          execution_live: boolean;
          config_ref: string;
          revoked_sources: string[];
          first_allowed: boolean;
          reject_receipt: boolean;
          receipt_gate: string | null;
          commit_gate: string | null;
          context_gate: string | null;
        }>,
      ) {
        const { source_allowed, revoked_sources, ...current } = fields;
        const source = {
          ...(source_allowed === undefined ? {} : { source_allowed }),
          ...(revoked_sources === undefined ? {} : { revoked_sources }),
        };
        await database.db.begin(async (tx) => {
          if (Object.keys(current).length)
            await tx`update memory_runtime_owner_contract_fixture set ${tx(current)},revision=revision+1 where id=${this.id}`;
          if (Object.keys(source).length)
            await tx`update memory_runtime_source_contract_fixture set ${tx(source)},revision=revision+1 where id=${this.id}`;
        });
      }
      async secondCall() {
        const request = `fixture-another-request:${randomUUID()}`,
          old = this.observations[this.rememberRequest];
        if (!old?.binding.nativeCall) throw Error('fixture_real_call_required');
        this.observations[request] = {
          ...old,
          binding: {
            ...old.binding,
            nativeCall: {
              ...old.binding.nativeCall,
              callRef: `fixture-call:${randomUUID()}`,
            },
          },
        };
        await database.db`update memory_runtime_owner_contract_fixture set observations=${database.db.json(this.observations)} where id=${this.id}`;
        return request;
      }
    }

    async function setup(pairs: PersonalMemoryPair[] = [], custom = false) {
      const suffix = randomUUID();
      const principal = await ensureBootstrapPortalPrincipal({
        organizationSlug: `native-memory-${suffix}`,
        organizationName: 'Native memory fixture',
        workspaceSlug: 'default',
        workspaceName: 'Default',
        email: `native-memory-${suffix}@example.test`,
        displayName: 'Owner',
        role: custom ? 'admin' : 'member',
      });
      const authenticated = (await authenticateSession(
        (await createSession(principal.user.id)).token,
        principal,
      ))!;
      const context = { ...authenticated, workspaceId: principal.workspaceId };
      if (custom)
        await authorizeFixturePlatformAdministrator(
          database.db,
          principal.user.id,
        );
      const assignment = custom
        ? await createEmployee(context, {
            workspaceId: principal.workspaceId,
            name: 'Memory archive test employee',
            description: 'Candidate write while the employee is archived',
            partnerProfile: DefaultPartnerProfile,
          })
        : await ensureDefaultEmployee(context, principal.workspaceId);
      if (!assignment) throw Error('fixture_assignment_required');
      await ensureGeneralEmployeeInstance(database.db, assignment.id);
      const f = await new MissingProducerOwnerContractFixture(context, {
        organizationId: principal.organizationId,
        workspaceId: principal.workspaceId,
        ownerId: principal.user.id,
        instanceId: assignment.id,
        employeeId: assignment.employeeId,
      }).install();
      await database.db.begin(async (tx) => {
        for (const pair of pairs)
          await insertEmployeeMemoryPair(tx, context, f.scope, pair, {
            sourceType: 'user',
            sourceId: null,
            sourceLabel: 'real pair fixture',
            trust: 'user_confirmed',
            confidence: 1,
            lifecycleState: 'durable',
            memoryClass: 'work_note',
          });
      });
      return f;
    }
    it('measures native issue, continuation and write costs without per-pin reads', async () => {
      for (const total of sizes) {
        const f = await setup();
        await database.db.begin((tx) => seedIndex(tx, f.scope, total));
        const t = await traceMemory(database.db);
        try {
          const document = await t.measure('native-issue', total, () =>
            f.issue(),
          );
          expect(Buffer.byteLength(document)).toBeLessThanOrEqual(18303);
          expect(
            await t.measure('native-restore', total, () => f.restore()),
          ).toEqual(document);
          if (total === 101) expect(await f.read(101)).toContain('事实101');
          const result = await t.measure('native-write', total, () =>
            f.remember({ summary: '周报风险', details: '财务除外' }),
          );
          if (total === 2048) expect(result.budgetTight).toBe(true);
        } finally {
          await t.close();
        }
      }
    }, 60000);
    async function writing(pairs: PersonalMemoryPair[] = [], custom = false) {
      const f = await setup(pairs, custom);
      await f.issue();
      f.pids.length = 0;
      return f;
    }
    async function newIndex(f: MissingProducerOwnerContractFixture) {
      // The fixture has a single synthetic B. Remove only its setup snapshot to model a fresh issuance.
      await database.db`delete from allrice_employee_memory_contexts where id=${(await f.state())!.id}`;
      return f.issue();
    }
    async function effects(f: MissingProducerOwnerContractFixture) {
      const [row] = await database.db<
        {
          memories: number;
          revisions: number;
          audits: number;
          operations: number;
        }[]
      >`
      select (select count(*)::int from allrice_memories where owner_id=${f.scope.ownerId}) memories,
        (select count(*)::int from allrice_memory_revisions r join allrice_memories m on m.id=r.memory_id where m.owner_id=${f.scope.ownerId}) revisions,
        (select count(*)::int from allrice_audit_events where actor_id=${f.scope.ownerId} and action='memory.create') audits,
        (select count(*)::int from allrice_employee_memory_operations where owner_id=${f.scope.ownerId}) operations`;
      return row;
    }
    async function mutation(
      f: MissingProducerOwnerContractFixture,
      id: string,
    ) {
      const detail = await f.port.detail(
        f.context,
        {
          workspaceId: f.scope.workspaceId,
          instanceId: f.scope.instanceId,
          memoryId: id,
        },
        live(),
      );
      return {
        target: { workspaceId: f.scope.workspaceId, memoryId: id },
        body: {
          instanceId: f.scope.instanceId,
          expectedRevision: detail.memory.revision,
          pairDigest: detail.memory.pairDigest,
          idempotencyKey: randomUUID(),
        },
      };
    }
    async function hold(work: (tx: TransactionSql) => Promise<unknown>) {
      const entered = gate<number>(),
        releaseGate = gate();
      releases.push(() => releaseGate.resolve());
      const holding = track(
        database.db.begin(async (tx) => {
          const [identity] = await tx<
            { pid: number }[]
          >`select pg_backend_pid() pid`;
          await work(tx);
          entered.resolve(identity!.pid);
          await releaseGate.promise;
        }),
      );
      return {
        pid: await entered.promise,
        release: () => releaseGate.resolve(),
        done: holding,
      };
    }
    async function blockedBy(blocker: number) {
      let ids: number[] = [];
      await expect
        .poll(async () => {
          const rows = await database.db<
            { pid: number }[]
          >`select pid from pg_stat_activity
        where datname=current_database() and pid<>pg_backend_pid() and ${blocker}=any(pg_blocking_pids(pid)) order by pid`;
          ids = rows.map((row) => row.pid);
          return ids;
        })
        .toHaveLength(1);
      return ids[0]!;
    }

    it('reads current memory execution authority on the owner transaction and fences the real rollout writer until commit', async () => {
      const f = await setup();
      await authorizeFixturePlatformAdministrator(database.db, f.scope.ownerId);
      approveSyntheticCurrentEmployeeExecution();
      const policy = {
        revision: 'selected-by-publisher',
        defaultGeneration: '3.x' as const,
        selections: [
          {
            organizationId: f.scope.organizationId,
            personId: f.scope.ownerId,
          },
        ],
      };
      await updateDEntryReleasePolicy(f.context, policy);
      const thread = await createChatSession(
        f.context,
        {
          workspaceId: f.scope.workspaceId,
          employeeInstanceId: f.scope.instanceId,
          title: 'Memory current fence',
        },
        { executionGeneration: '4.0' },
      );
      const target = {
        workspaceId: f.scope.workspaceId,
        employeeInstanceId: f.scope.instanceId,
        threadId: thread.id,
        access: 'execute' as const,
        module: memoryModule,
      };
      const modules = await readApplicationBuiltinModules('worker');
      const run = <T>(work: (tx: Sql) => Promise<T>) =>
        withDedicatedCallerTransaction(database.db, work, live());
      const read = (tx: Sql) =>
        readLockedNativeMemoryCurrent(tx, f.context, target, modules, live());
      await expect(
        run((tx) =>
          readLockedNativeMemoryCurrent(
            tx,
            f.context,
            { ...target, threadId: randomUUID() },
            modules,
            live(),
          ),
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });

      const reached = gate<number>();
      const release = gate();
      releases.push(() => release.resolve());
      const caller = track(
        run(async (tx) => {
          expect(await read(tx)).toMatchObject({
            scope: f.businessScope,
            threadId: thread.id,
            executionGeneration: '4.0',
            module: memoryModule,
          });
          const [dbSession] = await tx<
            { pid: number }[]
          >`select pg_backend_pid() pid`;
          reached.resolve(dbSession!.pid);
          await release.promise;
        }),
      );
      const callerPid = await Promise.race([
        reached.promise,
        caller.then(() => {
          throw Error('current fence closed before it was observed');
        }),
      ]);
      const applicationName = `memory-rollout-writer:${randomUUID().slice(0, 8)}`;
      const writer = client.createDedicatedDatabase({
        options: {
          ...database.db.options,
          connection: {
            ...database.db.options.connection,
            application_name: applicationName,
          },
        },
      });
      try {
        vi.spyOn(client, 'getDatabase').mockReturnValueOnce(writer);
        const withdraw = track(
          updateDEntryReleasePolicy(f.context, {
            ...policy,
            selections: [],
          }),
        );
        await expect
          .poll(async () => {
            const [blocked] = await database.db`
            select 1 from pg_stat_activity
            where application_name = ${applicationName}
              and ${callerPid}=any(pg_blocking_pids(pid))
          `;
            return Boolean(blocked);
          })
          .toBe(true);
        release.resolve();
        await caller;
        await withdraw;
      } finally {
        release.resolve();
        await writer.end({ timeout: 2 });
      }

      await expect(run(read)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
    });

    it.each(['archive', 'assignment withdrawal'] as const)(
      'commits the admitted candidate before real employee %s without a foreign-key lock inversion',
      async (operation) => {
        const f = await writing([], true);
        const entered = gate();
        const release = gate();
        releases.push(() => release.resolve());
        ownerFixture.assembly = {
          current: f.current.bind(f),
          async bind(tx, context, target, signal) {
            const reads = await f.bind(tx, context, target, signal);
            return {
              ...reads,
              async adopted(selector) {
                const source = await reads.adopted(selector);
                entered.resolve();
                await release.promise;
                return source;
              },
            };
          },
        };
        const candidate = track(f.remember());
        await Promise.race([
          entered.promise,
          candidate.then(() => {
            throw Error('candidate returned before its insert was held');
          }),
        ]);

        const applicationName = `memory-archive-writer:${randomUUID().slice(0, 8)}`;
        const writer = client.createDedicatedDatabase({
          options: {
            ...database.db.options,
            connection: {
              ...database.db.options.connection,
              application_name: applicationName,
            },
          },
        });
        const connection = vi
          .spyOn(client, 'getDatabase')
          .mockReturnValue(writer);
        try {
          const withdraw = track(
            operation === 'archive'
              ? updateEmployeeStatus(f.context, f.scope.employeeId, {
                  workspaceId: f.scope.workspaceId,
                  status: 'archived',
                })
              : manageEmployeeAssignments(f.context, {
                  workspaceId: f.scope.workspaceId,
                  employeeId: f.scope.employeeId,
                  userIds: [],
                }).then(() => undefined),
          );
          await expect
            .poll(async () => {
              const [blocked] = await database.db`
            select 1 from pg_stat_activity
            where application_name=${applicationName}
            and ${f.pids[0]!}=any(pg_blocking_pids(pid))
          `;
              return Boolean(blocked);
            })
            .toBe(true);
          release.resolve();
          const outcomes = await Promise.allSettled([candidate, withdraw]);
          expect(outcomes).toEqual([
            {
              status: 'fulfilled',
              value: expect.objectContaining({
                status: 'applied',
              }),
            },
            { status: 'fulfilled', value: undefined },
          ]);
          connection.mockReturnValue(database.db);
          expect(await effects(f)).toEqual({
            memories: 1,
            revisions: 1,
            audits: 1,
            operations: 1,
          });
          await expect(
            f.remember({ summary: 'after withdrawal', details: null }),
          ).rejects.toMatchObject({
            code: 'authorization_denied',
          });
          expect(await effects(f)).toEqual({
            memories: 1,
            revisions: 1,
            audits: 1,
            operations: 1,
          });
        } finally {
          connection.mockReturnValue(database.db);
          release.resolve();
          await writer.end({ timeout: 2 });
        }
      },
    );

    it('pins the original adopted app version separately from current availability and config edits', async () => {
      const f = await setup([
        { summary: 'original pin', details: 'complete body' },
      ]);
      const document = await f.issue();
      const first = (await f.state())!;
      expect(first.module_release).toEqual(f.root.moduleOrigin);
      expect(first.module_release).not.toEqual({
        ...f.root.moduleOrigin,
        applicationBuild: fixtureApplicationModules.applicationBuild,
      });
      await f.change({
        config_ref: 'fixture-config-2',
        first_allowed: false,
      });
      expect(await f.restore()).toBe(document);
      expect((await f.state())!.module_release).toEqual(first.module_release);
      expect((await f.state())!.module_config_revision_ref).toBe(
        'fixture-config-1',
      );
    });

    it('refuses missing original application provenance even when current builtin availability is complete', async () => {
      const f = await setup();
      const invalid = {
        ...f.root,
        moduleOrigin: {
          kind: 'builtin',
          moduleId: 'employee-memory',
          applicationBuild: null,
        },
      };
      await database.db`update memory_runtime_owner_contract_fixture
        set observations=${database.db.json({ ...f.observations, [f.rootRequest]: invalid })} where id=${f.id}`;
      await expect(f.issue()).rejects.toMatchObject({ name: 'ZodError' });
      expect(await f.state()).toBeNull();
    });

    it.each([0, 100, 101])(
      'issues the COMPLETE ordinary active set at %i without truncation or a 2048-token cap',
      async (count) => {
        const f = await setup(
          Array.from({ length: count }, (_, i) => ({
            summary: `${String(i).padStart(3, '0')}${'😀'.repeat(37)}`,
            details: i % 2 ? null : '完整说明',
          })),
        );
        const text = await f.issue(),
          saved = (await f.state())!;
        expect(saved.state.pins).toHaveLength(count);
        expect(saved.state.initial.bytes).toBe(Buffer.byteLength(text, 'utf8'));
        if (count === 100)
          expect(saved.state.initial.bytes).toBeGreaterThan(15_000);
        expect(saved.state.spentBytes).toBe(saved.state.initial.bytes);
        expect(await f.issue()).toBe(text);
        expect((await f.state())!.id).toBe(saved.id);
        const [runs] =
          await database.db`select count(*)::int n from allrice_employee_runs where owner_id=${f.scope.ownerId}`;
        expect(runs!.n).toBe(0);
      },
    );

    it('updates, forgets, reopens its exact frozen document and invalidates only its own archived numbers until clear', async () => {
      const f = await writing([{ summary: '保留本人的条目', details: null }]);
      const initial = await f.remember({
        summary: '周报先列风险',
        details: '财务周报除外',
      });
      const doc = await newIndex(f);
      const pins = (await f.state())!.state.pins;
      const target = pins.find((p) => p.id === initial.id)!;
      await f.read(target.number);
      const before = await f.state();
      const update = {
        action: 'update',
        number: target.number,
        summary: '周报先列进度',
        details: '财务周报除外',
        memoryClass: 'user_preference',
      };
      const call = await f.secondCall();
      const result = await f.remember(update, live(), call);
      expect(result.status).toBe('applied');
      expect(await f.restore()).toBe(doc);
      await expect(f.read(target.number)).rejects.toMatchObject({
        code: 'MEMORY_TARGET_INVALIDATED',
      });
      expect(await f.state()).toEqual(before);
      expect(await f.remember(update, live(), call)).toEqual(result);
      const other = pins.find((p) => p.id !== initial.id)!;
      expect(await f.read(other.number)).toContain('保留本人的条目');
      const fresh = await newIndex(f);
      expect(fresh).toContain('周报先列进度');
      expect(fresh).not.toContain('周报先列风险');
      const n = (await f.state())!.state.pins.find(
        (p) => p.id === result.id,
      )!.number;
      const forgetCall = await f.secondCall();
      await f.remember(
        { action: 'forget', reason: 'explicit', number: n },
        live(),
        forgetCall,
      );
      await expect(f.read(n)).rejects.toMatchObject({
        code: 'MEMORY_TARGET_INVALIDATED',
      });
      expect(await f.reconcile(forgetCall)).toMatchObject({
        originalReceiptCurrent: true,
      });
      const query = {
        workspaceId: f.scope.workspaceId,
        instanceId: f.scope.instanceId,
      };
      const list = await f.port.list(f.context, query, live());
      const clear = {
        ...query,
        collectionVersion: list.collectionVersion,
        idempotencyKey: randomUUID(),
      };
      expect(await f.port.clear(f.context, clear, live())).toMatchObject({
        status: 'applied',
      });
      await expect(f.restore()).rejects.toMatchObject({
        code: 'MEMORY_CONTEXT_UNAVAILABLE',
      });
      await f.port.create(
        f.context,
        { ...query, idempotencyKey: randomUUID(), summary: '后来记住' },
        live(),
      );
      await f.port.clear(f.context, clear, live(), true);
      await f.port.clear(f.context, clear, live());
      expect((await f.port.list(f.context, query, live())).counts.active).toBe(
        1,
      );
    });

    it('lets the ordinary root owner update a confirmed pair in place by number and forget another confirmed pair', async () => {
      const f = await writing([
        { summary: '周报格式', details: '先写风险' },
        { summary: '已经过时', details: null },
        { summary: '另一条本人记录', details: '仍要保留' },
      ]);
      const { pins } = (await f.state())!.state;
      const bySummary = new Map(
        (
          await f.port.list(
            f.context,
            {
              workspaceId: f.scope.workspaceId,
              instanceId: f.scope.instanceId,
            },
            live(),
          )
        ).active.map((row) => [row.summary, row.id]),
      );
      const pin = (summary: string) =>
        pins.find(({ id }) => id === bySummary.get(summary))!;
      const update = {
        action: 'update',
        number: pin('周报格式').number,
        summary: '周报格式',
        details: '先写进度',
        memoryClass: 'work_note',
      };
      await expect(
        f.remember(
          {
            ...update,
            summary: '另一条本人记录',
          },
          live(),
          await f.secondCall(),
        ),
      ).rejects.toMatchObject({
        details: { reason: 'cas_conflict' },
      });
      const result = await f.remember(update);
      expect(result.status).toBe('applied');
      expect(await f.remember(update)).toEqual(result);
      const outdated = pin('已经过时');
      const forgotten = await f.remember(
        {
          action: 'forget',
          reason: 'explicit',
          number: outdated.number,
        },
        live(),
        await f.secondCall(),
      );
      expect(forgotten).toMatchObject({ status: 'applied', id: outdated.id });
      for (const number of [update.number, outdated.number])
        await expect(f.read(number)).rejects.toMatchObject({
          code: 'MEMORY_TARGET_INVALIDATED',
        });
      const [replacement] = await database.db`
        select trust_level, source_type, details, last_verified_at
        from allrice_memories where id=${result.id}
      `;
      expect(replacement).toEqual({
        trust_level: 'derived',
        source_type: 'message',
        details: update.details,
        last_verified_at: null,
      });
      const next = await newIndex(f);
      expect(next).toContain('周报格式');
      expect(next).toContain('另一条本人记录');
      expect(next).not.toContain('已经过时');
    });

    it('preserves the confirmed copy when the ordinary root deduplicates a mixed-trust pair', async () => {
      const pair = { summary: '周报格式', details: '先写风险' };
      const f = await writing();
      const derived = await f.remember(pair);
      const confirmed = await database.db.begin((tx) =>
        insertEmployeeMemoryPair(tx, f.context, f.scope, pair, {
          sourceType: 'user',
          sourceId: null,
          sourceLabel: 'confirmed duplicate fixture',
          trust: 'user_confirmed',
          confidence: 1,
          lifecycleState: 'durable',
          memoryClass: 'work_note',
        }),
      );
      await newIndex(f);
      const { pins } = (await f.state())!.state;
      expect(pins).toHaveLength(2);
      const confirmedPin = pins.find(({ id }) => id === confirmed.id)!;
      const derivedPin = pins.find(({ id }) => id === derived.id)!;
      const action = { action: 'forget', reason: 'duplicate' };
      const before = await effects(f);
      await expect(
        f.remember(
          {
            ...action,
            number: confirmedPin.number,
            keepNumber: derivedPin.number,
          },
          live(),
          await f.secondCall(),
        ),
      ).rejects.toMatchObject({ details: { reason: 'cas_conflict' } });
      expect(await effects(f)).toEqual(before);

      const dedup = {
        ...action,
        number: derivedPin.number,
        keepNumber: confirmedPin.number,
      };
      const call = await f.secondCall();
      const receipt = await f.remember(dedup, live(), call);
      expect(receipt).toMatchObject({ status: 'applied', id: derived.id });
      expect(await f.remember(dedup, live(), call)).toEqual(receipt);
      await expect(f.read(derivedPin.number)).rejects.toMatchObject({
        code: 'MEMORY_TARGET_INVALIDATED',
      });
      expect(await f.read(confirmedPin.number)).toContain(pair.details);
      const rows = await database.db`
        select id, trust_level, revision from allrice_memories
        where owner_id=${f.scope.ownerId} and archived_at is null
      `;
      expect(rows).toEqual([
        {
          id: confirmedPin.id,
          trust_level: 'user_confirmed',
          revision: confirmedPin.revision,
        },
      ]);
    });

    it('protects owner-confirmed records from foreign logins, adopted steering, child calls and missing direct evidence', async () => {
      const f = await writing([{ summary: '本人确认', details: '保持' }]);
      const [target] = (await f.state())!.state.pins;
      const action = {
        action: 'forget',
        reason: 'explicit',
        number: target!.number,
      };
      const initial = await effects(f);
      for (const foreign of [
        { ...f.context, organizationId: randomUUID() },
        { ...f.context, actor: { type: 'user' as const, id: randomUUID() } },
      ])
        await expect(
          f.port.remember(foreign, f.target(f.rememberRequest), action, live()),
        ).rejects.toBeInstanceOf(DataAccessError);

      const steering = await f.secondCall();
      f.steeringCalls.add(
        f.observations[steering]!.binding.nativeCall!.callRef,
      );
      await expect(f.remember(action, live(), steering)).rejects.toMatchObject({
        details: { reason: 'cas_conflict' },
      });
      const child = f.observations[f.childRequest]!;
      child.binding.nativeCall!.toolId = 'memory_remember';
      await database.db`update memory_runtime_owner_contract_fixture
        set observations=${database.db.json(f.observations)} where id=${f.id}`;
      await expect(
        f.remember(action, live(), f.childRequest),
      ).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await f.change({ source_allowed: false });
      await expect(f.remember(action)).rejects.toThrow(
        'fixture_actual_human_source_denied',
      );
      expect(await effects(f)).toEqual(initial);
      expect(await f.read(target!.number)).toContain('本人确认');
    });
    it('persists one active pair/revision/audit/receipt for concurrent same-call retries, and conflicts on changed payload', async () => {
      const f = await writing(
        Array.from({ length: 100 }, (_, i) => ({
          summary: `active${i}`,
          details: null,
        })),
      );
      const before = (await effects(f))!;
      const input = {
        summary: ' 同一\n候选 ',
        details: '完整\n条件😀',
        memoryClass: 'user_preference',
      };
      const results = await Promise.all([
        f.remember(input),
        f.remember(input),
        f.remember(input),
      ]);
      expect(results[1]).toEqual(results[0]);
      expect(results[2]).toEqual(results[0]);
      expect(results[0]).toMatchObject({
        status: 'applied',
      });
      await f.change({ config_ref: 'fixture-config-2' });
      expect(await f.remember(input)).toEqual(results[0]);
      expect(await effects(f)).toEqual({
        memories: before.memories + 1,
        revisions: before.revisions + 1,
        audits: before.audits + 1,
        operations: before.operations + 1,
      });
      await expect(
        f.remember({ ...input, details: '不同完整内容' }),
      ).rejects.toMatchObject({ details: { reason: 'idempotency_conflict' } });
      const list = await f.port.list(
        f.context,
        { workspaceId: f.scope.workspaceId, instanceId: f.scope.instanceId },
        live(),
      );
      expect(list.counts).toEqual({ active: 101, pending: 0 });
      const [row] = await database.db<
        { source_type: string; source_id: string | null; metadata: unknown }[]
      >`
      select source_type,source_id,metadata from allrice_memories where id=${results[0]!.id}`;
      expect(row).toMatchObject({ source_type: 'message', source_id: null });
      const metadata = nativeMemorySource(row!.metadata)!;
      expect(metadata.nativeCall.callRef).toBe(
        f.observations[f.rememberRequest]!.binding.nativeCall!.callRef,
      );
      expect(metadata.b).toBe(f.root.binding.b);
      expect(metadata).not.toHaveProperty('accessRevisionRef');
      expect(await f.reconcile()).toMatchObject({
        status: 'recorded',
        effect: { operationKey: results[0]!.operationKey },
        originalReceiptCurrent: true,
      });
    });

    it.each(['correct', 'withdraw'] as const)(
      'uses original %s semantics, keeps native metadata and invalidates the old candidate receipt',
      async (action) => {
        const f = await writing(),
          receipt = await f.remember();
        const expected = await mutation(f, receipt.id);
        await f.change({ execution_live: false });
        if (action === 'correct')
          await f.port.correct(
            f.context,
            {
              ...expected,
              body: {
                ...expected.body,
                summary: '本人更正后的摘要',
                details: '完整更正',
                reason: 'owner correction',
              },
            },
            live(),
          );
        else await f.port[action](f.context, expected, live());
        const current = await f.reconcile();
        expect(current).toMatchObject({
          effect: { operationKey: receipt.operationKey, current: false },
          originalReceiptCurrent: false,
        });
        expect(current).not.toHaveProperty('summary');
        await f.change({ execution_live: true });
        await expect(f.remember()).resolves.toMatchObject({ current: false });
        const [row] = await database.db<
          { metadata: unknown }[]
        >`select metadata from allrice_memories where id=${receipt.id}`;
        expect(nativeMemorySource(row!.metadata)).not.toBeNull();
      },
    );

    it('requires real current source for pending transitions, while message/null without controlled native metadata stays denied', async () => {
      const f = await writing(),
        receipt = await f.remember(),
        expected = await mutation(f, receipt.id);
      await f.change({ execution_live: false, source_allowed: false });
      await expect(f.port.confirm(f.context, expected, live())).rejects.toThrow(
        'fixture_actual_human_source_denied',
      );
      await expect(
        f.port.correct(
          f.context,
          {
            ...expected,
            body: {
              ...expected.body,
              summary: '更正',
              details: null,
              reason: 'owner correction',
            },
          },
          live(),
        ),
      ).rejects.toThrow('fixture_actual_human_source_denied');
      await f.change({ source_allowed: true });
      let legacy!: Awaited<ReturnType<typeof insertEmployeeMemoryPair>>;
      await database.db.begin(async (tx) => {
        legacy = await insertEmployeeMemoryPair(
          tx,
          f.context,
          f.scope,
          { summary: '没有受管来源', details: null },
          {
            sourceType: 'message',
            sourceId: null,
            sourceLabel: 'unqualified fixture',
            trust: 'derived',
            confidence: 0.8,
            lifecycleState: 'candidate',
            memoryClass: 'work_note',
          },
        );
      });
      await expect(
        f.port.confirm(f.context, await mutation(f, legacy.id), live()),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(
        (
          await f.port.detail(
            f.context,
            {
              workspaceId: f.scope.workspaceId,
              instanceId: f.scope.instanceId,
              memoryId: receipt.id,
            },
            live(),
          )
        ).memory.state,
      ).toBe('active');
      // No original execution is required for the actual stored-source branch.
      await f.port.confirm(f.context, expected, live());
      expect(await f.reconcile()).toMatchObject({ status: 'recorded' });
    });

    it('rechecks ALL issued pins: withdrawing one source prevents disclosing the other ordinal without spending budget', async () => {
      const f = await writing(),
        a = await f.remember(),
        otherRequest = await f.secondCall(),
        b = await f.remember(
          { summary: '另一条候选', details: '另一条完整说明' },
          live(),
          otherRequest,
        );

      await newIndex(f);
      const before = (await f.state())!,
        aPin = before.state.pins.find((pin) => pin.id === a.id)!,
        bPin = before.state.pins.find((pin) => pin.id === b.id)!;
      expect(aPin.number).not.toBe(bPin.number);
      await f.change({
        revoked_sources: [
          `fixture-human:${f.observations[f.rememberRequest]!.binding.nativeCall!.callRef}`,
        ],
      });
      await expect(f.read(bPin.number)).rejects.toThrow(
        'fixture_current_source_revoked',
      );
      expect((await f.state())!.state).toEqual(before.state);
    });

    it('restores old B/pins and consumed UTF-8 budget across fresh dedicated sessions/config/edit, and never repairs a missing restore collection', async () => {
      const original = { summary: '原摘要😀', details: '原完整条件😀' },
        f = await setup([original]);
      await expect(f.restore()).rejects.toMatchObject({
        code: 'MEMORY_CONTEXT_UNAVAILABLE',
      });
      expect(await f.state()).toBeNull();
      const document = await f.issue(),
        initial = (await f.state())!;
      await expect(f.restore(live(), 'different-B')).rejects.toThrow(
        'fixture_stored_execution_denied',
      );
      expect(await f.read(1)).toBe(renderMemoryDetailV2(1, original));
      const spent = (await f.state())!;
      const id = initial.state.pins[0]!.id,
        expected = await mutation(f, id);
      await f.port.correct(
        f.context,
        {
          ...expected,
          body: {
            ...expected.body,
            summary: '当前更正摘要',
            details: '当前更正说明',
            reason: 'current edit',
          },
        },
        live(),
      );
      await f.port.create(
        f.context,
        {
          workspaceId: f.scope.workspaceId,
          instanceId: f.scope.instanceId,
          idempotencyKey: randomUUID(),
          summary: '后来新增',
          details: null,
        },
        live(),
      );
      await f.change({
        config_ref: 'fixture-config-2',
        first_allowed: false,
      });
      expect(await f.restore()).toBe(document);
      expect((await f.state())!.state).toEqual(spent.state);
      expect((await f.state())!.module_config_revision_ref).toBe(
        'fixture-config-1',
      );
      expect(await f.read(1, live(), f.childRequest)).toBe(
        renderMemoryDetailV2(1, original),
      );
      expect((await f.state())!.state.spentBytes).toBe(
        spent.state.spentBytes +
          Buffer.byteLength(renderMemoryDetailV2(1, original), 'utf8'),
      );
      await f.change({ execution_live: false });
      const afterRead = await f.state();
      expect(await f.restore()).toBe(document);
      expect(await f.state()).toEqual(afterRead);
      await database.db`delete from allrice_employee_memory_contexts where id=${initial.id}`;
      await expect(f.restore()).rejects.toMatchObject({
        code: 'MEMORY_CONTEXT_UNAVAILABLE',
      });
      await f.change({ execution_live: true });
      await expect(f.read(1)).rejects.toMatchObject({
        code: 'MEMORY_CONTEXT_UNAVAILABLE',
      });
      await expect(f.issue()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(await f.state()).toBeNull();
    });

    it.each([
      ['a different original B', 'authorization_denied'],
      ['a different original config', 'MEMORY_CONTEXT_UNAVAILABLE'],
    ] as const)(
      'rejects an owner reader returning %s for an existing context',
      async (mismatch, code) => {
        const f = await setup([{ summary: 'pinned', details: null }]);
        await f.issue();
        const before = await f.state();
        const facts =
          mismatch === 'a different original B'
            ? { ...f.root, binding: { ...f.root.binding, b: 'other-B' } }
            : { ...f.root, moduleConfigRevisionRef: 'other-config' };
        await database.db`update memory_runtime_owner_contract_fixture
        set facts=${database.db.json(facts)} where id=${f.id}`;
        await expect(f.restore()).rejects.toMatchObject({ code });
        expect(await f.state()).toEqual(before);
      },
    );

    it('rechecks pinned source authority at dispatch after a concurrent revoke, without the original VM', async () => {
      const f = await writing();
      const candidate = await f.remember();
      await f.port.confirm(f.context, await mutation(f, candidate.id), live());
      const document = await newIndex(f);
      await f.read(1);
      await f.change({ execution_live: false, first_allowed: false });
      const before = await f.state();
      expect(await f.restore()).toBe(document);
      const writer = await hold(
        (tx) => tx`
        update memory_runtime_source_contract_fixture
        set source_allowed=false,revision=revision+1 where id=${f.id}
      `,
      );
      try {
        const dispatch = track(f.restore());
        expect(await blockedBy(writer.pid)).toBe(f.pids.at(-1));
        writer.release();
        await writer.done;
        await expect(dispatch).rejects.toThrow(
          'fixture_actual_human_source_denied',
        );
        expect(await f.state()).toEqual(before);
      } finally {
        writer.release();
        await writer.done;
      }
    });

    it('refuses an issued context after the employee is archived through the real management writer', async () => {
      const f = await setup(
        [{ summary: 'before retirement', details: null }],
        true,
      );
      const document = await f.issue();
      await f.change({ execution_live: false, first_allowed: false });
      expect(await f.restore()).toBe(document);
      const issued = await f.state();
      await updateEmployeeStatus(f.context, f.scope.employeeId, {
        workspaceId: f.scope.workspaceId,
        status: 'archived',
      });
      await expect(f.restore()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(await f.state()).toEqual(issued);
    });

    it.each(['message', 'checkpoint'] as const)(
      'refuses a pinned legacy %s when its separate source conversation is archived',
      async (sourceType) => {
        const f = await setup();
        const { workspaceId, organizationId, ownerId } = f.scope;
        const session = await createChatSession(
          f.context,
          {
            workspaceId,
            employeeInstanceId: f.scope.instanceId,
            title: 'Legacy source',
          },
          { executionGeneration: '3.x' },
        );
        const message = randomUUID();
        await database.db`insert into allrice_messages(id,organization_id,workspace_id,session_id,owner_id,role,content)
          values(${message},${organizationId},${workspaceId},${session.id},${ownerId},'user','{"text":"Legacy source","citations":[]}')`;
        let sourceId = message;
        if (sourceType === 'checkpoint') {
          sourceId = randomUUID();
          const checkpoint = {
            sessionId: session.id,
            harness: 'dsh' as const,
            threadId: null,
            generation: 1,
            coveredThroughMessageId: message,
            summaryVersion: 'extractive-v1' as const,
            summary: 'Legacy source checkpoint',
            configChecksum: `sha256:${'b'.repeat(64)}`,
            estimatedTokens: 1,
            messageCount: 1,
          };
          await database.db`insert into allrice_context_checkpoints(id,organization_id,workspace_id,session_id,owner_id,harness,thread_generation,covered_through_message_id,summary_version,summary,checksum,config_checksum,estimated_tokens,message_count)
            values(${sourceId},${organizationId},${workspaceId},${session.id},${ownerId},'dsh',1,${message},${checkpoint.summaryVersion},${checkpoint.summary},${contextCheckpointChecksum(checkpoint)},${checkpoint.configChecksum},1,1)`;
        }
        await database.db.begin((tx) =>
          insertEmployeeMemoryPair(
            tx,
            f.context,
            f.scope,
            { summary: 'Pinned legacy source', details: null },
            {
              sourceType,
              sourceId,
              sourceLabel: 'Previously confirmed',
              trust: 'user_confirmed',
              confidence: 1,
              lifecycleState: 'durable',
              memoryClass: 'work_note',
            },
          ),
        );
        const document = await f.issue();
        expect(document).toContain('Pinned legacy source');
        await f.change({ execution_live: false, first_allowed: false });
        expect(await f.restore()).toBe(document);
        const before = await f.state();
        await updateChatSession(f.context, workspaceId, session.id, {
          archived: true,
        });
        await expect(f.restore()).rejects.toMatchObject({
          code: 'MEMORY_CONTEXT_UNAVAILABLE',
        });
        await f.change({ execution_live: true });
        await expect(f.read(1)).rejects.toMatchObject({
          code: 'MEMORY_CONTEXT_UNAVAILABLE',
        });
        expect(await f.state()).toEqual(before);
        await f.change({ first_allowed: true });
        expect(await newIndex(f)).not.toContain('Pinned legacy source');
      },
    );

    async function pinFile(f: MissingProducerOwnerContractFixture) {
      const id = randomUUID();
      await createStorageMetadata(f.context, {
        id,
        workspaceId: f.scope.workspaceId,
        category: 'uploads',
        mediaType: 'text/plain',
        sizeBytes: 1,
        checksum: `sha256:${'f'.repeat(64)}`,
        visibility: 'private',
        retentionUntil: null,
        immutable: false,
      });
      await markStorageReady(f.context, id);
      await database.db.begin((tx) =>
        insertEmployeeMemoryPair(
          tx,
          f.context,
          f.scope,
          { summary: 'Pinned file source', details: 'Confirmed file detail' },
          {
            sourceType: 'file',
            sourceId: id,
            sourceLabel: 'Previously confirmed',
            trust: 'user_confirmed',
            confidence: 1,
            lifecycleState: 'durable',
            memoryClass: 'work_note',
          },
        ),
      );
      return id;
    }

    it('reuses the locked principal for mixed file and native updates and records both revisions', async () => {
      const f = await writing();
      const initial = await f.remember({
        summary: 'Weekly status',
        details: null,
      });
      await pinFile(f);
      await newIndex(f);
      const target = (await f.state())!.state.pins.find(
        (p) => p.id === initial.id,
      )!;
      const call = await f.secondCall();
      const t = await traceMemory(database.db);
      try {
        const updated = await t.measure('native-mixed-update', 2, () =>
          f.remember(
            {
              action: 'update',
              number: target.number,
              summary: 'Weekly risks',
              details: null,
              memoryClass: 'user_preference',
            },
            live(),
            call,
          ),
        );
        expect(updated.status).toBe('applied');
        expect(
          t.queries().filter((q) => q.includes('from allrice_organizations')),
        ).toHaveLength(1);
        const revisions =
          await database.db`select memory_id,revision,summary from allrice_memory_revisions
          where memory_id in (${initial.id},${updated.id}) order by revision,summary`;
        expect(revisions).toEqual([
          { memory_id: updated.id, revision: 1, summary: 'Weekly risks' },
          { memory_id: initial.id, revision: 1, summary: 'Weekly status' },
          { memory_id: initial.id, revision: 2, summary: 'Weekly status' },
        ]);
      } finally {
        await t.close();
      }
    });

    it.each(['issue', 'restore'] as const)(
      'refuses %s disclosure when a file source has expired without changing the memory row',
      async (phase) => {
        const f = await setup();
        const id = await pinFile(f);
        if (phase === 'restore') {
          const document = await f.issue();
          expect(document).toContain(
            '[1] Pinned file source\n  说明: Confirmed file detail',
          );
          await f.change({ execution_live: false, first_allowed: false });
          expect(await f.restore()).toBe(document);
        }
        const before = await f.state();
        await database.db`update allrice_storage_objects
        set created_at=clock_timestamp()-interval '2 minutes',
          retention_until=clock_timestamp()-interval '1 minute' where id=${id}`;
        if (phase === 'issue') {
          expect(before).toBeNull();
          await expect(f.issue()).rejects.toMatchObject({
            code: 'MEMORY_CONTEXT_UNAVAILABLE',
          });
          expect(await f.state()).toBeNull();
          return;
        }
        await expect(f.restore()).rejects.toMatchObject({
          code: 'MEMORY_CONTEXT_UNAVAILABLE',
        });
        await f.change({ execution_live: true });
        await expect(f.read(1)).rejects.toMatchObject({
          code: 'MEMORY_CONTEXT_UNAVAILABLE',
        });
        expect(await f.state()).toEqual(before);
      },
    );

    it('shares root/child allowance, charges complete repeated reads and refuses the thirteenth without reset', async () => {
      const pair = { summary: '重复读取', details: '完整说明😀' },
        f = await setup([pair]);
      await f.issue();
      await expect(
        f.port.issueContext(f.context, f.target(f.childRequest), live()),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      const text = renderMemoryDetailV2(1, pair),
        initial = (await f.state())!.state.initial.bytes;
      for (let i = 0; i < 12; i++)
        expect(
          await f.read(1, live(), i % 2 ? f.childRequest : f.readRequest),
        ).toBe(text);
      const state = (await f.state())!.state;
      expect(state.toolReads).toBe(12);
      expect(state.spentBytes).toBe(
        initial + 12 * Buffer.byteLength(text, 'utf8'),
      );
      await expect(f.read(1)).rejects.toMatchObject({
        code: 'MEMORY_CONTEXT_BUDGET_EXHAUSTED',
      });
      await f.issue();
      expect((await f.state())!.state).toEqual(state);
    });

    it('rolls back the actual pair/revision/audit when original receipt insertion fails, preserving the SQL diagnosis', async () => {
      const f = await writing(),
        before = await effects(f);
      await f.change({ reject_receipt: true });
      await expect(f.remember()).rejects.toMatchObject({
        code: 'P0001',
        message: 'fixture_receipt_rejected',
      });
      expect(await effects(f)).toEqual(before);
      await expect(f.reconcile()).rejects.toMatchObject({
        code: 'MEMORY_CONTEXT_UNAVAILABLE',
      });
      await f.change({ reject_receipt: false });
      const original = await f.remember();
      expect(await f.reconcile()).toMatchObject({
        effect: { operationKey: original.operationKey },
      });
      expect(await effects(f)).toMatchObject({
        memories: 1,
        revisions: 1,
        audits: 1,
        operations: 1,
      });
    });

    it('serializes original-call reconciliation behind the real in-flight memory transaction, rather than reporting temporary absence as zero effect', async () => {
      const f = await writing(),
        key = `fixture-native-receipt-gate:${randomUUID()}`;
      await f.change({ receipt_gate: key });
      const fixtureLock = await hold(
        (tx) => tx`select pg_advisory_xact_lock(hashtextextended(${key},0))`,
      );
      const remembering = track(f.remember());
      const nativePid = await blockedBy(fixtureLock.pid);
      // The actual writer has already inserted pair/revision/audit, and holds
      // original memory-order/operation locks while its real receipt SQL blocks.
      const reconciling = track(f.reconcile());
      expect(await blockedBy(nativePid)).toBeGreaterThan(0);
      fixtureLock.release();
      await fixtureLock.done;
      const receipt = await remembering;
      expect(await reconciling).toMatchObject({
        effect: { operationKey: receipt.operationKey },
        originalReceiptCurrent: true,
      });
      expect(await f.reconcile()).toMatchObject({
        effect: { operationKey: receipt.operationKey },
        originalReceiptCurrent: true,
      });
      expect((await effects(f))!.memories).toBe(1);
    });

    it('joins actual blocked SQL/rollback on abort and returns the original cancellation only after no candidate effect remains', async () => {
      const f = await writing(),
        controller = new AbortController(),
        reason = new Error('original native cancel');
      const barrier = await hold(
        (tx) =>
          tx`select pg_advisory_xact_lock(hashtextextended(${`memory-order:${f.scope.organizationId}:${f.scope.ownerId}:${f.scope.instanceId}`},0))`,
      );
      let settled = false;
      const operation = track(
        f.remember(undefined, controller.signal).finally(() => {
          settled = true;
        }),
      );
      await blockedBy(barrier.pid);
      controller.abort(reason);
      await turn();
      expect(settled).toBe(false);
      barrier.release();
      await barrier.done;
      await expect(operation).rejects.toBe(reason);
      expect(await effects(f)).toMatchObject({
        memories: 0,
        revisions: 0,
        audits: 0,
        operations: 0,
      });
    });

    it('suppresses delivery after cancellation DURING actual PG commit, retains the committed receipt and reconciles the original call', async () => {
      const f = await writing(),
        key = `fixture-real-commit:${randomUUID()}`;
      await f.change({ commit_gate: key });
      const barrier = await hold(
        (tx) => tx`select pg_advisory_xact_lock(hashtextextended(${key},0))`,
      );
      const controller = new AbortController(),
        reason = new Error('native cancellation during actual commit');
      let settled = false;
      const operation = track(
        f.remember(undefined, controller.signal).finally(() => {
          settled = true;
        }),
      );
      const pid = await blockedBy(barrier.pid);
      const [query] = await database.db<
        { query: string }[]
      >`select query from pg_stat_activity where pid=${pid}`;
      expect(query!.query).toBe('commit');
      controller.abort(reason);
      await turn();
      expect(settled).toBe(false);
      barrier.release();
      await barrier.done;
      await expect(operation).rejects.toMatchObject({
        name: 'EmployeeMemoryWriteOutcomeUnknown',
        cause: reason,
      });
      const result = await operation.catch((error: unknown) => error);
      expect(result).toBeInstanceOf(EmployeeMemoryWriteOutcomeUnknown);
      expect((result as EmployeeMemoryWriteOutcomeUnknown).cause).toBe(reason);
      expect(await effects(f)).toMatchObject({
        memories: 1,
        revisions: 1,
        audits: 1,
        operations: 1,
      });
      await f.change({ execution_live: false });
      expect(await f.reconcile()).toMatchObject({
        status: 'recorded',
        originalReceiptCurrent: true,
      });
      await expect
        .poll(
          () => database.db`select pid from pg_stat_activity where pid=${pid}`,
        )
        .toEqual([]);
    });

    it('retains a lost real-commit ACK diagnosis without replay and finds the persisted original-call effect', async () => {
      const f = await writing(),
        ackLost = new Error('fixture lost ACK after actual PG commit');
      const createDedicated = client.createDedicatedDatabase;
      // Test-only fault at the transport-result boundary AFTER real PG commit.
      // The real client/transaction/end implementation still runs unchanged.
      vi.spyOn(client, 'createDedicatedDatabase').mockImplementationOnce(
        (db) => {
          const dedicated = createDedicated(db);
          return new Proxy(dedicated, {
            get(target, key, receiver) {
              if (key !== 'reserve') return Reflect.get(target, key, receiver);
              return async () => {
                const session = await dedicated.reserve();
                return new Proxy(session, {
                  apply(targetSession, receiverSession, args) {
                    const query: unknown = Reflect.apply(
                      targetSession,
                      receiverSession,
                      args,
                    );
                    if (
                      Array.isArray(args[0]) &&
                      args[0].join('').trim() === 'commit'
                    )
                      return Promise.resolve(query).then(() => {
                        throw ackLost;
                      });
                    return query;
                  },
                });
              };
            },
          });
        },
      );
      await expect(f.remember()).rejects.toBe(ackLost);
      expect(await effects(f)).toMatchObject({
        memories: 1,
        revisions: 1,
        audits: 1,
        operations: 1,
      });
      const pid = f.pids[0]!;
      await expect
        .poll(
          () => database.db`select pid from pg_stat_activity where pid=${pid}`,
        )
        .toEqual([]);
      await f.change({ execution_live: false });
      expect(await f.reconcile()).toMatchObject({
        status: 'recorded',
        originalReceiptCurrent: true,
      });
      expect((await effects(f))!.memories).toBe(1);
    }, 30000);

    it('keeps module/source revocation blocked by the actual same-session fixture fence until disclosure SQL and commit settle', async () => {
      const f = await setup([{ summary: '同事务资格', details: '完整条件' }]);
      await f.issue();
      const state = (await f.state())!;
      const barrier = await hold(
        (tx) =>
          tx`select id from allrice_employee_memory_contexts where id=${state.id} for update`,
      );
      const reader = track(f.read(1)),
        nativePid = await blockedBy(barrier.pid);
      const revoke = track(f.change({ allowed: false, source_allowed: false }));
      expect(await blockedBy(nativePid)).toBeGreaterThan(0);
      barrier.release();
      await barrier.done;
      expect(await reader).toBe(
        renderMemoryDetailV2(1, { summary: '同事务资格', details: '完整条件' }),
      );
      await revoke;
      expect((await f.state())!.state.toolReads).toBe(1);
      const dedicated = vi.spyOn(client, 'createDedicatedDatabase');
      await expect(f.read(1)).rejects.toThrow('fixture_current_module_denied');
      expect(dedicated).not.toHaveBeenCalled();
    });

    it('holds the separate current HUMAN SOURCE fence after all-pin validation through the actual spend commit', async () => {
      const f = await writing(),
        receipt = await f.remember();
      await f.port.confirm(f.context, await mutation(f, receipt.id), live());
      await newIndex(f);
      const key = `fixture-context-spend:${randomUUID()}`;
      await f.change({ context_gate: key });
      const barrier = await hold(
        (tx) => tx`select pg_advisory_xact_lock(hashtextextended(${key},0))`,
      );
      const reader = track(f.read(1)),
        nativePid = await blockedBy(barrier.pid);
      const revokeSource = track(f.change({ source_allowed: false }));
      expect(await blockedBy(nativePid)).toBeGreaterThan(0);
      barrier.release();
      await barrier.done;
      expect(await reader).toBe(
        renderMemoryDetailV2(1, {
          summary: '原始候选',
          details: '原始完整说明',
        }),
      );
      await revokeSource;
      const spent = (await f.state())!.state;
      expect(spent.toolReads).toBe(1);
      await expect(f.read(1)).rejects.toThrow(
        'fixture_actual_human_source_denied',
      );
      expect((await f.state())!.state).toEqual(spent);
    });

    it('orders the REAL management withdraw before a waiting native read, preserving budget and refusing every stale pin', async () => {
      const f = await setup([{ summary: '撤回先行', details: '不得再披露' }]);
      await f.issue();
      const before = (await f.state())!,
        id = before.state.pins[0]!.id,
        expected = await mutation(f, id);
      const barrier = await hold(
        (tx) => tx`select id from allrice_memories where id=${id} for update`,
      );
      const withdrawing = track(f.port.withdraw(f.context, expected, live())),
        writerPid = await blockedBy(barrier.pid);
      const reader = track(f.read(1));
      expect(await blockedBy(writerPid)).toBeGreaterThan(0);
      barrier.release();
      await barrier.done;
      await withdrawing;
      await expect(reader).rejects.toMatchObject({
        code: 'MEMORY_CONTEXT_UNAVAILABLE',
      });
      expect((await f.state())!.state).toEqual(before.state);
    });

    it('orders a native read before the REAL management withdraw and charges its committed complete text exactly once', async () => {
      const pair = { summary: '披露先行', details: '当时有权完整条件' },
        f = await setup([pair]);
      await f.issue();
      const before = (await f.state())!,
        id = before.state.pins[0]!.id,
        expected = await mutation(f, id);
      const barrier = await hold(
        (tx) =>
          tx`select id from allrice_employee_memory_contexts where id=${before.id} for update`,
      );
      const reader = track(f.read(1)),
        nativePid = await blockedBy(barrier.pid);
      const withdrawing = track(f.port.withdraw(f.context, expected, live()));
      expect(await blockedBy(nativePid)).toBeGreaterThan(0);
      barrier.release();
      await barrier.done;
      expect(await reader).toBe(renderMemoryDetailV2(1, pair));
      await withdrawing;
      const after = (await f.state())!.state;
      expect(after.toolReads).toBe(1);
      expect(after.spentBytes).toBe(
        before.state.spentBytes +
          Buffer.byteLength(renderMemoryDetailV2(1, pair), 'utf8'),
      );
      await expect(f.read(1)).rejects.toMatchObject({
        code: 'MEMORY_CONTEXT_UNAVAILABLE',
      });
      expect((await f.state())!.state).toEqual(after);
    });
  },
);
