import { z } from 'zod';
import { UuidSchema } from './common.ts';
import { installationAllows } from './deployment.ts';
import { DEntrySelectionInputSchema } from './d-entry.ts';

export const sidebarBrowserSocketPath = '/api/v1/d-entry/sidebar-browser';
export const sidebarBrowserWorkerPath = '/internal/d-entry/sidebar-browser';

export function sidebarBrowserEnabled() {
  return (
    process.env.ALLRICE_SIDEBAR_BROWSER_ENABLED === '1' &&
    installationAllows('sidebarBrowser')
  );
}

export const sidebarBrowserSelection = DEntrySelectionInputSchema.extend({
  threadId: UuidSchema,
});

export const sidebarBrowserBinding = sidebarBrowserSelection.extend({
  organizationId: UuidSchema,
  id: UuidSchema,
  fence: z.int().positive().max(0xffffffff),
});

export const sidebarBrowserView = z.strictObject({
  id: UuidSchema,
  fence: sidebarBrowserBinding.shape.fence,
  mode: z.enum([
    'queued',
    'starting',
    'agent',
    'login',
    'taking_over',
    'human',
    'resuming',
    'closing',
    'unconfirmed',
    'closed',
  ]),
  address: z.string().max(2048).nullable(),
  occupyingEmployee: z.string().max(200).nullable(),
});

const position = { x: z.number().min(0).max(1), y: z.number().min(0).max(1) };
const key = z.enum([
  'Tab',
  'Shift+Tab',
  'Enter',
  'Backspace',
  'Delete',
  'Escape',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'ControlOrMeta+a',
]);
const text = z
  .string()
  .max(512)
  .refine((value) => !value.includes('\0'));
export const sidebarBrowserInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('click'), ...position }),
  z.strictObject({ type: z.literal('move'), ...position }),
  z.strictObject({
    type: z.literal('wheel'),
    ...position,
    dx: z.number().min(-2000).max(2000),
    dy: z.number().min(-2000).max(2000),
  }),
  z.strictObject({ type: z.literal('key'), key }),
  z.strictObject({ type: z.literal('text'), text: text.min(1) }),
  z.strictObject({ type: z.literal('composition'), text }),
  z.strictObject({ type: z.literal('commit'), text }),
  z.strictObject({
    type: z.literal('zoom'),
    scale: z.number().min(0.75).max(1.5),
  }),
  z.strictObject({ type: z.literal('refresh') }),
  z.strictObject({ type: z.literal('blur') }),
]);

export const sidebarBrowserControl = z.strictObject({
  action: z.enum(['takeover', 'return', 'close']),
  fence: sidebarBrowserBinding.shape.fence,
  requestId: UuidSchema,
  saveLoginOrigin: z.string().max(512).url().nullable().default(null),
});

export const sidebarBrowserMessage = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ready') }),
  z.strictObject({
    kind: z.literal('control'),
    control: sidebarBrowserControl,
  }),
  z.strictObject({
    kind: z.literal('input'),
    seq: z.int().min(1).max(0xffffffff),
    input: sidebarBrowserInput,
  }),
]);

export const sidebarBrowserViewerReplaced = 4409;
export const sidebarBrowserHeartbeatMs = 15_000;
export const sidebarBrowserPayloadBytes = 4096;
export const sidebarBrowserFrameBytes = 192 * 1024;

export function parseSidebarBrowserTarget(search: URLSearchParams) {
  const seen = new Set<string>();
  for (const key of search.keys()) {
    if (seen.has(key)) throw Error('BROWSER_TARGET_INVALID');
    seen.add(key);
  }
  return sidebarBrowserBinding.parse({
    ...Object.fromEntries(search),
    fence: Number(search.get('fence')),
  });
}

export type SidebarBrowserView = z.infer<typeof sidebarBrowserView>;
export type SidebarBrowserBinding = z.infer<typeof sidebarBrowserBinding>;
export type SidebarBrowserInput = z.infer<typeof sidebarBrowserInput>;
export type SidebarBrowserControl = z.infer<typeof sidebarBrowserControl>;
