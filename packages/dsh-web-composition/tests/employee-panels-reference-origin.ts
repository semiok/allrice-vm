import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import type { Locator, Page } from 'playwright-core';
import type { PanelsCausalSnapshot } from './employee-panels-causal-dom';
import { approvedMemoryToolbarLayout } from './employee-panels-reference-style';
import { screenshotPixels } from './sidebar-pixels';

const referenceMemoryAvatarSelector = 'header > span[aria-hidden="true"]';

// The synthetic Rice employee's approved accent and foreground, independent of
// the current product capture and its computed styles.
export const referenceMemoryAvatarPalette = {
  background: 'rgb(59, 130, 246)',
  foreground: 'rgb(255, 255, 255)',
};
export const referenceMemoryAvatarPaint = `section[aria-label="Rice · 记忆"] > ${referenceMemoryAvatarSelector} {
  background-color: ${referenceMemoryAvatarPalette.background} !important;
  color: ${referenceMemoryAvatarPalette.foreground} !important;
}`;

// The origin diagnostics compare against the unmodified light rev2 picture.
// Require the exact approved paint delta and keep measuring all other fields.
const rev2LightAvatarBackground = 'rgb(229, 240, 255)';
const rev2LightAvatarForeground = 'rgb(30, 64, 175)';
const backgroundDefaults =
  ' none repeat scroll 0% 0% / auto padding-box border-box';
export const rev2LightMemoryAvatarDifferences = [
  [
    'styles.color',
    referenceMemoryAvatarPalette.foreground,
    rev2LightAvatarForeground,
  ],
  [
    'styles.background',
    referenceMemoryAvatarPalette.background + backgroundDefaults,
    rev2LightAvatarBackground + backgroundDefaults,
  ],
  [
    'styles.background-color',
    referenceMemoryAvatarPalette.background,
    rev2LightAvatarBackground,
  ],
  ...[
    'styles.border-color',
    'before.color',
    'before.border-color',
    'after.color',
    'after.border-color',
  ].map((field) => [
    field,
    referenceMemoryAvatarPalette.foreground,
    rev2LightAvatarForeground,
  ]),
].map(([field, native, reference]) => ({ node: 2, field, native, reference }));

export type CapturedPanelPngs = {
  frame: Buffer;
  window: Buffer;
  element: Buffer;
};

export async function readMemoryAvatarReferenceRegion(pane: Locator) {
  const [avatar, panel] = await Promise.all([
    pane.locator(`:scope > ${referenceMemoryAvatarSelector}`).boundingBox(),
    pane.boundingBox(),
  ]);
  if (!avatar || !panel || avatar.width !== 28 || avatar.height !== 28)
    throw Error(
      'Revision 2 memory avatar must occupy a 28×28 reference region',
    );
  // A 28px avatar can start between pixels, for example at y=21.5 in
  // the desktop panel. Include the full painted region in the PNG grid.
  const x = Math.floor(avatar.x),
    y = Math.floor(avatar.y);
  const frame = {
    x,
    y,
    width: Math.ceil(avatar.x + avatar.width) - x,
    height: Math.ceil(avatar.y + avatar.height) - y,
  };
  return {
    frame,
    element: {
      ...frame,
      x: x - Math.floor(panel.x),
      y: y - Math.floor(panel.y),
    },
  };
}

/** Produce an independent paint control while preserving the archived frames. */
async function captureMemoryAvatarReference(
  page: Page,
  pane: Locator,
  root: PanelsCausalSnapshot['root'],
  original: Pick<CapturedPanelPngs, 'frame' | 'element'>,
  artifactPrefix: string,
): Promise<CapturedPanelPngs> {
  const regions = await readMemoryAvatarReferenceRegion(pane);
  const frame = projectPanelReferenceRegion(
    original.frame,
    await page.screenshot({
      fullPage: true,
      style: referenceMemoryAvatarPaint,
    }),
    regions.frame,
  );
  const window = cropPanelsOriginFrame(frame, root);
  const element = projectPanelReferenceRegion(
    original.element,
    await pane.screenshot({
      animations: 'disabled',
      style: referenceMemoryAvatarPaint,
    }),
    regions.element,
  );
  await mkdir(dirname(artifactPrefix), { recursive: true });
  await Promise.all([
    writeFile(artifactPrefix + '-frame.png', frame),
    writeFile(artifactPrefix + '-panel-window.png', window),
    writeFile(artifactPrefix + '-element.png', element),
  ]);
  return { frame, window, element };
}

export async function captureApprovedMemoryToolbarReference(
  page: Page,
  pane: Locator,
  read: (page: Page) => Promise<PanelsCausalSnapshot>,
  artifactPrefix: string,
) {
  const layout = await page.addStyleTag({
    content: approvedMemoryToolbarLayout,
  });
  try {
    const value = await read(page);
    const frame = await page.screenshot({ fullPage: true });
    const element = await pane.screenshot({ animations: 'disabled' });
    const pngs = await captureMemoryAvatarReference(
      page,
      pane,
      value.root,
      { frame, element },
      artifactPrefix,
    );
    return { value, pngs };
  } finally {
    await layout.evaluate((style) => style.remove());
  }
}

type OriginCapture = 'formalElement' | 'fullFramePanelWindow';
type OriginPixels = Record<OriginCapture, { changedPixels: number | null }>;

/** Causality needs this run's observable zero → aligned → returned contrast.
 * Return reproduction uses captured reference PNG byte equality, not counts alone. */
