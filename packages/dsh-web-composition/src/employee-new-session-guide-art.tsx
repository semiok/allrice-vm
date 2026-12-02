import css from './employee-new-session-guide.module.css';

// Illustration paths and moving groups from the approved new-session-guide-design-v1.
export function IndustryArt() {
  return (
    <svg
      className={[css.art, css.artPortfolio].join(' ')}
      viewBox="0 0 380 258"
      aria-hidden="true"
      focusable="false"
    >
      <title>桌面上的展开作品集</title>
      <path
        className={css.artQuiet}
        d="M38 226H351M66 235h245M75 218v8m250-8v8"
      />
      <g className={[css.motion, css.rebound, css.folioSlip].join(' ')}>
        <path className={css.paper} d="M231 34h75l14 14v81h-89z" />
        <path className={css.tint} d="M306 34v14h14M244 56h38v11h-38z" />
        <path d="M245 78h55m-55 11h44m-44 11h51m-51 11h36" />
        <path className={css.traced} pathLength="1" d="M244 119h45" />
      </g>
      <path
        className={css.tint}
        d="M52 102q61-25 136 13 73-33 138-12l10 98q-69-17-145 13-68-30-151-12z"
      />
      <g className={[css.motion, css.folioLeft].join(' ')}>
        <path className={css.paper} d="M58 93q62-21 131 19v96q-64-31-141-15z" />
        <path className={css.tint} d="M72 113q40-6 84 11v37q-45-14-88-10z" />
        <path d="M79 142l13-10 12 4 16-9 16 9 10-3" />
        <path d="M70 168q43-6 88 10m-88 1q37-5 76 7" />
        <path className={css.traced} pathLength="1" d="M72 187q39-5 65 5" />
      </g>
      <g className={[css.motion, css.folioRight].join(' ')}>
        <path
          className={css.paper}
          d="M189 112q71-38 132-17l11 99q-71-14-143 14z"
        />
        <path d="M211 128q42-18 88-14m-88 25q42-18 91-14" />
        <path className={css.tint} d="M213 150q43-18 90-14l3 36q-50-4-92 13z" />
        <path
          className={[css.growth, css.folioBars].join(' ')}
          d="M226 169l9-3m12-3 8-2m12-1 8-1m12-1h8"
        />
        <path className={css.traced} pathLength="1" d="M215 194q35-13 69-15" />
      </g>
      <path d="M189 113v98m-10 3q9 6 21 0" />
      <g className={[css.fade, css.folioSparks].join(' ')}>
        <path d="M93 57v16m-8-8h16M344 69v12m-6-6h12M338 167v8m-4-4h8" />
        <circle cx="114" cy="76" r="2" className={css.tint} />
        <circle cx="357" cy="95" r="2" className={css.tint} />
      </g>
    </svg>
  );
}

export function AppsArt() {
  return (
    <svg
      className={[css.art, css.artContinue].join(' ')}
      viewBox="0 0 270 170"
      aria-hidden="true"
      focusable="false"
    >
      <title>文件从桌面托盘进入工作窗口</title>
      <path className={css.artQuiet} d="M17 151h234m-203 7h162" />
      <g className={[css.motion, css.continueWindow].join(' ')}>
        <rect
          className={css.tint}
          x="134"
          y="27"
          width="119"
          height="104"
          rx="8"
        />
        <rect
          className={css.paper}
          x="127"
          y="21"
          width="119"
          height="104"
          rx="8"
        />
        <path d="M127 39h119M157 39v86" />
        <circle className={css.tint} cx="137" cy="30" r="1.6" />
        <circle className={css.tint} cx="144" cy="30" r="1.6" />
        <circle className={css.tint} cx="151" cy="30" r="1.6" />
        <path d="M137 53h10m-10 10h10m-10 10h10" />
        <path className={css.tint} d="M166 47h68v23h-68z" />
        <path
          className={[css.growth, css.continueLines].join(' ')}
          d="M203 81h28m-28 9h25m-25 9h27m-27 9h17"
        />
        <path className={css.artQuiet} d="M168 78h28v35h-28z" />
      </g>
      <path
        className={[css.traced, css.continueRoute].join(' ')}
        pathLength="1"
        d="M69 100q27-81 92-51m-13-2 14 3-8-11"
      />
      <g className={[css.motion, css.rebound, css.continueTray].join(' ')}>
        <path className={css.tint} d="M27 111h70l15 19v18H16v-18z" />
        <path className={css.paper} d="M16 130h32l6 6h20l6-6h32v14H16z" />
        <path d="M27 140h18m39 0h17" />
        <path className={css.paper} d="M36 110l-4-13 35-10 6 22" />
        <path d="M39 101l18-5" />
      </g>
      <g className={[css.motion, css.continueFile].join(' ')}>
        <path className={css.paper} d="M50 80h22l8 8v27H50z" />
        <path className={css.tint} d="M72 80v8h8" />
        <path d="M55 94h18m-18 6h16m-16 6h13" />
      </g>
      <g className={[css.fade, css.continueSparks].join(' ')}>
        <path d="M109 69v14m-7-7h14M252 9v12m-6-6h12M235 140v10m-5-5h10" />
        <circle className={css.tint} cx="107" cy="98" r="2" />
      </g>
    </svg>
  );
}

export function GuideArt() {
  return (
    <svg
      className={[css.art, css.artCompass].join(' ')}
      viewBox="0 0 252 162"
      aria-hidden="true"
      focusable="false"
    >
      <title>带方向刻度的桌面罗盘</title>
      <path className={css.artQuiet} d="M18 142h219M31 148h178" />
      <g className={[css.motion, css.guideBase].join(' ')}>
        <path className={css.tint} d="M111 106l-7 24h101l-9-24z" />
        <path className={css.paper} d="M108 124h92l9 11H99z" />
        <path d="M116 131h78" />
      </g>
      <g className={[css.motion, css.rebound, css.guideDial].join(' ')}>
        <circle className={css.tint} cx="155" cy="72" r="49" />
        <circle className={css.paper} cx="155" cy="72" r="41" />
        <circle className={css.artQuiet} cx="155" cy="72" r="33" />
        <path d="M155 31v9m0 64v9m-41-41h9m64 0h9m-70-29 6 6m46 46 6 6m-58 0 6-6m46-46 6-6" />
        <path
          className={[css.fade, css.guideTicks].join(' ')}
          d="M140 34l3 6m24 64 3 6m-53-52 6 3m64 23 6 3m-77 0 6-3m65-24 6-3m-53 52 3-6m24-64 3-6"
        />
        <g className={[css.motion, css.guideNeedle].join(' ')}>
          <path className={css.tint} d="M155 45l7 27-7 27-7-27z" />
          <path d="M155 45v54m-7-27h14" />
          <circle className={css.paper} cx="155" cy="72" r="4" />
        </g>
      </g>
      <g className={[css.motion, css.guideKey].join(' ')}>
        <path
          className={css.paper}
          d="M37 77l24-11 20 11-23 12zM41 90l16 9 18-9v18l-16 9-18-9z"
        />
        <path d="M58 90v27M39 118h41" />
      </g>
      <path
        className={[css.traced, css.guideTrack].join(' ')}
        pathLength="1"
        d="M32 62q23-31 58-23m-6-4 8 4-6 5"
      />
      <path
        className={[css.fade, css.guideSparks].join(' ')}
        d="M220 39v12m-6-6h12M93 82v10m-5-5h10M224 105v8m-4-4h8"
      />
    </svg>
  );
}
