import crypto from 'node:crypto';
import {
  openWorkbench,
  resolvePrimaryEmployeeInstance,
  sendComposerMessage,
} from '../../../core/workbench-helpers.mjs';

export async function run(ctx) {
  await ctx.case('memory-v2-crud-and-promote', async (t) => {
    const workspaceId = ctx.sandbox.state.workspaceId;
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    // PersonalMemorySummarySchema caps summary at 40 Unicode code points.
    const marker = Date.now().toString(36).slice(-6);

    // 1. Create V2 personal employee memory using strict CreatePersonalEmployeeMemoryInputSchema.
    const createRes = await ctx.sandbox.apiFetch('/api/v1/memories', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId,
        instanceId,
        idempotencyKey: crypto.randomUUID(),
        summary: `回归记忆 ${marker}`,
        details: null,
      }),
    });
    ctx.assert.ok(
      createRes.status === 201 || createRes.status === 200,
      `POST /api/v1/memories expected 201, got ${createRes.status}`,
      'HTTP 201',
      `HTTP ${createRes.status}`,
    );
    ctx.assert.equal(
      createRes.json?.schemaVersion,
      2,
      'Employee memory write response must carry schemaVersion === 2',
    );
    const createdMem = createRes.json?.memory;
    const memoryId = createdMem?.id;
    ctx.assert.ok(
      Boolean(memoryId),
      'Created memory must return an id',
      'UUID',
      String(memoryId),
    );
    let currentRevision = Number(createdMem?.revision ?? 1);
    let currentPairDigest = createdMem?.pairDigest ?? null;
    const trackedMemory = {
      id: memoryId,
      instanceId,
      expectedRevision: currentRevision,
      pairDigest: currentPairDigest,
    };
    ctx.sandbox.trackResource('memory', trackedMemory);

    // 2. Read back persisted memory.
    const listRes = await ctx.sandbox.apiFetch(
      `/api/v1/memories?workspaceId=${encodeURIComponent(workspaceId)}&personal=1&instanceId=${encodeURIComponent(instanceId)}`,
    );
    ctx.assert.ok(
      listRes.ok,
      `GET /api/v1/memories failed: HTTP ${listRes.status}`,
    );
    const found = (listRes.json?.memories ?? []).some((m) => m.id === memoryId);
    ctx.assert.equal(
      found,
      true,
      'Created V2 memory must persist across subsequent GET /api/v1/memories',
    );

    // 3. Correct/update memory using strict CorrectPersonalEmployeeMemoryInputSchema + ?workspaceId.
    const patchRes = await ctx.sandbox.apiFetch(
      `/api/v1/memories/${encodeURIComponent(memoryId)}?workspaceId=${encodeURIComponent(workspaceId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          instanceId,
          expectedRevision: currentRevision,
          pairDigest: currentPairDigest,
          idempotencyKey: crypto.randomUUID(),
          summary: `回归记忆已更新 ${marker}`,
          details: null,
          reason: 'dev-regression V2 memory correction check',
        }),
      },
    );
    ctx.assert.ok(
      patchRes.ok,
      `PATCH /api/v1/memories/${memoryId} expected 200, got ${patchRes.status}`,
      'HTTP 200',
      `HTTP ${patchRes.status}`,
    );
    currentRevision = Number(
      patchRes.json?.memory?.revision ?? currentRevision + 1,
    );
    currentPairDigest = patchRes.json?.memory?.pairDigest ?? currentPairDigest;
    trackedMemory.expectedRevision = currentRevision;
    trackedMemory.pairDigest = currentPairDigest;

    // 4. Delete via strict EmployeeMemoryMutationInputSchema + ?workspaceId.
    const delRes = await ctx.sandbox.apiFetch(
      `/api/v1/memories/${encodeURIComponent(memoryId)}?workspaceId=${encodeURIComponent(workspaceId)}`,
      {
        method: 'DELETE',
        body: JSON.stringify({
          instanceId,
          expectedRevision: currentRevision,
          pairDigest: currentPairDigest,
          idempotencyKey: crypto.randomUUID(),
        }),
      },
    );
    ctx.assert.ok(
      delRes.status === 204 || delRes.status === 200,
      `DELETE /api/v1/memories/${memoryId} expected 204/200, got ${delRes.status}`,
      'HTTP 204 or 200',
      `HTTP ${delRes.status}`,
    );
    t.note('V2 memory create/read/patch/delete CAS lifecycle passed');
  });

  await ctx.case('memory-forged-source-and-cross-user-isolation', async (t) => {
    const workspaceId = ctx.sandbox.state.workspaceId;
    const instanceId = await resolvePrimaryEmployeeInstance(ctx);
    const secretMarker = `priv-${Date.now().toString(36).slice(-6)}`;

    // 1. Security negative: forged browser sourceType='message' must be rejected with 400.
    const forgedRes = await ctx.sandbox.apiFetch('/api/v1/memories', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId,
        instanceId,
        idempotencyKey: crypto.randomUUID(),
        summary: '伪造消息来源记忆',
        sourceType: 'message',
      }),
    });
    ctx.assert.equal(
      forgedRes.status,
      400,
      'Browser-forged sourceType="message" must be rejected with HTTP 400 VALIDATION_FAILED',
    );

    // 2. Cross-user isolation: User A creates private memory; User B gets 0 matches & 403/404 on detail.
    const createA = await ctx.sandbox.apiFetch('/api/v1/memories', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId,
        instanceId,
        idempotencyKey: crypto.randomUUID(),
        summary: `用户A私有记忆 ${secretMarker}`,
        details: null,
      }),
    });
    ctx.assert.ok(createA.ok, 'User A personal memory creation must succeed');
    const memA = createA.json?.memory;
    if (memA?.id) {
      ctx.sandbox.trackResource('memory', {
        id: memA.id,
        instanceId,
        expectedRevision: memA.revision ?? 1,
        pairDigest: memA.pairDigest ?? null,
      });
    }

    const readB = await ctx.sandbox.userBFetch(
      `/api/v1/memories?workspaceId=${encodeURIComponent(workspaceId)}&personal=1`,
    );
    const leaked =
      readB.ok &&
      (readB.json?.memories ?? []).some((m) =>
        String(m.summary ?? m.content ?? '').includes(secretMarker),
      );
    ctx.assert.equal(
      leaked,
      false,
      'User B must never see User A personal memories (cross-user isolation)',
    );
    if (memA?.id) {
      const directB = await ctx.sandbox.userBFetch(
        `/api/v1/memories/${encodeURIComponent(memA.id)}?workspaceId=${encodeURIComponent(workspaceId)}&instanceId=${encodeURIComponent(instanceId)}`,
      );
      ctx.assert.ok(
        directB.status === 403 || directB.status === 404,
        'User B direct GET on User A memory must return 403 or 404',
        'HTTP 403 or 404',
        `HTTP ${directB.status}`,
      );
    }
    t.note('forged sourceType 400 and User A/B isolation verified');
  });

  await ctx.case('memory-conversation-recall', async (t) => {
    const { page } = await t.newPage({ width: 1440, height: 900 }, 'light');
    await openWorkbench(page, ctx.env.webUrl);
    const code = `MEM-CODE-${Date.now().toString(36)}`;
    const turn = await sendComposerMessage(
      page,
      `请记住我的回归输出代号是 ${code}，并简短确认。`,
      {
        waitForRunning: true,
        waitForCompletion: true,
        completionTimeoutMs: 120_000,
      },
    );
    ctx.assert.equal(turn.finished, true, 'Memory capture turn must complete');
    t.note(`memory conversation turn completed (${code})`);
  });
}
