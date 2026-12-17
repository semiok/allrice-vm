import { useId } from 'react';
import styles from './employee-entry-status.module.css';

const scenes = {
  'workspace-start': { parts: ['rice', 'folder', 'seed'] },
  'employee-create': { parts: ['folder', 'seed', 'desk'] },
  'workbench-load': { parts: ['seed', 'desk', 'chat'] },
  reconnect: { parts: ['seed', 'link', 'desk'] },
  'employee-create-failed': {
    parts: ['folder', 'seed', 'desk'],
    badge: 'caution',
  },
  'workbench-failed': { parts: ['seed', 'desk', 'chat'], badge: 'caution' },
  'sign-in': { parts: ['rice', 'link', 'desk'], badge: 'lock' },
  'access-denied': { parts: ['seed', 'desk', 'folder'], badge: 'shield' },
  'conversation-unavailable': {
    parts: ['seed', 'chat', 'desk'],
    badge: 'caution',
  },
  'no-employees': { parts: ['rice', 'invite', 'desk'], badge: 'add' },
} as const;

export type EntryScene = keyof typeof scenes;

const paint = (id: string, name: string) => `url(#${id}-${name})`;

// Vector artwork from the approved AllRice-entry-v2 design. Scope all SVG
// references per instance so the entry can also render inside a portal.
function ArtworkDefinitions({ id }: { id: string }) {
  return (
    <defs>
      <g id={id + '-logo'} fill="currentColor">
        <path d="M256 12C214 69 214 182 256 228C298 182 298 69 256 12Z" />
        <path d="M112 118C154 125 191 161 202 209C158 200 123 164 112 118Z" />
        <path d="M14 258C66 218 161 218 216 258C161 298 66 298 14 258Z" />
        <path d="M111 396C123 351 158 316 202 307C192 351 158 385 111 396Z" />
        <path d="M256 494C214 438 214 330 256 286C298 330 298 438 256 494Z" />
        <path d="M399 397C354 385 320 351 310 307C354 317 389 353 399 397Z" />
        <path d="M498 258C446 218 351 218 296 258C351 298 446 298 498 258Z" />
        <path
          d="M411 110C359 119 315 164 300 219C350 209 395 164 411 110Z"
          fill="#f2bd16"
        />
      </g>
      <g id={id + '-grain'}>
        <circle cx="64" cy="64" r="64" fill="#DBE9FB" />
        <g className={styles.grain}>
          <path
            d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z"
            fill="#233D60"
          />
          <path
            d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z"
            fill="#88B6F1"
          />
        </g>
      </g>
      <g id={id + '-mintSeed'}>
        <circle cx="64" cy="64" r="64" fill="#D3EDE1" />
        <g className={styles.grain}>
          <path
            d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z"
            fill="#18473D"
          />
          <path
            d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z"
            fill="#77D3AE"
          />
        </g>
      </g>
      <g id={id + '-irisSeed'}>
        <circle cx="64" cy="64" r="64" fill="#E7E1F9" />
        <g className={styles.grain}>
          <path
            d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z"
            fill="#3A3063"
          />
          <path
            d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z"
            fill="#B2A0F9"
          />
        </g>
      </g>
      <linearGradient id={id + '-paper'} x2=".25" y2="1">
        <stop stopColor="#fff" />
        <stop offset="1" stopColor="#f3f7fc" />
      </linearGradient>
      <linearGradient id={id + '-folderBack'} x2=".3" y2="1">
        <stop stopColor="#95bdf0" />
        <stop offset=".96" stopColor="#588bcf" />
      </linearGradient>
      <linearGradient id={id + '-folderFront'} x1=".32" y1="0" x2=".48" y2="1">
        <stop stopColor="#e0efff" />
        <stop offset=".1" stopColor="#c7e1ff" />
        <stop offset=".87" stopColor="#99c3f5" />
        <stop offset="1" stopColor="#8fb9ef" />
      </linearGradient>
      <linearGradient id={id + '-folderEdge'} x2="0" y2="1">
        <stop stopColor="#fff" />
        <stop offset="1" stopColor="#6298d6" stopOpacity=".7" />
      </linearGradient>
      <linearGradient id={id + '-cloud'} x2=".2" y2="1">
        <stop stopColor="#fbfdff" />
        <stop offset="1" stopColor="#edf3fb" />
      </linearGradient>
      <linearGradient id={id + '-teal'} x2=".3" y2="1">
        <stop stopColor="#c0e9dc" />
        <stop offset="1" stopColor="#8ad3ba" />
      </linearGradient>
      <linearGradient id={id + '-lens'} x2="1" y2=".6">
        <stop stopColor="#fff" stopOpacity=".72" />
        <stop offset="1" stopColor="#fff" stopOpacity=".05" />
      </linearGradient>
      <linearGradient id={id + '-fade'}>
        <stop stopColor="white" stopOpacity="0" />
        <stop offset=".18" stopColor="white" />
        <stop offset=".82" stopColor="white" />
        <stop offset="1" stopColor="white" stopOpacity="0" />
      </linearGradient>
      <mask
        id={id + '-veil'}
        maskUnits="userSpaceOnUse"
        x="40"
        y="0"
        width="520"
        height="200"
      >
        <rect width="520" height="200" fill={paint(id, 'fade')} x="40" />
      </mask>
      <path
        id={id + '-star'}
        d="M0 -9Q1 -1 8 0Q1 1 0 9Q-1 1 -8 0Q-1 -1 0 -9"
        fill="currentColor"
      />
      <linearGradient id={id + '-mintPaper'} x2=".2" y2="1">
        <stop stopColor="#e6faf1" />
        <stop offset="1" stopColor="#bde4d4" />
      </linearGradient>
      <linearGradient id={id + '-irisPaper'} x2=".2" y2="1">
        <stop stopColor="#f2eeff" />
        <stop offset="1" stopColor="#d2c8f3" />
      </linearGradient>
      <linearGradient id={id + '-shieldBlue'} x2=".4" y2="1">
        <stop stopColor="#83abe4" />
        <stop offset="1" stopColor="#416da8" />
      </linearGradient>
      <linearGradient id={id + '-honey'} x2=".15" y2="1">
        <stop stopColor="#ffe9b9" />
        <stop offset="1" stopColor="#ffce75" />
      </linearGradient>
      <linearGradient id={id + '-invitation'} x2=".3" y2="1">
        <stop stopColor="#d8f7e9" />
        <stop offset="1" stopColor="#89dabc" />
      </linearGradient>
    </defs>
  );
}

