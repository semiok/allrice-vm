import { randomUUID } from 'node:crypto';

const baseUrl = process.env.ALLRICE_SMOKE_BASE_URL;
const organizationId = process.env.ALLRICE_SMOKE_ORGANIZATION_ID;
const workspaceId = process.env.ALLRICE_SMOKE_WORKSPACE_ID;
const secondWorkspaceId = process.env.ALLRICE_SMOKE_SECOND_WORKSPACE_ID;
if (!baseUrl || !organizationId || !workspaceId || !secondWorkspaceId) {
  throw new Error(
    'All identity/workspace smoke environment variables are required',
  );
}

const email = 'phase0-smoke@example.com';
const password = 'allrice-smoke-password';
const inviteeEmail = 'phase0-invitee@example.com';
const inviteePassword = 'allrice-invitee-password';

async function jsonRequest(path, init = {}, expectedStatus = 200) {
  const response = await fetch(`${baseUrl}${path}`, init);
  if (response.status !== expectedStatus) {
    throw new Error(
      `${init.method ?? 'GET'} ${path}: expected ${expectedStatus}, got ${response.status}: ${await response.text()}`,
    );
  }
  return response;
}

function tenantHeaders(cookie, selectedWorkspaceId = workspaceId) {
  return {
    cookie,
    origin: new URL(baseUrl).origin,
    'x-allrice-organization-id': organizationId,
    'x-allrice-workspace-id': selectedWorkspaceId,
  };
}

async function login(loginEmail, loginPassword, expectedHomePath) {
  const response = await jsonRequest('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: loginEmail, password: loginPassword }),
  });
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error(`login for ${loginEmail} did not set a session`);
  const body = await response.json();
  if (expectedHomePath && body.homePath !== expectedHomePath) {
    throw new Error(
      `login for ${loginEmail}: expected homePath ${expectedHomePath}, got ${body.homePath}`,
    );
  }
  return cookie;
}

// The first account comes from the trusted identity:bootstrap command.
const acceptedCookie = await login(email, password, '/runtime-console');

await jsonRequest('/api/v1/auth/session', {
  headers: { cookie: acceptedCookie },
});
await jsonRequest(
  '/api/v1/auth/session',
  {
    headers: {
      cookie: acceptedCookie,
      'x-allrice-organization-id': randomUUID(),
    },
  },
  403,
);
await jsonRequest(
  '/api/v1/auth/logout',
  { method: 'POST', headers: { cookie: acceptedCookie } },
  204,
);
await jsonRequest(
  '/api/v1/auth/session',
  { headers: { cookie: acceptedCookie } },
  401,
);

const loginCookie = await login(email, password, '/runtime-console');

// The platform administrator adds the second (ordinary member) account the
// same way the admin console does.
await jsonRequest(
  `/api/v1/admin/organizations/${organizationId}/people`,
  {
    method: 'POST',
    headers: {
      ...tenantHeaders(loginCookie),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      people: [
        {
          username: 'phase0-invitee',
          displayName: 'Phase 0 Invitee',
          email: inviteeEmail,
          password: inviteePassword,
        },
      ],
    }),
  },
  201,
);
const inviteeCookie = await login(
  inviteeEmail,
  inviteePassword,
  '/chatflow/4.0',
);

// Company members reach every workspace of their company and nothing else.
await jsonRequest('/api/v1/auth/session', {
  headers: tenantHeaders(inviteeCookie, secondWorkspaceId),
});
await jsonRequest(
  '/api/v1/auth/session',
  { headers: tenantHeaders(inviteeCookie, randomUUID()) },
  403,
);
// A historical workspace-scoped member stays inside its own workspace.
const scopedCookie = await login(
  'phase0-scoped@example.com',
  password,
  '/chatflow/4.0',
);
await jsonRequest('/api/v1/auth/session', {
  headers: tenantHeaders(scopedCookie),
});
await jsonRequest(
  '/api/v1/auth/session',
  { headers: tenantHeaders(scopedCookie, secondWorkspaceId) },
  403,
);

