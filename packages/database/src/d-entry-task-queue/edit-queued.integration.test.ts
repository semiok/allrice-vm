import { randomBytes, randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import {
  D_ENTRY_TASK_EDIT_MAX_BYTES,
  dEntryEmployeeAgentPresetId,
  type DEntryTaskQueueState,
  type RequestContext,
} from '@allrice/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDedicatedDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import { createDEntryAccountHostStore } from '../d-entry-account-host.ts';
import {
  claimDEntryEmployeeSessionRoot,
  pinDEntryEmployeeSession,
} from '../d-entry-employee-session.ts';
import {
  createDEntryTaskQueue,
  type DEntryTaskHost,
} from '../d-entry-task-queue.ts';
import { ensureGeneralEmployeeInstance } from '../employees/employee-instances.ts';
import { createRunAuthorityFixture } from '../run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

function countQueries(db: Sql) {
  let count = 0;
  function trackQuery<T>(result: T): T {
    if (
      result &&
      typeof result === 'object' &&
      'then' in result &&
      typeof result.then === 'function'
    ) {
      const originalThen = result.then;
      let counted = false;
      (result as { then: unknown }).then = function (...thenArgs: unknown[]) {
        if (!counted) {
          counted = true;
          count += 1;
        }
        return Reflect.apply(originalThen, this, thenArgs);
      };
    }
    return result;
  }
  function wrapTx(tx: TransactionSql): TransactionSql {
    const proxy = new Proxy(tx, {
      apply(target, thisArg, args) {
        return trackQuery(Reflect.apply(target, thisArg, args));
      },
      get(target, property, receiver) {
        if (property === 'savepoint') {
          return async (...args: unknown[]) => {
            const fn = args.at(-1);
            if (typeof fn === 'function') {
              const nextArgs = [
                ...args.slice(0, -1),
                (inner: TransactionSql) => fn(wrapTx(inner)),
              ];
              return Reflect.apply(target.savepoint, target, nextArgs);
            }
            return Reflect.apply(target.savepoint, target, args);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    return proxy;
  }
  const counted = new Proxy(db, {
    apply(target, thisArg, args) {
      return trackQuery(Reflect.apply(target, thisArg, args));
    },
    get(target, property, receiver) {
      if (property === 'begin') {
        return (...args: unknown[]) => {
          const fn = args.at(-1);
          if (typeof fn === 'function') {
            const nextArgs = [
              ...args.slice(0, -1),
              (tx: TransactionSql) => fn(wrapTx(tx)),
            ];
            return Reflect.apply(target.begin, target, nextArgs);
          }
          return Reflect.apply(target.begin, target, args);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  return {
    db: counted,
    reset() {
      count = 0;
    },
    value() {
      return count;
    },
  };
}

suite('A4 single-transaction queued prompt editing (editQueued)', () => {
  let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  beforeAll(async () => {
    isolated = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
  }, 120_000);

  afterAll(async () => {
    await isolated?.close();
  }, 30_000);

  async function setupAccount() {
    const { db } = isolated;
    const fixture = await createRunAuthorityFixture(db, { configure: false });
    const loginSessionId = randomUUID();
    await db`insert into allrice_sessions (id,user_id,token_hash,expires_at)
      values (${loginSessionId},${fixture.user},${randomBytes(32).toString('hex')},clock_timestamp()+interval '1 day')`;
    const context: RequestContext = {
      ...fixture.context,
      sessionId: loginSessionId,
    };
    await ensureGeneralEmployeeInstance(db, fixture.assignment);
    const instanceId = fixture.assignment;
    const host: DEntryTaskHost = {
      personId: fixture.user,
      organizationId: fixture.org,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      generation: randomUUID(),
      leaseEpoch: 1,
    };
    await db.begin(async (tx) => {
      await tx`insert into allrice_d_entry_task_quotas(person_id) values (${host.personId})`;
      await tx`insert into person_virtual_machines
        (person_id,organization_id,vm_id,instance_id,lease_epoch,phase,disk_tier,native_created,egress_receipt)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},'running','warm',true,'{}')`;
      await tx`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
          ${host.generation},'running',${randomUUID()},clock_timestamp())`;
    });
    const preset = {
      agentPreset: dEntryEmployeeAgentPresetId(instanceId, 1, fixture.version),
      employeeRevision: 1,
      employeeVersionId: fixture.version,
    };
    async function createThread() {
      const threadId = randomUUID();
      const nativeSessionId = randomUUID();
      const binding = {
        personId: host.personId,
        organizationId: host.organizationId,
        vmId: host.vmId,
        workspaceId: fixture.workspace,
        employeeInstanceId: instanceId,
        threadId,
        nativeSessionId,
        cwd: '/work/employees/' + instanceId,
        nativeWorkspaceId: randomUUID(),
        parentNativeSessionId: null as null,
        preset,
      };
      await db.begin(async (tx) => {
        await tx`insert into allrice_chat_sessions
          (id,organization_id,workspace_id,owner_id,title,employee_assignment_id,employee_instance_id,employee_version_id,execution_generation)
          values (${threadId},${host.organizationId},${fixture.workspace},${host.personId},'Queue edit fixture',
            ${fixture.assignment},${instanceId},${fixture.version},'4.0')`;
        await claimDEntryEmployeeSessionRoot(tx, binding, {
          ...preset,
          instructions: 'Queue edit fixture',
        });
        await pinDEntryEmployeeSession(tx, binding);
      });
      return binding;
    }
    const store = createDEntryAccountHostStore(db);
    const queue = createDEntryTaskQueue(db, store);
    const promptInput = (
      nativeSessionId: string,
      requestId: string,
      content: Array<{ [key: string]: string | number | boolean | null }>,
    ) => ({
      request: {
        requestId,
        sessionId: nativeSessionId,
        mode: 'queue' as const,
        content,
        clientTimeZone: 'Asia/Shanghai',
      },
    });
    return {
      db,
      fixture,
      context,
      loginSessionId,
      instance: { id: instanceId },
      host,
      queue,
      createThread,
      promptInput,
    };
  }

  it('edits a pure-text queued prompt, preserves wire fields, stays idempotent, and projects editableText only for scoped reads', async () => {
    const a = await setupAccount();
    const binding = await a.createThread();
    const requestId = randomUUID();
    const enqueued = await a.queue.enqueuePrompt(
      a.context,
      binding,
      {
        requestId,
        input: a.promptInput(binding.nativeSessionId, requestId, [
          { type: 'text', text: '请先整理本周销售数据' },
        ]),
      },
      AbortSignal.timeout(5_000),
    );

    // Account-wide read (no threadId) never exposes prompt text or native IDs.
    const accountView = await a.queue.read(a.context);
    expect(accountView.tasks).toEqual([
      expect.objectContaining({
        id: enqueued.id,
        state: 'queued',
        threadId: binding.threadId,
      }),
    ]);
    expect(accountView.tasks[0]?.editableText).toBeUndefined();
    expect(JSON.stringify(accountView)).not.toContain('请先整理本周销售数据');
    expect(JSON.stringify(accountView)).not.toContain(binding.nativeSessionId);

    // Thread-scoped read projects editableText for pure-text queued prompts.
    const threadViewBefore = await a.queue.read(
      a.context,
      undefined,
      binding.threadId,
    );
    expect(threadViewBefore.tasks[0]?.editableText).toBe(
      '请先整理本周销售数据',
    );
    expect(JSON.stringify(threadViewBefore)).not.toContain(
      binding.nativeSessionId,
    );

    // Edit text in PG single transaction (including workspaceId=null account scope).
    const nextText = '请先整理本周销售数据，\n并附上同比变化。';
    await expect(
      a.queue.editQueued(
        { ...a.context, workspaceId: null },
        enqueued.id,
        nextText,
      ),
    ).resolves.toBe('edited');

    const [afterEdit] = await a.db<
      { input: Record<string, unknown>; updated_at: Date }[]
    >`select input, updated_at from allrice_d_entry_task_queue where id=${enqueued.id}`;
    expect(afterEdit?.input).toEqual(
      a.promptInput(binding.nativeSessionId, requestId, [
        { type: 'text', text: nextText },
      ]),
    );

    // Same-text resubmission is naturally idempotent without touching updated_at.
    await expect(
      a.queue.editQueued(a.context, enqueued.id, nextText),
    ).resolves.toBe('edited');
    const [afterRepeat] = await a.db<{ updated_at: Date }[]>`
      select updated_at from allrice_d_entry_task_queue where id=${enqueued.id}`;
    expect(afterRepeat?.updated_at.toISOString()).toBe(
      afterEdit?.updated_at.toISOString(),
    );

    // Multi-block pure-text prompt is editable and idempotent on joined text.
    const multiReq = randomUUID();
    const multi = await a.queue.enqueuePrompt(
      a.context,
      binding,
      {
        requestId: multiReq,
        input: a.promptInput(binding.nativeSessionId, multiReq, [
          { type: 'text', text: '第一段' },
          { type: 'text', text: '第二段' },
        ]),
      },
      AbortSignal.timeout(5_000),
    );
    await expect(
      a.queue.editQueued(a.context, multi.id, '第一段第二段'),
    ).resolves.toBe('edited');
    await expect(
      a.queue.editQueued(a.context, multi.id, '合并修改后'),
    ).resolves.toBe('edited');

    // Reserve observes the edited text immediately.
    const reserved = await a.queue.reserve(a.host);
    expect(reserved?.id).toBe(enqueued.id);
    expect(reserved?.input).toEqual(
      a.promptInput(binding.nativeSessionId, requestId, [
        { type: 'text', text: nextText },
      ]),
    );

    // Once claimed (reserved), editQueued must return already_started and never mutate input.
    await expect(
      a.queue.editQueued(a.context, enqueued.id, '不应写入'),
    ).resolves.toBe('already_started');
    const [stillEdited] = await a.db<{ input: Record<string, unknown> }[]>`
      select input from allrice_d_entry_task_queue where id=${enqueued.id}`;
    expect(stillEdited?.input).toEqual(reserved?.input);
  });

  it('refuses uncertain, active, terminal, non-text, schedule, BrandMedia AI, and invalid inputs without mutating PG', async () => {
    const a = await setupAccount();
    const binding = await a.createThread();

    // Invalid inputs (including lone UTF-16 surrogates & multibyte UTF-8 overflow)
    // must be rejected before issuing any SQL to PG.
    const counter = countQueries(a.db);
    const countedQueue = createDEntryTaskQueue(
      counter.db,
      createDEntryAccountHostStore(counter.db),
    );
    counter.reset();
    for (const bad of [
      '',
      '   \n\t  ',
      'bad\u0000text',
      'bad\uD800text',
      'bad\uDC00text',
      'x'.repeat(D_ENTRY_TASK_EDIT_MAX_BYTES + 1),
      '中'.repeat(174762) + 'abc', // 174762 * 3 + 3 = 524289 bytes (> 512 KiB)
    ]) {
      await expect(
        countedQueue.editQueued(a.context, randomUUID(), bad),
      ).rejects.toThrow();
    }
    expect(counter.value()).toBe(0);

    // Exact 512 KiB multibyte UTF-8 payload succeeds cleanly.
    const exactLimitText = '中'.repeat(174762) + 'ab'; // 524288 bytes
    expect(Buffer.byteLength(exactLimitText, 'utf8')).toBe(
      D_ENTRY_TASK_EDIT_MAX_BYTES,
    );
    const boundaryReq = randomUUID();
    const boundaryTask = await a.queue.enqueuePrompt(
      a.context,
      binding,
      {
        requestId: boundaryReq,
        input: a.promptInput(binding.nativeSessionId, boundaryReq, [
          { type: 'text', text: '边界前' },
        ]),
      },
      AbortSignal.timeout(5_000),
    );
    await expect(
      a.queue.editQueued(a.context, boundaryTask.id, exactLimitText),
    ).resolves.toBe('edited');
    await expect(a.queue.cancel(a.context, boundaryTask.id)).resolves.toBe(
      'cancelled',
    );

    // Non-pure-text prompts (image / file / mixed) return not_editable and omit editableText.
    const imageReq = randomUUID();
    const imageTask = await a.queue.enqueuePrompt(
      a.context,
      binding,
      {
        requestId: imageReq,
        input: a.promptInput(binding.nativeSessionId, imageReq, [
          { type: 'image', mediaType: 'image/png', data: 'AAAA' },
          { type: 'text', text: '看图分析' },
        ]),
      },
      AbortSignal.timeout(5_000),
    );
    const fileReq = randomUUID();
    const fileTask = await a.queue.enqueuePrompt(
      a.context,
      binding,
      {
        requestId: fileReq,
        input: a.promptInput(binding.nativeSessionId, fileReq, [
          { type: 'file', receiptId: 'receipt-1' },
        ]),
      },
      AbortSignal.timeout(5_000),
    );
    const malformedReq = randomUUID();
    const malformedTask = await a.queue.enqueuePrompt(
      a.context,
      binding,
      {
        requestId: malformedReq,
        input: a.promptInput(binding.nativeSessionId, malformedReq, [
          { foo: 1, text: '缺失type键' },
        ]),
      },
      AbortSignal.timeout(5_000),
    );
    // Non-array content and scalar/null array elements must never trigger PG 22023.
    const exoticContents: (string | (number | null)[])[] = [
      'scalar',
      [123],
      [null],
    ];
    const exoticIds: string[] = [];
    for (let i = 0; i < exoticContents.length; i += 1) {
      const exoticId = randomUUID();
      exoticIds.push(exoticId);
      await a.db`
        insert into allrice_d_entry_task_queue
          (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,thread_id,vm_id,
           native_session_id,source,request_id,login_session_id,input,state)
        values (${exoticId},${8990 + i},${8990 + i},${a.host.personId},${a.host.organizationId},${a.fixture.workspace},
          ${a.instance.id},${binding.threadId},${a.host.vmId},${binding.nativeSessionId},
          'prompt',${randomUUID()},${a.loginSessionId},
          ${a.db.json({
            request: {
              requestId: randomUUID(),
              sessionId: binding.nativeSessionId,
              mode: 'queue',
              content: exoticContents[i],
            },
          })},'queued')`;
    }
    const scheduleTask = await a.queue.enqueueSchedule(
      binding,
      {
        requestId: randomUUID(),
        input: a.promptInput(binding.nativeSessionId, randomUUID(), [
          { type: 'text', text: '定时任务内容' },
        ]),
      },
      async () => {},
      AbortSignal.timeout(5_000),
    );

    const delegationId = randomUUID();
    const delegationInput = a.promptInput(
      binding.nativeSessionId,
      randomUUID(),
      [{ type: 'text', text: '协作委托任务' }],
    );
    await a.db`
      insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,thread_id,vm_id,
         native_session_id,source,request_id,login_session_id,input,state)
      values (${delegationId},9000,9000,${a.host.personId},${a.host.organizationId},${a.fixture.workspace},
        ${a.instance.id},${binding.threadId},${a.host.vmId},${binding.nativeSessionId},
        'delegation',${randomUUID()},${a.loginSessionId},${a.db.json(delegationInput)},'queued')`;

    const view = await a.queue.read(a.context, undefined, binding.threadId);
    expect(
      view.tasks.filter((task) => task.editableText !== undefined),
    ).toEqual([]);
    await expect(
      a.queue.editQueued(a.context, imageTask.id, '改图'),
    ).resolves.toBe('not_editable');
    await expect(
      a.queue.editQueued(a.context, fileTask.id, '改文件'),
    ).resolves.toBe('not_editable');
    await expect(
      a.queue.editQueued(a.context, malformedTask.id, '改异常块'),
    ).resolves.toBe('not_editable');
    for (const exoticId of exoticIds) {
      await expect(
        a.queue.editQueued(a.context, exoticId, '改异构块'),
      ).resolves.toBe('not_editable');
    }
    await expect(
      a.queue.editQueued(a.context, scheduleTask.id, '改定时'),
    ).resolves.toBe('not_editable');
    await expect(
      a.queue.editQueued(a.context, delegationId, '改委托'),
    ).resolves.toBe('not_editable');
    const [delegationRow] = await a.db<{ input: unknown }[]>`
      select input from allrice_d_entry_task_queue where id=${delegationId}`;
    expect(delegationRow?.input).toEqual(delegationInput);

    // BrandMedia AI row is invisible to user queue edit -> not_found.
    const brandId = randomUUID();
    const internalBinding = await a.createThread();
    await a.db`
      insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,thread_id,vm_id,
         native_session_id,source,request_id,login_session_id,input,state)
      values (${brandId},9001,9001,${a.host.personId},${a.host.organizationId},${a.fixture.workspace},
        ${a.instance.id},${internalBinding.threadId},${a.host.vmId},${internalBinding.nativeSessionId},
        'prompt',${randomUUID()},${a.loginSessionId},
        ${a.db.json({
          brandMediaAi: { runId: randomUUID() },
          request: {
            requestId: randomUUID(),
            sessionId: internalBinding.nativeSessionId,
            mode: 'queue',
            content: [{ type: 'text', text: '品牌任务' }],
          },
        })},'queued')`;
    await expect(
      a.queue.editQueued(a.context, brandId, '越权修改'),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      a.queue.read(a.context, undefined, internalBinding.threadId),
    ).resolves.toMatchObject({ tasks: [], continuationIdle: false });

    // Uncertain and terminal states must return already_started and remain untouched.
    const checkedStates: DEntryTaskQueueState[] = [
      'dispatching',
      'running',
      'recovering',
      'uncertain',
      'succeeded',
      'failed',
      'cancelled',
    ];
    let pos = 9100;
    for (const state of checkedStates) {
      const id = randomUUID();
      const claimId = [
        'dispatching',
        'running',
        'recovering',
        'uncertain',
      ].includes(state)
        ? randomUUID()
        : null;
      const attemptId = claimId;
      const original = a.promptInput(binding.nativeSessionId, randomUUID(), [
        { type: 'text', text: `state-${state}` },
      ]);
      const runningReceipt = state === 'running' ? 'receipt' : null;
      const runningMessage = state === 'running' ? 'message' : null;
      const runningCursor = state === 'running' ? 1 : null;
      await a.db`
        insert into allrice_d_entry_task_queue
          (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,thread_id,vm_id,
           native_session_id,source,request_id,login_session_id,input,state,
           claim_id,claim_instance_id,claim_epoch,claim_generation,
           native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation,
           native_receipt_id,native_message_id,native_cursor)
        values (${id},${pos},${pos},${a.host.personId},${a.host.organizationId},${a.fixture.workspace},
          ${a.instance.id},${binding.threadId},${a.host.vmId},${randomUUID()},
          'prompt',${randomUUID()},${a.loginSessionId},${a.db.json(original)},${state},
          ${claimId},${claimId ? a.host.instanceId : null},${claimId ? a.host.leaseEpoch : null},${claimId ? a.host.generation : null},
          ${attemptId},${attemptId ? 'dispatch' : null},${attemptId ? a.host.instanceId : null},${attemptId ? a.host.leaseEpoch : null},${attemptId ? a.host.generation : null},
          ${runningReceipt},${runningMessage},${runningCursor})`;
      pos += 1;
      await expect(
        a.queue.editQueued(a.context, id, `mutated-${state}`),
      ).resolves.toBe('already_started');
      const [row] = await a.db<{ state: string; input: unknown }[]>`
        select state, input from allrice_d_entry_task_queue where id=${id}`;
      expect(row).toEqual({ state, input: original });
    }
  });

  it('enforces cross-tenant, read-only, revoked-login, and archived-thread isolation', async () => {
    const owner = await setupAccount();
    const intruder = await setupAccount();
    const binding = await owner.createThread();
    const reqId = randomUUID();
    const original = owner.promptInput(binding.nativeSessionId, reqId, [
      { type: 'text', text: '仅本人可改' },
    ]);
    const task = await owner.queue.enqueuePrompt(
      owner.context,
      binding,
      { requestId: reqId, input: original },
      AbortSignal.timeout(5_000),
    );

    // Cross-tenant / other user gets not_found without revealing existence.
    await expect(
      intruder.queue.editQueued(intruder.context, task.id, '跨租户篡改'),
    ).rejects.toMatchObject({ code: 'not_found' });

    // Wrong workspace scope gets not_found.
    await expect(
      owner.queue.editQueued(
        { ...owner.context, workspaceId: randomUUID() },
        task.id,
        '跨工作区篡改',
      ),
    ).rejects.toMatchObject({ code: 'not_found' });

    // Read-only membership gets authorization_denied.
    await owner.db`update allrice_memberships set role='viewer'
      where user_id=${owner.host.personId} and organization_id=${owner.host.organizationId}`;
    await expect(
      owner.queue.editQueued(owner.context, task.id, '只读成员修改'),
    ).rejects.toBeInstanceOf(DataAccessError);
    await expect(
      owner.queue.editQueued(owner.context, task.id, '只读成员修改'),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await owner.db`update allrice_memberships set role='admin'
      where user_id=${owner.host.personId} and organization_id=${owner.host.organizationId}`;

    // Revoked login session gets authorization_denied.
    await owner.db`update allrice_sessions set revoked_at=clock_timestamp() where id=${owner.loginSessionId}`;
    await expect(
      owner.queue.editQueued(owner.context, task.id, '撤权后修改'),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await owner.db`update allrice_sessions set revoked_at=null where id=${owner.loginSessionId}`;

    // Losing the employee removes visible tasks without creating an idle proof.
    await owner.db`update allrice_employee_assignments set active=false
      where id=(select assignment_id from allrice_employee_instances where id=${owner.instance.id})`;
    await expect(
      owner.queue.read(owner.context, undefined, binding.threadId),
    ).resolves.toMatchObject({ tasks: [], continuationIdle: false });
    await owner.db`update allrice_employee_assignments set active=true
      where id=(select assignment_id from allrice_employee_instances where id=${owner.instance.id})`;

    // Archived thread gets not_found.
    await owner.db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${binding.threadId}`;
    await expect(
      owner.queue.editQueued(owner.context, task.id, '归档后修改'),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      owner.queue.read(owner.context, undefined, binding.threadId),
    ).resolves.toMatchObject({ tasks: [], continuationIdle: false });

    const [untouched] = await owner.db<{ input: unknown }[]>`
      select input from allrice_d_entry_task_queue where id=${task.id}`;
    expect(untouched?.input).toEqual(original);
  });

  it('linearizes concurrent editQueued against reserve on separate connections', async () => {
    const a = await setupAccount();
    const binding = await a.createThread();
    const reqId = randomUUID();
    const originalText = '原始消息';
    const editedText = '并发修改后的消息';
    const task = await a.queue.enqueuePrompt(
      a.context,
      binding,
      {
        requestId: reqId,
        input: a.promptInput(binding.nativeSessionId, reqId, [
          { type: 'text', text: originalText },
        ]),
      },
      AbortSignal.timeout(5_000),
    );
    const editDb = createDedicatedDatabase(a.db);
    const reserveDb = createDedicatedDatabase(a.db);
    let releaseQuotaLock: (() => void) | undefined;
    let holder: Promise<void> | undefined;
    let editPromise: Promise<unknown> | undefined;
    let reservePromise: Promise<unknown> | undefined;
    try {
      const editQueue = createDEntryTaskQueue(
        editDb,
        createDEntryAccountHostStore(editDb),
      );
      const reserveQueue = createDEntryTaskQueue(
        reserveDb,
        createDEntryAccountHostStore(reserveDb),
      );
      // Deterministically hold the shared quota row lock so both editQueued and
      // reserve block on the exact same lockQuota FOR UPDATE gate before racing.
      const quotaHeld = new Promise<void>((resolve) => {
        releaseQuotaLock = resolve;
      });
      let lockAcquired!: () => void;
      const lockReady = new Promise<void>((resolve) => {
        lockAcquired = resolve;
      });
      holder = a.db.begin(async (tx) => {
        await tx`select 1 from allrice_d_entry_task_quotas
          where person_id=${a.host.personId} for update`;
        lockAcquired();
        await quotaHeld;
      });
      await lockReady;
      const [{ pid: editPid } = { pid: 0 }] = await editDb<{ pid: number }[]>`
        select pg_backend_pid() as pid`;
      const [{ pid: reservePid } = { pid: 0 }] = await reserveDb<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      expect(editPid).toBeGreaterThan(0);
      expect(reservePid).toBeGreaterThan(0);
      const pendingEdit = editQueue.editQueued(a.context, task.id, editedText);
      const pendingReserve = reserveQueue.reserve(a.host);
      editPromise = pendingEdit;
      reservePromise = pendingReserve;
      // Wait until both exact test connections are blocked on the quota row lock.
      const deadline = Date.now() + 3_000;
      let waiting = 0;
      for (;;) {
        const [row] = await a.db<{ waiting: number }[]>`
          select count(*)::int as waiting
          from pg_stat_activity
          where datname = current_database()
            and pid in ${a.db([editPid, reservePid])}
            and wait_event_type = 'Lock'
            and query like '%allrice_d_entry_task_quotas%'`;
        waiting = row?.waiting ?? 0;
        if (waiting >= 2 || Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(2);
      releaseQuotaLock?.();
      await holder;
      const [editOutcome, reserved] = await Promise.all([
        pendingEdit,
        pendingReserve,
      ]);
      expect(reserved?.id).toBe(task.id);
      const reservedText = (
        reserved?.input.request as { content: { text: string }[] }
      ).content[0]?.text;
      if (editOutcome === 'edited') {
        expect(reservedText).toBe(editedText);
      } else {
        expect(editOutcome).toBe('already_started');
        expect(reservedText).toBe(originalText);
      }
    } finally {
      releaseQuotaLock?.();
      await Promise.allSettled(
        [holder, editPromise, reservePromise].filter(
          (promise): promise is Promise<unknown> => promise !== undefined,
        ),
      );
      await Promise.all([
        editDb.end({ timeout: 5 }),
        reserveDb.end({ timeout: 5 }),
      ]);
    }
  });

  it('keeps O(1) SQL count for read and editQueued across 0, 1, 8, and 50 queued tasks', async () => {
    const a = await setupAccount();
    const binding = await a.createThread();
    const counter = countQueries(a.db);
    const countedQueue = createDEntryTaskQueue(
      counter.db,
      createDEntryAccountHostStore(counter.db),
    );
    const observations: {
      size: number;
      readSql: number;
      editSql: number | null;
      idempotentEditSql: number | null;
      editMs: number | null;
    }[] = [];

    const taskIds: string[] = [];
    for (const targetSize of [0, 1, 8, 50]) {
      while (taskIds.length < targetSize) {
        const reqId = randomUUID();
        const inserted = await a.queue.enqueuePrompt(
          a.context,
          binding,
          {
            requestId: reqId,
            input: a.promptInput(binding.nativeSessionId, reqId, [
              { type: 'text', text: `排队任务 #${taskIds.length + 1}` },
            ]),
          },
          AbortSignal.timeout(5_000),
        );
        taskIds.push(inserted.id);
      }

      counter.reset();
      const view = await countedQueue.read(
        a.context,
        undefined,
        binding.threadId,
      );
      const readSql = counter.value();
      expect(view.tasks).toHaveLength(targetSize);
      expect(view.continuationIdle).toBe(targetSize === 0);
      expect(readSql).toBeLessThanOrEqual(8);

      let editSql: number | null = null;
      let idempotentEditSql: number | null = null;
      let editMs: number | null = null;
      if (targetSize > 0) {
        const targetId = taskIds.at(-1)!;
        const nextText = `已编辑-${targetSize}`;
        counter.reset();
        const started = performance.now();
        await expect(
          countedQueue.editQueued(a.context, targetId, nextText),
        ).resolves.toBe('edited');
        editMs = Number((performance.now() - started).toFixed(2));
        editSql = counter.value();

        counter.reset();
        await expect(
          countedQueue.editQueued(a.context, targetId, nextText),
        ).resolves.toBe('edited');
        idempotentEditSql = counter.value();
      }
      observations.push({
        size: targetSize,
        readSql,
        editSql,
        idempotentEditSql,
        editMs,
      });
    }

    // Verify strict O(1) invariance: 1, 8, and 50 items execute identical SQL counts:
    // readContentPrincipal(lockForWrite=true) runs 7 fixed SQLs + 4 queue SQLs = 11 (10 when idempotent).
    const nonZero = observations.filter((row) => row.size > 0);
    const editCounts = new Set(nonZero.map((row) => row.editSql));
    const idempotentCounts = new Set(
      nonZero.map((row) => row.idempotentEditSql),
    );
    expect(editCounts.size).toBe(1);
    expect(idempotentCounts.size).toBe(1);
    expect(nonZero[0]!.editSql!).toBe(11);
    expect(nonZero[0]!.idempotentEditSql!).toBe(10);
    const readNonZeroCounts = new Set(nonZero.map((row) => row.readSql));
    expect(readNonZeroCounts.size).toBe(1);
    expect(observations[0]!.readSql).toBeLessThanOrEqual(5);
    expect(nonZero[0]!.readSql).toBeLessThanOrEqual(5);
    console.info('[editQueued O(1) SQL proof]', JSON.stringify(observations));
  });
});
