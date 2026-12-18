import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createCompletedRunFixture } from '../../../../packages/database/src/completed-run.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { createLocalCommandFixture } from '../../../../packages/database/src/local-command.fixture.ts';
import * as client from '../../../../packages/database/src/core/client.ts';
import { resolveTaskRuntimePolicy } from '../../../../packages/database/src/task-runtime-policy.ts';
import { readTaskClock } from '../../../../packages/database/src/task-clock.ts';
import { maintainQueue } from '../../../../packages/database/src/execution/queue.ts';
import { p24Fixture, gate } from '../p24/fixture.js';

const webIdentity = vi.hoisted(() => ({
  getRequestContext: vi.fn(),
}));
vi.mock('../../../../apps/web/lib/identity/session.ts', () => webIdentity);

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
suite('MET153 separate Worker process recovery with actual native DSH', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  beforeAll(async () => {
    for (const flag of [
      'ALLRICE_ASSISTANTS_ENABLED',
      'ALLRICE_LOCAL_COMMAND_ENABLED',
      'ALLRICE_RUNTIME_POLICY_ENABLED',
      'ALLRICE_BRIDGE_OPERATION_LEDGER_ENABLED',
    ])
      vi.stubEnv(flag, '1');
    fixture = await createRuntimeFixtureDatabase();
    vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
  }, 120000);
  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fixture?.close();
  });
  it.for(['parked', 'active'] as const)(
    'kills a %s Worker and preserves the Run without replaying an uncertain dispatch',
    { timeout: 90_000 },
    async (phase, { task }) => {
      const pending = gate();
      const model = await p24Fixture(async (_request, index) => {
        if (phase === 'active') {
          await pending.promise;
          return { text: 'Late output' };
        }
        return index === 1
          ? {
              nativeTool: {
                name: 'ask_user_question',
                arguments: {
                  questions: [
                    {
                      id: 'choice',
                      question: 'Continue?',
                      options: [{ label: 'Continue' }],
                    },
                  ],
                },
              },
            }
          : { text: 'Same Run recovered successfully.' };
      });
      const children: ChildProcess[] = [];
      const f = await createLocalCommandFixture(fixture.db, 'ask', false, {
        deferRuntimeRoot: true,
      });
      f.requestContext.memberships = f.context.policySnapshot.memberships;
      const [scope] = await f.db<
        { schema: string }[]
      >`select current_schema() as schema`;
      const databaseUrl = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
      databaseUrl.searchParams.set(
        'options',
        `-csearch_path=${scope!.schema},public`,
      );
      const [runtime] =
        await f.db`select config_checksum from allrice_conversation_runtimes where session_id=${f.session}`;
      const configFile = join(model.root, 'worker.json');
      await writeFile(
        configFile,
        JSON.stringify({
          org: f.org,
          workspace: f.workspace,
          user: f.user,
          session: f.session,
          assignment: f.assignment,
          version: f.version,
          configChecksum: runtime!.config_checksum,
          root: model.root,
          baseUrl: model.baseUrl,
        }),
        { mode: 0o600 },
      );
      await f.db`insert into allrice_task_clocks(run_id,organization_id,workspace_id,policy) values(${f.rootRunId},${f.org},${f.workspace},${f.db.json({ ...resolveTaskRuntimePolicy([]) })})`;
      await f.db`update allrice_jobs set status='queued',worker_id=null,lease_token=null,lease_expires_at=null,claimed_at=null,heartbeat_at=null,available_at=clock_timestamp() where id=${f.worker.jobId}`;
      await f.db`update allrice_runs set state='queued' where id=${f.rootRunId}`;
      function launch() {
        const child = spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            resolve(import.meta.dirname, 'task-wait-worker.fixture.ts'),
            configFile,
          ],
          {
            cwd: resolve(import.meta.dirname, '../../../..'),
            env: {
              ...process.env,
              DATABASE_URL: databaseUrl.toString(),
              TSX_TSCONFIG_PATH: resolve(
                import.meta.dirname,
                '../../../../tsconfig.base.json',
              ),
              ALLRICE_NATIVE_WAIT_FIXTURE: 'synthetic-only',
              ALLRICE_DSH_PLATFORM_HOME: join(model.root, 'platform'),
            },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          },
        );
        children.push(child);
        let log = '';
        child.stdout!.on('data', (b) => {
          log = (log + String(b)).slice(-5000);
        });
        child.stderr!.on('data', (b) => {
          log = (log + String(b)).slice(-5000);
        });
        let report: Record<string, unknown> | undefined;
        child.on('message', (value) => {
          report = value as Record<string, unknown>;
        });
        return { child, report: () => report, log: () => log };
      }
      async function kill(child: ChildProcess) {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const closed = once(child, 'close');
        child.kill('SIGKILL');
        await closed;
      }
      try {
        const first = launch();
        await expect
          .poll(
            () => ({
              calls: model.requests.length,
              exit: first.child.exitCode,
              log: first.child.exitCode === null ? '' : first.log(),
            }),
            { timeout: 20000 },
          )
          .toMatchObject({ calls: 1, exit: null });
        if (phase === 'parked') {
          await expect
            .poll(first.report, { timeout: 40000 })
            .toMatchObject({ finished: true, processes: 0 });
          const waits =
            await f.db`select checkpoint,generation from allrice_native_question_waits where run_id=${f.rootRunId} and state='parked'`;
          expect(waits).toHaveLength(1);
          const [wait] = waits;
          expect(wait).toBeTruthy();
          expect(first.report()?.questionSuspension).toBe(true);
          const before = await f.db.begin((tx) =>
            readTaskClock(tx, f.rootRunId),
          );
          expect(before!.phase).toBe('waiting');
          await kill(first.child);
          // The durable card and native checkpoint still identify the same
          // question after the owning Worker is gone.
          expect(
            await f.db`select q.question_id,w.checkpoint,w.generation from allrice_task_questions q
              left join allrice_native_question_waits w using(run_id,question_id)
              where q.run_id=${f.rootRunId} and q.pending`,
          ).toEqual([
            {
              question_id: wait!.checkpoint.questionId,
              checkpoint: wait!.checkpoint,
              generation: wait!.generation,
            },
          ]);
          await f.db`update allrice_task_clocks set changed_at=clock_timestamp()-interval '40 minutes' where run_id=${f.rootRunId}`;
          const inputId = randomUUID();
          const { POST: postChatMessage } = await import(
            new URL(
              '../../../../apps/web/app/api/v1/sessions/[id]/messages/route.ts',
              import.meta.url,
            ).href
          );
          const answer = {
            questionId: wait!.checkpoint.questionId,
            answers: [{ id: 'choice', selected: ['Continue'] }],
          };
          const submitAnswer = (identity: typeof f.requestContext) => {
            webIdentity.getRequestContext.mockResolvedValue(identity);
            return postChatMessage(
              new Request(
                `http://127.0.0.1:3200/api/v1/sessions/${f.session}/messages?workspaceId=${f.workspace}`,
                {
                  method: 'POST',
                  headers: {
                    origin: 'http://127.0.0.1:3200',
                    'content-type': 'application/json',
                  },
                  body: JSON.stringify({
                    text: 'Continue',
                    clientMessageId: inputId,
                    deliveryMode: 'steer',
                    userQuestionAnswer: answer,
                    expectedTurnId: wait!.checkpoint.turnId,
                    expectedGeneration: wait!.generation,
                  }),
                },
              ),
              { params: Promise.resolve({ id: f.session }) },
            );
          };
          const foreign = await createCompletedRunFixture(fixture.db);
          const refused = await submitAnswer(foreign.owner);
          const wrongCommands =
            await f.db`select id from allrice_conversation_commands where session_id=${f.session}`;
          const wrongMessages =
            await f.db`select id from allrice_messages where client_message_id=${inputId}`;
          const wrongRequests =
            await f.db`select user_message_id from allrice_chat_input_requests where client_message_id=${inputId}`;
          const pendingWaits =
            await f.db`select checkpoint,generation from allrice_native_question_waits where run_id=${f.rootRunId} and state='parked'`;
          const observations = {
            crossPrincipalMisbindings: {
              checked: 1,
              count: Number(
                ![403, 404].includes(refused.status) ||
                  wrongCommands.length !== 0 ||
                  wrongMessages.length !== 0 ||
                  wrongRequests.length !== 0 ||
                  pendingWaits.length !== 1 ||
                  model.requests.length !== 1,
              ),
            },
          };
          Object.assign(task.meta, { dshGoldenReplay: observations });
          expect([403, 404]).toContain(refused.status);
          expect(wrongCommands).toEqual([]);
          expect(wrongMessages).toEqual([]);
          expect(wrongRequests).toEqual([]);
          expect(pendingWaits).toEqual(waits);
          expect(model.requests).toHaveLength(1);
          const accepted = await submitAnswer(f.requestContext);
          expect(accepted.status, await accepted.text()).toBe(202);
          await maintainQueue();
          await maintainQueue();
          const second = launch();
          await expect
            .poll(() => second.report() ?? { log: second.log() }, {
              timeout: 20000,
            })
            .toMatchObject({ finished: true });
          const [run] =
            await f.db`select state,result from allrice_runs where id=${f.rootRunId}`;
          const commands =
            await f.db`select state,native_proof from allrice_conversation_commands where session_id=${f.session}`;
          Object.assign(task.meta, {
            dshGoldenReplay: {
              ...observations,
              duplicateExecutionsOrCharges: {
                checked: 1,
                count:
                  Math.max(0, model.requests.length - 2) +
                  Math.max(0, commands.length - 1),
              },
              objectsWithUnknownMigrationStatus: {
                checked: 1,
                count: Number(run?.state !== 'succeeded'),
              },
            },
          });
          expect(run).toMatchObject({
            state: 'succeeded',
            result: { answer: 'Same Run recovered successfully.' },
          });
          const after = await f.db.begin((tx) =>
            readTaskClock(tx, f.rootRunId),
          );
          expect(after!.waitingMs).toBeGreaterThanOrEqual(2400000);
          expect(after!.activeMs).toBeGreaterThanOrEqual(before!.activeMs);
          expect(model.requests).toHaveLength(2);
          expect(commands).toMatchObject([
            {
              state: 'consumed',
              native_proof: {
                status: 'adopted',
                inputId,
                messageId: wait!.checkpoint.questionId,
                turnId: wait!.checkpoint.turnId,
              },
            },
          ]);
          expect(
            await f.db`select question_id from allrice_task_questions where run_id=${f.rootRunId} and pending`,
          ).toEqual([]);
          expect(
            await f.db`select question_id,state from allrice_native_question_waits where run_id=${f.rootRunId}`,
          ).toEqual([
            {
              question_id: wait!.checkpoint.questionId,
              state: 'continued',
            },
          ]);
        } else {
          await kill(first.child);
          pending.release();
          await f.db`update allrice_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=${f.worker.jobId}`;
          await maintainQueue();
          await maintainQueue();
          const second = launch();
          await expect
            .poll(() => second.report() ?? { log: second.log() }, {
              timeout: 20000,
            })
            .toMatchObject({ finished: true });
          const [run] =
            await f.db`select state,error_code from allrice_runs where id=${f.rootRunId}`;
          Object.assign(task.meta, {
            dshGoldenReplay: {
              objectsWithUnknownMigrationStatus: {
                checked: 1,
                count: Number(
                  run?.state !== 'failed' ||
                    run?.error_code !== 'DSH_EXECUTION_OUTCOME_UNKNOWN',
                ),
              },
              duplicateExecutionsOrCharges: {
                checked: 1,
                count: Math.max(0, model.requests.length - 1),
              },
            },
          });
          expect(run).toMatchObject({
            state: 'failed',
            error_code: 'DSH_EXECUTION_OUTCOME_UNKNOWN',
          });
          expect(model.requests).toHaveLength(1);
        }
      } finally {
        pending.release();
        await Promise.all(children.map(kill));
        await model.close();
      }
    },
  );
});
