import { randomUUID } from 'node:crypto';
import { AppearanceSchema, type Appearance } from '@allrice/contracts';
import { z } from 'zod';
import { accountWorkbenchAppearance } from '../theme/account-workbench-appearance';
import { accountEntryWaitingPalette } from './account-entry-waiting-style';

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
) {
  const choice = read(viewerId);
  if (!choice) return;
  const dark =
    choice === 'dark' ||
    (choice === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.dsThemeSource = choice;
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  document.body.toggleAttribute('data-ds-dark-theme', dark);
}

export function accountWorkbenchAppearanceMarkup(
  appearance: Appearance | undefined,
  viewerId: string,
) {
  const viewer = JSON.stringify(viewerId).replaceAll('<', '\\u003c');
  const remembered = accountWorkbenchAppearance.toString();
  const project = appearance
    ? `(${remembered})(${viewer},${JSON.stringify(appearance)});`
    : `(${projectAccountAppearance.toString()})(${viewer},${remembered});`;
  const system =
    appearance === 'system'
      ? `document.body.toggleAttribute('data-ds-dark-theme', matchMedia('(prefers-color-scheme: dark)').matches);`
      : '';
  // Match rc.2's boot canvas until its original presenter installs tokens.
  const { light, dark } = accountEntryWaitingPalette;
  const canvas = `<style>:root{--ar-account-boot-bg:${light.background}}:root[data-ds-theme-source="dark"]{--ar-account-boot-bg:${dark.background}}@media(prefers-color-scheme:dark){:root[data-ds-theme-source="system"]{--ar-account-boot-bg:${dark.background}}}body{background-color:var(--dsw-alias-bg-base,var(--ar-account-boot-bg));--dsh-boot-bg:var(--ar-account-boot-bg)}</style>`;
  return {
    root: appearance ? ` data-ds-theme-source="${appearance}"` : '',
    head: appearance
      ? `<meta name="color-scheme" content="${appearance === 'system' ? 'light dark' : appearance}">`
      : '',
    body: appearance === 'dark' ? ' data-ds-dark-theme' : '',
    beforeApp: `<script>${system}${project}</script>`,
    canvas,
  };
}
