import { URLSearchParams } from 'node:url';

// Discovery may open published history. Start a new native conversation explicitly.
const entry = '/';
export const smokeEditor = '[data-composer-input][contenteditable="true"]';
export const smokeAttachmentInput = 'input[type="file"]:not([disabled])';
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
  const conversation = page.locator(smokeConversation);
  const editor = conversation.locator(smokeEditor);
  const sidebar = page.locator('#chat-sidebar');
  await editor
    .or(sidebar)
    .first()
    .waitFor({ state: 'attached', timeout: 120_000 });
  const selected = smokeThread(page);
  if (selected) {
    const previous = await conversation.first().evaluate(
      (panel) => ({
        nativeId: panel.getAttribute('data-conversation-session'),
        phase: panel.getAttribute('data-content-phase'),
      }),
      undefined,
      { timeout: 120_000 },
    );
    const expand = page.getByRole('button', {
      name: '展开侧边栏',
      exact: true,
    });
    if (await expand.isVisible()) await expand.click();
    const row = page.locator(
      '[data-row-key=' +
        JSON.stringify('workspace:' + selected.employeeInstanceId) +
        ']',
    );
    const employee = sidebar.getByRole('region').filter({ has: row });
    const box = await row.boundingBox();
    await (box && box.width > 0 && box.height > 0 ? row : employee).hover();
    await employee.getByRole('button', { name: /^和 .+ 开新会话$/ }).click();
    await page.waitForFunction(
      ({ selected, selector, previous }) => {
        const params = new URL(globalThis.location.href).searchParams;
        if (
          params.get('employeeInstanceId') !== selected.employeeInstanceId ||
          params.get('workspaceId') !== selected.workspaceId
        )
          return false;
        const focused = globalThis.document.activeElement;
        if (!focused?.matches(selector)) return false;
        const panel = focused.closest('[data-conversation-content]');
        if (panel?.getAttribute('data-content-phase') !== 'hero') return false;
        if (params.get('mode') === 'draft')
          return (
            previous.phase === 'hero' ||
            panel.getAttribute('data-conversation-session') !==
              previous.nativeId
          );
        return params.get('threadId') === selected.threadId;
      },
      {
        selected,
        selector: `${smokeConversation} ${smokeEditor}`,
        previous,
      },
      { timeout: 120_000 },
    );
  }
  await editor.waitFor({ timeout: 120_000 });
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
    .locator(smokeEditor)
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