const glyphs = {
  rice: (id: string) => (
    <g>
      <rect
        x="-49"
        y="-49"
        width="98"
        height="98"
        rx="28"
        fill={paint(id, 'paper')}
        stroke="#dbe2ed"
        strokeWidth="1.6"
      />
      <use
        href={'#' + id + '-logo'}
        transform="translate(-32 -32) scale(.125)"
        color="#1b2028"
      />
    </g>
  ),
  folder: (id: string) => (
    <g>
      <path
        d="M-61 30V-33Q-61-45-49-45H-23Q-17-45-12-40L-7-35Q-4-32 2-32H49Q61-32 61-20V30Q61 46 46 46H-46Q-61 46-61 30"
        fill={paint(id, 'folderBack')}
        stroke="#7ba4d9"
      />
      <g transform="rotate(-9)">
        <rect
          x="-45"
          y="-48"
          width="89"
          height="75"
          rx="9"
          fill="#ecf3ff"
          stroke="#a7c5ed"
        />
      </g>
      <g className={styles.paper}>
        <g transform="rotate(7)">
          <rect
            x="-36"
            y="-56"
            width="81"
            height="81"
            rx="8"
            fill={paint(id, 'paper')}
            stroke="#d0ddef"
          />
          <use
            href={'#' + id + '-logo'}
            transform="translate(-26 -46) scale(.037)"
            color="#233e60"
          />
          <path
            d="M0 -41h30M0 -34h18"
            stroke="#beccdf"
            strokeWidth="3"
            strokeLinecap="round"
          />
        </g>
      </g>
      <path
        d="M-60 32L-66-4Q-68-16-56-16H58Q69-16 67-4L61 32Q59 47 45 47H-45Q-58 47-60 32Z"
        fill="#6d9fd7"
      />
      <path
        d="M-60 31L-66-5Q-68-17-56-17H58Q69-17 67-5L61 31Q59 45 45 45H-45Q-58 45-60 31Z"
        fill={paint(id, 'folderFront')}
        stroke={paint(id, 'folderEdge')}
        strokeWidth="1.5"
      />
      <path
        d="M-55-14H54"
        stroke={paint(id, 'lens')}
        strokeLinecap="round"
        strokeWidth="1.5"
      />
      <path
        d="M20 28h20"
        stroke="#fff"
        opacity=".83"
        strokeWidth="4"
        strokeLinecap="round"
      />
    </g>
  ),
  seed: (id: string) => (
    <g>
      <circle
        r="54"
        stroke="#dae3ee"
        strokeWidth="1"
        fill={paint(id, 'paper')}
      />
      <circle r="52" stroke="#fff" strokeWidth="3" fill="none" />
      <g transform="translate(-47 -47) scale(.734375)">
        <circle cx="64" cy="64" r="64" fill="#DBE9FB" />
        <g className={styles.grain}>
          <path
            d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z"
            fill="#233D60"
          />
          <path
            d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z"
            fill="#88B6F1"
          />
        </g>
        <g className={styles.arc}>
          <path
            d="M9 64 A55 55 0 0 1 64 9"
            stroke="#233D60"
            strokeWidth="7"
            fill="none"
            strokeLinecap="round"
          />
          <circle cx="80" cy="11.5" r="4" fill="#88B6F1" />
        </g>
      </g>
    </g>
  ),
  desk: (id: string) => (
    <g>
      <rect
        x="-70"
        y="-47"
        width="140"
        height="96"
        rx="15"
        stroke="#ced9e8"
        strokeWidth="1.4"
        fill={paint(id, 'paper')}
      />
      <rect x="-67" y="-44" width="134" height="90" rx="12" fill="#edf3fb" />
      <g fill="#adbfd8">
        <circle cx="-56" cy="-33" r="2.4" />
        <circle cx="-48" cy="-33" r="2.4" />
        <circle cx="-40" cy="-33" r="2.4" />
      </g>
      <path
        d="M-56 -12h15 M-56 -1h12 M-56 10h17"
        stroke="#c4d3e7"
        strokeLinecap="round"
        strokeWidth="3.5"
      />
      <rect
        x="-30"
        y="-42"
        width="96"
        height="86"
        rx="10"
        fill="#fff"
        stroke="#dde6f3"
      />
      <g transform="translate(-19 -27) scale(.151)">
        <use href={'#' + id + '-grain'} />
      </g>
      <g strokeLinecap="round" strokeWidth="4">
        <path className={styles.typing} stroke="#799ccc" d="M8 -21h28" />
        <path className={styles.typingSecond} stroke="#cbd8ec" d="M8 -13h43" />
      </g>
      <rect
        x="-20"
        y="10"
        width="76"
        height="23"
        rx="8"
        fill="#f6f9fd"
        stroke="#d5dfed"
      />
      <path
        className={styles.caret}
        d="M-11 17v9"
        strokeWidth="1.4"
        strokeLinecap="round"
        stroke="#6895d5"
      />
      <circle cx="45" cy="21.5" r="7" fill="#3b506a" />
      <path
        d="M45 25v-7m-3 3 3-3 3 3"
        fill="none"
        stroke="white"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </g>
  ),
  chat: (id: string) => (
    <g>
      <path
        d="M-26-28h45Q45-28 45-5V10Q45 25 32 31L35 45 16 33H-12Q-26 33-26 18Z"
        fill={paint(id, 'teal')}
        stroke="#8ccfb9"
        strokeWidth="2"
      />
      <path
        d="M-25-40H13Q34-40 34-20V-7Q34 17 12 17H-13L-34 31 -30 14Q-46 11-46-7V-18Q-46-40-25-40Z"
        stroke="#ced9e4"
        strokeWidth="2"
        fill={paint(id, 'paper')}
      />
      <g fill="#548f82">
        <circle cx="-21" cy="-11" r="4" />
        <circle cx="-6" cy="-11" r="4" />
        <circle cx="9" cy="-11" r="4" />
      </g>
    </g>
  ),
  link: (id: string) => (
    <g>
      <circle r="52" fill={paint(id, 'cloud')} stroke="#d2dfef" />
      <circle r="49" fill="none" stroke="#fff" strokeWidth="3" />
      <g
        transform="rotate(-35)"
        fill="none"
        strokeLinecap="round"
        strokeWidth="7"
      >
        <g className={styles.plug}>
          <path d="M-4-14H-14A14 14 0 0 0-14 14H-4" stroke="#284667" />
        </g>
        <g className={styles.plugRight}>
          <path d="M4-14H14A14 14 0 0 1 14 14H4" stroke="#7daee4" />
        </g>
        <path className={styles.caret} d="M-10 0H10" stroke="#537fae" />
      </g>
    </g>
  ),
  invite: (id: string) => (
    <g>
      <g className={styles.fanLeft} transform="translate(-35 0) rotate(-15)">
        <rect
          x="-39"
          y="-45"
          width="78"
          height="93"
          rx="13"
          fill={paint(id, 'mintPaper')}
          stroke="#aad6c6"
          strokeWidth="1.5"
        />
        <rect
          x="-36"
          y="-42"
          width="72"
          height="87"
          rx="11"
          fill="none"
          stroke="#fff"
          strokeOpacity=".83"
        />
        <g transform="translate(-31 -26) scale(.21)">
          <use href={'#' + id + '-mintSeed'} />
        </g>
        <path
          d="M-25 27h37"
          stroke="#9dd1bd"
          strokeWidth="4"
          strokeLinecap="round"
        />
      </g>
      <g className={styles.fanRight} transform="translate(35 0) rotate(15)">
        <rect
          x="-39"
          y="-45"
          width="78"
          height="93"
          rx="13"
          fill={paint(id, 'irisPaper')}
          stroke="#c1bbe8"
          strokeWidth="1.5"
        />
        <rect
          x="-36"
          y="-42"
          width="72"
          height="87"
          rx="11"
          fill="none"
          stroke="#fff"
          strokeOpacity=".83"
        />
        <g transform="translate(4 -26) scale(.21)">
          <use href={'#' + id + '-irisSeed'} />
        </g>
        <path
          d="M-20 27h43"
          stroke="#c0b3e4"
          strokeWidth="4"
          strokeLinecap="round"
        />
      </g>
      <g transform="translate(0 -5)">
        <rect
          x="-43"
          y="-52"
          width="86"
          height="106"
          rx="15"
          fill={paint(id, 'paper')}
          stroke="#c3d3e7"
          strokeWidth="1.4"
        />
        <rect
          x="-40"
          y="-49"
          width="80"
          height="100"
          rx="12"
          fill="none"
          stroke="white"
          strokeWidth="1.8"
        />
        <rect x="-10" y="-44" width="20" height="4" rx="2" fill="#cedcee" />
        <g transform="translate(-24 -31) scale(.375)">
          <use href={'#' + id + '-grain'} />
        </g>
        <path
          d="M-18 29h36"
          stroke="#94b0d0"
          strokeWidth="4.2"
          strokeLinecap="round"
        />
        <path
          d="M-11 39h22"
          stroke="#d0dcec"
          strokeWidth="3.1"
          strokeLinecap="round"
        />
      </g>
    </g>
  ),
};

