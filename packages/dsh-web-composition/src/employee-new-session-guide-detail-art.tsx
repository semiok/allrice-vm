import css from './employee-new-session-guide.module.css';

// These illustrations reuse the approved secondary art.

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

function DatasetsDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M47 112h166m-152 7h96m12 0h26" />
      <g
        data-guide-part=""
        className={[css.previewPart, css.datasetStack].join(' ')}
      >
        <path
          className={css.previewPaper}
          d="M65 44v43c0 8 17 14 37 14s37-6 37-14V44Z"
        />
        <path
          className={css.previewDetail}
          d="M65 58c0 8 17 14 37 14s37-6 37-14m-74 14c0 8 17 14 37 14s37-6 37-14"
        />
        <ellipse
          className={css.previewShade}
          cx="102"
          cy="44"
          rx="37"
          ry="14"
        />
        <path
          className={css.previewDetail}
          d="M82 44c0-4 8-7 20-7s20 3 20 7-8 7-20 7"
        />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.datasetDocument].join(' ')}
      >
        <path
          className={css.previewPaper}
          d="M145 44h30l15 15v36a5 5 0 0 1-5 5h-40a5 5 0 0 1-5-5V49a5 5 0 0 1 5-5Z"
        />
        <path
          className={css.previewDetail}
          d="M175 44v15h15m-41 11h25m-25 8h18m-18 8h25"
        />
        <g className={css.previewAppear}>
          <path d="M195 39h12m-6-6v12m-148 24h7m-3.5-3.5v7" />
        </g>
      </g>
    </>
  );
}

function ModelsDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M47 112h166m-152 7h96m12 0h26" />
      <g
        data-guide-part=""
        className={[css.previewPart, css.modelStructure].join(' ')}
      >
        <path
          className={css.previewPaper}
          d="m68 50 32-18 34 17v39l-32 19-34-18Z"
        />
        <path
          className={css.previewDetail}
          d="m68 50 34 19 32-20m-32 20v38m-34-18 32-18 34 17m-34-56v39"
          strokeDasharray="4 4"
        />
        <path d="m68 50 34 19 32-20m-32 20v38" />
        <circle className={css.previewShade} cx="68" cy="50" r="4" />
        <circle className={css.previewShade} cx="100" cy="32" r="4" />
        <circle className={css.previewShade} cx="134" cy="49" r="4" />
        <circle className={css.previewPaper} cx="102" cy="69" r="4.5" />
        <circle className={css.previewPaper} cx="68" cy="89" r="3.3" />
        <circle className={css.previewPaper} cx="102" cy="107" r="3.3" />
        <circle className={css.previewPaper} cx="134" cy="88" r="3.3" />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.modelChart].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="144"
          y="49"
          width="62"
          height="48"
          rx="6"
        />
        <path
          className={css.previewDetail}
          d="M153 64v23h43m-43-18h43m-43 9h43"
          opacity=".65"
        />
        <path d="M155 81c7 0 9-12 15-12 8 0 9 14 15 13 4 0 7-5 12-12" />
        <circle
          className={[css.previewShade, css.previewAppear].join(' ')}
          cx="170"
          cy="69"
          r="3.8"
        />
      </g>
    </>
  );
}

function ScienceSkillsDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M47 112h166m-152 7h96m12 0h26" />
      <g
        data-guide-part=""
        className={[css.previewPart, css.scienceSkillPlot].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="65"
          y="36"
          width="112"
          height="67"
          rx="8"
        />
        <path
          className={css.previewShade}
          d="M65 51v-7a8 8 0 0 1 8-8h96a8 8 0 0 1 8 8v7Z"
        />
        <path d="M75 44h6m4 0h3m61 0h17" />
        <path
          className={css.previewDetail}
          d="M78 62v28h85m-85-10h85m-85-10h85"
          opacity=".63"
        />
        <path d="M78 88h11l7-10 5 10h12l8-26 6 26h8l6-15 6 15h14" />
        <path
          className={[css.previewDetail, css.previewAppear].join(' ')}
          d="M121 59v31"
          strokeDasharray="3 3"
        />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.scienceSkillCrystal].join(' ')}
      >
        <path
          className={css.previewPaper}
          d="m160 68 22-13 22 13v24l-22 13-22-13Z"
        />
        <path className={css.previewDetail} d="m160 68 22 13 22-13m-22 13v24" />
        <circle className={css.previewShade} cx="182" cy="81" r="4.5" />
      </g>
    </>
  );
}

function ExamplesDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M47 112h166m-152 7h96m12 0h26" />
      <g
        data-guide-part=""
        className={[css.previewPart, css.exampleBackSheet].join(' ')}
      >
        <rect
          className={css.previewShade}
          x="76"
          y="42"
          width="69"
          height="59"
          rx="7"
          transform="rotate(-9 110 71)"
        />
        <path className={css.previewDetail} d="M84 59h14m-12 8h11m-9 8h9" />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.exampleChecklist].join(' ')}
      >
        <path
          className={css.previewPaper}
          d="M107 29h49l16 16v50a6 6 0 0 1-6 6h-59a6 6 0 0 1-6-6V35a6 6 0 0 1 6-6Z"
        />
        <path
          className={css.previewDetail}
          d="M156 29v16h16m-60 6h21m-21 7h13m-3 13h36m-36 8h28m-28 8h26"
        />
        <path d="m110 70 3 3 5-6m-8 13 3 3 5-6m-8 13 3 3 5-6" />
      </g>
      <g
        data-guide-part=""
        className={[css.previewPart, css.exampleArrow].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="155"
          y="70"
          width="46"
          height="28"
          rx="7"
        />
        <path d="M165 83h23m-6-6 6 6-6 6" />
        <path
          className={[css.previewDetail, css.previewAppear].join(' ')}
          d="M193 48h12m-6-6v12"
        />
      </g>
    </>
  );
}

function TeamDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M37 112h186m-164 7h101m13 0h35" />
      <path
        className={css.previewDetail}
        d="M56 39h12m-6-6v12m130-12h12m-6-6v12"
      />
      <path
        className={css.previewDetail}
        d="M130 46v31m0-16H62a6 6 0 0 0-6 6v10m74-16h68a6 6 0 0 1 6 6v10"
      />
      <path
        data-guide-part=""
        className={[css.pluginSignal, css.teamLeftSignal].join(' ')}
        pathLength="1"
        d="M130 42v16H62a6 6 0 0 0-6 6v10"
      />
      <path
        data-guide-part=""
        className={[css.pluginSignal, css.teamCenterSignal].join(' ')}
        pathLength="1"
        d="M130 42v32"
      />
      <path
        data-guide-part=""
        className={[css.pluginSignal, css.teamRightSignal].join(' ')}
        pathLength="1"
        d="M130 42v16h68a6 6 0 0 1 6 6v10"
      />
      <g
        data-guide-part=""
        className={[css.pluginShift, css.teamTaskPlan].join(' ')}
      >
        <rect
          className={css.previewPaper}
          x="94"
          y="17"
          width="72"
          height="30"
          rx="7"
        />
        <rect
          className={css.previewShade}
          x="103"
          y="25"
          width="13"
          height="13"
          rx="2.5"
        />
        <path d="m106 31 3 3 5-6m11 0h29m-29 8h19" />
      </g>
      <g transform="translate(29 76)">
        <g
          data-guide-part=""
          className={[css.pluginShift, css.teamLeftCard].join(' ')}
        >
          <rect className={css.previewPaper} width="55" height="27" rx="6" />
          <circle className={css.previewShade} cx="12" cy="10" r="3.4" />
          <path d="M6 21v-1a6 6 0 0 1 12 0v1m7-12h19m-19 7h13" />
        </g>
      </g>
      <g transform="translate(102.5 76)">
        <g
          data-guide-part=""
          className={[css.pluginShift, css.teamCenterCard].join(' ')}
        >
          <rect className={css.previewPaper} width="55" height="27" rx="6" />
          <circle className={css.previewShade} cx="12" cy="10" r="3.4" />
          <path d="M6 21v-1a6 6 0 0 1 12 0v1m7-12h19m-19 7h13" />
        </g>
      </g>
      <g transform="translate(176 76)">
        <g
          data-guide-part=""
          className={[css.pluginShift, css.teamRightCard].join(' ')}
        >
          <rect className={css.previewPaper} width="55" height="27" rx="6" />
          <circle className={css.previewShade} cx="12" cy="10" r="3.4" />
          <path d="M6 21v-1a6 6 0 0 1 12 0v1m7-12h19m-19 7h13" />
        </g>
      </g>
    </>
  );
}