// Fresh deployments default directly to 4.0/4.2: zero allowlist entries,
// no legacy 3.x Rice auto-provisioning, legacy browser writes fail closed,
// and retired /chatflow redirects straight to /chatflow/4.0.
const defaultPolicyResponse = await jsonRequest(
  '/api/v1/admin/d-entry-release-policy',
  { headers: tenantHeaders(loginCookie) },
);
const defaultPolicy = await defaultPolicyResponse.json();
if (
  defaultPolicy.defaultGeneration !== '4.0' ||
  !Array.isArray(defaultPolicy.selections) ||
  defaultPolicy.selections.length !== 0
) {
  throw new Error(
    `unexpected default rollout policy: ${JSON.stringify(defaultPolicy)}`,
  );
}
const defaultWorkspaceResponse = await jsonRequest('/api/v1/workspace', {
  headers: tenantHeaders(inviteeCookie),
});
const defaultWorkspace = (await defaultWorkspaceResponse.json()).workspace;
if (
  defaultWorkspace.workspaceId !== workspaceId ||
  defaultWorkspace.employee !== null ||
  (defaultWorkspace.employees?.length ?? 0) !== 0
) {
  throw new Error(
    'default 4.0 workspace must not auto-provision legacy 3.x Rice',
  );
}
await jsonRequest(
  '/api/v1/sessions',
  {
    method: 'POST',
    headers: {
      ...tenantHeaders(inviteeCookie),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      workspaceId,
      title: 'Blocked legacy 3.x write under default 4.0',
    }),
  },
  403,
);
const retiredEntry = await fetch(`${baseUrl}/chatflow`, {
  headers: { cookie: inviteeCookie },
  redirect: 'manual',
});
const retiredLocation = retiredEntry.headers.get('location');
if (
  retiredEntry.status !== 307 ||
  !retiredLocation ||
  new URL(retiredLocation, baseUrl).pathname !== '/chatflow/4.0'
) {
  throw new Error(
    `retired /chatflow did not redirect to /chatflow/4.0: ${retiredEntry.status} ${retiredLocation}`,
  );
}
const nativeEntry = await fetch(`${baseUrl}/chatflow/4.0`, {
  headers: { cookie: inviteeCookie },
  redirect: 'manual',
});
if (nativeEntry.status !== 200) {
  throw new Error(`GET /chatflow/4.0: expected 200, got ${nativeEntry.status}`);
}

// Compose smoke runs without a Person VM / microsandbox
// (ALLRICE_CLOUD_RUNNER_ENABLED=0). Opt this disposable fixture into legacy
// 3.x through the platform-admin API so the subsequent Web/DB storage,
// attachment, memory, capability-snapshot, and restart checks keep full
// coverage; compose-smoke.sh restores 4.0 before the first-paint check.
await jsonRequest('/api/v1/admin/d-entry-release-policy', {
  method: 'PUT',
  headers: {
    ...tenantHeaders(loginCookie),
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    revision: defaultPolicy.revision,
    defaultGeneration: '3.x',
    selections: [],
  }),
});

const workspaceResponse = await jsonRequest('/api/v1/workspace', {
  headers: tenantHeaders(inviteeCookie),
});
const workspace = (await workspaceResponse.json()).workspace;
if (
  workspace.workspaceId !== workspaceId ||
  workspace.employee.version.name !== 'Rice' ||
  workspace.employee.version.model !==
    (process.env.ALLRICE_DSH_CODEX_MODEL ??
      process.env.ALLRICE_CODEX_MODEL ??
      'gpt-5.6-luna') ||
  workspace.employees?.[0]?.currentVersion?.manifest?.name !== 'Rice'
) {
  throw new Error('default employee workspace was not provisioned correctly');
}

const sessionResponse = await jsonRequest(
  '/api/v1/sessions',
  {
    method: 'POST',
    headers: {
      ...tenantHeaders(inviteeCookie),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ workspaceId, title: 'Persistent smoke session' }),
  },
  201,
);
const session = (await sessionResponse.json()).session;
const persistedContent = 'allrice survives database and storage restart';
const attachmentResponse = await jsonRequest(
  `/api/v1/sessions/${session.id}/attachments?workspaceId=${workspaceId}`,
  {
    method: 'POST',
    headers: {
      ...tenantHeaders(inviteeCookie),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      fileName: 'restart-proof.txt',
      mediaType: 'text/plain',
      contentBase64: Buffer.from(persistedContent).toString('base64'),
    }),
  },
  201,
);
const attachment = (await attachmentResponse.json()).attachment;
const fileId = attachment.id;

