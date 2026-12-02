import css from './employee-new-session-guide.module.css';

// Approved v6 illustration swatches and geometry. The card chrome uses DSH tokens.
function illustrationPaint(accent: string) {
  return {
    field: accent,
    ink: `color-mix(in srgb, ${accent} var(--guide-ink), var(--ar-text))`,
    paper: `color-mix(in srgb, ${accent} var(--guide-paper), var(--ar-surface-raised))`,
    tint: `color-mix(in srgb, ${accent} var(--guide-tint), var(--ar-surface-raised))`,
  };
}

type IllustrationPaint = ReturnType<typeof illustrationPaint>;

function Field({ paint }: { paint: IllustrationPaint }) {
  return (
    <svg
      className={css.fieldTint}
      width="100%"
      height="100%"
      aria-hidden="true"
      focusable="false"
    >
      <rect width="100%" height="100%" fill={paint.field} />
    </svg>
  );
}

export function IndustryArt() {
  const paint = illustrationPaint('#f97316');
  return (
    <>
      <Field paint={paint} />
      <svg
        stroke={paint.ink}
        className={css.art}
        viewBox="13 7 254 136"
        aria-hidden="true"
        focusable="false"
      >
        <path className={css.quiet} d="M26 125h226m-197 8h143m13 0h20" />
        <path
          fill={paint.tint}
          d="M48 26h90l12 12h31a8 8 0 0 1 8 8v65a8 8 0 0 1-8 8H48a8 8 0 0 1-8-8V34a8 8 0 0 1 8-8Z"
        />
        <g className={[css.piece, css.labSheet].join(' ')}>
          <path
            fill={paint.paper}
            d="M56 20h87l17 17v69H56a5 5 0 0 1-5-5V25a5 5 0 0 1 5-5Z"
          />
          <path d="M143 20v17h17M63 30h36m-36 9h18M64 87h56m-56 8h31" />
          <path className={css.quiet} d="M65 52v26h72" />
          <path
            fill={paint.tint}
            d="M75 65h9v13h-9zM94 57h9v21h-9zM113 51h9v27h-9z"
          />
          <path
            className={[css.draw, css.labTrace].join(' ')}
            pathLength="1"
            d="m78 59 21-10 19-6"
          />
        </g>
        <path
          fill={paint.paper}
          d="M46 108h105v12H48a8 8 0 0 1-8-8v-8a6 6 0 0 0 6 4Z"
        />
        <path d="M53 114h40m10 0h13" />
        <g className={[css.piece, css.spring, css.labSample].join(' ')}>
          <path
            fill={paint.paper}
            d="M203 42v21l-29 45c-4 7 0 15 8 15h53c8 0 12-8 8-15l-29-45V42"
          />
          <path
            fill={paint.tint}
            d="M188 93c14 5 27-6 41-2l12 19c3 5 0 10-6 10h-53c-6 0-9-5-6-10Z"
          />
          <rect
            fill={paint.paper}
            x="199"
            y="35"
            width="19"
            height="8"
            rx="2.5"
          />
          <path d="M215 77h8m-3 8h8m1 12h7" />
          <path
            className={[css.draw, css.labLiquid].join(' ')}
            pathLength="1"
            d="M190 100q7 2 16 0t16-3"
          />
          <g className={[css.piece, css.fade, css.labBubbles].join(' ')}>
            <circle cx="203" cy="109" r="2.5" />
            <circle cx="213" cy="108" r="3" />
            <circle cx="218" cy="98" r="2" />
          </g>
        </g>
        <path
          className={[css.fade, css.labMark].join(' ')}
          d="M229 47v10m-5-5h10m12 14v8m-4-4h8"
        />
      </svg>
    </>
  );
}

