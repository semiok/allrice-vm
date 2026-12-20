'use client';

import { ICON_SYMBOLS } from '@deepseek-ai/dsh-client-ui-primitives';

// Next does not run the Cordis theme plugin. Use the same pinned artwork
// for the native primitives rendered directly in the Next document.
const symbols = Object.entries(ICON_SYMBOLS)
  .map(([id, artwork]) =>
    artwork
      .replace(
        /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/,
        `<symbol id="${id}"`,
      )
      .replace(/<\/svg>$/, '</symbol>'),
  )
  .join('');

export function DshIconSprite() {
  return (
    <svg
      aria-hidden="true"
      data-dsh-icon-sprite=""
      width="0"
      height="0"
      style={{ position: 'absolute', overflow: 'hidden' }}
      dangerouslySetInnerHTML={{ __html: symbols }}
    />
  );
}