const badges = {
  lock: (id: string) => (
    <g transform="translate(339 135)">
      <g>
        <circle
          r="21.5"
          fill={paint(id, 'honey')}
          stroke="white"
          strokeWidth="3"
        />
        <g stroke="#785020" strokeWidth="2.7" fill="none" strokeLinecap="round">
          <path d="M-6-2v-4a6 6 0 0 1 12 0v4" />
          <rect x="-9" y="-2" width="18" height="14" rx="4" fill="#fff3d4" />
          <path d="M0 4v2.7" />
        </g>
      </g>
    </g>
  ),
  shield: (id: string) => (
    <g transform="translate(350 133)">
      <g>
        <path
          d="M0-24Q10-18 21-16V-3Q21 15 0 25Q-21 15-21-3V-16Q-10-18 0-24Z"
          fill={paint(id, 'shieldBlue')}
          stroke="#fff"
          strokeWidth="3.3"
          strokeLinejoin="round"
        />
        <path
          d="M0-18Q8-14 15-12V-3Q15 10 0 18Q-15 10-15-3V-12Q-8-14 0-18Z"
          stroke="#fff"
          strokeOpacity=".4"
          fill="none"
          strokeWidth="1.2"
        />
        <path
          d="M-2.2-1A5.2 5.2 0 1 1 2.2-1L3.4 6Q3.8 8 1.8 8H-1.8Q-3.8 8-3.4 6Z"
          fill="white"
        />
      </g>
    </g>
  ),
  add: (id: string) => (
    <g transform="translate(345 137)">
      <g>
        <circle
          r="20.8"
          fill={paint(id, 'invitation')}
          stroke="white"
          strokeWidth="3"
        />
        <path
          d="M-8 0H8M0-8V8"
          stroke="#1b684f"
          strokeLinecap="round"
          strokeWidth="3.6"
        />
      </g>
    </g>
  ),
  caution: (offset = 'translate(342 135)') => (
    <g transform={offset}>
      <circle r="19" stroke="#fff" strokeWidth="3" fill="#ffdc99" />
      <path
        d="M0-8v9"
        stroke="#684316"
        strokeLinecap="round"
        strokeWidth="3.5"
      />
      <circle cy="7" r="2" fill="#684316" />
    </g>
  ),
};