export function AppsArt() {
  const paint = illustrationPaint('#10b981');
  return (
    <>
      <Field paint={paint} />
      <svg
        stroke={paint.ink}
        className={css.art}
        viewBox="0 0 280 150"
        aria-hidden="true"
        focusable="false"
      >
        <path className={css.quiet} d="M29 121h218m-196 9h182" />
        <g className={[css.piece, css.flowBoard].join(' ')}>
          <rect
            fill={paint.paper}
            x="34"
            y="23"
            width="212"
            height="88"
            rx="13"
          />
          <path
            fill={paint.tint}
            d="M34 46h212v-11q0-12-12-12H46q-12 0-12 12z"
          />
          <path d="M49 35h15m7 0h5m107 0h41" />
          <path className={css.quiet} d="M70 67h46m47 0h46M94 67v22h76V67" />
          <path
            className={[css.draw, css.flowLink].join(' ')}
            pathLength="1"
            d="M76 67h38m35 0h36q10 0 10 12v9h19"
          />
          <path
            className={[css.grow, css.flowLed].join(' ')}
            d="M52 96h38m-38 6h26"
          />
          <rect
            fill={paint.tint}
            x="199"
            y="56"
            width="27"
            height="23"
            rx="5"
          />
          <path d="M206 67h13m-6-5v10" />
        </g>
        <g className={[css.piece, css.flowNode].join(' ')}>
          <rect
            fill={paint.paper}
            x="57"
            y="56"
            width="24"
            height="23"
            rx="5"
          />
          <path d="M63 68l4 4 8-8" />
        </g>
        <g className={[css.piece, css.spring, css.flowBridge].join(' ')}>
          <rect
            fill={paint.tint}
            x="113"
            y="54"
            width="35"
            height="27"
            rx="6"
          />
          <path d="M120 65h20m-17 6h14" />
        </g>
        <g className={[css.piece, css.flowModule].join(' ')}>
          <rect
            fill={paint.paper}
            x="37"
            y="105"
            width="34"
            height="22"
            rx="6"
          />
          <path d="M42 111h7m7 0h5m-17 8h18" />
        </g>
        <path
          className={[css.fade, css.flowPoints].join(' ')}
          d="M15 57v11m-5-5h10m239-26v10m-5-5h10m-12 71v12m-6-6h12"
        />
      </svg>
    </>
  );
}

export function GuideArt() {
  const paint = illustrationPaint('#8b5cf6');
  return (
    <>
      <Field paint={paint} />
      <svg
        stroke={paint.ink}
        className={css.art}
        viewBox="15 7 253 136"
        aria-hidden="true"
        focusable="false"
      >
        <path className={css.quiet} d="M29 125h222m-183 8h158" />
        <g className={[css.piece, css.guideMap].join(' ')}>
          <path
            fill={paint.paper}
            d="m32 47 35-11 37 10 35-10v73l-35 10-37-10-35 10Z"
          />
          <path fill={paint.tint} d="m67 36 37 10v73l-37-10Z" />
          <path
            className={css.quiet}
            d="M52 62v-2m0 13v-2m0 13v-2m67-24v-2m8 0v-2m-15 49 13-4"
          />
          <path
            className={css.quiet}
            stroke-dasharray="2 4"
            d="m47 102 29-21 18 12 25-23"
          />
          <path
            className={[css.draw, css.guideRoute].join(' ')}
            pathLength="1"
            d="m47 102 29-21 18 12 25-23"
          />
          <circle fill={paint.paper} cx="47" cy="102" r="3" />
          <path
            fill={paint.paper}
            d="M119 73c-3-4-6-8-6-11a6 6 0 0 1 12 0c0 3-3 7-6 11Z"
          />
          <circle cx="119" cy="62" r="1.3" />
        </g>
        <path fill={paint.tint} d="M149 20h81l12 12v81l-12 12h-81l-12-12V32Z" />
        <path
          fill={paint.paper}
          d="M149 15h81l12 12v81l-12 12h-81l-12-12V27Z"
        />
        <circle fill={paint.tint} cx="190" cy="67.5" r="43" />
        <circle fill={paint.paper} cx="190" cy="67.5" r="37" />
        <path d="M190 30.5v5m0 64v5m-37-37h5m64 0h5m-63-26 4 4m44 44 4 4m0-52-4 4m-44 44-4 4" />
        <path
          className={[css.fade, css.guideTicks].join(' ')}
          d="m177 33 1.5 4m24.5-4-1.5 4M177 102l1.5-4m24.5 4-1.5-4m-46-44 4 1.5m64-1.5-4 1.5m4 24-4-1.5m-64 1.5 4-1.5"
        />
        <g transform="translate(190 67.5)">
          <g className={[css.piece, css.spring, css.guideMarker].join(' ')}>
            <path fill={paint.paper} d="M0-28 10 0 0 28-10 0Z" />
            <path fill={paint.ink} d="M0-28 10 0H-10Z" />
          </g>
        </g>
        <circle fill={paint.paper} cx="190" cy="67.5" r="3" />
      </svg>
    </>
  );
}
