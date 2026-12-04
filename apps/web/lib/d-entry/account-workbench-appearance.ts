import { randomUUID } from 'node:crypto';
import { AppearanceSchema, type Appearance } from '@allrice/contracts';
import { z } from 'zod';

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

export function accountWorkbenchAppearanceMarkup(appearance?: Appearance) {
  return {
    root: appearance ? ` data-ds-theme-source="${appearance}"` : '',
    head: `<meta name="color-scheme" content="${appearance === 'system' ? 'light dark' : (appearance ?? 'light')}">`,
    body: appearance === 'dark' ? ' data-ds-dark-theme' : '',
    beforeApp:
      appearance === 'system'
        ? `<script>document.body.toggleAttribute('data-ds-dark-theme', matchMedia('(prefers-color-scheme: dark)').matches)</script>`
        : '',
  };
}
