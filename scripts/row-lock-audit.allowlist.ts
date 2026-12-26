/**
 * Reviewed exceptions for `row-lock-audit.test.ts` (MET-210 #4). Every entry
 * needs a reason a reviewer can check; the test fails on stale entries.
 */

/** GET handlers that write by design; their locks protect those writes. */
export const writingGetRoutes: readonly { route: string; reason: string }[] = [
  {
    route: 'apps/web/app/api/v1/connections/callback/route.ts',
    reason:
      'OAuth redirect callback: completeOAuthCallback stores the connector authorization (oauth_envelope/oauth_stage) and an audit row in the same transaction.',
  },
];

const MCP_DIRECTORY = 'apps/web/app/api/v1/me/mcp-services/route.ts';
const MCP_EMPLOYEES =
  'apps/web/app/api/v1/me/mcp-services/[app]/employees/route.ts';
const MCP_OAUTH_CALLBACK =
  'apps/web/app/api/v1/mcp/oauth/[provider]/callback/route.ts';
const BRIDGE_FILE_TRANSFERS =
  'apps/web/app/api/v1/bridge/device/file-transfers/[kind]/[id]/route.ts';
const LEASE_RENEWAL =
  'Rice Bridge device protocol: authorizing or downloading an operation transfer renews the operation lease in its own transaction (ledger heartbeat UPDATE); its locks keep a revoked operation from being renewed. Everything else this GET reads is still audited.';

/**
 * Functions a GET route calls that run a writing transaction or an explicitly
 * approved short final authorization transaction. The audit skips only this call.
 */
export const writingGetCalls: readonly {
  route: string;
  file: string;
  owner: string;
  reason: string;
}[] = [
  {
    route: 'apps/web/app/api/v1/runs/[id]/events/route.ts',
    file: 'packages/database/src/d-entry-authority.ts',
    owner: 'publishCurrentDEntryLogins',
    reason:
      'Ops-PR2 orders the final in-memory SSE enqueue against account freeze. No upstream read or transport wait is held in this transaction.',
  },
  {
    route:
      'apps/web/app/api/v1/admin/organizations/[organizationId]/feishu-app/route.ts',
    file: 'packages/database/src/mcp-services/organization-app-administration.ts',
    owner: 'publishOrganizationFeishuApp',
    reason:
      'Ops-PR2 final Feishu response publication holds company, administrator and current login in that order through the synchronous response write. Preflight and provider verification use unlocked reads.',
  },
  ...[MCP_DIRECTORY, MCP_EMPLOYEES, MCP_OAUTH_CALLBACK].map((route) => ({
    route,
    file: 'packages/database/src/mcp-services/http-publication.ts',
    owner: 'publishMcpServicesReply',
    reason:
      'MCP-PR1 S1 final response publication holds the native login, scope and membership locks through the synchronous response write. Reads and provider calls before this transaction stay audited.',
  })),
  ...[
    'apps/web/app/api/v1/me/mcp-services/[app]/receipts/route.ts',
    'apps/web/app/api/v1/me/mcp-services/[app]/receipts/[receiptId]/route.ts',
  ].map((route) => ({
    route,
    file: 'packages/database/src/mcp-services/http-publication.ts',
    owner: 'publishMcpServicesReply',
    reason:
      'MCP-PR2 S1 final receipt publication uses the existing login and membership locks through the synchronous response write. The receipt query remains audited.',
  })),
  ...[MCP_DIRECTORY, MCP_EMPLOYEES].map((route) => ({
    route,
    file: 'packages/database/src/mcp-services/connections.ts',
    owner: 'lockMcpServiceReadRows',
    reason:
      'The MCP directory and employee matrix hold the company configuration and the scoped connection stable for their final response only. The preliminary directory query and the response SQL stay audited.',
  })),
  {
    route: MCP_EMPLOYEES,
    file: 'packages/database/src/mcp-services/employee-exclusions.ts',
    owner: 'lockEligibleEmployees',
    reason:
      'The final MCP employee matrix holds sorted assignments and instances stable before locking the company configuration and the scoped connection.',
  },
  {
    route: 'apps/web/app/api/v1/references/publications/route.ts',
    file: 'packages/database/src/reference-search.ts',
    owner: 'assertPreparedReferencesReadable',
    reason:
      'MET-247 approved final current-principal/publication/exact-pin gate (2026-11-14 P1). Only this short authorization transaction holds SHARE locks; full text scan and decoding stay outside and remain audited.',
  },
  {
    route: 'apps/web/app/api/v1/references/revisions/[id]/selection/route.ts',
    file: 'packages/database/src/reference-runtime.ts',
    owner: 'readReferenceInputSelection',
    reason:
      'MET-247 v1.7 approved reference-time permission check: short principal/publication/exact-pin transaction before returning a chip; no text extraction, Run, receipt or remote work.',
  },
  {
    route:
      'apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/materials/route.ts',
    file: 'packages/database/src/reference-search.ts',
    owner: 'assertPreparedReferencesReadable',
    reason:
      'The D panel calls the same MET-247 publication search owner and final principal/publication/exact-pin SHARE transaction, after the unlocked text scan. BFF checks and the remainder of the route stay audited.',
  },
  {
    route:
      'apps/web/app/api/v1/d-entry/panels/[panelEmployeeInstanceId]/materials/revisions/[revisionId]/selection/route.ts',
    file: 'packages/database/src/reference-runtime.ts',
    owner: 'readReferenceInputSelection',
    reason:
      'The D panel calls the same MET-247 v1.7 exact revision-to-chip owner with its original short principal/publication/pin check. This does not exempt any other materials or receipt method.',
  },
  {
    route: BRIDGE_FILE_TRANSFERS,
    file: 'packages/database/src/runtime-ledger/ledger.ts',
    owner: 'heartbeat',
    reason: LEASE_RENEWAL,
  },
  {
    route: BRIDGE_FILE_TRANSFERS,
    file: 'packages/database/src/runtime-governed-bridge.ts',
    owner: 'createGovernedBridgeOperationLedger',
    reason: `${LEASE_RENEWAL} The factory only assembles the policy admission and ledger closures the heartbeat transaction runs.`,
  },
  ...[
    'apps/web/app/api/v1/employee-instances/route.ts',
    'apps/web/app/api/v1/employees/route.ts',
    'apps/web/app/api/v1/workspace/route.ts',
  ].map((route) => ({
    route,
    file: 'packages/database/src/workspace/service.ts',
    owner: 'ensureDefaultEmployee',
    reason:
      'Provisions the default employee on first read in its own short transaction (employee-deployments advisory mutex, then insert). Only employee deployment administration shares that key; Worker admission does not.',
  })),
];