export function classifyPanelsOriginEffect(
  valid: boolean,
  comparisons: {
    atZero: OriginPixels | null;
    aligned: OriginPixels | null;
    returned: OriginPixels | null;
  },
  returnedMatchesZero: Record<OriginCapture, boolean>,
) {
  const capture = (kind: OriginCapture) => {
    const atZero = comparisons.atZero?.[kind].changedPixels ?? null,
      aligned = comparisons.aligned?.[kind].changedPixels ?? null,
      returned = comparisons.returned?.[kind].changedPixels ?? null;
    const reproduced = returnedMatchesZero[kind] && returned === atZero;
    const status =
      !valid || atZero === null || aligned === null || returned === null
        ? 'invalid-experiment'
        : atZero === 0 && aligned === 0 && returned === 0 && reproduced
          ? 'no-observable-effect'
          : atZero > 0 && aligned === 0 && reproduced
            ? 'supported'
            : 'not-supported';
    return {
      status,
      atZero,
      aligned,
      returned,
      returnedMatchesZero: returnedMatchesZero[kind],
    };
  };
  const captures = {
    formalElement: capture('formalElement'),
    fullFramePanelWindow: capture('fullFramePanelWindow'),
  };
  const values = Object.values(captures);
  const status = values.some((value) => value.status === 'invalid-experiment')
    ? 'invalid-experiment'
    : values.every((value) => value.status === 'supported')
      ? 'supported'
      : values.every((value) => value.status === 'no-observable-effect')
        ? 'no-observable-effect'
        : 'not-supported';
  return { status, captures, supportsReferenceOrigin: status === 'supported' };
}

/** A lossless derived view of saved full-frame pixels, not a second capture. */
export function cropPanelsOriginFrame(
  png: Buffer,
  rect: PanelsCausalSnapshot['root'],
) {
  const image = screenshotPixels(png);
  if (
    !Object.values(rect).every(Number.isInteger) ||
    rect.x < 0 ||
    rect.y < 0 ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    rect.x + rect.width > image.width ||
    rect.y + rect.height > image.height
  )
    throw Error(
      'Panel window must be an exact integer rectangle inside the saved frame',
    );
  const raw = Buffer.alloc((rect.width * 4 + 1) * rect.height);
  for (let y = 0; y < rect.height; y++) {
    const start = ((rect.y + y) * image.width + rect.x) * 4;
    image.rgba.copy(
      raw,
      y * (rect.width * 4 + 1) + 1,
      start,
      start + rect.width * 4,
    );
  }
  return encodeRgbaPng(rect.width, rect.height, raw);
}

/** Replace a changed region with its independently rendered reference.
 * Every other pixel stays from the original reference capture. */
export function projectPanelReferenceRegion(
  originalPng: Buffer,
  updatedPng: Buffer,
  region: PanelsCausalSnapshot['root'],
) {
  const original = screenshotPixels(originalPng);
  const updated = screenshotPixels(updatedPng);
  const { x, y, width, height } = region;
  if (
    original.width !== updated.width ||
    original.height !== updated.height ||
    ![x, y, width, height].every(Number.isInteger) ||
    x < 0 ||
    y < 0 ||
    width <= 0 ||
    height <= 0 ||
    x + width > original.width ||
    y + height > original.height
  )
    throw Error('Reference region must fit both equal-sized panel captures');
  const stride = original.width * 4;
  const raw = Buffer.alloc((stride + 1) * original.height);
  for (let row = 0; row < original.height; row++) {
    const source = row * stride;
    const target = row * (stride + 1) + 1;
    original.rgba.copy(raw, target, source, source + stride);
    if (row >= y && row < y + height) {
      const start = source + x * 4;
      updated.rgba.copy(raw, target + x * 4, start, start + width * 4);
    }
  }
  return encodeRgbaPng(original.width, original.height, raw);
}

function encodeRgbaPng(width: number, height: number, raw: Buffer) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4),
      checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Preserve every measured cross-side difference, including the known raw token.
 * Identities/classes belong to distinct mounts; no paint property is normalized. */
export function comparePanelsOriginContent(
  native: PanelsCausalSnapshot,
  reference: PanelsCausalSnapshot,
) {
  const differences: {
    node: number;
    field: string;
    native: unknown;
    reference: unknown;
  }[] = [];
  const compare = (node: number, field: string, a: unknown, b: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
      differences.push({ node, field, native: a, reference: b });
  };
  compare(-1, 'node-count', native.nodes.length, reference.nodes.length);
  for (
    let i = 0;
    i < Math.min(native.nodes.length, reference.nodes.length);
    i++
  ) {
    const a = native.nodes[i]!,
      b = reference.nodes[i]!;
    for (const key of [
      'tag',
      'text',
      'focused',
      'hovered',
      'bbox',
      'animations',
    ] as const)
      compare(i, key, a[key], b[key]);
    compare(
      i,
      'local-rect',
      { ...a.rect, x: a.rect.x - native.root.x, y: a.rect.y - native.root.y },
      {
        ...b.rect,
        x: b.rect.x - reference.root.x,
        y: b.rect.y - reference.root.y,
      },
    );
    for (const part of ['styles', 'before', 'after'] as const)
      for (const key of new Set([
        ...Object.keys(a[part]),
        ...Object.keys(b[part]),
      ]))
        compare(i, part + '.' + key, a[part][key], b[part][key]);
    compare(
      i,
      'local-svg-matrix',
      a.matrix && {
        ...a.matrix,
        e: a.matrix.e - native.root.x,
        f: a.matrix.f - native.root.y,
      },
      b.matrix && {
        ...b.matrix,
        e: b.matrix.e - reference.root.x,
        f: b.matrix.f - reference.root.y,
      },
    );
  }
  return differences;
}
