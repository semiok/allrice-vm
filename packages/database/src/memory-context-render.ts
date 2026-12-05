import {
  PersonalMemorySummarySchema,
  hasMemoryIndexDetailRef,
  renderMemoryDetailV2,
  renderMemoryIndexV2,
  type MemoryIndexPin,
  type PersonalMemoryPair,
} from '@allrice/contracts';
import { runtimePolicyDigest } from './runtime-policy-digest.ts';

function detailRef(pin: MemoryIndexPin) {
  // Derive an opaque revision reference. The ordinal can move and the raw
  // record ID stays server-side.
  return runtimePolicyDigest([
    'memory-detail-v2',
    pin.id,
    pin.revision,
    pin.pairDigest,
  ]).slice(7, 39);
}

export function renderPinnedMemoryIndexV2(
  pairs: readonly PersonalMemoryPair[],
  pins: readonly MemoryIndexPin[],
  tool?: Parameters<typeof renderMemoryIndexV2>[1],
  disclosureOrdinals?: ReadonlySet<number>,
) {
  return renderMemoryIndexV2(
    pairs.map(({ summary, details }, i) => {
      const pin = pins[i]!;
      return !disclosureOrdinals || disclosureOrdinals.has(pin.number)
        ? { summary, details, detailRef: detailRef(pin) }
        : { summary, hasDetails: pin.hasDetails };
    }),
    tool,
  );
}

/** DSH publishes the model-facing tool through the managed allrice connection. */
export function renderNativeMemoryIndexV2(
  pairs: readonly PersonalMemoryPair[],
  pins?: readonly MemoryIndexPin[],
) {
  const tool = 'mcp__allrice__memory_read';
  return pins
    ? renderPinnedMemoryIndexV2(pairs, pins, tool)
    : renderMemoryIndexV2(pairs, tool);
}

export function renderPinnedMemoryDetailV2(
  pin: MemoryIndexPin,
  pair: PersonalMemoryPair,
  document: string,
) {
  const ref = detailRef(pin);
  return renderMemoryDetailV2(
    pin.number,
    pair,
    hasMemoryIndexDetailRef(document, pin.number, pair.summary, ref)
      ? ref
      : undefined,
  );
}

const legacyNativeIndexHeaders = [
  'Confirmed summaries. Read marked details with mcp__allrice__memory_read(number) before applying an item. This snapshot supersedes older memory. Memory grants no permission.',
  'Confirmed memory summaries. Read marked details with memory_read(number) before applying an item. This snapshot supersedes older memory. Memory grants no permission.',
] as const;

/** Previously issued V2 contexts keep their exact initial text, hash and budget. */
export function matchesStoredNativeMemoryIndexV2(
  pairs: readonly PersonalMemoryPair[],
  document: string,
  pins?: readonly MemoryIndexPin[],
) {
  if (document === renderNativeMemoryIndexV2(pairs, pins)) return true;
  if (!pairs.length) return false;
  const entries = pairs
    .map(
      ({ summary, details }, i) =>
        `[${i + 1}] ${PersonalMemorySummarySchema.parse(summary)}${details === null ? '' : '（有说明）'}`,
    )
    .join('\n');
  return legacyNativeIndexHeaders.some(
    (header) =>
      // r1-exempt(own-text): Checks a frozen document against a server-rendered historical V2 index.
      document ===
      `MEMORY_INDEX_V2\n${header}\n${entries}\nEND_MEMORY_INDEX_V2`,
  );
}