function IllustrationField({ id }: { id: string }) {
  return (
    <svg className={styles.field} focusable="false">
      <defs>
        <pattern
          id={id + '-dots'}
          width="16"
          height="16"
          patternUnits="userSpaceOnUse"
        >
          <circle cx="8" cy="8" r=".94" className={styles.fieldDot} />
        </pattern>
        <radialGradient id={id + '-mist'}>
          <stop offset=".08" className={styles.fieldMist} stopOpacity=".72" />
          <stop offset="1" className={styles.fieldMist} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={id + '-dotsFade'}>
          <stop offset=".05" stopColor="white" stopOpacity=".68" />
          <stop offset=".58" stopColor="white" stopOpacity=".36" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </radialGradient>
        <mask id={id + '-dotsMask'}>
          <rect width="100%" height="100%" fill={paint(id, 'dotsFade')} />
        </mask>
      </defs>
      <rect width="100%" height="100%" fill={paint(id, 'mist')} />
      <rect
        width="100%"
        height="100%"
        fill={paint(id, 'dots')}
        mask={paint(id, 'dotsMask')}
      />
    </svg>
  );
}

const positions = [
  { slot: 'left', position: 'translate(132 120)' },
  { slot: 'center', position: 'translate(300 100)' },
  { slot: 'right', position: 'translate(468 80)' },
] as const;

