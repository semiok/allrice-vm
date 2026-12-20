import {
  ICON_MEDIUM_STROKE,
  ICON_REGULAR_STROKE,
  ICON_SYMBOLS,
  type IconSymbolId,
} from '@deepseek-ai/dsh-client-ui-primitives';

function paths(symbol: IconSymbolId) {
  return Array.from(
    ICON_SYMBOLS[symbol].matchAll(/<path\b[^>]*\sd="([^"]+)"/g),
    ([, data]) => data!,
  );
}

const icons = {
  search: paths('dsw-icon-search-outline-regular'),
  folder: paths('dsw-icon-folder-open-outline-regular'),
  more: paths('dsw-icon-ellipsis-outline-regular'),
  plus: paths('dsw-icon-plus-outline-regular'),
};

/** Render the approved panel glyphs at the workbench's original stroke scale. */
export function WorkbenchInlineIcon({
  icon,
  size,
  className,
}: {
  icon: keyof typeof icons;
  size: number;
  className?: string;
}) {
  const filled = icon === 'more';
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      strokeWidth={filled ? ICON_MEDIUM_STROKE : ICON_REGULAR_STROKE}
    >
      {icons[icon].map((data) =>
        filled ? (
          <path key={data} d={data} fill="currentColor" />
        ) : (
          <path key={data} d={data} stroke="currentColor" />
        ),
      )}
    </svg>
  );
}
