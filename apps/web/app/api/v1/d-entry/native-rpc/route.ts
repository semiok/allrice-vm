import {
  DEntryNativeRpcRequestSchema,
  DEntryPageHistoryPublicationSchema,
  DEntryPageRpcRequestSchema,
  UuidSchema,
  decodeDEntryRegisteredThread,
  dEntryRegisteredThreadHeader,
} from '@allrice/contracts';
import {
  DataAccessError,
  activeAssignmentPredicate,
  bindDEntryAccountHttpPublication,
  getDatabase,
  hasDEntryAccountHttpPublication,
} from '@allrice/database';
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
  'schedule/edit',
]);
const historyReply = z.strictObject({
  publication: DEntryPageHistoryPublicationSchema,
  frame: z.strictObject({
    type: z.literal('server-response'),
    rpcId: z.string(),
    result: z.strictObject({ ok: z.literal(true), value: z.json() }),
  }),
});
const historyFailure = z.object({
  type: z.literal('server-response'),
  rpcId: z.string(),
  result: z.object({
    ok: z.literal(false),
    error: z.object({
      code: z.string(),
      message: z.literal('无法读取会话历史'),
      details: z.strictObject({}),
    }),
  }),
});
const historySession = z.object({ sessionId: z.string().min(1) });
const historyAddress = z.discriminatedUnion('kind', [
  historySession.extend({ kind: z.literal('session') }),
  z.object({
    kind: z.literal('subagent'),
    childSessionId: z.string().min(1),
    parentSessionId: z.string().min(1),
  }),
]);

async function claimHistoryPublication(
  response: Response,
  input: Awaited<ReturnType<typeof currentNativeRequest>>,
  fields: {
    endpoint: string;
    payload: unknown;
    rpcId?: string;
  },
) {
  const raw: unknown = await response.json();
  const result = historyReply.safeParse(raw);
  if (!result.success) {
    const failure = historyFailure.parse(raw);
    if (failure.rpcId !== fields.rpcId)
      throw new DataAccessError('authorization_denied');
    return JSON.stringify(failure);
  }
  const { publication, frame } = result.data;
  const { identity } = input;
  const { sessionId } = input.context;
  const { args } = DEntryPageRpcRequestSchema.shape.payload.parse(
    fields.payload,
  );
  const address =
    fields.endpoint === 'session/events'
      ? z.object({ address: historyAddress }).parse(args.request).address
      : {
          kind: 'session' as const,
          ...historySession.parse(args.request),
        };
  const target =
    address.kind === 'session' ? address.sessionId : address.childSessionId;
  if (
    !hasDEntryAccountHttpPublication() ||
    !sessionId ||
    frame.rpcId !== fields.rpcId ||
    publication.endpoint !== fields.endpoint ||
    publication.nativeSessionId !== target ||
    (fields.endpoint === 'session/events' &&
      publication.parentNativeSessionId !==
        (address.kind === 'subagent' ? address.parentSessionId : null)) ||
    publication.identity.organizationId !== identity.organizationId ||
    publication.identity.workspaceId !== identity.workspaceId ||
    publication.identity.personId !== identity.personId ||
    publication.identity.employeeInstanceId !== identity.employeeInstanceId ||
    publication.identity.employeeVersionId !== identity.employeeVersionId ||
    publication.identity.employeeRevision !== identity.employeeRevision
  )
    throw new DataAccessError('authorization_denied');
  input.signal.throwIfAborted();
  bindDEntryAccountHttpPublication({
    organizationId: identity.organizationId,
    personId: identity.personId,
    workspaceId: identity.workspaceId,
    loginSessionId: sessionId,
    sources: [
      {
        employeeInstanceId: identity.employeeInstanceId,
        employeeVersionId: identity.employeeVersionId,
        employeeRevision: identity.employeeRevision,
        threadId: publication.identity.threadId,
      },
    ],
    pageHistory: publication,
    modelDisclosure: publication.modelDisclosure,
  });
  return JSON.stringify(frame);
}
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
    request: z.object({ id: z.string().min(1) }),
  }),
});
const scheduleActionReply = z.object({
  type: z.literal('server-response'),
  rpcId: z.string(),
  result: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(false) }),
    z.object({ ok: z.literal(true), value: z.object({ id: z.string() }) }),
  ]),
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
    const reply = scheduleActionReply.safeParse(
      JSON.parse(new TextDecoder().decode(bytes)),
    );
    // V2 requests name the task alone. Worker proves its fixed Session before
    // dispatch. Bind the returned task to the request before checking its owner.
    if (
      !reply.success ||
      reply.data.rpcId !== fields.rpcId ||
      (reply.data.result.ok && reply.data.result.value.id !== request.id)
    )
      throw new DataAccessError('authorization_denied');
    const employee = scheduleEmployeeId(request.id, local);
    if (employee !== local) required.set(employee, undefined);
  }
  const { actor, organizationId, sessionId } = input.context;
  if (actor.type !== 'user' || !sessionId)
    throw new DataAccessError('authentication_required');
  input.signal.throwIfAborted();
  const sql = getDatabase();
  // One statement is the publication authority for these exact targets.
  // An earlier roster snapshot must not authorize this response.
  const [current] = await sql<{ authorized_targets: number }[]>`
    select count(*)::int as authorized_targets
    from unnest(${sql.array([...required.keys()])}::uuid[],
      ${sql.array([...required.values()].map((workspace) => workspace ?? null))}::uuid[])
      as target(instance_id, workspace_id)
    join allrice_employee_instances i on i.id=target.instance_id
      and (target.workspace_id is null or i.workspace_id=target.workspace_id)
    join allrice_employee_assignments a on a.id=i.assignment_id and a.user_id=i.owner_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
    join allrice_employees e on e.id=a.employee_id
      and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
    join allrice_workspaces w on w.id=i.workspace_id
      and w.organization_id=i.organization_id and w.archived_at is null
    join allrice_organizations o on o.id=i.organization_id and o.archived_at is null
    join allrice_users u on u.id=i.owner_id and u.status='active'
    join allrice_sessions s on s.id=${sessionId} and s.user_id=u.id
      and s.revoked_at is null and s.expires_at>clock_timestamp()
    where i.organization_id=${organizationId} and i.owner_id=${actor.id}
      and i.archived_at is null and ${activeAssignmentPredicate(sql)}
      and exists (select 1 from allrice_memberships m
        where m.organization_id=o.id and m.user_id=u.id and m.active
          and m.role in ('admin','member') and (m.workspace_id is null or m.workspace_id=w.id))`;
  if (current?.authorized_targets !== required.size)
    throw new DataAccessError('authorization_denied');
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
    const history =
      fields.endpoint === 'session/events' ||
      fields.endpoint === 'session/projections';
    const body =
      page && response.ok && history
        ? await claimHistoryPublication(response, input, fields)
        : page && response.ok && scheduleMethods.has(fields.endpoint)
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
