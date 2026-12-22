import { URLSearchParams } from 'node:url';

// The 4.x entry resolves the smoke account's employee and opens a local draft.
const entry = '/';
export const smokeDraftLabel = '写下第一条消息';
export const smokeSendLabel = '发送消息';
export const smokeConversation =
  '[data-conversation-content][data-conversation-variant="main"][data-conversation-session]';

export const smokeNativeConversation = (sessionId) =>
  smokeConversation +
  '[data-conversation-session=' +
  JSON.stringify(sessionId) +
  ']';

export async function startSmokeWork(page, base) {
  await page.goto(base + entry, { waitUntil: 'domcontentloaded' });
  await page
    .getByRole('textbox', { name: smokeDraftLabel, exact: true })
    .waitFor({
      timeout: 120_000,
    });
}

export async function openSmokeThread(
  page,
  base,
  selection,
  expectedNativeSessionId,
) {
  if (!expectedNativeSessionId) throw Error('continue_native_session_missing');
  const query = new URLSearchParams(selection);
  await page.goto(base + entry + '?' + query, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForURL(
    (url) =>
      url.pathname === entry &&
      url.searchParams.size === query.size &&
      [...query].every(([key, value]) => url.searchParams.get(key) === value),
    { timeout: 120_000 },
  );
  await page
    .locator(smokeNativeConversation(expectedNativeSessionId))
    .locator('[data-composer-input][contenteditable="true"]')
    .waitFor({
      timeout: 120_000,
    });
}

export function smokeThread(page) {
  const { pathname, searchParams } = new URL(page.url());
  if (
    pathname !== entry ||
    searchParams.has('prepare') ||
    searchParams.has('openError')
  )
    return null;
  const threadId = searchParams.get('threadId');
  const workspaceId = searchParams.get('workspaceId');
  const employeeInstanceId = searchParams.get('employeeInstanceId');
  return threadId && workspaceId && employeeInstanceId
    ? { threadId, workspaceId, employeeInstanceId }
    : null;
}
