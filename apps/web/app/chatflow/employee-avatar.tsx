import {
  resolveEmployeeAccent,
  type EmployeeAccentColor,
  type EmployeePaletteColor,
} from '@allrice/contracts';
import type { CSSProperties } from 'react';
import css from './employee-avatar.module.css';

// 初露 SVG geometry and palette from the approved 2026-12-14 R2 design.
const dew = {
  blue: ['#DBE9FB', '#233D60', '#88B6F1', 0],
  teal: ['#D1EDF1', '#144854', '#6ACDDD', -0.24],
  green: ['#D3EDE1', '#18473D', '#77D3AE', -0.48],
  lime: ['#E8EECF', '#374924', '#AECE70', -0.72],
  amber: ['#F8EDC6', '#584116', '#F3C254', -0.96],
  orange: ['#FBE1CA', '#5F3523', '#F7A269', -1.2],
  coral: ['#F8DBD8', '#5B282F', '#F4837F', -1.44],
  rose: ['#F5DCEA', '#5A2A44', '#ED90B6', -1.68],
  violet: ['#E7E1F9', '#3A3063', '#B2A0F9', -1.92],
  gray: ['#E1E6EC', '#303B49', '#A5B2C8', -2.16],
  slate: ['#E9E1D9', '#413A36', '#AA9483', -0.6],
  plum: ['#EEDFE9', '#512A4D', '#C294BA', -1.32],
} as const satisfies Record<
  EmployeePaletteColor,
  readonly [string, string, string, number]
>;

export function EmployeeAvatar({
  name = '',
  accentColor,
  size = 48,
  working = false,
  className,
}: {
  name?: string;
  accentColor?: EmployeeAccentColor;
  size?: number;
  working?: boolean;
  className?: string;
}) {
  const color = resolveEmployeeAccent(name, accentColor);
  const [paper, ink, accent, phase] = dew[color];
  return (
    <svg
      className={className ? css.avatar + ' ' + className : css.avatar}
      data-employee-avatar={color}
      data-working={working || undefined}
      viewBox="0 0 128 128"
      width={size}
      height={size}
      style={
        working ? ({ '--dew-phase': phase + 's' } as CSSProperties) : undefined
      }
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="64" cy="64" r="64" fill={paper} />
      <g className={css.seed}>
        <path
          d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z"
          fill={ink}
        />
        <path
          d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z"
          fill={accent}
        />
      </g>
      {working && (
        <g className={css.arc}>
          <path
            d="M9 64 A55 55 0 0 1 64 9"
            stroke={ink}
            strokeWidth="7"
            strokeLinecap="round"
            fill="none"
          />
          <circle cx="80" cy="11.5" r="4" fill={accent} />
        </g>
      )}
    </svg>
  );
}
