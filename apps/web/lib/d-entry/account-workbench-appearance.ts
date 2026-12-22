import { randomUUID } from 'node:crypto';
import { AppearanceSchema, type Appearance } from '@allrice/contracts';
import { z } from 'zod';
import { accountWorkbenchAppearance } from '../theme/account-workbench-appearance';

const settingsReply = z.object({
  type: z.literal('server-response'),
  rpcId: z.string(),
  result: z.object({
    ok: z.literal(true),
    value: z.object({
      namespaces: z.array(z.object({ ns: z.string(), value: z.unknown() })),
    }),
  }),
});

export async function readAccountWorkbenchAppearance(
  accountId: string,
  invoke: (request: {
    accountId: string;
    endpoint: 'settings/describe';
    envelope: string;
  }) => Promise<unknown>,
): Promise<Appearance | undefined> {
  const endpoint = 'settings/describe';
  const rpcId = randomUUID();
  const reply = settingsReply.safeParse(
    await invoke({
      accountId,
      endpoint,
      envelope: JSON.stringify({
        type: 'client-request',
        method: endpoint,
        rpcId,
        payload: { args: {} },
      }),
    }),
  );
  if (!reply.success || reply.data.rpcId !== rpcId) return;
  const matches = reply.data.result.value.namespaces.filter(
    ({ ns }) => ns === 'ui-theme',
  );
  if (matches.length !== 1) return;
  return z.object({ preference: AppearanceSchema }).safeParse(matches[0]?.value)
    .data?.preference;
}

function projectAccountAppearance(
  viewerId: string,
  read: typeof accountWorkbenchAppearance,
  appearance?: Appearance,
) {
  const choice = appearance ?? read(viewerId) ?? 'system';
  const dark =
    choice === 'dark' ||
    (choice === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.dsThemeSource = choice;
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  document.body.toggleAttribute('data-ds-dark-theme', dark);
  if (appearance) read(viewerId, appearance);
}

export function accountWorkbenchAppearanceMarkup(
  appearance: Appearance | undefined,
  viewerId: string,
) {
  const viewer = JSON.stringify(viewerId).replaceAll('<', '\\u003c');
  const remembered = accountWorkbenchAppearance.toString();
  const project = `(${projectAccountAppearance.toString()})(${viewer},${remembered},${JSON.stringify(appearance)});`;
  const source = appearance ?? 'system';
  // Match the native RC.4 palette before the presenter installs its tokens.
  const canvas = `<style>:root{--ar-account-boot-bg:#fff;color-scheme:light}:root[data-ds-theme-source="dark"]{--ar-account-boot-bg:#141414;color-scheme:dark}@media(prefers-color-scheme:dark){:root[data-ds-theme-source="system"]{--ar-account-boot-bg:#141414;color-scheme:dark}}body{background-color:var(--dsw-alias-bg-base,var(--ar-account-boot-bg));--dsh-boot-bg:var(--ar-account-boot-bg)}</style>`;
  return {
    root: ` data-ds-theme-source="${source}"`,
    head: `<meta name="color-scheme" content="${source === 'system' ? 'light dark' : source}">`,
    body: appearance === 'dark' ? ' data-ds-dark-theme' : '',
    beforeApp: `<script>${project}</script>`,
    canvas,
  };
}
