import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  DEntryTaskQueueStateSchema,
  dEntryEmployeeAgentPresetId,
  readDEntryAdmittedTeamIntent,
  type DEntryTaskQueueState,
} from '@allrice/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDedicatedDatabase } from '../core/client.ts';
import { createDEntryAccountHostStore } from '../d-entry-account-host.ts';
import {
  claimDEntryEmployeeSessionRoot,
  pinDEntryEmployeeSession,
} from '../d-entry-employee-session.ts';
import {
  createDEntryTaskQueue,
  type DEntryTaskClaim,
  type DEntryTaskExecutionTransition,
  type DEntryTaskHost,
  type DEntryTaskHostAuthority,
} from '../d-entry-task-queue.ts';
import { ensureGeneralEmployeeInstance } from '../employees/employee-instances.ts';
import { createRunAuthorityFixture } from '../run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../runtime.fixture.ts';
import type { Row, Source } from './types.ts';
import { openDEntryTaskWakeFeed, stageDEntryTaskWake } from './wakeups.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

suite('A4 replay of rows persisted before the queue split', () => {
  let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  let fixture: Awaited<ReturnType<typeof createRunAuthorityFixture>>;
  let host: DEntryTaskHost;
  let queue: ReturnType<typeof createDEntryTaskQueue>;
  let workspaceId: string;
  const advance = vi.fn<(transition: DEntryTaskExecutionTransition) => void>();

  beforeAll(async () => {
    isolated = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = isolated;
    fixture = await createRunAuthorityFixture(db, { configure: false });
    workspaceId = fixture.workspace;
    host = {
      personId: fixture.user,
      organizationId: fixture.org,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      generation: randomUUID(),
      leaseEpoch: 2,
    };
    await db`insert into allrice_d_entry_task_quotas(person_id) values (${host.personId})`;
    await db.begin(async (tx) => {
      await tx`insert into person_virtual_machines
        (person_id,organization_id,vm_id,instance_id,lease_epoch,phase,disk_tier,native_created,egress_receipt)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},'running','warm',true,'{}')`;
      await tx`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
          ${host.generation},'running',${randomUUID()},clock_timestamp())`;
    });
    // The Worker integration suite exercises the real A3 writer. Replay
    // checks the exact old PG row and the evidence passed to that writer.
    const authority: DEntryTaskHostAuthority = {
      async withEvidenceWriter(_host, operation) {
        return (await db.begin(async (tx) => ({ value: await operation(tx) })))
          .value;
      },
      async withWriter(_host, operation, assertCommit) {
        return (
          await db.begin(async (tx) => {
            const value = await operation({
              tx,
              touch() {},
              async advance(transition) {
                advance(transition);
              },
            });
            assertCommit?.();
            return { value };
          })
        ).value;
      },
    };
    queue = createDEntryTaskQueue(db, authority);
  }, 120_000);

  afterAll(async () => {
    await isolated?.close();
  }, 30_000);

  async function persist(
    state: DEntryTaskQueueState,
    {
      source = 'prompt',
      claimHost = host,
      input = {},
      employeeInstanceId = randomUUID(),
    }: {
      source?: Source;
      claimHost?: DEntryTaskHost;
      input?: Row['input'];
      employeeInstanceId?: string;
    } = {},
  ) {
    const id = randomUUID();
    const threadId = randomUUID();
    const nativeSessionId = randomUUID();
    const requestId = randomUUID();
    const loginSessionId = randomUUID();
    const claimId = randomUUID();
    const attemptId = state === 'recovering' ? randomUUID() : claimId;
    const receipt = {
      receiptId: 'inbox-receipt',
      messageId: 'inbox-message',
      cursor: 7,
    };
    const claimed = [
      'reserved',
      'dispatching',
      'running',
      'recovering',
      'uncertain',
    ].includes(state);
    const armed = claimed && state !== 'reserved';
    const accepted = state === 'running';
    const { db } = isolated;
    const [quota] = await db<{ next_position: string }[]>`
      update allrice_d_entry_task_quotas set next_position=next_position+1
      where person_id=${host.personId} returning next_position`;
    const position = quota!.next_position;
    await db`insert into allrice_d_entry_task_queue
      (id,position,dispatch_position,person_id,organization_id,workspace_id,
       employee_instance_id,thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,
       state,claim_id,claim_instance_id,claim_epoch,claim_generation,
       native_attempt_id,native_instance_id,native_epoch,native_generation,native_operation,
       native_receipt_id,native_message_id,native_cursor)
      values (${id},${position},${position},${host.personId},${host.organizationId},${workspaceId},
        ${employeeInstanceId},${threadId},${host.vmId},${nativeSessionId},${source},${requestId},
        ${source === 'schedule' ? null : loginSessionId},${db.json(input)},${state},
        ${claimed ? claimId : null},${claimed ? claimHost.instanceId : null},
        ${claimed ? claimHost.leaseEpoch : null},${claimed ? claimHost.generation : null},
        ${armed ? attemptId : null},${armed ? claimHost.instanceId : null},
        ${armed ? claimHost.leaseEpoch : null},${armed ? claimHost.generation : null},
        ${armed ? 'dispatch' : null},${accepted ? receipt.receiptId : null},
        ${accepted ? receipt.messageId : null},${accepted ? receipt.cursor : null})`;
    const ticket: DEntryTaskClaim = {
      id,
      claimId,
      organizationId: host.organizationId,
      personId: host.personId,
      vmId: host.vmId,
      source,
      workspaceId,
      employeeInstanceId,
      threadId,
      nativeSessionId,
      requestId,
      loginSessionId,
      input,
      state: 'dispatching',
      generation: claimHost.generation,
      attempt: {
        attemptId,
        instanceId: claimHost.instanceId,
        generation: claimHost.generation,
        leaseEpoch: claimHost.leaseEpoch,
        operation: 'dispatch',
        receiptId: accepted ? receipt.receiptId : null,
        messageId: accepted ? receipt.messageId : null,
        cursor: accepted ? receipt.cursor : null,
      },
      checkpoint: null,
      noAcceptance: null,
    };
    const current = async () => {
      const [row] = await db<
        Row[]
      >`select * from allrice_d_entry_task_queue where id=${id}`;
      return row!;
    };
    return { ticket, receipt, current };
  }

  it('settles a terminal before the ACK only for the current native attempt, even with an older claim', async () => {
    const { db } = isolated;
    const { ticket, current } = await persist('reserved', {
      employeeInstanceId: fixture.assignment,
    });
    await ensureGeneralEmployeeInstance(db, fixture.assignment);
    const {
      personId,
      organizationId,
      vmId,
      workspaceId,
      employeeInstanceId,
      threadId,
      nativeSessionId,
    } = ticket;
    const preset = {
      agentPreset: dEntryEmployeeAgentPresetId(
        employeeInstanceId,
        1,
        fixture.version,
      ),
      employeeRevision: 1,
      employeeVersionId: fixture.version,
    };
    const binding = {
      personId,
      organizationId,
      vmId,
      workspaceId,
      employeeInstanceId,
      threadId,
      nativeSessionId,
      cwd: '/work/employees/' + employeeInstanceId,
      nativeWorkspaceId: randomUUID(),
      parentNativeSessionId: null,
      preset,
    };
    await db.begin(async (tx) => {
      await tx`insert into allrice_chat_sessions
        (id,organization_id,workspace_id,owner_id,title,employee_assignment_id,employee_instance_id,employee_version_id,execution_generation)
        values (${threadId},${organizationId},${workspaceId},${personId},'Old queue fixture',
          ${fixture.assignment},${employeeInstanceId},${fixture.version},'4.0')`;
      await claimDEntryEmployeeSessionRoot(tx, binding, {
        ...preset,
        instructions: 'Queue replay fixture',
      });
      await pinDEntryEmployeeSession(tx, binding);
    });
    const live = createDEntryTaskQueue(db, createDEntryAccountHostStore(db));
    const first = await live.arm(
      host,
      { ...ticket, state: 'reserved', attempt: null },
      'dispatch',
    );
    if (!first?.attempt) throw Error('fixture_first_attempt');
    expect(
      await live.noteNoAcceptance(host, first, {
        retryable: true,
        receiptId: 'no-intake',
      }),
    ).toBe(true);
    expect(await live.prepareDispatch(host)).toMatchObject({
      kind: 'unaccepted',
      task: { id: first.id, attempt: first.attempt },
    });
    expect(await live.unsent(host, first, true, 'no-intake')).toBe(true);
    await db`update allrice_d_entry_task_queue set eligible_at=clock_timestamp()+interval '45 seconds' where id=${ticket.id}`;
    const delayed = await live.prepareDispatch(host);
    expect(delayed).toMatchObject({ kind: 'idle' });
    if (delayed?.kind !== 'idle') throw Error('fixture_expected_delay');
    expect(delayed.retryAfterMs).toBeGreaterThan(0);
    expect(delayed.retryAfterMs).toBeLessThanOrEqual(45_000);
    await db`update allrice_d_entry_task_queue set eligible_at=clock_timestamp() where id=${ticket.id}`;
    const otherDb = createDedicatedDatabase(db);
    let armed: DEntryTaskClaim | null | undefined;
    try {
      const other = createDEntryTaskQueue(
        otherDb,
        createDEntryAccountHostStore(otherDb),
      );
      const [a, b] = await Promise.all([
        live.prepareDispatch(host),
        other.prepareDispatch(host),
      ]);
      if (a?.kind !== 'reserved' || b?.kind !== 'reserved')
        throw Error('fixture_expected_claims');
      expect(a.task.id).toBe(ticket.id);
      expect(b.task.id).toBe(ticket.id);
      expect(a.task.claimId).not.toBe(b.task.claimId);
      const attempts = await Promise.all([
        live.arm(host, a.task, 'dispatch'),
        other.arm(host, b.task, 'dispatch'),
      ]);
      expect(attempts.filter(Boolean)).toHaveLength(1);
      armed = attempts.find(Boolean);
    } finally {
      await otherDb.end();
    }
    if (!armed?.attempt) throw Error('fixture_second_attempt');
    expect(armed.attempt.attemptId).not.toBe(first.attempt.attemptId);
    const joined = await live.reconcileUncertain(host, armed.id, armed);
    expect(joined).toMatchObject({
      attempt: armed.attempt,
      state: 'recovering',
    });
    expect(joined?.claimId).not.toBe(armed.claimId);
    const readFences =
      () => db`select stage, message_id, cursor from allrice_d_entry_account_execution_fences
      where execution_id=${ticket.id} and generation=${host.generation}`;
    const before = await current();
    const fence = await readFences();
    expect(fence).toEqual([
      { stage: 'dispatching', message_id: null, cursor: null },
    ]);
    const obsolete = {
      receiptId: 'old-ack',
      messageId: first.attempt.attemptId,
      cursor: 7,
    };
    expect(
      await live.terminal(host, first, 'succeeded', 'old-terminal', obsolete),
    ).toBe(false);
    expect(await current()).toEqual(before);
    expect(await readFences()).toEqual(fence);
    const exact = {
      receiptId: 'new-ack',
      messageId: armed.attempt.attemptId,
      cursor: 8,
    };
    expect(
      await live.terminal(host, armed, 'succeeded', 'new-terminal', exact),
    ).toBe(true);
    expect(await current()).toMatchObject({
      state: 'succeeded',
      claim_id: null,
      native_attempt_id: armed.attempt.attemptId,
      native_receipt_id: 'new-terminal',
      native_message_id: exact.messageId,
    });
    expect(await readFences()).toEqual([
      { stage: 'finished', message_id: exact.messageId, cursor: '8' },
    ]);
    expect(
      await live.terminal(host, armed, 'succeeded', 'new-terminal', exact),
    ).toBe(false);

    const login = randomUUID();
    await db`insert into allrice_sessions (id,user_id,token_hash,expires_at)
      values (${login},${personId},${randomBytes(32).toString('hex')},clock_timestamp()+interval '1 day')`;
    const context = { ...fixture.context, sessionId: login };
    const requestId = randomUUID();
    const admittedTeamIntent = {
      enabled: false as const,
      rootSessionId: binding.nativeSessionId,
      preferenceRevision: 7,
    };
    const queued = await live.enqueuePrompt(
      context,
      binding,
      {
        requestId,
        input: {
          request: {
            requestId,
            content: [{ type: 'text', text: '待核对的首问' }],
          },
        },
      },
      AbortSignal.timeout(5_000),
      undefined,
      { admittedTeamIntent },
    );
    expect(
      await live.readPromptReceipt(context, binding.threadId, requestId),
    ).toEqual({
      requestId,
      state: 'queued',
      nativeAccepted: false,
    });
    expect(
      await live.readPromptReceipt(context, binding.threadId, randomUUID()),
    ).toBeNull();
    await live.retireUnrecordedPrompt(context, binding.threadId, requestId);
    expect(
      await live.readPromptReceipt(context, binding.threadId, requestId),
    ).toEqual({
      requestId,
      state: 'queued',
      nativeAccepted: false,
    });
    const neverAdmitted = randomUUID();
    await live.retireUnrecordedPrompt(context, binding.threadId, neverAdmitted);
    const retired = await live.readPromptReceipt(
      context,
      binding.threadId,
      neverAdmitted,
    );
    expect(retired).toEqual({
      requestId: neverAdmitted,
      state: 'cancelled',
      nativeAccepted: false,
      nativeNotAccepted: true,
    });
    const delayedAfterRetirement = await live.enqueuePrompt(
      context,
      binding,
      {
        requestId: neverAdmitted,
        input: {
          request: {
            requestId: neverAdmitted,
            content: [{ type: 'text', text: '迟到的原提交' }],
          },
        },
      },
      AbortSignal.timeout(5_000),
      undefined,
      { guardFirstPrompt: true },
    );
    expect(delayedAfterRetirement.state).toBe('cancelled');
    expect(
      await live.readPromptReceipt(context, binding.threadId, neverAdmitted),
    ).toEqual(retired);
    expect(
      (await live.read(context, undefined, binding.threadId)).firstPrompt,
    ).toEqual({
      requestId,
      state: 'queued',
      nativeAccepted: false,
      text: '待核对的首问',
    });
    const duplicates = await Promise.all(
      Array.from({ length: 2 }, () => {
        const duplicateId = randomUUID();
        return live.enqueuePrompt(
          context,
          binding,
          {
            requestId: duplicateId,
            input: {
              request: {
                requestId: duplicateId,
                content: [{ type: 'text', text: '另一条请求' }],
              },
            },
          },
          AbortSignal.timeout(5_000),
          undefined,
          { guardFirstPrompt: true },
        );
      }),
    );
    expect(duplicates).toEqual(
      Array.from({ length: 2 }, () => ({
        id: queued.id,
        state: 'queued',
        unresolvedFirstPrompt: true,
        originalRequestId: requestId,
      })),
    );
    const edited = '已编辑的首问';
    const receiptOptions = { includeTextDigest: true };
    expect(await live.editQueued(context, queued.id, edited)).toBe('edited');
    expect(
      await live.readPromptReceipt(
        context,
        binding.threadId,
        requestId,
        receiptOptions,
      ),
    ).toEqual({ requestId, state: 'queued', nativeAccepted: false });
    const accepted = await live.arm(
      host,
      (await live.reserve(host))!,
      'dispatch',
    );
    if (!accepted) throw Error('fixture_second_prompt_dispatch');
    expect(accepted.id).toBe(queued.id);
    expect(await live.accepted(host, accepted, exact)).toBe(true);
    expect(await live.editQueued(context, queued.id, '再次编辑')).toBe(
      'already_started',
    );
    expect(
      await live.readPromptReceipt(
        context,
        binding.threadId,
        requestId,
        receiptOptions,
      ),
    ).toEqual({
      requestId,
      state: 'running',
      nativeAccepted: true,
      textDigest: createHash('sha256').update(edited).digest('hex'),
    });
    const [original] = await live.readActiveAttempts(host, undefined, {
      ticket: accepted,
    });
    const retry = (await live.reconcileUncertain(host, queued.id, original))!;
    const resume = await live.arm(host, retry, 'resume', {
      checkpointId: 'resume-first-ack',
      source: original!.attempt!,
      evidenceId: 'resume-first-ack',
    });
    if (!resume) throw Error('fixture_resume_not_armed');
    expect(
      readDEntryAdmittedTeamIntent(resume.input, binding.nativeSessionId),
    ).toEqual(admittedTeamIntent);
    expect(resume.attempt?.messageId).toBeNull();
    expect(
      await live.readPromptAcceptance(context, binding, queued.id, requestId),
    ).toEqual({ state: 'dispatching', nativeAccepted: true });
    expect(await live.uncertain(host, resume)).toBe(true);
    expect(
      await live.readPromptAcceptance(context, binding, queued.id, requestId),
    ).toEqual({ state: 'uncertain', nativeAccepted: true });
    expect(
      await live.terminal(host, resume, 'succeeded', 'resume-terminal', exact),
    ).toBe(true);
    const otherLogin = randomUUID();
    await db`insert into allrice_sessions (id,user_id,token_hash,expires_at)
      values (${otherLogin},${personId},${randomBytes(32).toString('hex')},clock_timestamp()+interval '1 day')`;
    const freshContext = { ...context, sessionId: otherLogin };
    const cancelledRequestId = randomUUID();
    const cancelled = await live.enqueuePrompt(
      freshContext,
      binding,
      {
        requestId: cancelledRequestId,
        input: {
          request: {
            requestId: cancelledRequestId,
            content: [{ type: 'text', text: '由用户取消的提问' }],
          },
        },
      },
      AbortSignal.timeout(5_000),
    );
    expect(await live.cancel(freshContext, cancelled.id)).toBe('cancelled');
    expect(
      await live.readPromptReceipt(
        freshContext,
        binding.threadId,
        cancelledRequestId,
      ),
    ).toEqual({
      requestId: cancelledRequestId,
      state: 'cancelled',
      nativeAccepted: false,
    });
    const rejectedId = randomUUID();
    await live.enqueuePrompt(
      freshContext,
      binding,
      {
        requestId: rejectedId,
        input: {
          request: {
            requestId: rejectedId,
            content: [{ type: 'text', text: '请保持可编辑' }],
          },
        },
      },
      AbortSignal.timeout(5_000),
      undefined,
      { guardFirstPrompt: true },
    );
    const rejected = await live.arm(
      host,
      (await live.reserve(host))!,
      'dispatch',
    );
    if (!rejected?.attempt) throw Error('fixture_rejected_prompt');
    const notAccepted = 'fixture-confirmed-not-accepted';
    expect(
      await live.noteNoAcceptance(host, rejected, {
        retryable: false,
        receiptId: notAccepted,
      }),
    ).toBe(true);
    expect(await live.terminal(host, rejected, 'failed', notAccepted)).toBe(
      true,
    );
    expect(
      await live.readPromptReceipt(freshContext, binding.threadId, rejectedId),
    ).toMatchObject({
      state: 'failed',
      nativeAccepted: false,
      nativeNotAccepted: true,
    });
    expect(
      (await live.read(freshContext, undefined, binding.threadId)).firstPrompt,
    ).toMatchObject({
      requestId: rejectedId,
      nativeNotAccepted: true,
      text: '请保持可编辑',
    });
    const failedRequestId = randomUUID();
    const failedTicket = await live.enqueuePrompt(
      freshContext,
      binding,
      {
        requestId: failedRequestId,
        input: {
          request: {
            requestId: failedRequestId,
            content: [{ type: 'text', text: '留存的首轮提问' }],
          },
        },
      },
      AbortSignal.timeout(5_000),
    );
    const failed = await live.arm(
      host,
      (await live.reserve(host))!,
      'dispatch',
    );
    if (!failed?.attempt) throw Error('fixture_failed_prompt_dispatch');
    expect(failed.id).toBe(failedTicket.id);
    const failedAck = {
      receiptId: 'failure-ack',
      messageId: failed.attempt.attemptId,
      cursor: 9,
    };
    expect(await live.accepted(host, failed, failedAck)).toBe(true);
    expect(
      await live.terminal(
        host,
        failed,
        'failed',
        'failure-terminal',
        failedAck,
      ),
    ).toBe(true);
    expect(
      await live.readPromptReceipt(
        freshContext,
        binding.threadId,
        failedRequestId,
      ),
    ).toEqual({
      requestId: failedRequestId,
      state: 'failed',
      nativeAccepted: true,
    });
    expect(
      (await live.read(freshContext, undefined, binding.threadId)).firstPrompt,
    ).toEqual({
      requestId: failedRequestId,
      state: 'failed',
      nativeAccepted: true,
      text: '留存的首轮提问',
    });
    expect(
      (await live.read(context, undefined, binding.threadId)).firstPrompt,
    ).toBeUndefined();
    expect(
      await live.readPromptReceipt(
        { ...context, sessionId: otherLogin },
        binding.threadId,
        requestId,
      ),
    ).toBeNull();
    const unconfirmed = randomUUID();
    const unconfirmedTicket = await live.enqueuePrompt(
      freshContext,
      binding,
      {
        requestId: unconfirmed,
        input: {
          request: {
            requestId: unconfirmed,
            content: [{ type: 'text', text: '未收到原生受理回执' }],
          },
        },
      },
      AbortSignal.timeout(5_000),
    );
    const unconfirmedDispatch = await live.arm(
      host,
      (await live.reserve(host))!,
      'dispatch',
    );
    expect(unconfirmedDispatch?.id).toBe(unconfirmedTicket.id);
    expect(
      await live.closeUnconfirmedDispatch(host, unconfirmedDispatch!),
    ).toBe(true);
    const unknownFailure = {
      requestId: unconfirmed,
      state: 'failed',
      nativeAccepted: false,
    };
    await expect(
      live.readPromptReceipt(freshContext, binding.threadId, unconfirmed),
    ).resolves.toEqual({ ...unknownFailure, canDismissUnconfirmed: true });

    const blank = {
      ...binding,
      threadId: randomUUID(),
      nativeSessionId: randomUUID(),
    };
    await db.begin(async (tx) => {
      await tx`insert into allrice_chat_sessions
        (id,organization_id,workspace_id,owner_id,title,employee_assignment_id,employee_instance_id,employee_version_id,execution_generation)
        values (${blank.threadId},${organizationId},${workspaceId},${personId},'Blank queue fixture',
          ${fixture.assignment},${employeeInstanceId},${fixture.version},'4.0')`;
      await claimDEntryEmployeeSessionRoot(tx, blank, {
        ...preset,
        instructions: 'Queue replay fixture',
      });
      await pinDEntryEmployeeSession(tx, blank);
    });
    const enqueueBlank = (requestId: string) =>
      live.enqueuePrompt(
        freshContext,
        blank,
        {
          requestId,
          input: {
            request: {
              requestId,
              content: [{ type: 'text', text: '试着打开网站' }],
            },
          },
        },
        AbortSignal.timeout(5_000),
        undefined,
        { guardFirstPrompt: true },
      );
    const blankRequest = randomUUID();
    const blankTicket = await enqueueBlank(blankRequest);
    const blankDispatch = await live.arm(
      host,
      (await live.reserve(host))!,
      'dispatch',
    );
    expect(blankDispatch?.id).toBe(blankTicket.id);
    const dismiss = { dismissClosedDispatch: true };
    await live.retireUnrecordedPrompt(
      freshContext,
      blank.threadId,
      blankRequest,
      dismiss,
    );
    expect(
      await live.readPromptReceipt(freshContext, blank.threadId, blankRequest),
    ).toEqual({
      requestId: blankRequest,
      nativeAccepted: false,
      state: 'dispatching',
    });
    expect(await live.closeUnconfirmedDispatch(host, blankDispatch!)).toBe(
      true,
    );
    expect(
      (await live.read(freshContext, undefined, blank.threadId)).firstPrompt,
    ).toMatchObject({
      requestId: blankRequest,
      nativeAccepted: false,
      canDismissUnconfirmed: true,
    });
    const next = randomUUID();
    expect(await enqueueBlank(next)).toMatchObject({
      id: blankTicket.id,
      unresolvedFirstPrompt: true,
    });
    await live.retireUnrecordedPrompt(
      context,
      blank.threadId,
      blankRequest,
      dismiss,
    );
    expect(await enqueueBlank(next)).toMatchObject({
      id: blankTicket.id,
      unresolvedFirstPrompt: true,
    });
    await live.retireUnrecordedPrompt(
      freshContext,
      blank.threadId,
      blankRequest,
      dismiss,
    );
    expect(
      await live.readPromptReceipt(freshContext, blank.threadId, blankRequest),
    ).toEqual({
      requestId: blankRequest,
      nativeAccepted: false,
      state: 'failed',
      dismissedUnconfirmed: true,
    });
    expect(
      (await live.read(freshContext, undefined, blank.threadId)).firstPrompt,
    ).toBeUndefined();
    expect(await enqueueBlank(blankRequest)).toEqual({
      id: blankTicket.id,
      state: 'failed',
    });
    const newest = await enqueueBlank(next);
    expect(newest.id).not.toBe(blankTicket.id);
    expect(newest.state).toBe('queued');
    expect(await live.cancel(freshContext, newest.id)).toBe('cancelled');
    await db`update person_virtual_machines set phase='deleted', disk_retained=false where vm_id=${vmId}`;
    try {
      expect(
        await live.readPromptReceipt(
          freshContext,
          binding.threadId,
          failedRequestId,
        ),
      ).toBeNull();
      await expect(
        live.readPromptReceipt(freshContext, binding.threadId, unconfirmed),
      ).resolves.toBeNull();
      expect(
        (await live.read(freshContext, undefined, binding.threadId))
          .firstPrompt,
      ).toBeUndefined();
    } finally {
      await db`update person_virtual_machines set phase='running', disk_retained=true where vm_id=${vmId}`;
    }
    const replacementVmId = randomUUID();
    const purgeAuditRequest = randomUUID();
    await db`insert into allrice_audit_events
      (organization_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
      values (${host.organizationId},${personId},'person_vm.platform.purge-disk.succeeded',
        'person_vm',${vmId},'recorded','explicit_platform_vm_deletion',
        ${purgeAuditRequest},${db.json({ personId })})`;
    await db`update person_virtual_machines set vm_id=${replacementVmId} where vm_id=${vmId}`;
    try {
      for (const state of [
        'dispatching',
        'recovering',
        'uncertain',
        'failed',
      ] as const) {
        const liveClaim = state !== 'failed';
        await db`update allrice_d_entry_task_queue set state=${state},
          claim_id=${liveClaim ? unconfirmedDispatch!.claimId : null},
          claim_instance_id=${liveClaim ? host.instanceId : null},
          claim_epoch=${liveClaim ? host.leaseEpoch : null},
          claim_generation=${liveClaim ? host.generation : null}
          where id=${unconfirmedTicket.id}`;
        await expect(
          live.readPromptReceipt(freshContext, binding.threadId, unconfirmed),
        ).resolves.toEqual({ ...unknownFailure, state, purgedFailure: true });
      }
      await expect(
        live.readPromptReceipt(context, binding.threadId, unconfirmed),
      ).resolves.toBeNull();
      await live.retireUnrecordedPrompt(
        freshContext,
        binding.threadId,
        unconfirmed,
      );
      await expect(
        live.readPromptReceipt(freshContext, binding.threadId, unconfirmed),
      ).resolves.toEqual({ ...unknownFailure, purgedFailure: true });
      expect(
        await live.readPromptReceipt(
          freshContext,
          binding.threadId,
          failedRequestId,
        ),
      ).toMatchObject({ state: 'failed', nativeAccepted: true });
      expect(
        await live.readPromptReceipt(
          context,
          binding.threadId,
          failedRequestId,
        ),
      ).toBeNull();
      const unrecorded = randomUUID();
      expect(
        await live.readPromptReceipt(
          freshContext,
          binding.threadId,
          unrecorded,
        ),
      ).toBeNull();
      await live.retireUnrecordedPrompt(
        freshContext,
        binding.threadId,
        unrecorded,
      );
      expect(
        await live.readPromptReceipt(
          freshContext,
          binding.threadId,
          unrecorded,
        ),
      ).toEqual({
        requestId: unrecorded,
        state: 'cancelled',
        nativeAccepted: false,
        nativeNotAccepted: true,
      });
    } finally {
      await db`update person_virtual_machines set vm_id=${vmId} where vm_id=${replacementVmId}`;
      await db`delete from allrice_audit_events where request_id=${purgeAuditRequest}`;
    }
    await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${binding.threadId}`;
    await expect(
      live.readPromptReceipt(context, binding.threadId, requestId),
    ).rejects.toMatchObject({
      code: 'authorization_denied',
    });
  });

  it('never claims an updated row after the independent queued-cancel writer commits', async () => {
    const { db } = isolated;
    const { ticket, current } = await persist('queued');
    const otherDb = createDedicatedDatabase(db);
    const live = createDEntryTaskQueue(
      otherDb,
      createDEntryAccountHostStore(otherDb),
    );
    let claiming: ReturnType<typeof live.prepareDispatch> | undefined;
    try {
      const [worker] = await otherDb<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      await db.begin(async (tx) => {
        // BrandMedia takes this exact row lock without the account quota lock.
        await tx`update allrice_d_entry_task_queue set state='cancelled' where id=${ticket.id}`;
        claiming = live.prepareDispatch(host);
        void claiming.catch(() => {});
        await vi.waitFor(
          async () => {
            const [blocked] = await tx<
              { held: boolean }[]
            >`select cardinality(pg_blocking_pids(${worker!.pid})) > 0 as held`;
            expect(blocked?.held).toBe(true);
          },
          { timeout: 5_000 },
        );
      });
      expect(await claiming).toMatchObject({ kind: 'idle' });
      expect(await current()).toMatchObject({
        state: 'cancelled',
        claim_id: null,
      });
    } finally {
      await claiming?.catch(() => {});
      await otherDb.end();
    }
  }, 15_000);

  it.each(DEntryTaskQueueStateSchema.options)(
    'replays a late terminal on a persisted %s row',
    async (state) => {
      advance.mockClear();
      const { ticket, receipt, current } = await persist(state);
      const allowed = [
        'dispatching',
        'running',
        'recovering',
        'uncertain',
      ].includes(state);
      // An obsolete claim cannot acknowledge acceptance. A matching native
      // attempt can still settle under the exact current Host.
      const stale = { ...ticket, claimId: randomUUID() };
      expect(await queue.accepted(host, stale, receipt)).toBe(false);
      expect(
        await queue.terminal(
          host,
          stale,
          'succeeded',
          'terminal-receipt',
          receipt,
        ),
      ).toBe(allowed);
      const row = await current();
      expect(row.state).toBe(allowed ? 'succeeded' : state);
      if (!allowed) {
        expect(advance).not.toHaveBeenCalled();
        return;
      }
      expect(row).toMatchObject({
        claim_id: null,
        claim_generation: null,
        native_attempt_id: ticket.attempt!.attemptId,
        native_receipt_id: 'terminal-receipt',
        native_message_id: receipt.messageId,
        native_cursor: String(receipt.cursor),
      });
      expect(advance).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          previousState: state,
          state: 'succeeded',
          executionId: ticket.id,
          previousAttempt: ticket.attempt,
          acceptance: receipt,
        }),
      );
      expect(
        await queue.terminal(
          host,
          stale,
          'succeeded',
          'terminal-receipt',
          receipt,
        ),
      ).toBe(false);
    },
  );

  it('adopts the old claim while retaining the exact attempt and inbox acceptance', async () => {
    advance.mockClear();
    const predecessor = {
      ...host,
      instanceId: randomUUID(),
      generation: randomUUID(),
      leaseEpoch: 1,
    };
    const { ticket, current } = await persist('running', {
      claimHost: predecessor,
    });
    const result = await queue.recoverNext(host);
    expect(result).toMatchObject({
      kind: 'reconcile',
      task: {
        id: ticket.id,
        state: 'recovering',
        generation: host.generation,
        attempt: ticket.attempt,
      },
    });
    expect((await current()).claim_id).not.toBe(ticket.claimId);
    expect(advance).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        previousGeneration: predecessor.generation,
        previousState: 'running',
        state: 'recovering',
        previousAttempt: ticket.attempt,
        attempt: ticket.attempt,
      }),
    );
  });

  it('reads a Goal persisted before the pause-intent field was present', async () => {
    const request = {
      operation: 'create',
      objective: 'Prepare the next checkpoint',
    } as const;
    const { ticket, current } = await persist('dispatching', {
      source: 'goal',
      input: {
        goal: {
          request,
          mutation: null,
          rounds: [],
          modelAttempts: [],
          close: null,
        },
      },
    });
    const activations = await queue.listGoalActivations(host, {
      nativeSessionId: ticket.nativeSessionId,
    });
    expect(activations).toEqual([
      {
        scope: {
          host,
          nativeSessionId: ticket.nativeSessionId,
          employeeInstanceId: ticket.employeeInstanceId,
          loginSessionId: ticket.loginSessionId,
          executionId: ticket.id,
          attemptId: ticket.attempt!.attemptId,
        },
        requestId: ticket.requestId,
        request,
        state: 'dispatching',
        mutation: null,
        rounds: [],
        pause: null,
      },
    ]);
    await expect(queue.fenceGoalClose(host, activations[0]!)).resolves.toBe(
      true,
    );
    const row = await current();
    expect(row).toMatchObject({
      state: 'uncertain',
      claim_id: ticket.claimId,
      native_attempt_id: ticket.attempt!.attemptId,
    });
    expect(row.id).not.toBe(row.claim_id);
  });

  it('wakes for the initial prompt arm and leaves delegation resume pacing alone', async () => {
    const prompt = await persist('reserved');
    const delegation = await persist('recovering', { source: 'delegation' });
    const personId = host.personId;
    const boundary = { personId, kind: 'ready' } as const;
    const receive = vi.fn();
    const listener = openDEntryTaskWakeFeed(
      process.env.ALLRICE_TEST_DATABASE_URL!,
      (wake) => {
        if (wake.personId === personId) receive(wake);
      },
      () => {},
    );
    try {
      await listener.ready;
      const { ticket } = prompt;
      const attempt = delegation.ticket.attempt!;
      expect(
        await queue.arm(
          host,
          { ...ticket, state: 'reserved', attempt: null },
          'dispatch',
        ),
      ).toMatchObject({ id: ticket.id, state: 'dispatching' });
      expect(
        await queue.arm(
          host,
          { ...delegation.ticket, state: 'recovering' },
          'resume',
          {
            checkpointId: 'a'.repeat(64),
            evidenceId: delegation.receipt.receiptId,
            source: { ...attempt, ...delegation.receipt },
          },
        ),
      ).toMatchObject({ id: delegation.ticket.id, state: 'dispatching' });
      await isolated.db.begin((tx) => stageDEntryTaskWake(tx, boundary));
      await vi.waitFor(() =>
        expect(receive).toHaveBeenLastCalledWith(boundary),
      );
      expect(receive.mock.calls).toEqual([
        [{ personId, taskId: ticket.id, kind: 'observe' }],
        [boundary],
      ]);
    } finally {
      await listener.close();
      await isolated.db`delete from allrice_d_entry_task_queue
        where id in (${prompt.ticket.id},${delegation.ticket.id})`;
    }
  });
});