/** Lock clauses reviewed on a GET path (file, owner function, clause). */
export const reviewedGetLocks: readonly {
  file: string;
  owner: string;
  clause: string;
  reason: string;
}[] = [];

const EMPLOYEE_MEMORY_SOURCE_GET_REVIEW =
  'The personal source GET uses a read-only repeatable-read snapshot. ' +
  'Administrator source skips personal qualification. readAdmin uses plain SELECTs and the existing append-only audit INSERT in a repeatable-read transaction without explicit row or advisory lock clauses. ' +
  'Foreign-key checks on the audit INSERT can take implicit KEY SHARE locks. ' +
  'Existing GET session authentication updates last_seen_at before the business call, outside this explicit-clause gate. ' +
  'Re-review changes to either GET assembly or implementation.';

/** Interface-typed calls on GET paths the audit cannot follow. */
export const reviewedUnresolvedCalls: readonly {
  target: string;
  reason: string;
}[] = [
  {
    target: 'apps/web/lib/d-entry/employee-panels-context.ts authorize',
    reason:
      'The registered production BFF dependency is requireEmployeePanelsAccess. On GET current and currentModule pass only context and selection, using the unlocked instance/thread and rollout read. The transactional branch is called only from the deliverable upload owner, and this entry does not stop traversal of the implementation.',
  },
  {
    target: 'apps/web/lib/d-entry/employee-panels-context.ts context',
    reason:
      'Both production uses call getRequestContext on the original request. It resolves the Cookie session and current tenant with the existing lock-free identity reads.',
  },
  {
    target: 'apps/web/lib/d-entry/employee-panels-context.ts storage',
    reason:
      'The production dependency is getStorageAdapter, which initializes the configured LocalStorageAdapter and returns the same object storage port. No SQL runs here.',
  },
  {
    target: 'apps/web/lib/d-entry/employee-panels-download.ts open',
    reason:
      'The only production PanelResource values passed to preview bytes and spool are the exact materials or deliverable owner resources selected in employee-panels-http. Both open the verified byte stream after lock-free current resource reads, with SQL callbacks still audited.',
  },
  {
    target: 'apps/web/lib/runtime/static-artifact-preview.ts bytes',
    reason:
      'The D panel installs a bounded readPanelResourceBytes callback for its pinned object. It drains the same authorized byte stream and never completes a reservation or writes.',
  },
  {
    target: 'packages/database/src/authorized-file-resource.ts openSource',
    reason:
      'For GET panel reads the two production closures open storage.get on the exact owner-checked object supplied by recheck. This callback itself has no SQL.',
  },
  {
    target: 'packages/database/src/authorized-file-resource.ts recheck',
    reason:
      'The D GET closures are the current deliverable ownedFile and materials authorized revision reads. They verify the fixed resource and requalify the Cookie without a transaction. Their actual SQL call sites, including any future locking changes, stay audited.',
  },
  {
    target: 'apps/web/server/preview-diagnostics.d.mts emit',
    reason:
      'preview-diagnostics.mjs emit hashes the reference id and logs fixed diagnostic fields and bounded error causes; its current implementation runs no SQL.',
  },
  {
    target: 'apps/web/server/preview-diagnostics.d.mts object',
    reason:
      'preview-diagnostics.mjs object only hashes the object id into the diagnostic closure; its current implementation runs no SQL.',
  },
  {
    target: 'apps/web/server/preview-diagnostics.d.mts phase',
    reason:
      'preview-diagnostics.mjs phase records timing and outcome around await body(); the body may run SQL and is not exempt. Current inline callbacks remain traversed in the caller AST; implementation or callback-shape changes require review.',
  },
  {
    target: 'packages/database/src/d-entry-authority.ts changed',
    reason:
      'MET-260 11528559 exact review: module-private Subscription has one current production registration in watchDEntryAuthority. changed applies in-memory affects then enqueue -> recheck; current authority snapshot checks have no row-lock clauses and watch setup also calls enqueue directly. Implementations remain traversed and lock clauses remain audited; callback/producer changes require review and the existing stale-entry check still applies.',
  },
  {
    target: 'packages/database/src/d-entry-authority.ts sessionTitleChanged',
    reason:
      'The module-private title notification has one production receiver in subscribeDEntryEmployeeArchive. It filters by organization and person, then the account mux checks current authority and publishes a directory snapshot through its unlocked read. The handler never performs the title write. SQL on this path remains audited.',
  },
  {
    target: 'packages/database/src/d-entry-authority.ts lost',
    reason:
      'MET-260 11528559 exact review: module-private Subscription has one current production registration in watchDEntryAuthority; lost is invalidate -> abort.abort(error), with no SQL. This unresolved-target review does not stop implementation traversal; callback/producer changes require review and the existing stale-entry check still applies.',
  },
  {
    target: 'packages/database/src/d-entry-authority.ts fail',
    reason:
      'The private commit fence failure callback removes its local queue entry, cancels its timer and rejects its promises. The callback issues no SQL.',
  },
  {
    target: 'packages/database/src/d-entry-authority.ts observed',
    reason:
      'The private commit witness resolves the promise for its matching notification. Manual review of the four driver LISTEN statements and SELECT pg_notify found zero explicit row locks. Review changes to the callback or these driver statements.',
  },
  {
    target: 'packages/database/src/d-entry-authority.ts close',
    reason:
      'The only production history subscription comes from watchDEntryHistoryAuthority. Its close fences abort, detaches and unregisters the exact listener and joins the existing current-read queue. Neither teardown nor those reads hold row locks.',
  },
  {
    target: 'packages/database/src/d-entry-authority.ts verifyBinding',
    reason:
      'The Web history and download GET handlers use watchDEntryHistoryAuthority without NativeRosterChecks, so VM notifications return before invoking verifyBinding. Only the Worker prompt owner supplies this callback through watchDEntryNativeRosterAuthority. Re-review if a GET caller supplies these checks.',
  },
  {
    target: 'packages/database/src/d-entry-authority.ts verifyRoster',
    reason:
      'The Web history and download GET handlers use watchDEntryHistoryAuthority without NativeRosterChecks, so the optional verifyRoster call does not run. The Worker prompt owner supplies the only production implementation. Its roster FOR SHARE is outside this GET review. Re-review if a GET caller supplies these checks.',
  },
  {
    target: 'packages/contracts/src/storage.ts get',
    reason: 'Object storage adapters read blobs; they run no SQL.',
  },
  {
    target: 'packages/database/src/builtin-modules.ts require',
    reason: `The D panel module callback and personal Web memory-source GET both use createApplicationBuiltinModuleAuthority('web'). The require implementation reads the verified build identity from the filesystem or process cache and checks the frozen built-in policy without SQL. ${EMPLOYEE_MEMORY_SOURCE_GET_REVIEW}`,
  },
  {
    target:
      'packages/database/src/employee-memory-port.ts requireCurrentAccess',
    reason: `The personal Web callback resolves D-entry history with only the workspace and employee instance IDs. Current instance and assignment checks use plain SELECT with lock=false. The callback then checks the built-in module policy. ${EMPLOYEE_MEMORY_SOURCE_GET_REVIEW}`,
  },
  {
    target: 'packages/database/src/employee-memory-port.ts detail',
    reason:
      'The personal memory detail GET checks the current employee module before and after getPersonalEmployeeMemory. That owner read is repeatable read, read only, with employeeMemoryScope(write=false). The existing session last_seen_at update belongs to authentication. Review again if the bound callback or owner read changes.',
  },
  {
    target: 'packages/database/src/employee-memory-port.ts list',
    reason:
      'The personal memory management GET checks the current employee module before and after listPersonalEmployeeMemories. That owner read is repeatable read, read only, with employeeMemoryScope(write=false). The existing session last_seen_at update belongs to authentication. Review again if the bound callback or owner read changes.',
  },
  {
    target: 'packages/database/src/employee-memory-port.ts source',
    reason: `The port selects getPersonalEmployeeMemorySource or getAdminEmployeeMemorySource based on the parsed organizationId. The personal branch checks current access before and after the owner read, whose scope uses the default write=false. ${EMPLOYEE_MEMORY_SOURCE_GET_REVIEW}`,
  },
  {
    target: 'packages/person-vm/src/linked-abort-signal.ts dispose',
    reason:
      'createLinkedAbortSignal supplies either a no-op or a callback that clears its local timer and removes its Node abort listeners. Neither callback runs SQL. Re-review if the callbacks change.',
  },
  {
    target: 'packages/person-vm/src/postgres-short-read.ts preserve',
    reason:
      'Only named Worker pools supply this callback. The custody implementation persists an already authenticated backend identity with local file writes during close. Re-review changes to the producer or callback.',
  },
  {
    target: 'packages/person-vm/src/postgres-short-read.ts project',
    reason:
      'Manual review traced the current projection producers, PostgresPersonVmStore.read and createDEntryAccountHostStore.read, to plain SELECTs by person_id. Re-review changes to either producer. The audit still checks SQL it reaches.',
  },
  {
    target: 'packages/person-vm/src/postgres-short-read.ts read',
    reason:
      'The unresolved short-read transaction dispatch is used for GET snapshot reads. Reachable callbacks such as readPlatformSession still have their SQL audited. The VM and Host multi-endpoint fallbacks use the same manually reviewed SELECTs as project. Re-review changes to the callbacks or GET transaction options.',
  },
  {
    target: 'packages/person-vm/src/postgres-short-read.ts server',
    reason:
      'The ordinary pool and the legacy snapshot reader do not supply readerStartup. Only getDatabase named Worker pools pass createAccountPgReaderCustody as readerStartup. Its server callback selects the current PostgreSQL identity and application name, without a row lock. Re-review a change to either the producer or this callback.',
  },
];
