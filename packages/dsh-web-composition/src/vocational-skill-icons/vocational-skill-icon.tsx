import type { CSSProperties } from 'react';
import { vocationalGlyphs } from './glyphs';
import { background, foreground } from './icon-paint';
import { vocationalIconPalettes, type VocationalPalette } from './palettes';
import {
  resolveVocationalIcon,
  type VocationalIconInput,
} from './resolve-icon';
import css from './vocational-skill-icon.module.css';

function paint(palette: VocationalPalette): CSSProperties {
  const { light, dark } = vocationalIconPalettes[palette];
  return {
    '--ar-vocational-icon-bg': `light-dark(${light.bg}, ${dark.bg})`,
    '--ar-vocational-icon-fg': `light-dark(${light.fg}, ${dark.fg})`,
    '--ar-vocational-icon-accent': `light-dark(${light.accent}, ${dark.accent})`,
    '--ar-vocational-icon-ink': `light-dark(${light.ink}, ${dark.ink})`,
    '--ar-vocational-icon-paper': `light-dark(${light.white}, ${dark.white})`,
  } as CSSProperties;
}

const playBadge = (
  <>
    <circle
      cx="17.9"
      cy="17.9"
      r="5.8"
      fill={foreground}
      stroke={background}
      strokeWidth="1.4"
    />
    <path
      d="M16.6 15.4 20.6 18l-4 2.5Z"
      fill={background}
      stroke="none"
      strokeWidth="1.8"
    />
  </>
);

export function VocationalSkillIcon({
  input,
  size = input.kind === 'pack' ? 40 : 36,
}: {
  input: VocationalIconInput;
  size?: 36 | 40;
}) {
  const { glyph, palette } = resolveVocationalIcon(input);
  const artwork = vocationalGlyphs[glyph];
  const example = input.kind === 'member' && input.example;
  const pack = input.kind === 'pack';
  const radius = pack ? 10.8 : 10.08;
  const transform = pack
    ? 'translate(5.04 5.04) scale(1.08)'
    : input.kind === 'plugin' || input.kind === 'mcp'
      ? 'translate(5.4 5.4) scale(1.05)'
      : 'translate(6 6)';

  return (
    <svg
      aria-hidden="true"
      focusable="false"
      className={css.icon}
      data-slot="vocational-skill-icon"
      data-glyph={glyph}
      data-palette={palette}
      data-example={example || undefined}
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={paint(palette)}
    >
      <rect width="36" height="36" rx={radius} fill={background} />
      <rect
        x=".5"
        y=".5"
        width="35"
        height="35"
        rx={radius - 0.5}
        stroke={foreground}
        strokeOpacity="var(--ar-vocational-icon-edge-opacity)"
        vectorEffect="non-scaling-stroke"
      />
      <g transform={transform} stroke={foreground} strokeWidth="1.8">
        {example ? (
          <>
            <g transform="translate(0 .6) scale(.86)">{artwork}</g>
            {playBadge}
          </>
        ) : (
          artwork
        )}
      </g>
    </svg>
  );
}
