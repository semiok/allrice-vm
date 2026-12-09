import { randomUUID } from 'node:crypto';
import { BrandMediaAiToolOutputSchema } from '@allrice/contracts';
import { expect, it } from 'vitest';
import {
  createRuntimeFixtureDatabase,
  runtimeTaskFixture,
} from '../runtime.fixture.ts';
import {
  brandMediaAiScope,
  readBrandMediaAiReceipt,
  settleBrandMediaAi,
} from './account-ai.ts';

it.runIf(process.env.ALLRICE_RUN_DB_INTEGRATION === '1')(
  'settles strict BrandMedia candidates with the same SQL count for one and eight',
  async () => {
    const fixture = await createRuntimeFixtureDatabase();
    const { db } = fixture;
    try {
      const reads: number[] = [];
      for (const size of [1, 8]) {
        const { context, task } = await runtimeTaskFixture(db);
        const [employee] = await db<
          { id: string; creation_version_id: string }[]
        >`
          insert into allrice_employee_instances
          (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id)
          select id,organization_id,workspace_id,user_id,id,'general',employee_version_id
          from allrice_employee_assignments where user_id=${context.actor.id}
          returning id,creation_version_id`;
        if (!employee || !context.workspaceId)
          throw Error('Missing BrandMedia employee fixture');
        const ticket = {
          identity: {
            organizationId: context.organizationId,
            workspaceId: context.workspaceId,
            personId: context.actor.id,
            employeeInstanceId: employee.id,
            employeeRevision: 1,
            employeeVersionId: employee.creation_version_id,
            threadId: randomUUID(),
          },
          bindingRevision: 1,
          input: {
            operation: 'topics' as const,
            direction: '敦煌当代美术馆的品牌选题',
            requestId: randomUUID(),
          },
        };
        const candidates = Array.from({ length: size }, (_, i) => ({
          title: `展览选题 ${i + 1}`,
          summary: '从馆藏和参观体验切入。',
        }));
        const output = BrandMediaAiToolOutputSchema.parse({
          candidates,
          draft: null,
          image: null,
        });
        const statements = await db.begin(async (tx) => {
          let count = 0;
          const sql = new Proxy(tx, {
            apply(target, receiver, args) {
              if (args[0]?.raw) count++;
              return Reflect.apply(target, receiver, args);
            },
          });
          expect(
            await settleBrandMediaAi(sql, ticket, task.runId, output),
          ).toEqual({
            state: 'succeeded',
          });
          return count;
        });
        reads.push(statements);
        await expect(
          db.begin((tx) => settleBrandMediaAi(tx, ticket, task.runId, output)),
        ).resolves.toEqual({ state: 'succeeded' });
        await expect(
          db.begin((tx) =>
            readBrandMediaAiReceipt(tx, brandMediaAiScope(ticket), task.runId),
          ),
        ).resolves.toEqual({ state: 'succeeded' });
        const rows = await db<{ candidate: unknown }[]>`
          select candidate from allrice_brand_media_topics where
          organization_id=${context.organizationId} and workspace_id=${context.workspaceId}
          and owner_id=${context.actor.id} and instance_id=${employee.id} and source_run_id=${task.runId}
          order by candidate->>'title'`;
        expect(rows.map(({ candidate }) => candidate)).toEqual(candidates);
      }
      expect(reads).toEqual([4, 4]);
    } finally {
      await fixture.close();
    }
  },
  120_000,
);
