import {
  DEntryNativeRpcRequestSchema,
  DEntryPageRpcRequestSchema,
  UuidSchema,
  decodeDEntryRegisteredThread,
  dEntryRegisteredThreadHeader,
} from '@allrice/contracts';
import { DataAccessError, readPersonAutomationRoster } from '@allrice/database';
import { z } from 'zod';
import { apiProblem } from '../../../../../lib/api-error-response';
import {
  authenticateNativeRequest,
  currentNativeRequest,
} from '../../../../../lib/d-entry/native-request';
import { requestDEntryWorker } from '../../../../../lib/d-entry/native-worker';
import { dEntryErrorResponse } from '../../../../../lib/d-entry/responses';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const scheduleMethods = new Set([
  'schedule/catalog',
  'schedule/history',
  'schedule/update',
  'schedule/delete',
]);
const directoryEmployee = z.object({ id: UuidSchema, workspaceId: UuidSchema });
const catalogReply = z.object({
  type: z.literal('server-response'),
  rpcId: z.string(),
  result: z.object({ ok: z.boolean() }),
  scheduleDirectory: z
    .object({ employees: z.array(directoryEmployee) })
    .optional(),
});
const scheduleActionTarget = z.object({
  args: z.object({
    request: z.object({ id: z.string().min(1), sessionId: z.string().min(1) }),
  }),
});

function scheduleEmployeeId(id: string, local: string) {
  const prefix = 'allrice-schedule:';
  if (!id.startsWith(prefix)) return local;
  const separator = id.indexOf(':', prefix.length);
  if (separator < 0 || separator === id.length - 1)
    throw new DataAccessError('authorization_denied');
  return UuidSchema.parse(id.slice(prefix.length, separator));
}

async function authorizeSchedulePublication(
  response: Response,
  input: Awaited<ReturnType<typeof currentNativeRequest>>,
  fields: { endpoint: string; payload: unknown; rpcId?: string },
) {
  // Gate the complete Worker response before handing any of its bytes to Next.
  const bytes = await response.arrayBuffer();
  const source = input.identity;
  const local = source.employeeInstanceId;
  const required = new Map<string, string | undefined>([
    [local, source.workspaceId],
  ]);
  if (fields.endpoint === 'schedule/catalog') {
    const catalog = catalogReply.parse(
      JSON.parse(new TextDecoder().decode(bytes)),
    );
    if (
      catalog.rpcId !== fields.rpcId ||
      (catalog.result.ok && source.threadId && !catalog.scheduleDirectory)
    )
      throw new DataAccessError('authorization_denied');
    // Use the roster carried by this response, including unavailable entries
    // whose directory metadata is also scoped to their workspace.
    for (const employee of catalog.scheduleDirectory?.employees ?? []) {
      if (
        required.has(employee.id) &&
        required.get(employee.id) !== employee.workspaceId
      )
        throw new DataAccessError('authorization_denied');
      required.set(employee.id, employee.workspaceId);
    }
  } else {
    const { request } = scheduleActionTarget.parse(fields.payload).args;
    const employee = scheduleEmployeeId(request.id, local);
    if (employee !== scheduleEmployeeId(request.sessionId, local))
      throw new DataAccessError('authorization_denied');
    if (employee !== local) required.set(employee, undefined);
  }
  const current = new Map(
    (await readPersonAutomationRoster(input.context, input.signal)).map(
      (employee) => [employee.id, employee.workspaceId],
    ),
  );
  for (const [employee, workspace] of required) {
    if (
      !current.has(employee) ||
      (workspace && current.get(employee) !== workspace)
    )
      throw new DataAccessError('authorization_denied');
  }
  input.signal.throwIfAborted();
  return bytes;
}

export async function POST(request: Request) {
  try {
    const context = await authenticateNativeRequest(request);
    const { searchParams } = new URL(request.url);
    const page = searchParams.has('carrier');
    if (
      page &&
      (searchParams.size !== 1 || searchParams.get('carrier') !== 'page')
    )
      return apiProblem({
        status: 400,
        code: 'VALIDATION_FAILED',
        message: 'Invalid page carrier',
      });
    const { selection, ...fields } = (
      page ? DEntryPageRpcRequestSchema : DEntryNativeRpcRequestSchema
    ).parse(await request.json());
    const input = await currentNativeRequest(
      request,
      selection,
      context,
      page ? 'history' : 'execute',
    );
    const response = await requestDEntryWorker(
      input,
      page ? 'native-rpc?carrier=page' : 'native-rpc',
      fields,
    );
    const registeredThread = response.headers.get(dEntryRegisteredThreadHeader);
    const registered =
      page &&
      response.ok &&
      ['session/create', 'session/fork'].includes(fields.endpoint) &&
      registeredThread &&
      decodeDEntryRegisteredThread(registeredThread);
    const body =
      page && response.ok && scheduleMethods.has(fields.endpoint)
        ? await authorizeSchedulePublication(response, input, fields)
        : response.body;
    return new Response(body, {
      status: response.status,
      headers: {
        'content-type':
          response.headers.get('content-type') ?? 'application/json',
        'cache-control': 'private, no-store',
        ...(registered && {
          [dEntryRegisteredThreadHeader]: registeredThread,
        }),
      },
    });
  } catch (error) {
    const problem = dEntryErrorResponse(error);
    problem.headers.set('cache-control', 'private, no-store');
    return problem;
  }
}