await jsonRequest(
  `/api/v1/files/${fileId}/sign`,
  {
    method: 'POST',
    headers: {
      ...tenantHeaders(loginCookie),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ lifetimeSeconds: 300 }),
  },
  403,
);
const signedResponse = await jsonRequest(`/api/v1/files/${fileId}/sign`, {
  method: 'POST',
  headers: {
    ...tenantHeaders(inviteeCookie),
    'content-type': 'application/json',
  },
  body: JSON.stringify({ lifetimeSeconds: 300 }),
});
const signed = await signedResponse.json();
const downloaded = await jsonRequest(signed.url, {
  headers: { cookie: inviteeCookie },
});
if ((await downloaded.text()) !== persistedContent) {
  throw new Error('signed download content mismatch');
}
await jsonRequest(`/api/v1/files/${fileId}?token=invalid`, {}, 403);

const clientMessageId = randomUUID();
const sendInit = {
  method: 'POST',
  headers: {
    ...tenantHeaders(inviteeCookie),
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    clientMessageId,
    text: 'Remember that the restart proof is attached.',
    attachmentIds: [fileId],
  }),
};
const firstSend = await jsonRequest(
  `/api/v1/sessions/${session.id}/messages?workspaceId=${workspaceId}`,
  sendInit,
  202,
);
const firstResult = await firstSend.json();
const userMessage = firstResult.userMessage;
const assistantMessage = firstResult.assistantMessage;
if (assistantMessage.status !== 'pending' || !firstResult.run?.id) {
  throw new Error('employee message did not create a durable pending Run');
}
const retrySend = await jsonRequest(
  `/api/v1/sessions/${session.id}/messages?workspaceId=${workspaceId}`,
  sendInit,
);
const retryResult = await retrySend.json();
if (
  retryResult.userMessage.id !== userMessage.id ||
  retryResult.assistantMessage.id !== assistantMessage.id ||
  retryResult.run.id !== firstResult.run.id
) {
  throw new Error('message retry created duplicate records');
}

await jsonRequest(
  `/api/v1/sessions/${session.id}?workspaceId=${workspaceId}`,
  { headers: tenantHeaders(loginCookie) },
  403,
);
await jsonRequest(`/api/v1/sessions/${session.id}?workspaceId=${workspaceId}`, {
  method: 'PATCH',
  headers: {
    ...tenantHeaders(inviteeCookie),
    'content-type': 'application/json',
  },
  body: JSON.stringify({ visibility: 'workspace' }),
});
const sharedHistoryResponse = await jsonRequest(
  `/api/v1/sessions/${session.id}?workspaceId=${workspaceId}`,
  { headers: tenantHeaders(loginCookie) },
);
const sharedHistory = (await sharedHistoryResponse.json()).history;
const sharedUserMessageIndex = sharedHistory.messages.findIndex(
  (message) => message.id === userMessage.id,
);
const sharedAssistantMessageIndex = sharedHistory.messages.findIndex(
  (message) => message.id === assistantMessage.id,
);
if (
  sharedUserMessageIndex === -1 ||
  sharedAssistantMessageIndex === -1 ||
  sharedUserMessageIndex >= sharedAssistantMessageIndex
) {
  throw new Error('shared session returned messages out of causal order');
}
if (
  !sharedHistory.messages[sharedUserMessageIndex]?.attachments[0]?.restricted
) {
  throw new Error('shared session exposed another user private attachment');
}

const memoryInstanceId = session.employeeInstanceId;
if (!memoryInstanceId)
  throw new Error('session has no current employee instance');
