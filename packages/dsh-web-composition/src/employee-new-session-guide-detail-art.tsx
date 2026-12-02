import css from './employee-new-session-guide.module.css';

// The seven illustrations trace the geometry of the approved secondary art.

function DeliveryDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M40 110h178M55 117h102m11 0h28" />
      <path
        className={css.previewDetail}
        d="M44 62h21m-15-7h9m132-19h12m-5-5v10"
      />
      <g
        data-guide-part=""
        className={[css.previewPart, css.deliveryBackSheet].join(' ')}
      >
        <rect
          className={css.previewShade}
          x="113"
          y="28"
          width="59"
          height="53"
          rx="5"
        />
        <path className={css.previewDetail} d="M123 41h31m-31 8h19m-19 8h34" />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.deliveryFrontSheet].join(' ')}
      >
        <path
          className={css.previewPaper}
          d="M84 34a5 5 0 0 1 5-5h37l13 13v45H84z"
        />
        <path d="M126 29v13h13m-45 9h23m-23 8h31m-31 8h18" />
      </g>
      <path className={css.previewShade} d="M69 79l14-19h81l17 19-13 22H82Z" />
      <path
        className={css.previewPaper}
        d="M69 79h37l6 8h25l7-8h37l-10 25a7 7 0 0 1-7 4H86a7 7 0 0 1-7-4Z"
      />
      <path className={css.previewDetail} d="M87 99h30m34 0h13" />
      <g
        data-guide-part=""
        className={[css.previewPart, css.deliveryCheck].join(' ')}
      >
        <circle className={css.previewPaper} cx="191" cy="85" r="15" />
        <path d="m184 85 5 5 8-9" />
      </g>
    </>
  );
}

function MaterialsDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M40 109h186m-172 8h104m13 0h28" />
      <path
        className={css.previewDetail}
        d="M50 43h12m-6-6v12m137-18h13m-6-6v12"
      />
      <g
        data-guide-part=""
        className={[css.previewPart, css.materialsFolder].join(' ')}
      >
        <path
          className={css.previewShade}
          d="M70 94V42a7 7 0 0 1 7-7h30l11 10h52a7 7 0 0 1 7 7v39Z"
        />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.materialsSheet].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="107"
          y="26"
          width="50"
          height="61"
          rx="4"
        />
        <path d="M117 39h25m-25 7h17m-17 7h27" />
        <path className={css.previewDetail} d="M117 61h12m-12 7h23" />
      </g>
      <path
        className={css.previewPaper}
        d="M75 75a7 7 0 0 1 7-6h94a6 6 0 0 1 6 7l-7 22a10 10 0 0 1-10 8H79a10 10 0 0 1-10-11Z"
      />
      <path className={css.previewDetail} d="M85 93h29m-22-9h11" />
      <g
        data-guide-part=""
        className={[css.previewPart, css.materialsLens].join(' ')}
      >
        <circle className={css.previewPaper} cx="187" cy="78" r="16" />
        <circle className={css.previewDetail} cx="187" cy="78" r="12" />
        <path
          className={css.previewShade}
          d="m198 89 4-4 14 14a3 3 0 1 1-4 4z"
        />
        <path className={css.previewDetail} d="M181 82a7 7 0 0 1 2-10" />
      </g>
    </>
  );
}

function MemoryDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M43 109h177m-161 8h107m15 0h20" />
      <path
        className={css.previewDetail}
        d="M60 56h11m-6-5v10m128 2h13m-6-6v12"
      />
      <path
        className={css.previewShade}
        d="m68 53 51-14 12 8 49-7 9 53-54 11-13-7-43 8z"
      />
      <g
        data-guide-part=""
        className={[css.previewPart, css.memoryPages].join(' ')}
      >
        <path
          className={css.previewPaper}
          d="m68 49 48-14 15 9 47-9 8 53-50 10-15-8-42 9z"
        />
        <path d="m131 44 5 54m-58-1 44-10m14 8 47-9" />
        <path
          className={css.previewDetail}
          d="m81 56 24-7m-22 15 27-8m-25 16 23-7m-21 15 18-6m39-25 23-5m-22 13 23-5m-21 13 20-4"
        />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.memoryBookmark].join(' ')}
      >
        <path
          className={css.previewShade}
          d="m153 39-2-19 16-2 4 36-10-5-6 8z"
        />
        <path d="m156 26 7-1" />
      </g>
      <g
        data-guide-part=""
        className={[
          css.previewPart,
          css.previewAppear,
          css.memorySparkles,
        ].join(' ')}
      >
        <path d="M119 21q1 7 7 8-6 1-7 7-1-6-7-7 6-1 7-8zM196 24v15m-7-7h15" />
      </g>
      <path
        className={[css.previewDetail, css.previewTrace].join(' ')}
        d="M49 84q-13-38 27-51m108 0q23 5 29 37"
      />
    </>
  );
}

function SkillsDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M45 110h174m-159 8h105m13 0h20" />
      <path
        className={css.previewDetail}
        d="M52 36h12m-6-6v12m146 0h13m-7-6v12"
      />
      <g
        data-guide-part=""
        className={[css.previewPart, css.skillsBoard].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="61"
          y="38"
          width="124"
          height="62"
          rx="9"
        />
        <path
          className={css.previewShade}
          d="M61 54v-7a9 9 0 0 1 9-9h106a9 9 0 0 1 9 9v7Z"
        />
        <path d="M70 46h8m5 0h3m69 0h15" />
        <rect
          className={css.previewShade}
          x="73"
          y="65"
          width="24"
          height="20"
          rx="4"
        />
        <path d="m80 74 4 4 6-7" />
        <rect
          className={[css.previewDetail, css.previewTrace].join(' ')}
          x="108"
          y="65"
          width="23"
          height="20"
          rx="3"
        />
        <path
          className={css.previewDetail}
          d="M99 75h6m29 0h11m2-7h25m-25 7h19m-19 8h23"
        />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.skillsPiece].join(' ')}
      >
        <path
          className={css.previewPaper}
          d="M141 41h7a3 3 0 0 1 6 0h7v7a3 3 0 0 1 0 6v7h-7a3 3 0 0 0-6 0h-7v-7a3 3 0 0 0 0-6Z"
        />
        <path className={css.previewDetail} d="M146 51h8m-4-4v8" />
      </g>
      <path className={css.previewDetail} d="M205 70h13m-7-6v12m-11 10h9" />
    </>
  );
}

function ScheduleDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M40 109h181m-164 8h100m12 0h29" />
      <path
        className={css.previewDetail}
        d="M49 51h10m-5-5v10m145-23h13m-7-6v12"
      />
      <g
        data-guide-part=""
        className={[css.previewPart, css.scheduleCalendar].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="70"
          y="35"
          width="89"
          height="66"
          rx="7"
        />
        <path
          className={css.previewShade}
          d="M70 53v-10a8 8 0 0 1 8-8h73a8 8 0 0 1 8 8v10Z"
        />
        <path d="M87 30v12m55-12v12" />
        <path
          className={css.previewDetail}
          d="M84 65h9m10 0h9m10 0h9m10 0h7m-64 14h9m10 0h9m29 0h7m-64 12h9m10 0h9m10 0h9"
        />
        <g
          data-guide-part=""
          className={[
            css.previewPart,
            css.previewAppear,
            css.scheduleCheck,
          ].join(' ')}
        >
          <circle className={css.previewShade} cx="126" cy="79" r="7" />
          <path d="m123 79 2 2 4-5" />
        </g>
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.scheduleClock].join(' ')}
      >
        <circle className={css.previewShade} cx="175" cy="79" r="27" />
        <circle className={css.previewPaper} cx="175" cy="79" r="22" />
        <path
          className={css.previewDetail}
          d="M175 61v3m0 30v3m18-18h-3m-30 0h-3"
        />
        <g
          data-guide-part=""
          className={[css.previewPart, css.scheduleHand].join(' ')}
        >
          <path d="M175 79v-12h.001" />
        </g>
        <path d="M175 79l9 5" />
        <circle className={css.previewInkFill} cx="175" cy="79" r="2" />
      </g>
    </>
  );
}

function BrandDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M40 111h182m-158 8h94m13 0h25" />
      <path
        className={css.previewDetail}
        d="M52 43h13m-6-6v12m116-25h11m-6-5v10"
      />
      <g
        data-guide-part=""
        className={[css.previewPart, css.brandBoard].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="74"
          y="31"
          width="88"
          height="71"
          rx="5"
        />
        <path
          className={css.previewShade}
          d="M74 44V36a5 5 0 0 1 5-5h78a5 5 0 0 1 5 5v8Z"
        />
        <path d="M83 38h5m7 0h4m43 0h11" />
        <rect
          className={css.previewShade}
          x="86"
          y="54"
          width="26"
          height="25"
          rx="3"
        />
        <path className={css.previewFine} d="m87 75 10-10 5 5 4-4 5 6" />
        <circle className={css.previewInkFill} cx="105" cy="60" r="2" />
        <path
          className={css.previewDetail}
          d="M121 56h28m-28 7h23m-23 7h14M86 88h45m-45 6h34"
        />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.brandMegaphone].join(' ')}
      >
        <path
          className={css.previewShade}
          d="M152 82l5 16a4 4 0 0 0 7-2l-4-15"
        />
        <path
          className={css.previewPaper}
          d="M147 72h17l24-12v30l-24-10h-17Z"
        />
        <path d="M165 71v10m24-23v34" />
        <path
          data-guide-part=""
          className={[css.previewPart, css.previewAppear, css.brandRays].join(
            ' ',
          )}
          d="m198 68 10-5m-9 12h13m-14 7 10 5"
        />
      </g>
    </>
  );
}

function TeamDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M43 111h181m-166 8h105m15 0h20" />
      <path
        className={css.previewDetail}
        d="M48 46h12m-6-6v12m144-15h13m-7-6v12"
      />
      <path
        className={css.previewDetail}
        d="M129 48v16m-53 14V66a5 5 0 0 1 5-5h98a5 5 0 0 1 5 5v12m-55-17v18"
      />
      <g
        data-guide-part=""
        className={[css.previewPart, css.teamPlan].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="99"
          y="24"
          width="62"
          height="27"
          rx="5"
        />
        <path className={css.previewShade} d="m105 31 18 1-1 12-17-1z" />
        <path d="m109 36 3 3 5-5m11 0h23m-23 7h16" />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.teamMemberLeft].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="56"
          y="76"
          width="42"
          height="27"
          rx="5"
        />
        <circle className={css.previewShade} cx="67" cy="86" r="3" />
        <path
          className={css.previewFine}
          d="M62 95q0-5 5-5t5 5m5-9h13m-13 6h9"
        />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.teamMemberCenter].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="109"
          y="76"
          width="42"
          height="27"
          rx="5"
        />
        <circle className={css.previewShade} cx="120" cy="86" r="3" />
        <path
          className={css.previewFine}
          d="M115 95q0-5 5-5t5 5m5-9h13m-13 6h9"
        />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.teamMemberRight].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="162"
          y="76"
          width="42"
          height="27"
          rx="5"
        />
        <circle className={css.previewShade} cx="173" cy="86" r="3" />
        <path
          className={css.previewFine}
          d="M168 95q0-5 5-5t5 5m5-9h13m-13 6h9"
        />
      </g>
    </>
  );
}

const drawings = {
  files: DeliveryDrawing,
  materials: MaterialsDrawing,
  experience: MemoryDrawing,
  skills: SkillsDrawing,
  schedules: ScheduleDrawing,
  brand: BrandDrawing,
  team: TeamDrawing,
};

export function NewSessionGuideDetailArt({
  kind,
}: {
  kind: keyof typeof drawings;
}) {
  const Drawing = drawings[kind];
  return (
    <span className={css.preview} data-guide-art-field="" aria-hidden="true">
      <svg
        className={css.previewArt}
        data-guide-illustration={kind}
        viewBox="0 0 260 128"
        focusable="false"
      >
        <Drawing />
      </svg>
    </span>
  );
}
