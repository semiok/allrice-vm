import { createSseFrameConsumer } from '../../app/chatflow/sse-data-consumer';
import {
  NativeRunDiagnosticsSchema,
  NativeSubagentSummarySchema,
  type RequestContext,
} from '@allrice/contracts';

export class NativeDiagnosticsUnavailable extends Error {
  constructor(
    readonly status = 503,
    readonly code?: 'NATIVE_QUERY_BINDING_UNAVAILABLE',
  ) {
    super('Native diagnostics unavailable');
  }
}

type NativeReadInput = {
  token: string;
  context: RequestContext;
  workspaceId: string;
  signal: AbortSignal;
};

async function requestNativeRead<T>(
  input: NativeReadInput,
  address:
    | { runId: string }
    | {
        sessionId: string;
        liveOnly?: boolean;
        follow?: true;
        childId?: string;
        controlRequestId?: string;
      },
  read: (response: Response) => Promise<T>,
) {
  let response: Response | undefined;
  try {
    // Fixed deployment address, never a request URL. Redirects must not carry
    // an authenticated user's session token to another destination.
    const base = new URL(
      process.env.ALLRICE_WORKER_INTERNAL_URL?.trim() ||
        `http://127.0.0.1:${process.env.ALLRICE_WORKER_PORT ?? '3101'}`,
    );
    if (
      !['http:', 'https:'].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    )
      throw new NativeDiagnosticsUnavailable();
    response = await fetch(
      new URL(
        'runId' in address
          ? '/internal/native-run-diagnostics'
          : '/internal/native-subagent-summary',
        base,
      ),
      {
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${input.token}`,
        },
        body: JSON.stringify({
          ...address,
          organizationId: input.context.organizationId,
          workspaceId: input.workspaceId,
        }),
        signal:
          'runId' in address
            ? AbortSignal.any([input.signal, AbortSignal.timeout(12_000)])
            : input.signal,
      },
    );
    if (!response.ok)
      throw new NativeDiagnosticsUnavailable(
        [401, 404].includes(response.status) ? response.status : 503,
        response.status === 503 &&
          'sessionId' in address &&
          !address.follow &&
          !address.controlRequestId &&
          response.headers.get('x-allrice-native-query-error') ===
            'NATIVE_QUERY_BINDING_UNAVAILABLE'
          ? 'NATIVE_QUERY_BINDING_UNAVAILABLE'
          : undefined,
      );
    return await read(response);
  } catch (error) {
    console.warn('Native diagnostics request failed', {
      at: new Date().toISOString(),
      targetId: 'sessionId' in address ? address.sessionId : address.runId,
      liveOnly: 'liveOnly' in address && !!address.liveOnly,
      follow: 'follow' in address && !!address.follow,
      phase: response
        ? response.ok
          ? 'decode'
          : 'worker_status'
        : 'transport',
      workerStatus: response?.status,
    });
    await response?.body?.cancel().catch(() => {});
    if (error instanceof NativeDiagnosticsUnavailable) throw error;
    throw new NativeDiagnosticsUnavailable();
  }
}

/** Ask the existing authenticated reader to recover only the stored receipt. */
export function recoverNativeSubagentControlReceipt(
  input: NativeReadInput & { sessionId: string; requestId: string },
) {
  return requestNativeRead(
    input,
    { sessionId: input.sessionId, controlRequestId: input.requestId },
    async (response) => {
      await response.json();
    },
  );
}

export function requestNativeRunDiagnostics(
  input: NativeReadInput & { runId: string },
) {
  return requestNativeRead(input, { runId: input.runId }, async (response) => {
    const body = await response.json();
    const diagnostics = NativeRunDiagnosticsSchema.parse(body.diagnostics);
    if (diagnostics.runId !== input.runId)
      throw new NativeDiagnosticsUnavailable();
    return diagnostics;
  });
}

export function requestNativeSubagentSummary(
  input: NativeReadInput & { sessionId: string; liveOnly?: boolean },
) {
  return requestNativeRead(
    input,
    { sessionId: input.sessionId, liveOnly: input.liveOnly },
    async (response) => {
      const body = await response.json();
      if (body.sessionId !== input.sessionId)
        throw new NativeDiagnosticsUnavailable();
      if (input.liveOnly && body.summary === null) return null;
      return NativeSubagentSummarySchema.parse(body.summary);
    },
  );
}

export function requestNativeSubagentFollow(
  input: NativeReadInput & {
    sessionId: string;
    childId?: string;
    liveOnly?: boolean;
  },
) {
  return requestNativeRead(
    input,
    {
      sessionId: input.sessionId,
      childId: input.childId,
      liveOnly: input.liveOnly,
      follow: true,
    },
    async (response) => {
      if (
        !response.body ||
        !response.headers.get('content-type')?.startsWith('text/event-stream')
      )
        throw new NativeDiagnosticsUnavailable();
      const consume = createSseFrameConsumer();
      const encoder = new TextEncoder();
      const framed = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, output) {
            const frames = consume(chunk);
            if (frames.length)
              output.enqueue(encoder.encode(frames.join('\n\n') + '\n\n'));
          },
        }),
      );
      return new Response(framed, {
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'x-accel-buffering': 'no',
        },
      });
    },
  );
}
