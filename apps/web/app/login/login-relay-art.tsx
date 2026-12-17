import type { CSSProperties } from 'react';
import { AllriceMark } from '../../components/allrice-mark';

// Approved narrow-screen brand artwork, independent of the login and tenant.
const relays = [
  {
    x: 80,
    y: 42,
    radius: 23,
    paper: '#dbe9fb',
    ink: '#233d60',
    grain: '#88b6f1',
    ray: '#6798d5',
    travel: '0s',
    beat: '-0.46s',
    path: 'M80 42 H108 Q130 42 130 63 V65 Q130 80 148 80 H184',
  },
  {
    x: 307,
    y: 136,
    radius: 23,
    paper: '#d3ede1',
    ink: '#18473d',
    grain: '#77d3ae',
    ray: '#50ad91',
    travel: '-8.25s',
    beat: '-7.66s',
    path: 'M208 100 H241 Q260 100 260 119 Q260 136 281 136 H307',
  },
  {
    x: 52,
    y: 137,
    radius: 20,
    paper: '#e7e1f9',
    ink: '#3a3063',
    grain: '#b2a0f9',
    ray: '#a08ada',
    travel: '-4.8s',
    beat: '-5.26s',
    path: 'M52 137 H76 Q98 137 98 118 Q98 100 119 100 H184',
  },
  {
    x: 335,
    y: 43,
    radius: 20,
    paper: '#fbe1ca',
    ink: '#5f3523',
    grain: '#f7a269',
    ray: '#e79763',
    travel: '-3.45s',
    beat: '-2.86s',
    path: 'M208 80 H270 Q291 80 291 62 Q291 43 311 43 H335',
  },
] as const;

export function LoginRelayArt() {
  return (
    <div className="auth-relay-art" aria-hidden="true">
      <svg className="auth-relay-circuits" viewBox="0 0 390 180" fill="none">
        <defs>
          <linearGradient id="auth-relay-edge">
            <stop stopColor="white" stopOpacity="0" />
            <stop offset=".23" stopColor="white" />
            <stop offset=".77" stopColor="white" />
            <stop offset="1" stopColor="white" stopOpacity="0" />
          </linearGradient>
          <mask id="auth-relay-fade">
            <rect width="390" height="180" fill="url(#auth-relay-edge)" />
          </mask>
        </defs>
        <g mask="url(#auth-relay-fade)" stroke="#cbd4df" strokeWidth="1.25">
          <path d="M0 42 H80 M0 137 H52 M307 136 H390 M335 43 H390" />
          <path
            d="M0 73 H32 Q50 73 50 56 Q50 42 69 42 M311 136 Q336 136 336 119 Q336 104 354 104 H390"
            opacity=".68"
          />
        </g>
        {relays.map(({ path, ray, travel }) => (
          <g key={path} style={{ '--relay-travel': travel } as CSSProperties}>
            <path d={path} stroke="#c6cfdc" strokeWidth="1.3" />
            <path
              className="auth-relay-shuttle auth-relay-streak"
              d={path}
              stroke={ray}
              strokeWidth="2.2"
              pathLength="100"
            />
            <path
              className="auth-relay-shuttle auth-relay-pearl"
              d={path}
              stroke={ray}
              strokeWidth="6.25"
              pathLength="100"
            />
          </g>
        ))}
        {relays.map(({ x, y, radius, paper, ink, grain, beat }) => {
          const inset = radius - 3;
          return (
            <g
              key={x}
              transform={`translate(${x} ${y})`}
              style={{ '--relay-beat': beat } as CSSProperties}
            >
              <g className="auth-relay-node">
                <circle
                  r={radius}
                  fill="white"
                  stroke="#273544"
                  strokeOpacity=".058"
                />
                <g
                  transform={`translate(${-inset} ${-inset}) scale(${inset / 64})`}
                >
                  <circle cx="64" cy="64" r="64" fill={paper} />
                  <g className="auth-relay-rice">
                    <path
                      d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z"
                      fill={ink}
                    />
                    <path
                      d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z"
                      fill={grain}
                    />
                  </g>
                  <g className="auth-relay-orbit">
                    <path
                      d="M9 64 A55 55 0 0 1 64 9"
                      stroke={ink}
                      strokeWidth="7"
                      strokeLinecap="round"
                    />
                    <circle cx="80" cy="11.5" r="4" fill={grain} />
                  </g>
                </g>
              </g>
            </g>
          );
        })}
      </svg>
      <span className="auth-relay-hub">
        <AllriceMark size={28} />
      </span>
    </div>
  );
}