function SubagentDrawing() {
  return (
    <>
      <path className={css.previewGround} d="M37 112h186m-164 7h101m13 0h35" />
      <path
        className={css.previewDetail}
        d="M39 31h10m-5-5v10m177 15h12m-6-6v12"
      />
      <path
        className={css.previewDetail}
        d="M86 64h25m0 0V34a5 5 0 0 1 5-5h28m-33 35h33m-33 0v29a5 5 0 0 0 5 5h28"
      />
      <path
        data-guide-part=""
        className={css.pluginSignal}
        pathLength="1"
        d="M86 64h25V34a5 5 0 0 1 5-5h30"
      />
      <path
        data-guide-part=""
        className={css.pluginSignal}
        pathLength="1"
        d="M86 64h60"
      />
      <path
        data-guide-part=""
        className={css.pluginSignal}
        pathLength="1"
        d="M86 64h25v29a5 5 0 0 0 5 5h30"
      />
      <g
        data-guide-part=""
        className={[css.pluginShift, css.subagentInput].join(' ')}
      >
        <path
          className={css.previewPaper}
          d="M47 41h27l16 16v26a5 5 0 0 1-5 5H47a5 5 0 0 1-5-5V46a5 5 0 0 1 5-5Z"
        />
        <path className={css.previewShade} d="M74 41v16h16" />
        <path d="M52 53h14m-14 12h26m-26 8h20" />
      </g>
      <path className={css.previewPaper} d="m111 59 5 5-5 5-5-5Z" />
      <g transform="translate(142 18)">
        <g
          data-guide-part=""
          className={[css.pluginShift, css.subagentResult].join(' ')}
        >
          <rect className={css.previewPaper} width="70" height="22" rx="6" />
          <path className={css.previewDetail} d="M10 8h31m-31 6h20" />
          <path
            className={css.pluginResult}
            pathLength="1"
            d="m53 11 3 3 6-7"
          />
        </g>
      </g>
      <g transform="translate(142 53)">
        <g
          data-guide-part=""
          className={[css.pluginShift, css.subagentResult].join(' ')}
        >
          <rect className={css.previewPaper} width="70" height="22" rx="6" />
          <path className={css.previewDetail} d="M10 8h31m-31 6h20" />
          <path
            className={css.pluginResult}
            pathLength="1"
            d="m53 11 3 3 6-7"
          />
        </g>
      </g>
      <g transform="translate(142 87)">
        <g
          data-guide-part=""
          className={[css.pluginShift, css.subagentResult].join(' ')}
        >
          <rect className={css.previewPaper} width="70" height="22" rx="6" />
          <path className={css.previewDetail} d="M10 8h31m-31 6h20" />
          <path
            className={css.pluginResult}
            pathLength="1"
            d="m53 11 3 3 6-7"
          />
        </g>
      </g>
    </>
  );
}

const drawings = {
  files: DeliveryDrawing,
  materials: MaterialsDrawing,
  skills: SkillsDrawing,
  schedules: ScheduleDrawing,
  brand: BrandDrawing,
  team: TeamDrawing,
  subagent: SubagentDrawing,
  datasets: DatasetsDrawing,
  models: ModelsDrawing,
  scienceSkills: ScienceSkillsDrawing,
  examples: ExamplesDrawing,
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
