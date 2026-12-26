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
const zoomScale = z.number().min(0.75).max(1.5);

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
    scale: zoomScale,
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

const frameRevision = z.int().positive().max(0xffffffff);
const viewportRequestSize = z.strictObject({
  width: z.int().positive().max(8192),
  height: z.int().positive().max(8192),
});

export const sidebarBrowserViewport = z
  .strictObject({
    width: z.int().positive().max(1280),
    height: z.int().positive().max(1280),
    viewportRevision: frameRevision,
    zoom: zoomScale.default(1),
  })
  .refine(({ width, height }) => width * height <= 1280 * 720);

export type SidebarBrowserViewport = z.infer<typeof sidebarBrowserViewport>;
export type SidebarBrowserViewportSize = Pick<
  SidebarBrowserViewport,
  'width' | 'height'
>;

function fitViewport(
  { width, height }: SidebarBrowserViewportSize,
  longestEdge: number,
  pixels: number,
): SidebarBrowserViewportSize {
  const scale = Math.min(
    1,
    longestEdge / Math.max(width, height),
    Math.sqrt(pixels / (width * height)),
  );
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

export const fitSidebarBrowserViewport = (size: SidebarBrowserViewportSize) =>
  fitViewport(size, 1280, 1280 * 720);

export const fitSidebarBrowserScreencast = (size: SidebarBrowserViewportSize) =>
  fitViewport(size, 960, 960 * 540);

export function sidebarBrowserScreencastMatches(
  image: SidebarBrowserViewportSize,
  viewport: SidebarBrowserViewportSize,
) {
  return (
    image.width > 0 &&
    image.height > 0 &&
    image.width <= 960 &&
    image.height <= 960 &&
    image.width * image.height <= 960 * 540 &&
    Math.abs(image.width * viewport.height - image.height * viewport.width) <=
      2 * Math.max(viewport.width, viewport.height)
  );
}

export const sidebarBrowserMessage = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ready') }),
  z.strictObject({
    kind: z.literal('control'),
    control: sidebarBrowserControl,
  }),
  z.strictObject({
    kind: z.literal('input'),
    seq: frameRevision,
    viewportRevision: frameRevision,
    input: sidebarBrowserInput,
  }),
  z.strictObject({
    kind: z.literal('viewport'),
    seq: frameRevision,
    size: viewportRequestSize,
  }),
]);

export const sidebarBrowserViewerReplaced = 4409;
export const sidebarBrowserHeartbeatMs = 15_000;
export const sidebarBrowserPayloadBytes = 4096;
export const sidebarBrowserFrameBytes = 192 * 1024;
/** UInt32BE control fence, UInt32BE viewport revision, then JPEG bytes. */
export const sidebarBrowserFrameHeaderBytes = 8;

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
