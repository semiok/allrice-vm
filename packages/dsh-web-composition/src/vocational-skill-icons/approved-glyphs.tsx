// Approved 24×24 vectors from AllRice-Skill-Icons.zip (see the design spec).
// Example vectors share the play overlay in VocationalSkillIcon.
import { accent, background, foreground, ink, paper } from './icon-paint';

export const approvedGlyphs = {
  office: (
    <>
      <path
        d="M5 4a2 2 0 0 1 2-2h7l5.5 5.5V20a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M13.5 2v4.5a1.5 1.5 0 0 0 1.5 1.5h4.5"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.5"
      />
      <rect
        x="8.1"
        y="10.7"
        width="8.2"
        height="3.2"
        rx="0.7"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M8.6 16.7h7M8.6 7.7h1.7"
        fill="none"
        stroke={foreground}
        strokeWidth="1.7"
      />
    </>
  ),
  'doc-coauthoring': (
    <>
      <rect
        x="2.3"
        y="6"
        width="11.5"
        height="15"
        rx="2"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="5.5"
        y="2.5"
        width="12"
        height="15"
        rx="2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M8.8 6.8h5.5m-5.5 3.6h2.5"
        fill="none"
        stroke={foreground}
        strokeWidth="1.6"
      />
      <path
        d="m9.2 20.8 1-4.2 8.2-8.2q1.2-1.2 2.5 0l.7.7q1.1 1.2-.1 2.5l-8.2 8.2Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.65"
      />
      <path
        d="m17.1 9.9 3 3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.4"
      />
    </>
  ),
  'web-research': (
    <>
      <circle
        cx="12"
        cy="12"
        r="9.6"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M12 2.4c-6 4.5-6 14.7 0 19.2 6-4.5 6-14.7 0-19.2Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.6"
      />
      <path
        d="M3.2 9.1h17.6M3.2 14.9h17.6"
        fill="none"
        stroke={foreground}
        strokeWidth="1.6"
      />
    </>
  ),
  'research-synthesis': (
    <>
      <path
        d="m2.4 15.5 9.6 5.3 9.6-5.3"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m2.4 11.3 9.6 5.3 9.6-5.3"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M2.4 7.5 12 2.4l9.6 5.1-9.6 5.1Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path d="m9 7.2 3-1.6" fill="none" stroke={paper} strokeWidth="1.5" />
    </>
  ),
  'evidence-ledger-research': (
    <>
      <rect
        x="4"
        y="3"
        width="16"
        height="18"
        rx="2.5"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="4.8"
        y="4"
        width="4"
        height="16"
        rx="1"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M8 4v16M2.6 8H6m-3.4 4H6m-3.4 4H6"
        fill="none"
        stroke={foreground}
        strokeWidth="1.5"
      />
      <path
        d="m10.7 12.7 2.4 2.2 4.2-5.2"
        fill="none"
        stroke={foreground}
        strokeWidth="2.1"
      />
    </>
  ),
  'wechat-research': (
    <>
      <path
        d="M10 15c0 3.5 3.2 6 6.7 5.3l3.4 1-.6-2.6a5.2 5.2 0 0 0 2.1-4.2c0-3-2.6-5.2-6-5.2S10 11.5 10 15Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.6"
      />
      <path
        d="M16.6 9.6c0 3.7-3.6 6.3-7.4 6.3l-1.9-.2-3.8 1.7.7-3.2A5.8 5.8 0 0 1 2 9.6C2 6 5.3 3 9.3 3s7.3 3 7.3 6.6Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="6.7"
        cy="9.2"
        r="1.15"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <circle
        cx="11.5"
        cy="9.2"
        r="1.15"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'browser-research': (
    <>
      <rect
        x="2"
        y="4"
        width="20"
        height="16"
        rx="3"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M3 9V7q0-2 2-2h14q2 0 2 2v2Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path d="M2 9h20" fill="none" stroke={foreground} strokeWidth="1.5" />
      <circle
        cx="5.5"
        cy="6.6"
        r="0.9"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <circle
        cx="8.5"
        cy="6.6"
        r="0.9"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M5.5 12.6h3.2M5.5 16h1.8"
        fill="none"
        stroke={accent}
        strokeWidth="2"
      />
      <path
        d="m11.5 11.7 9 3.5-3.8 1.6-1.7 4.4Z"
        fill={foreground}
        stroke={background}
        strokeWidth="3"
      />
      <path
        d="m11.5 11.7 9 3.5-3.8 1.6-1.7 4.4Z"
        fill={foreground}
        stroke={foreground}
        strokeWidth="1.7"
      />
    </>
  ),
  'skill-creator': (
    <>
      <path
        d="m2.4 18.6 11-11 3 3-11 11Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m9.7 11.4 3.7-3.8 3 3-3.7 3.8Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M18.6 0.9000000000000004q.4 3.8 4.1 4.1q-3.6999999999999997 .4 -4.1 4.1q-.4 -3.8 -4.1 -4.1q3.6999999999999997 -.4 4.1 -4.1Z"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <circle
        cx="12.5"
        cy="3"
        r="1.2"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <circle
        cx="21"
        cy="11.5"
        r="1.2"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M5 2.5q.4 3.4000000000000004 3.7 3.7q-3.3000000000000003 .4 -3.7 3.7q-.4 -3.4000000000000004 -3.7 -3.7q3.3000000000000003 -.4 3.7 -3.7Z"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M17.9 14.2q.4 3.5 3.8 3.8q-3.4 .4 -3.8 3.8q-.4 -3.5 -3.8 -3.8q3.4 -.4 3.8 -3.8Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'frontend-design': (
    <>
      <rect
        x="2"
        y="4"
        width="20"
        height="16"
        rx="3"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M3 9V7q0-2 2-2h14q2 0 2 2v2Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path d="M2 9h20" fill="none" stroke={foreground} strokeWidth="1.5" />
      <circle
        cx="5.5"
        cy="6.6"
        r="0.9"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <circle
        cx="8.5"
        cy="6.6"
        r="0.9"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <rect
        x="5"
        y="11.3"
        width="4.2"
        height="6.3"
        rx="0.7"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <rect
        x="11"
        y="11.3"
        width="8"
        height="3"
        rx="0.7"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M11.8 17h6.5"
        fill="none"
        stroke={foreground}
        strokeWidth="1.6"
      />
    </>
  ),
  'product-requirements': (
    <>
      <rect
        x="4"
        y="3.8"
        width="16"
        height="18"
        rx="2.6"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="8.4"
        y="2"
        width="7.2"
        height="4"
        rx="1.3"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m6.9 11 1.3 1.3L10 10m3 1.3h3.7M7.2 16h9.4"
        fill="none"
        stroke={foreground}
        strokeWidth="1.65"
      />
    </>
  ),
  'project-development': (
    <>
      <rect
        x="2"
        y="4"
        width="20"
        height="16"
        rx="3"
        fill={foreground}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path d="m6 9 3 3-3 3" fill="none" stroke={background} strokeWidth="2" />
      <path d="M12.5 15h4.8" fill="none" stroke={accent} strokeWidth="2.2" />
    </>
  ),
  'competitive-landscape-deck': (
    <>
      <rect
        x="3"
        y="4"
        width="18"
        height="13"
        rx="2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M2 4h20M12 17v3.8m-5 .7h10"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="6.2"
        y="10"
        width="3"
        height="4.8"
        rx="0.5"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <rect
        x="10.6"
        y="7"
        width="3"
        height="7.8"
        rx="0.5"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <rect
        x="15"
        y="8.7"
        width="3"
        height="6.1"
        rx="0.5"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'target-company-research': (
    <>
      <rect
        x="3"
        y="2.5"
        width="12.4"
        height="17.6"
        rx="1.3"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M6.4 6.5h.8m3.4 0h1M6.4 10.4h.8m3.4 0h.6M6.4 14.4h.8M2 20.2h8"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="15.3"
        cy="14.8"
        r="4.8"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m18.8 18.3 3.2 3.2"
        fill="none"
        stroke={foreground}
        strokeWidth="2.4"
      />
      <circle
        cx="15.3"
        cy="14.8"
        r="1.4"
        fill={paper}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'campaign-plan': (
    <>
      <path
        d="m5 13 2 7h3l-1-6"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M4.5 8H9l8-4v14l-8-4H4.5Q2 14 2 11t2.5-3Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M9 8v6l8 4V4Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M20.3 8.7q2.8 2.5 0 4.8"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'brand-topic': (
    <>
      <path
        d="M8.4 17c0-3.2-3.5-4-3.5-8.1A7.1 7.1 0 1 1 19.1 9c0 4.1-3.5 4.8-3.5 8Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M9 20h6m-5 2h4m-2-5v-5L9 9m3 3 3-3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path d="M8.2 6.6 10 5" fill="none" stroke={paper} strokeWidth="1.6" />
    </>
  ),
  'social-content-writing': (
    <>
      <path
        d="M5 17Q4 3 21 2q0 6-4.7 11h-4.1l2.3 1.8Q10 18 5 17Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M2 21 15.2 7.5M9 21h11"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'brand-positioning-pr': (
    <>
      <circle
        cx="11"
        cy="13"
        r="9"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="11"
        cy="13"
        r="5.3"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="11"
        cy="13"
        r="1.8"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <path d="m11 13 7-7" fill="none" stroke={foreground} strokeWidth="1.8" />
      <path
        d="M16.5 7.5V5L20 1.8V4h2.2L19 7.5Z"
        fill={foreground}
        stroke={foreground}
        strokeWidth="1.2"
      />
    </>
  ),
  'growth-campaign-copy': (
    <>
      <path
        d="M9 8H5l-3 5h5m9 2v4l-5 3v-5"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M6 13Q10 3 21.5 2.5 21 14 11 18Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="15.4"
        cy="8.6"
        r="2.3"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.5"
      />
      <path
        d="M7 18q-2 4-5 4 0-4 4-5Z"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'chinese-typography': (
    <>
      <path
        d="M2.6 7V3h4.3M17 3h4.4v4M2.6 17v4H7m10 0h4.4v-4"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M11.5 5.8l1 1.1M6.5 9h11m-2.7 0q-1.4 5.2-8.3 8m2.6-6.4q2.6 4.6 8.4 6.4"
        fill="none"
        stroke={foreground}
        strokeWidth="1.75"
      />
    </>
  ),
  'official-document': (
    <>
      <path
        d="M5 4a2 2 0 0 1 2-2h7l5.5 5.5V20a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M13.5 2v4.5a1.5 1.5 0 0 0 1.5 1.5h4.5"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.5"
      />
      <path
        d="M8.2 8h2m-2 3.5h6m-6 4H11"
        fill="none"
        stroke={foreground}
        strokeWidth="1.6"
      />
      <circle
        cx="17.8"
        cy="17.7"
        r="4.8"
        fill={foreground}
        stroke={background}
        strokeWidth="1.5"
      />
      <path
        d="M17.8 14.7q.4 2.7 3 3q-2.6 .4 -3 3q-.4 -2.7 -3 -3q2.6 -.4 3 -3Z"
        fill={paper}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'plain-language-revision': (
    <>
      <path
        d="M3 14 13.6 3.4Q15 2 16.3 3.3L21 8q1.2 1.2-.1 2.5L10.4 21H8l-5-4.8q-1-1.1 0-2.2Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m8.5 8.5 5.1-5.1Q15 2 16.3 3.3L21 8q1.2 1.2-.1 2.5l-5.2 5.2Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path d="M9 21h13" fill="none" stroke={foreground} strokeWidth="1.8" />
    </>
  ),
  'article-translation': (
    <>
      <rect
        x="2"
        y="3"
        width="13"
        height="13"
        rx="2.5"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M5 7h7M8.5 5.6v1m2 .7q-1.5 4.5-5.2 5.3m1.5-4.2 4.7 4.4"
        fill="none"
        stroke={foreground}
        strokeWidth="1.45"
      />
      <rect
        x="10"
        y="10"
        width="12"
        height="12"
        rx="2.5"
        fill={foreground}
        stroke={background}
        strokeWidth="1.4"
      />
      <path
        d="m13.4 19 2.6-6.2 2.6 6.2m-4.2-1.8h3.3"
        fill="none"
        stroke={background}
        strokeWidth="1.6"
      />
    </>
  ),
  'chinese-briefing': (
    <>
      <rect
        x="3"
        y="4"
        width="18"
        height="13"
        rx="2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M2 4h20M12 17v3.8m-5 .7h10"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="6.1"
        y="7.2"
        width="5.4"
        height="6.5"
        rx="0.9"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M14 8.3h3.7m-3.7 4h2.6"
        fill="none"
        stroke={foreground}
        strokeWidth="1.65"
      />
    </>
  ),
  'antv-infographic': (
    <>
      <path
        d="M10.3 2.4A9.6 9.6 0 1 0 21.6 14h-6.2a3.9 3.9 0 1 1-5.1-5.4Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.65"
      />
      <path
        d="M14 2.4a9 9 0 0 1 7.6 8h-5.5A4.8 4.8 0 0 0 14 8.2Z"
        fill={foreground}
        stroke={foreground}
        strokeWidth="1.5"
      />
    </>
  ),
  'drawio-flowchart': (
    <>
      <path
        d="M12 9v3M5.4 16v-4h13.2v4"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m12 1.7 5.8 4.2-5.8 4.2-5.8-4.2Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="1.5"
        y="15.7"
        width="7.5"
        height="5.8"
        rx="1.4"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="15"
        y="15.7"
        width="7.5"
        height="5.8"
        rx="1.4"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'typeset-pdf': (
    <>
      <path
        d="M5 4a2 2 0 0 1 2-2h7l5.5 5.5V20a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M13.5 2v4.5a1.5 1.5 0 0 0 1.5 1.5h4.5"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.5"
      />
      <rect
        x="1.7"
        y="9.5"
        width="20.6"
        height="10.2"
        rx="2"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M5 17v-5h1.7q2.6 0 1.4 2.4-.3.6-3.1.6m5.7-3v5h1.2c3.2 0 3.2-5 0-5Zm5.7 5v-5h2.8m-2.8 2.6h2"
        fill="none"
        stroke={background}
        strokeWidth="1.28"
      />
    </>
  ),
  'meeting-minutes': (
    <>
      <path
        d="M6 3.3h12q4 0 4 4v7q0 4-4 4h-7L6 21.6v-3.3q-4 0-4-4v-7q0-4 4-4Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M6.4 9.7v2.2m11.2-2.2v2.2"
        fill="none"
        stroke={accent}
        strokeWidth="2"
      />
      <path
        d="M10 7v7.5m4-6v4.5"
        fill="none"
        stroke={foreground}
        strokeWidth="2.1"
      />
    </>
  ),
  'weekly-review': (
    <>
      <rect
        x="2.5"
        y="4.5"
        width="19"
        height="17"
        rx="3"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M3.6 9V7q0-1.5 2-1.5h13q2 0 2 1.5v2Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M3 9h18M7 2.4v4.1m10-4.1v4.1M7.5 15v2.4m4.5-5v5m4.5-3.3v3.3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'spreadsheet-delivery-check': (
    <>
      <rect
        x="2"
        y="3"
        width="18.5"
        height="16.7"
        rx="2.4"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="3"
        y="4"
        width="16.5"
        height="4"
        rx="0.9"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M2.5 8h17.1M7.8 8v11.7M2 13.7h9.5"
        fill="none"
        stroke={foreground}
        strokeWidth="1.55"
      />
      <path
        d="m17 10 5 2v3.7q0 4.4-5 6.7-5-2.3-5-6.7V12Z"
        fill={foreground}
        stroke={background}
        strokeWidth="1.2"
      />
      <path
        d="m14.6 16 1.7 1.7 3.2-3.5"
        fill="none"
        stroke={background}
        strokeWidth="1.65"
      />
    </>
  ),
  'ask-before-acting': (
    <>
      <path
        d="M12 2.5a9.5 8.7 0 1 1-2.5 17L4 21.2l1.2-4.8A9.4 8.6 0 0 1 12 2.5Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M9.3 8.5c0-3.6 5.6-3.5 5.6-.2 0 2.1-2.9 2.1-2.9 4"
        fill="none"
        stroke={ink}
        strokeWidth="2"
      />
      <circle
        cx="12"
        cy="15.5"
        r="1.15"
        fill={ink}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'alphaear-stock': (
    <>
      <path
        d="M4.5 7v14M12 2v15m7.5-12v14"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="2.3"
        y="10.7"
        width="4.4"
        height="7"
        rx="0.7"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="9.8"
        y="5.6"
        width="4.4"
        height="8.5"
        rx="0.7"
        fill={foreground}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="17.3"
        y="8.4"
        width="4.4"
        height="7"
        rx="0.7"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'scientific-analysis': (
    <>
      <path
        d="M9 3v6L3.2 18.8Q2 21 5 21h14q3 0 1.8-2.2L15 9V3Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m7.8 13.1 8.9.9 3.4 6H4Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M7.5 2.7h9m-9.4 11q2-1.5 5 0t5 0"
        fill="none"
        stroke={foreground}
        strokeWidth="1.7"
      />
      <circle
        cx="10"
        cy="17.5"
        r="1"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <circle
        cx="13"
        cy="15.8"
        r="0.7"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'market-data': (
    <>
      <path d="M3 3v17h18" fill="none" stroke={foreground} strokeWidth="1.8" />
      <path
        d="m6 15 5-6 4 3 6-8v13H6Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="m6 15 5-6 4 3 6-8m-4.8.5 4.8-.5-.2 4.7"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'qa-blackbox-testing': (
    <>
      <path
        d="m12 2 9 5v10l-9 5-9-5V7Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m12 12 8-4.5v9l-8 4.4Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="m3 7 9 5 9-5m-9 5v9.7"
        fill="none"
        stroke={foreground}
        strokeWidth="1.6"
      />
      <path
        d="M7.4 6.2 16.5 11"
        fill="none"
        stroke={foreground}
        strokeWidth="1.6"
      />
      <circle
        cx="7.5"
        cy="14.6"
        r="1.45"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'operations-review': (
    <>
      <circle
        cx="11.8"
        cy="12.1"
        r="9.4"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M12 2.7a9.4 9.4 0 0 1 9.2 9.4H12Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M8 8.6V14l4 2.9"
        fill="none"
        stroke={foreground}
        strokeWidth="2"
      />
    </>
  ),
  'business-reconciliation': (
    <>
      <path
        d="M4 2.4 6.7 4l2.7-1.6L12 4l2.6-1.6L17.3 4 20 2.4v19.2L17.3 20l-2.7 1.6L12 20l-2.6 1.6L6.7 20 4 21.6Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M8 9.6h8l-2.3-2.3m2.3 7.1H8l2.3 2.3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'allrice.brand-media': (
    <>
      <rect
        x="2"
        y="3"
        width="17"
        height="15"
        rx="3"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="5"
        y="6"
        width="17"
        height="15"
        rx="3"
        fill={foreground}
        stroke={background}
        strokeWidth="1.15"
      />
      <path
        d="M11.4 9.6v7.8l6.2-3.9Z"
        fill={background}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'agent-team': (
    <>
      <circle
        cx="5.2"
        cy="9.4"
        r="3.1"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <circle
        cx="18.8"
        cy="9.4"
        r="3.1"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <rect
        x="1"
        y="13.5"
        width="22"
        height="6"
        rx="3"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <circle
        cx="12"
        cy="6.8"
        r="4.5"
        fill={foreground}
        stroke={background}
        strokeWidth="1.4"
      />
      <path
        d="M4.7 19q0-6.5 7.3-6.5t7.3 6.5q0 2.4-2.3 2.4H7q-2.3 0-2.3-2.4Z"
        fill={foreground}
        stroke={background}
        strokeWidth="1.5"
      />
    </>
  ),
  subagent: (
    <>
      <path
        d="M12 7v10m-8 0v-5.5h16V17"
        fill="none"
        stroke={foreground}
        strokeWidth="2"
      />
      <rect
        x="7.3"
        y="1.6"
        width="9.4"
        height="7.4"
        rx="2.7"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <circle
        cx="12"
        cy="5.2"
        r="1.5"
        fill={background}
        stroke="none"
        strokeWidth="1.8"
      />
      <rect
        x="0.9"
        y="15.3"
        width="6.2"
        height="6.6"
        rx="1.7"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.3"
      />
      <rect
        x="8.9"
        y="15.3"
        width="6.2"
        height="6.6"
        rx="1.7"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <rect
        x="16.9"
        y="15.3"
        width="6.2"
        height="6.6"
        rx="1.7"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.3"
      />
    </>
  ),
  feishu: (
    <>
      <path
        d="M1 8.1c5 .6 6.6-.8 10-4.2 2.6-2.6 5.8-2.4 8.5-.8C13.3 3.3 12.8 10 7 10.6Z"
        fill="#10BEC7"
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M1 8.1c9.7 5.5 13.8-2.6 22-3.3-2 3.2-2.8 7.3-6.8 10.5-4.5 3.6-10 2.9-10.6 2.3Z"
        fill="#3184EC"
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M4.3 15.1c5.9 3.6 10.6.1 14.7-2.2L9 21c-2 .9-3.4-2.6-4.7-5.9Z"
        fill="#1961C6"
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  notion: (
    <>
      <path
        d="m2.5 3.6 13.3-1.3 5.5 3.9v14.2L7 21.7 2.5 18Z"
        fill={background}
        stroke={ink}
        strokeWidth="1.8"
      />
      <path
        d="M2.8 4 7 7.4l14.2-1.2M7 7.4v14"
        fill="none"
        stroke={ink}
        strokeWidth="1.6"
      />
      <path
        d="M9.5 10.4v-1l3.2-.3 4.2 6.2V9.6l-1.2-.1v-.9l3.5-.3v1l-.9.2v8.7l-2 .3-5-7.3v6.2l1.2.1v.9l-3.3.3v-1l.9-.3v-7Z"
        fill={ink}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  github: (
    <>
      <circle
        cx="12"
        cy="12"
        r="10.5"
        fill={ink}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M6.2 8.1 6 5q1.7 0 3.5 1.3a11 11 0 0 1 5 0Q16.3 5 18 5l-.2 3.1c3.4 4.8.6 8.1-4 8.2 1.2 1.4.9 3.5.9 6.3H9.3v-2.8c-3 .5-3.4-2.5-5.2-3.3 2.5-.4 2.6 2.8 5.2 1.6l.9-1.8c-4.9-.1-7.3-3.6-4-8.2Z"
        fill={background}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  linear: (
    <>
      <circle
        cx="12"
        cy="12"
        r="10.4"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M2 4.3 19.7 22M.4 8.7l14.9 14.9M.1 14l9.9 9.9"
        fill="none"
        stroke={background}
        strokeWidth="1.65"
      />
    </>
  ),
  gmail: (
    <>
      <path
        d="M1.5 6h4.4v14H3a1.5 1.5 0 0 1-1.5-1.5Z"
        fill="#3478E8"
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M22.5 6h-4.4v14H21a1.5 1.5 0 0 0 1.5-1.5Z"
        fill="#19A361"
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M5.9 5 12 9.6 18.1 5v5.7L12 15.3l-6.1-4.6Z"
        fill="#EA4335"
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M1.5 7q0-5 4.4-2v5.7L1.5 7.4Z"
        fill="#C43128"
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M22.5 7q0-5-4.4-2v5.7l4.4-3.3Z"
        fill="#F4AE24"
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'allrice.materials-science': (
    <>
      <path
        d="M12 1.7 21.1 7v10L12 22.3 2.9 17V7Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m12 3 8 4.6-8 4.5L4 7.6Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="m12 12 8.3-4.6v9.3L12 21Z"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M3.2 7 12 12l8.8-5M12 12v9.2"
        fill="none"
        stroke={foreground}
        strokeWidth="1.5"
      />
      <path d="m14.6 13 3.5-2" fill="none" stroke={paper} strokeWidth="1.5" />
      <circle
        cx="6.7"
        cy="14.1"
        r="1.55"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <circle
        cx="11.8"
        cy="7.5"
        r="1.9"
        fill={paper}
        stroke="none"
        strokeWidth="1.8"
      />
      <circle
        cx="11.8"
        cy="7.5"
        r="1"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  qe: (
    <>
      <path
        d="M3.5 7C2-2 21 10 20.5 17S5 15 3.5 7Z"
        fill="none"
        stroke={foreground}
        strokeWidth="1.65"
      />
      <path
        d="M20.5 7C22-2 3 10 3.5 17S19 15 20.5 7Z"
        fill="none"
        stroke={foreground}
        strokeWidth="1.65"
      />
      <circle
        cx="12"
        cy="12"
        r="3"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.4"
      />
    </>
  ),
  lammps: (
    <>
      <path
        d="M5 17l5-7 9 4M10 10l4-7"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="10"
        cy="10"
        r="3.5"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="19"
        cy="14"
        r="2.7"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="5"
        cy="17"
        r="2.7"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="14"
        cy="3"
        r="2"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  pymatgen: (
    <>
      <path
        d="M12 1.7 21.1 7v10L12 22.3 2.9 17V7Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m12 3 8 4.6-8 4.5L4 7.6Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="m12 12 8.3-4.6v9.3L12 21Z"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M3.2 7 12 12l8.8-5M12 12v9.2"
        fill="none"
        stroke={foreground}
        strokeWidth="1.5"
      />
      <path d="m14.6 13 3.5-2" fill="none" stroke={paper} strokeWidth="1.5" />
      <circle
        cx="6.7"
        cy="14.1"
        r="1.55"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  gsas2: (
    <>
      <path
        d="M3 3v17.5h19"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M6 17h2V9h1v8h3V4h.7v13H17v-5h1v5h3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.65"
      />
    </>
  ),
  spectra: (
    <>
      <path
        d="M2 13h3l2.8-9 3.6 16 3.7-12 3 5h4"
        fill="none"
        stroke={foreground}
        strokeWidth="2"
      />
    </>
  ),
  pycalphad: (
    <>
      <path
        d="M3 3v17.5h19"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M6 5q8 22 15 1Q12 18 6 5Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'impedance-py': (
    <>
      <path
        d="M3 3v17.5h19"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M6 17a6 6 0 0 1 12 0l4-7"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="12"
        cy="11"
        r="2"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'sssp-ref': (
    <>
      <path
        d="M4 6v12c0 5 16 5 16 0V6Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M4 6c0-5 16-5 16 0S4 11 4 6Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M4 12c0 4.6 16 4.6 16 0"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M8 13v3h8v-3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.3"
      />
    </>
  ),
  'cod-snapshot': (
    <>
      <g transform="translate(0 .6) scale(.86)">
        <path
          d="M4 6v12c0 5 16 5 16 0V6Z"
          fill={accent}
          stroke={foreground}
          strokeWidth="1.8"
        />
        <path
          d="M4 6c0-5 16-5 16 0S4 11 4 6Z"
          fill={paper}
          stroke={foreground}
          strokeWidth="1.8"
        />
        <path
          d="M4 12c0 4.6 16 4.6 16 0"
          fill="none"
          stroke={foreground}
          strokeWidth="1.8"
        />
      </g>
      <circle
        cx="17.9"
        cy="17.9"
        r="5.8"
        fill={foreground}
        stroke={background}
        strokeWidth="1.4"
      />
      <path
        d="m18 15 2.8 3-2.8 3-2.8-3Z"
        fill={background}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'oqmd-alexandria': (
    <>
      <path
        d="m2.4 15.5 9.6 5.3 9.6-5.3"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m2.4 11.3 9.6 5.3 9.6-5.3"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M2.4 7.5 12 2.4l9.6 5.1-9.6 5.1Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path d="m9 7.2 3-1.6" fill="none" stroke={paper} strokeWidth="1.5" />
      <path
        d="M11.7 7.8h3m-1.5-1.5v3"
        fill="none"
        stroke={ink}
        strokeWidth="1.3"
      />
    </>
  ),
  'materials-tdb': (
    <>
      <path
        d="M9 13V5a3 3 0 0 1 6 0v8a5 5 0 1 1-6 0Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="12"
        cy="17"
        r="2.5"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M12 17V8m6-4h3m-3 4h2m-2 4h3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'mp-proxy': (
    <>
      <g transform="translate(0 .6) scale(.86)">
        <path
          d="M4 6v12c0 5 16 5 16 0V6Z"
          fill={accent}
          stroke={foreground}
          strokeWidth="1.8"
        />
        <path
          d="M4 6c0-5 16-5 16 0S4 11 4 6Z"
          fill={paper}
          stroke={foreground}
          strokeWidth="1.8"
        />
        <path
          d="M4 12c0 4.6 16 4.6 16 0"
          fill="none"
          stroke={foreground}
          strokeWidth="1.8"
        />
      </g>
      <circle
        cx="17.9"
        cy="17.9"
        r="5.8"
        fill={foreground}
        stroke={background}
        strokeWidth="1.4"
      />
      <path
        d="m16 20 4-4h-4m4 0v4"
        fill="none"
        stroke={background}
        strokeWidth="1.45"
      />
    </>
  ),
  'mace-mp0-small': (
    <>
      <path
        d="M12 3 4 9l3.1 10h10L20 9 12 3v9M4 9l8 3 8-3M7.1 19l5-7 5 7"
        fill="none"
        stroke={foreground}
        strokeWidth="1.5"
      />
      <circle
        cx="12"
        cy="3"
        r="2.2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.45"
      />
      <circle
        cx="4"
        cy="9"
        r="2.2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.45"
      />
      <circle
        cx="7"
        cy="19"
        r="2.2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.45"
      />
      <circle
        cx="17"
        cy="19"
        r="2.2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.45"
      />
      <circle
        cx="20"
        cy="9"
        r="2.2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.45"
      />
      <circle
        cx="12"
        cy="12"
        r="3"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.45"
      />
    </>
  ),
  'mattersim-1m': (
    <>
      <rect
        x="5"
        y="5"
        width="14"
        height="14"
        rx="3"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="9"
        y="9"
        width="6"
        height="6"
        rx="1"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  chgnet: (
    <>
      <path
        d="M5 17l5-7 9 4M10 10l4-7"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="10"
        cy="10"
        r="3.5"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="19"
        cy="14"
        r="2.7"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="5"
        cy="17"
        r="2.7"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="14"
        cy="3"
        r="2"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M18 4h4m-2-2v4M2 6h3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'mat-qe-dft-convergence': (
    <>
      <path
        d="M3 3v17.5h19"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M6 4Q7 17 21 17"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M7 16.8h2m3 0h2m3 0h2"
        fill="none"
        stroke={accent}
        strokeWidth="1.8"
      />
    </>
  ),
  'mat-lammps-elastic-md': (
    <>
      <path
        d="M2 7v10m20-10v10M2 12h3l2-7 3 14 4-14 3 14 2-7h3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'mat-mlip-mace-chgnet': (
    <>
      <g transform="translate(0 .6) scale(.86)">
        <path
          d="M12 3 4 9l3.1 10h10L20 9 12 3v9M4 9l8 3 8-3M7.1 19l5-7 5 7"
          fill="none"
          stroke={foreground}
          strokeWidth="1.5"
        />
        <circle
          cx="12"
          cy="3"
          r="2.2"
          fill={paper}
          stroke={foreground}
          strokeWidth="1.45"
        />
        <circle
          cx="4"
          cy="9"
          r="2.2"
          fill={paper}
          stroke={foreground}
          strokeWidth="1.45"
        />
        <circle
          cx="7"
          cy="19"
          r="2.2"
          fill={paper}
          stroke={foreground}
          strokeWidth="1.45"
        />
        <circle
          cx="17"
          cy="19"
          r="2.2"
          fill={paper}
          stroke={foreground}
          strokeWidth="1.45"
        />
        <circle
          cx="20"
          cy="9"
          r="2.2"
          fill={paper}
          stroke={foreground}
          strokeWidth="1.45"
        />
        <circle
          cx="12"
          cy="12"
          r="3"
          fill={accent}
          stroke={foreground}
          strokeWidth="1.45"
        />
      </g>
      <circle
        cx="17.9"
        cy="17.9"
        r="5.8"
        fill={foreground}
        stroke={background}
        strokeWidth="1.4"
      />
      <path
        d="M18 14.1q.4 3.6 3.9 3.9q-3.5 .4 -3.9 3.9q-.4 -3.6 -3.9 -3.9q3.5 -.4 3.9 -3.9Z"
        fill={background}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'mat-pymatgen-analysis': (
    <>
      <g transform="translate(0 .6) scale(.86)">
        <path
          d="M12 1.7 21.1 7v10L12 22.3 2.9 17V7Z"
          fill={paper}
          stroke={foreground}
          strokeWidth="1.8"
        />
        <path
          d="m12 3 8 4.6-8 4.5L4 7.6Z"
          fill={accent}
          stroke="none"
          strokeWidth="1.8"
        />
        <path
          d="m12 12 8.3-4.6v9.3L12 21Z"
          fill={foreground}
          stroke="none"
          strokeWidth="1.8"
        />
        <path
          d="M3.2 7 12 12l8.8-5M12 12v9.2"
          fill="none"
          stroke={foreground}
          strokeWidth="1.5"
        />
        <path d="m14.6 13 3.5-2" fill="none" stroke={paper} strokeWidth="1.5" />
        <circle
          cx="6.7"
          cy="14.1"
          r="1.55"
          fill={accent}
          stroke="none"
          strokeWidth="1.8"
        />
      </g>
      <circle
        cx="17.9"
        cy="17.9"
        r="5.8"
        fill={foreground}
        stroke={background}
        strokeWidth="1.4"
      />
      <path
        d="m15.7 18 1.5 1.5 2.9-3.3"
        fill="none"
        stroke={background}
        strokeWidth="1.6"
      />
    </>
  ),
  'mat-ase-structures': (
    <>
      <path
        d="m12 2 9 5v10l-9 5-9-5V7Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m12 12 8-4.5v9l-8 4.4Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="m3 7 9 5 9-5m-9 5v9.7"
        fill="none"
        stroke={foreground}
        strokeWidth="1.6"
      />
      <path
        d="m3 12 9 5 9-5M7.5 9.5v10m9-10v10"
        fill="none"
        stroke={foreground}
        strokeWidth="1.35"
      />
    </>
  ),
  'mat-offline-refdb-verify': (
    <>
      <g transform="translate(0 .6) scale(.86)">
        <path
          d="M4 6v12c0 5 16 5 16 0V6Z"
          fill={accent}
          stroke={foreground}
          strokeWidth="1.8"
        />
        <path
          d="M4 6c0-5 16-5 16 0S4 11 4 6Z"
          fill={paper}
          stroke={foreground}
          strokeWidth="1.8"
        />
        <path
          d="M4 12c0 4.6 16 4.6 16 0"
          fill="none"
          stroke={foreground}
          strokeWidth="1.8"
        />
      </g>
      <circle
        cx="17.9"
        cy="17.9"
        r="5.8"
        fill={foreground}
        stroke={background}
        strokeWidth="1.4"
      />
      <path
        d="m15.7 18 1.5 1.5 2.9-3.3"
        fill="none"
        stroke={background}
        strokeWidth="1.6"
      />
    </>
  ),
  'mat-xrd-phase-rietveld': (
    <>
      <g transform="translate(0 .6) scale(.86)">
        <path
          d="M3 3v17.5h19"
          fill="none"
          stroke={foreground}
          strokeWidth="1.8"
        />
        <path
          d="M6 17h2V9h1v8h3V4h.7v13H17v-5h1v5h3"
          fill="none"
          stroke={foreground}
          strokeWidth="1.65"
        />
      </g>
      <circle
        cx="17.9"
        cy="17.9"
        r="5.8"
        fill={foreground}
        stroke={background}
        strokeWidth="1.4"
      />
      <path
        d="m15.7 18 1.5 1.5 2.9-3.3"
        fill="none"
        stroke={background}
        strokeWidth="1.6"
      />
    </>
  ),
  'mat-raman-spectroscopy': (
    <>
      <path
        d="M3 3v17.5h19"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M6 18Q10 17 12 4Q14 17 21 18Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M6 17Q10 16 12 4Q14 17 21 17"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'mat-pycalphad-phase-diagram': (
    <>
      <path
        d="M3 3v17.5h19"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M6 17Q7 6 14 6t7 11Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M14 6v11M8 11h12"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'mat-eis-impedance-fit': (
    <>
      <rect
        x="5"
        y="4"
        width="14"
        height="6"
        rx="1.3"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M2 13V7h3m14 0h3v6M2 13v4h8m0-3v6m4-6v6m0-3h8v-4"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'citation-l1-doi': (
    <>
      <path
        d="M12 2 21 6v6q0 6-9 10-9-4-9-10V6Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path d="m7.5 12 3 3 6-7" fill="none" stroke={ink} strokeWidth="2.1" />
    </>
  ),
  'numeric-recompute': (
    <>
      <rect
        x="4"
        y="2"
        width="16"
        height="20"
        rx="2.5"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <rect
        x="7"
        y="5"
        width="10"
        height="4"
        rx="1"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M7 13h3m-1.5-1.5v3M14 13h3M7 18h3m4-1h3m-3 2h3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.45"
      />
    </>
  ),
  'scientific-fidelity': (
    <>
      <g transform="translate(0 .6) scale(.86)">
        <path
          d="M2 13h3l2.8-9 3.6 16 3.7-12 3 5h4"
          fill="none"
          stroke={foreground}
          strokeWidth="2"
        />
      </g>
      <circle
        cx="17.9"
        cy="17.9"
        r="5.8"
        fill={foreground}
        stroke={background}
        strokeWidth="1.4"
      />
      <path
        d="m15.7 18 1.5 1.5 2.9-3.3"
        fill="none"
        stroke={background}
        strokeWidth="1.6"
      />
    </>
  ),
  'example-mat01-qe': (
    <>
      <path
        d="M3.5 7C2-2 21 10 20.5 17S5 15 3.5 7Z"
        fill="none"
        stroke={foreground}
        strokeWidth="1.65"
      />
      <path
        d="M20.5 7C22-2 3 10 3.5 17S19 15 20.5 7Z"
        fill="none"
        stroke={foreground}
        strokeWidth="1.65"
      />
      <circle
        cx="12"
        cy="12"
        r="3"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.4"
      />
    </>
  ),
  'example-mat05-lammps': (
    <>
      <path
        d="M5 17l5-7 9 4M10 10l4-7"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="10"
        cy="10"
        r="3.5"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="19"
        cy="14"
        r="2.7"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="5"
        cy="17"
        r="2.7"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="14"
        cy="3"
        r="2"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'example-mat11-pymatgen': (
    <>
      <path
        d="M12 1.7 21.1 7v10L12 22.3 2.9 17V7Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m12 3 8 4.6-8 4.5L4 7.6Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="m12 12 8.3-4.6v9.3L12 21Z"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M3.2 7 12 12l8.8-5M12 12v9.2"
        fill="none"
        stroke={foreground}
        strokeWidth="1.5"
      />
      <path d="m14.6 13 3.5-2" fill="none" stroke={paper} strokeWidth="1.5" />
      <circle
        cx="6.7"
        cy="14.1"
        r="1.55"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  'example-mat18-xrd': (
    <>
      <path
        d="M3 3v17.5h19"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M6 17h2V9h1v8h3V4h.7v13H17v-5h1v5h3"
        fill="none"
        stroke={foreground}
        strokeWidth="1.65"
      />
    </>
  ),
  'example-mat20-raman': (
    <>
      <path
        d="M3 3v17.5h19"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M6 18Q10 17 12 4Q14 17 21 18Z"
        fill={accent}
        stroke="none"
        strokeWidth="1.8"
      />
      <path
        d="M6 17Q10 16 12 4Q14 17 21 17"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  'example-mat08-mlip': (
    <>
      <path
        d="M12 3 4 9l3.1 10h10L20 9 12 3v9M4 9l8 3 8-3M7.1 19l5-7 5 7"
        fill="none"
        stroke={foreground}
        strokeWidth="1.5"
      />
      <circle
        cx="12"
        cy="3"
        r="2.2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.45"
      />
      <circle
        cx="4"
        cy="9"
        r="2.2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.45"
      />
      <circle
        cx="7"
        cy="19"
        r="2.2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.45"
      />
      <circle
        cx="17"
        cy="19"
        r="2.2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.45"
      />
      <circle
        cx="20"
        cy="9"
        r="2.2"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.45"
      />
      <circle
        cx="12"
        cy="12"
        r="3"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.45"
      />
    </>
  ),
  _puzzle: (
    <>
      <path
        d="M3 4h6a3 3 0 1 1 6 0h5v6a3 3 0 1 0 0 6v5h-6a3 3 0 1 0-6 0H3v-6a3 3 0 1 0 0-6Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  _compass: (
    <>
      <circle
        cx="12"
        cy="12"
        r="10"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m17 7-3 7-7 3 3-7Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="12"
        cy="12"
        r="1.2"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  _gem: (
    <>
      <path
        d="M2 9 7 4h10l5 5-10 12Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M2 9h20M12 4 8.5 9 12 21l3.5-12Z"
        fill="none"
        stroke={foreground}
        strokeWidth="1.45"
      />
    </>
  ),
  _pin: (
    <>
      <path
        d="M5 5q0-3 3-3h8q3 0 3 3v16l-7-4-7 4Z"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="M12 4q.4 4.7 5 5q-4.6 .4 -5 5q-.4 -4.7 -5 -5q4.6 -.4 5 -5Z"
        fill={foreground}
        stroke="none"
        strokeWidth="1.8"
      />
    </>
  ),
  _branch: (
    <>
      <path
        d="M6 5v14m0-4C6 9 18 16 18 5"
        fill="none"
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="6"
        cy="5"
        r="2.7"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="6"
        cy="19"
        r="2.7"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <circle
        cx="18"
        cy="5"
        r="2.7"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  _mail: (
    <>
      <rect
        x="2"
        y="4"
        width="20"
        height="16"
        rx="3"
        fill={paper}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path
        d="m3 6 9 7 9-7"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
    </>
  ),
  _flag: (
    <>
      <path
        d="M4 4c6-5 10 4 16 0v11c-7 4-10-5-16 0Z"
        fill={accent}
        stroke={foreground}
        strokeWidth="1.8"
      />
      <path d="M4 4v18" fill="none" stroke={foreground} strokeWidth="1.8" />
    </>
  ),
};