const leftTrace = 'M148 120H192C215 120 213 100 236 100H262';
const rightTrace = 'M338 100H364C387 100 385 80 408 80H452';

export function EntryIllustration({
  scene,
  moving,
}: {
  scene: EntryScene;
  moving: boolean;
}) {
  const id = useId();
  const art = scenes[scene];
  const badge = 'badge' in art ? art.badge : undefined;
  const dimmed = badge !== undefined && badge !== 'add';

  return (
    <div
      className={styles.illustration}
      data-entry-scene={scene}
      aria-hidden="true"
    >
      <IllustrationField id={id} />
      <svg
        className={styles.scene}
        viewBox="40 0 520 200"
        focusable="false"
        data-moving={moving || undefined}
        data-muted={dimmed || undefined}
        data-interrupted={
          badge !== undefined || scene === 'reconnect' || undefined
        }
      >
        <ArtworkDefinitions id={id} />
        <g mask={paint(id, 'veil')}>
          <path
            className={styles.trace}
            d="M40 120H111 M489 80H560"
            opacity=".75"
          />
          <path
            className={styles.trace}
            d="M40 72H53 Q74 72 74 95T96 120H111 M489 80H504Q526 80 526 104T547 128H560"
            opacity=".58"
          />
          <path
            className={styles.trace}
            d="M40 157H80Q97 157 97 140T117 120 M483 80Q503 80 503 60T522 40H560"
            opacity=".32"
          />
          <g className={styles.terminals}>
            <circle cx="74" cy="92" r="3.1" />
            <circle cx="526" cy="109" r="3.1" />
          </g>
        </g>
        <path className={styles.connection} d={leftTrace + ' ' + rightTrace} />
        {moving && (
          <g className={styles.motion}>
            <path
              className={styles.signalTail}
              d={leftTrace}
              pathLength="100"
            />
            <path className={styles.signal} d={leftTrace} pathLength="100" />
            <g className={styles.outbound}>
              <path
                className={styles.signalTail}
                d={rightTrace}
                pathLength="100"
              />
              <path className={styles.signal} d={rightTrace} pathLength="100" />
            </g>
            <g transform="translate(218 55)">
              <use href={'#' + id + '-star'} className={styles.spark} />
            </g>
            <g transform="translate(374 45) scale(.85)">
              <use
                href={'#' + id + '-star'}
                className={styles.goldSpark}
                color="#e6a239"
              />
            </g>
            <g transform="translate(387 147) scale(.57)">
              <use href={'#' + id + '-star'} className={styles.spark} />
            </g>
          </g>
        )}
        {art.parts.map((kind, index) => {
          const { slot, position } = positions[index]!;
          const scale =
            slot === 'center'
              ? scene === 'conversation-unavailable'
                ? 1.15
                : 1
              : kind === 'seed'
                ? 0.48
                : 0.43;
          return (
            <g
              key={slot}
              className={styles.glyph}
              data-slot={slot}
              transform={position + ' scale(' + scale + ')'}
            >
              {glyphs[kind](id)}
            </g>
          );
        })}
        {badge && (
          <g className={styles.badge}>
            {badge === 'caution'
              ? badges.caution(
                  scene === 'conversation-unavailable'
                    ? 'translate(335 125)'
                    : undefined,
                )
              : badges[badge](id)}
          </g>
        )}
      </svg>
    </div>
  );
}

const actionPaths = {
  retry: 'M3 5v6h6m-6 0a9 9 0 1 1 2.85 7.6',
  login: 'M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M3 12h12m-5-5 5 5-5 5',
  swap: 'M4 8h16l-4-4m4 12H4l4 4',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  plus: 'M5 12h14m-7-7v14',
};

export function EntryActionIcon({ name }: { name: keyof typeof actionPaths }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={actionPaths[name]} />
    </svg>
  );
}