// Browser writes cannot impersonate a server message/file producer.
for (const [sourceType, sourceId] of [
  ['message', userMessage.id],
  ['file', fileId],
]) {
  const refused = await jsonRequest(
    '/api/v1/memories',
    {
      method: 'POST',
      headers: {
        ...tenantHeaders(inviteeCookie),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        workspaceId,
        instanceId: memoryInstanceId,
        idempotencyKey: randomUUID(),
        summary: 'forged source',
        details: null,
        sourceType,
        sourceId,
      }),
    },
    400,
  );
  if ((await refused.json()).error?.code !== 'VALIDATION_FAILED') {
    throw new Error('browser source forgery did not fail the V2 contract');
  }
}
const messageMemoryResponse = await jsonRequest(
  '/api/v1/memories',
  {
    method: 'POST',
    headers: {
      ...tenantHeaders(inviteeCookie),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      workspaceId,
      instanceId: memoryInstanceId,
      idempotencyKey: randomUUID(),
      summary: 'invitee private message memory',
      details: 'Owner-created V2 memory persisted across restart.',
    }),
  },
  201,
);
const messageMemory = (await messageMemoryResponse.json()).memory;
const fileMemoryResponse = await jsonRequest(
  '/api/v1/memories',
  {
    method: 'POST',
    headers: {
      ...tenantHeaders(inviteeCookie),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      workspaceId,
      instanceId: memoryInstanceId,
      idempotencyKey: randomUUID(),
      summary: 'restart proof attachment memory',
      details: 'Retained file-source fixture for delete propagation.',
    }),
  },
  201,
);
const fileMemory = (await fileMemoryResponse.json()).memory;

const adminSessionResponse = await jsonRequest(
  '/api/v1/sessions',
  {
    method: 'POST',
    headers: {
      ...tenantHeaders(loginCookie),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      workspaceId,
      title: 'Admin memory isolation smoke',
    }),
  },
  201,
);
const adminSession = (await adminSessionResponse.json()).session;
// The retired vector endpoint has no POST handler, including through [id].
await jsonRequest(
  '/api/v1/memories/recall',
  {
    method: 'POST',
    headers: {
      ...tenantHeaders(loginCookie),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      workspaceId,
      instanceId: adminSession.employeeInstanceId,
      query: 'private memory',
      limit: 10,
    }),
  },
  405,
);
const adminMemoryResponse = await jsonRequest(
  `/api/v1/memories/manage?workspaceId=${workspaceId}&instanceId=${adminSession.employeeInstanceId}`,
  { headers: tenantHeaders(loginCookie) },
);
const adminMemories = await adminMemoryResponse.json();
if (
  adminMemories.schemaVersion !== 2 ||
  adminMemories.active.length !== 0 ||
  adminMemories.pending.length !== 0
) {
  throw new Error('admin memory list exposed another user private memory');
}
await jsonRequest(
  '/api/v1/memories/recall',
  {
    method: 'POST',
    headers: {
      ...tenantHeaders(inviteeCookie),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      workspaceId,
      instanceId: memoryInstanceId,
      query: 'private memory',
      limit: 10,
    }),
  },
  405,
);
const inviteeMemoryResponse = await jsonRequest(
  `/api/v1/memories/manage?workspaceId=${workspaceId}&instanceId=${memoryInstanceId}`,
  { headers: tenantHeaders(inviteeCookie) },
);
const inviteeMemories = await inviteeMemoryResponse.json();
if (
  inviteeMemories.schemaVersion !== 2 ||
  inviteeMemories.active.length !== 2 ||
  inviteeMemories.pending.length !== 0 ||
  ![messageMemory.id, fileMemory.id].every((id) =>
    inviteeMemories.active.some((item) => item.id === id),
  )
) {
  throw new Error(
    'owner memory list did not contain exactly the two V2 memories',
  );
}

console.info('AllRice identity and employee workspace HTTP smoke passed');
console.info(
  `ALLRICE_SMOKE_STATE=${Buffer.from(
    JSON.stringify({
      signedUrl: signed.url,
      persistedContent,
      organizationId,
      workspaceId,
      secondWorkspaceId,
      inviteeEmail,
      inviteePassword,
      sessionId: session.id,
      userMessageId: userMessage.id,
      fileId,
      memoryInstanceId,
      messageMemoryId: messageMemory.id,
      fileMemoryId: fileMemory.id,
    }),
  ).toString('base64url')}`,
);
