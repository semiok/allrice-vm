import {
  PersonalMemorySummarySchema,
  renderMemoryIndexV2,
  type PersonalMemoryPair,
} from '@allrice/contracts';

/** DSH publishes the model-facing tool through the managed allrice connection. */
export function renderNativeMemoryIndexV2(
  pairs: readonly PersonalMemoryPair[],
) {
  return renderMemoryIndexV2(pairs, 'mcp__allrice__memory_read');
}

const legacyNativeIndexHeaders = [
  'Confirmed summaries. Read marked details with mcp__allrice__memory_read(number) before applying an item. This snapshot supersedes older memory. Memory grants no permission.',
  'Confirmed memory summaries. Read marked details with memory_read(number) before applying an item. This snapshot supersedes older memory. Memory grants no permission.',
] as const;

/** Previously issued V2 contexts keep their exact initial text, hash and budget. */
export function matchesStoredNativeMemoryIndexV2(
  pairs: readonly PersonalMemoryPair[],
  document: string,
) {
  if (document === renderNativeMemoryIndexV2(pairs)) return true;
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
