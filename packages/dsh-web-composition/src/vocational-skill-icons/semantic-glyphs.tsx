import { accent, background, paper } from './icon-paint';

// Shared 24×24 artboard, with the round 1.8 outline inherited from the renderer.
export const semanticGlyphs = {
  // Legal and compliance
  'contract-review': (
    <>
      <path d="M13.5 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l4 4v4" fill={paper} />
      <path d="M13 3v4h4M7.5 10h5M7.5 13.5h3" strokeWidth="1.5" />
      <path
        d="M17.2 12.2 22 14v3.2c0 2-2 3.8-4.8 5-2.8-1.2-4.8-3-4.8-5V14z"
        fill={accent}
      />
      <path d="m15.2 17.4 1.3 1.3 2.6-2.7" strokeWidth="1.5" />
    </>
  ),
  'legal-scales': (
    <>
      <path d="M12 3v17M7 21h10M4 6h16" />
      <path
        d="m5.5 6-4 8a4 4 0 0 0 8 0zm13 0-4 8a4 4 0 0 0 8 0z"
        fill={accent}
      />
      <circle cx="12" cy="5.8" r="1.7" fill={paper} strokeWidth="1.4" />
    </>
  ),
  signature: (
    <>
      <path d="M4 17q2.9-8.5 5.5-8.5c2.7 0-2.2 9.1.7 9.1 1.5 0 2.5-2 3.7-2s.3 2.6 2.6 1.1" />
      <path d="m12.5 11.5 1-3.8 5-5q1-1 2 0l1 1q1 1 0 2l-5 5z" fill={accent} />
      <path d="m17.6 3.7 2.7 2.7M3 21h18" strokeWidth="1.5" />
    </>
  ),
  'compliance-stamp': (
    <>
      <path
        d="M7 16v-2l3.2-3.1L9 7a3 3 0 1 1 6 0l-1.2 3.9L17 14v2"
        fill={accent}
      />
      <rect x="4" y="15" width="16" height="4" rx="1.5" fill={paper} />
      <path d="M7 22h10M10 17h4" strokeWidth="1.5" />
    </>
  ),
  'case-folder': (
    <>
      <path
        d="M2.7 8V6a2 2 0 0 1 2-2H9l2.5 2.5h7.8a2 2 0 0 1 2 2V10"
        fill={paper}
      />
      <path
        d="M2.7 9.5h18.6v8.7a1.8 1.8 0 0 1-1.8 1.8h-15a1.8 1.8 0 0 1-1.8-1.8Z"
        fill={accent}
      />
      <path d="M9 13h6v3H9z" fill={paper} strokeWidth="1.4" />
    </>
  ),

  // Social, marketing and publishing
  'viral-trend': (
    <>
      <path
        d="M12.7 2.7c.7 4-1.2 5.3-2.7 6.5-.9-1.5-1.2-2.5-1.1-3.6-1.5 2.4-4.8 5.5-4.8 9.2a7.9 7.9 0 0 0 15.8 0c0-4.8-4.1-8.9-7.2-12.1Z"
        fill={accent}
      />
      <path d="m8 16 3-3 2.5 2 3.4-4M14 11h3v3" strokeWidth="1.5" />
    </>
  ),
  'social-share': (
    <>
      <path d="m7.5 11 9-5.3m-9 7.3 9 5.3" />
      <circle cx="5.5" cy="12" r="3" fill={paper} />
      <circle cx="18.5" cy="4.8" r="3" fill={accent} />
      <circle cx="18.5" cy="19.2" r="3" fill={accent} />
    </>
  ),
  'hashtag-topic': (
    <>
      <path
        d="M20.5 13.7v2.2a2.8 2.8 0 0 1-2.8 2.8H11l-4.8 3v-3H5.7A2.7 2.7 0 0 1 3 16V6a2.7 2.7 0 0 1 2.7-2.7h11.9A2.9 2.9 0 0 1 20.5 6"
        fill={paper}
      />
      <path d="m10.5 7-1.4 9m5.4-9-1.4 9M7.5 10h9m-9.5 3h9" strokeWidth="1.5" />
      <circle cx="20.1" cy="9.7" r="2.4" fill={accent} strokeWidth="1.4" />
    </>
  ),
  'audience-insights': (
    <>
      <circle cx="8.2" cy="7" r="2.7" fill={accent} />
      <path d="M2.6 17v-1.4a5.6 5.6 0 0 1 9.6-3.9" />
      <path
        d="M14 7a2.6 2.6 0 0 1 4.7 1.5M12 20.5h9.5M13 17.3l2.4-2.7 2.3 1.5 3.3-4.2"
        strokeWidth="1.5"
      />
      <path d="M18.5 12H21v2.6" strokeWidth="1.5" />
    </>
  ),
  'content-calendar': (
    <>
      <rect x="3" y="5.2" width="18" height="15.5" rx="2.7" fill={paper} />
      <path d="M7.5 3v4.5M16.5 3v4.5M3.5 10h17" />
      <path d="M7 13.3h4v4H7z" fill={accent} strokeWidth="1.4" />
      <path d="M14.3 13.6H18m-3.7 3.5H18" strokeWidth="1.5" />
    </>
  ),
  livestream: (
    <>
      <rect x="2.6" y="5" width="18.8" height="14" rx="2.5" fill={paper} />
      <path d="m10 8.6 5.3 3.4-5.3 3.4Z" fill={accent} strokeWidth="1.5" />
      <circle cx="18.8" cy="5.1" r="2.6" fill={accent} strokeWidth="1.4" />
    </>
  ),

  // Hiring and people operations
  'resume-screening': (
    <>
      <rect x="3.6" y="2.6" width="13.5" height="18.8" rx="2.3" fill={paper} />
      <circle cx="8.7" cy="8" r="1.8" fill={accent} strokeWidth="1.4" />
      <path d="M6.4 13.2c0-3 4.6-3 4.6 0M6.7 17.5h4.1" strokeWidth="1.5" />
      <circle cx="17.4" cy="15.8" r="3.6" fill={accent} />
      <path d="m20 18.4 2.1 2.1" />
    </>
  ),
  'talent-search': (
    <>
      <circle cx="10.5" cy="10.5" r="7.2" fill={paper} />
      <circle cx="10.5" cy="8.7" r="2" fill={accent} strokeWidth="1.4" />
      <path d="M7.2 14c.2-3.2 6.4-3.2 6.6 0m2 1.8 4.2 4.2" strokeWidth="1.7" />
    </>
  ),
  interview: (
    <>
      <path
        d="M4 5h10a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H7l-4 3V7q0-2 1-2Z"
        fill={accent}
      />
      <path
        d="M9 16v1.2a2 2 0 0 0 2 2h6.5l3.5 2.3V11.8a2 2 0 0 0-2-2h-.5"
        fill={paper}
      />
      <path d="M6.4 9h6.2m.3 7h4.8" strokeWidth="1.5" />
    </>
  ),
  'org-chart': (
    <>
      <path d="M12 8v5M5 16v-3h14v3M12 13v3" strokeWidth="1.5" />
      <rect x="8.4" y="3" width="7.2" height="5.3" rx="1.5" fill={accent} />
      <rect x="2.2" y="16" width="5.6" height="5" rx="1.4" fill={paper} />
      <rect x="9.2" y="16" width="5.6" height="5" rx="1.4" fill={paper} />
      <rect x="16.2" y="16" width="5.6" height="5" rx="1.4" fill={paper} />
    </>
  ),
  onboarding: (
    <>
      <path d="M5 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v5M3 21h16" />
      <path d="m7 3 6.5 2v16L7 19z" fill={accent} />
      <path d="M16 14h6m-3-3 3 3-3 3" strokeWidth="1.5" />
    </>
  ),
  training: (
    <>
      <path d="m2 9.3 10-5.1 10 5.1-10 5.2z" fill={accent} />
      <path d="M6.3 12v4.5q5.7 4.2 11.4 0V12M21.5 10v6.5" strokeWidth="1.5" />
      <circle cx="21.5" cy="17.8" r="1.3" fill={paper} strokeWidth="1.4" />
    </>
  ),

  // Customer support
  'support-headset': (
    <>
      <path d="M3.5 13V11a8.5 8.5 0 0 1 17 0v4.5a4 4 0 0 1-4 4H14" />
      <rect x="2.6" y="11.2" width="4.5" height="6.6" rx="2.1" fill={accent} />
      <rect x="16.9" y="11.2" width="4.5" height="6.6" rx="2.1" fill={accent} />
      <rect
        x="10.3"
        y="18.1"
        width="4.6"
        height="2.8"
        rx="1.4"
        fill={paper}
        strokeWidth="1.4"
      />
    </>
  ),
  'support-ticket': (
    <>
      <path
        d="M2.8 5.8h18.4v4c-3 0-3 4.4 0 4.4v4H2.8v-4c3 0 3-4.4 0-4.4z"
        fill={accent}
      />
      <path d="M14.5 6v2m0 3v2m0 3v2M7.6 11h3.7m-3.7 3h2.6" strokeWidth="1.5" />
    </>
  ),
  'message-queue': (
    <>
      <path
        d="M19 7.2h1.1a1.8 1.8 0 0 1 1.8 1.8v7.3a1.8 1.8 0 0 1-1.8 1.8h-1v3l-4.5-3h-5a1.8 1.8 0 0 1-1.8-1.8v-1"
        fill={accent}
      />
      <path
        d="M4 3.8h12.2a1.8 1.8 0 0 1 1.8 1.8v7a1.8 1.8 0 0 1-1.8 1.8H7.7l-4 2.9v-3a1.8 1.8 0 0 1-1.5-1.7v-7A1.8 1.8 0 0 1 4 3.8Z"
        fill={paper}
      />
      <path d="M6 8h8m-8 3h5" strokeWidth="1.5" />
    </>
  ),
  'feedback-rating': (
    <>
      <path
        d="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-7.5L6 21v-4H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"
        fill={paper}
      />
      <path
        d="m12 6.7 1.3 2.5 2.8.4-2 2 .4 2.8L12 13l-2.5 1.4.4-2.8-2-2 2.8-.4z"
        fill={accent}
        strokeWidth="1.4"
      />
    </>
  ),
  'service-clock': (
    <>
      <path
        d="M13.4 4.4A7.2 7.2 0 0 0 3 11v3M3 10h3.8v6H4q-1 0-1-1z"
        fill={accent}
      />
      <circle cx="15.8" cy="14.3" r="6.2" fill={paper} />
      <path d="M15.8 10.8v3.7l2.5 1.5" strokeWidth="1.5" />
    </>
  ),

  // Supply chain and logistics
  warehouse: (
    <>
      <path d="M3 10 12 3l9 7v11H3z" fill={accent} />
      <path d="M7 21V11h10v10z" fill={paper} />
      <path d="M7 14.4h10M7 17.7h10" strokeWidth="1.5" />
    </>
  ),
  parcel: (
    <>
      <path d="M12 2.5 21 7v10l-9 4.5L3 17V7z" fill={paper} />
      <path d="m3 7 9 4.6L21 7m-9 4.6v9.9M7.5 4.7l9.2 4.6v4" />
      <path d="m16.8 16.8 2-1v2l-2 1z" fill={accent} strokeWidth="1.4" />
    </>
  ),
  delivery: (
    <>
      <path d="M14 7h4l3.5 4.4V17H3V6h11z" fill={paper} />
      <path d="M14 7v6h7.5M3 12h11" strokeWidth="1.5" />
      <circle cx="7.3" cy="17.8" r="2.7" fill={accent} />
      <circle cx="17.5" cy="17.8" r="2.7" fill={accent} />
    </>
  ),
  inventory: (
    <>
      <path d="M3 3v18m18-18v18M3 12h18M3 20h18" />
      <rect
        x="6"
        y="5.5"
        width="6"
        height="6.5"
        rx="1"
        fill={accent}
        strokeWidth="1.5"
      />
      <path
        d="M15.5 7.2h3V12h-3zM6.5 15h4.2v5H6.5zM13.5 15.6H18V20h-4.5z"
        fill={paper}
        strokeWidth="1.5"
      />
    </>
  ),
  barcode: (
    <>
      <path d="M2.8 7V4.8H7m10 0h4.2V7m0 10v2.2H17m-10 0H2.8V17" />
      <path
        d="M6.6 8.3v7.3m3.2-7.3v7.3m3.7-7.3v7.3m3.8-7.3v7.3"
        strokeWidth="1.5"
      />
      <path d="M3 12h18" stroke={accent} strokeWidth="1.6" />
    </>
  ),
  'supplier-chain': (
    <>
      <path d="M12 7v4M6 16v-5h12v5" strokeWidth="1.5" />
      <path d="m12 2 3.7 1.8v4L12 9.6 8.3 7.8v-4z" fill={accent} />
      <path
        d="m6 14 3.7 1.8v4L6 21.6l-3.7-1.8v-4Zm12 0 3.7 1.8v4L18 21.6l-3.7-1.8v-4Z"
        fill={paper}
      />
    </>
  ),

  // Databases, APIs and source control
  database: (
    <>
      <path
        d="M4.5 6.6v10.8c0 2 3.4 3.6 7.5 3.6s7.5-1.6 7.5-3.6V6.6"
        fill={paper}
      />
      <ellipse cx="12" cy="6.5" rx="7.5" ry="3.5" fill={accent} />
      <path d="M4.5 12c0 2 3.4 3.7 7.5 3.7s7.5-1.7 7.5-3.7" strokeWidth="1.5" />
    </>
  ),
  api: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.5" fill={paper} />
      <path
        d="m8.2 9.5-2.5 2.5 2.5 2.5m7.6-5 2.5 2.5-2.5 2.5M13.4 8.8l-2.8 6.4"
        strokeWidth="1.5"
      />
      <path d="M8.5 4h7" stroke={accent} />
    </>
  ),
  'git-merge': (
    <>
      <path d="M6 6v12m12-12c0 7-2.5 9-9 9" />
      <circle cx="6" cy="5" r="2.6" fill={accent} />
      <circle cx="6" cy="19" r="2.6" fill={paper} />
      <circle cx="18" cy="5" r="2.6" fill={accent} />
    </>
  ),
  'git-pull-request': (
    <>
      <path d="M6 7.5v9M18 16.2v-4.3c0-4.3-2.1-6.6-5.5-6.6m1.7-2.4-2.5 2.4 2.5 2.5" />
      <circle cx="6" cy="5" r="2.5" fill={accent} />
      <circle cx="6" cy="19" r="2.5" fill={paper} />
      <circle cx="18" cy="19" r="2.5" fill={accent} />
    </>
  ),
  server: (
    <>
      <rect x="3" y="3.4" width="18" height="7" rx="2" fill={accent} />
      <rect x="3" y="13.6" width="18" height="7" rx="2" fill={paper} />
      <path d="M7 6.9h1m3 0h6M7 17.1h1m3 0h6" strokeWidth="1.5" />
    </>
  ),
  'cloud-sync': (
    <>
      <path
        d="M7 17.5H6.2a4 4 0 0 1-.7-7.9 6.3 6.3 0 0 1 12-1 4.5 4.5 0 0 1 2.1 8.5"
        fill={paper}
      />
      <path
        d="M9.2 15a3.4 3.4 0 0 1 5.9-.7L17 16m0-3v3h-3m1 2.6a3.4 3.4 0 0 1-5.9.7L7.3 17.6m0 3v-3h3"
        strokeWidth="1.5"
      />
      <circle cx="9.3" cy="8.7" r="1.5" fill={accent} stroke="none" />
    </>
  ),
  webhook: (
    <>
      <path d="M10.2 7.4a3.2 3.2 0 1 1 3.6 0l4.6 8.1a3.2 3.2 0 1 1-3.6 3.1H9.2a3.2 3.2 0 1 1-3.6-3.1" />
      <path d="m5.8 17.6 5-8.7" />
      <circle cx="12" cy="4.7" r="1.6" fill={accent} strokeWidth="1.4" />
      <circle cx="6" cy="18.6" r="1.6" fill={accent} strokeWidth="1.4" />
      <circle cx="18" cy="18.6" r="1.6" fill={accent} strokeWidth="1.4" />
    </>
  ),
  'code-review': (
    <>
      <path
        d="M13 19H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5"
        fill={paper}
      />
      <path
        d="m8.2 8.3-2.4 2.4 2.4 2.4m5.6-4.8 2.4 2.4-2.4 2.4"
        strokeWidth="1.5"
      />
      <circle cx="17.5" cy="17.5" r="4.2" fill={accent} />
      <path d="m15.6 17.6 1.2 1.2 2.5-2.6" strokeWidth="1.5" />
    </>
  ),
  'table-query': (
    <>
      <path
        d="M13 20H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6"
        fill={paper}
      />
      <path d="M3 9h18M3 14h9M9 9v11" strokeWidth="1.5" />
      <path
        d="M12.4 13h9.3l-3.4 3.7v3.3l-2.5 1.3v-4.6z"
        fill={accent}
        strokeWidth="1.5"
      />
    </>
  ),

  // Design, typography and media
  artboard: (
    <>
      <rect x="4.5" y="4.5" width="15" height="15" rx="1.4" fill={paper} />
      <path
        d="M2.5 7v-4.5H7m10 0h4.5V7m0 10v4.5H17m-10 0H2.5V17"
        strokeWidth="1.5"
      />
      <path
        d="M7.5 16l3.1-4.5 2.2 2.7 1.6-1.9 2.2 3.7z"
        fill={accent}
        strokeWidth="1.4"
      />
      <circle cx="14.7" cy="9" r="1.3" fill={accent} stroke="none" />
    </>
  ),
  'vector-pen': (
    <>
      <path d="m12.5 3 6.8 6.8-3.1 7-8.8 4-4.2-4.2 4-8.8z" fill={accent} />
      <path d="m20 4-2-2-5.5 1m-6 14.8 4.8-4.8" strokeWidth="1.5" />
      <circle cx="12" cy="12" r="1.7" fill={paper} strokeWidth="1.4" />
    </>
  ),
  'color-swatches': (
    <>
      <path
        d="m13 17 5.5-10 3.2 2.2-6 10.3m-2.8-2.2 1-12.2 4.1.3-.7 4.2"
        fill={paper}
      />
      <rect x="4.3" y="3.2" width="8.5" height="17.6" rx="2.1" fill={accent} />
      <path d="M4.3 9h8.5m-8.5 4.8h8.5" strokeWidth="1.5" />
      <circle cx="8.6" cy="17.7" r="1" fill={paper} strokeWidth="1.4" />
    </>
  ),
  layers: (
    <>
      <path
        d="m2.8 15.9 9.2 5.2 9.2-5.2M2.8 12l9.2 5.2 9.2-5.2"
        strokeWidth="1.5"
      />
      <path d="m2.8 8.1 9.2-5.2 9.2 5.2-9.2 5.2z" fill={accent} />
    </>
  ),
  ruler: (
    <>
      <path d="m3 15.8 12.8-12.8 5.2 5.2L8.2 21z" fill={accent} />
      <path
        d="m6 12.8 1.6 1.6m1.7-4.9 1.6 1.6m1.7-4.9 1.6 1.6"
        strokeWidth="1.5"
      />
    </>
  ),
  'image-edit': (
    <>
      <path
        d="M11 20H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4"
        fill={paper}
      />
      <path d="m4 15.5 4-4 3.3 3.2 2.5-2.7M13 8h.1" strokeWidth="1.6" />
      <path
        d="m12.5 21.3.9-3.7 5.3-5.3 2.8 2.8-5.3 5.3z"
        fill={accent}
        strokeWidth="1.5"
      />
    </>
  ),
  typography: (
    <>
      <path d="M4 18.5 9 5h2l5 13.5M6 13h8" />
      <path d="M15.5 10h4l2 8.5m-7-3.6h6" strokeWidth="1.5" />
      <path d="M3 21h18" stroke={accent} />
    </>
  ),

  // Finance and tax
  'tax-invoice': (
    <>
      <path
        d="M4.2 3h15.6v18.3l-3.9-2.5-3.9 2.5-3.9-2.5-3.9 2.5z"
        fill={paper}
      />
      <path d="M8 6.6h5.8v2.8H8z" fill={accent} strokeWidth="1.4" />
      <path d="m9.3 16.5 5.7-5.2" strokeWidth="1.5" />
      <circle cx="9.1" cy="12.8" r="1" fill={accent} strokeWidth="1.4" />
      <circle cx="15.1" cy="15.6" r="1" fill={accent} strokeWidth="1.4" />
    </>
  ),
  invoice: (
    <>
      <path
        d="M6 2.8h9l4.4 4.6V21l-3.3-1.9-4.1 1.9-4.1-1.9L4.6 21V4.3c0-.8.6-1.5 1.4-1.5Z"
        fill={paper}
      />
      <path d="M15 3v4.5h4.3M8 10.5h8m-8 3h8" strokeWidth="1.5" />
      <path d="M11.5 16.5h4.5" stroke={accent} />
    </>
  ),
  expense: (
    <>
      <path d="M4 7.5V5.7a2.2 2.2 0 0 1 2-2.2l11.2-1v5" fill={accent} />
      <path
        d="M5 7h13.4a2.6 2.6 0 0 1 2.6 2.6v7.8a2.6 2.6 0 0 1-2.6 2.6H5a2.6 2.6 0 0 1-2.6-2.6V9.6A2.6 2.6 0 0 1 5 7Z"
        fill={paper}
      />
      <path d="M21 11.2h-5.1a2.4 2.4 0 0 0 0 4.8H21" fill={accent} />
    </>
  ),
  ledger: (
    <>
      <rect x="4" y="3" width="16" height="18" rx="2.4" fill={paper} />
      <path d="M8.4 3v18M11 8h6m-6 4h6m-6 4h6" strokeWidth="1.5" />
      <path d="M12.6 4v6L15 8.5 17.4 10V4" fill={accent} strokeWidth="1.4" />
    </>
  ),
  budget: (
    <>
      <path d="M5.5 5h13v15h-13z" fill={paper} />
      <path d="M4 3h16v4H4z" fill={accent} />
      <path d="M9 12h6m-5.5 4h5" strokeWidth="1.5" />
    </>
  ),
  'cash-flow': (
    <>
      <circle cx="12" cy="12" r="4.2" fill={accent} />
      <path
        d="M12 9.8v4.4M3 8a9.6 9.6 0 0 1 16-2l2 2m0-4v4h-4M21 16a9.6 9.6 0 0 1-16 2l-2-2m0 4v-4h4"
        strokeWidth="1.5"
      />
    </>
  ),
  'currency-exchange': (
    <>
      <circle cx="7.3" cy="8" r="4.1" fill={accent} />
      <circle cx="16.8" cy="16" r="4.1" fill={paper} />
      <path
        d="M7.3 6.5v3m9.5 5v3M14 5.2h6l-2-2m2 2-2 2M10 19H4l2 2m-2-2 2-2"
        strokeWidth="1.5"
      />
    </>
  ),

  // Calendars and notifications
  calendar: (
    <>
      <rect x="3" y="5.5" width="18" height="15.5" rx="2.5" fill={paper} />
      <path d="M7.4 3v5M16.6 3v5M3 10.6h18" />
      <rect
        x="10"
        y="13.5"
        width="4"
        height="4"
        rx="1"
        fill={accent}
        strokeWidth="1.4"
      />
    </>
  ),
  bell: (
    <>
      <path d="M4.2 17h15.6l-2-3.3v-4a5.8 5.8 0 0 0-11.6 0v4z" fill={accent} />
      <path
        d="M9.8 20a2.5 2.5 0 0 0 4.4 0M3.5 8a9.6 9.6 0 0 1 2.1-3.8m14.9 3.8a9.6 9.6 0 0 0-2.1-3.8"
        strokeWidth="1.5"
      />
    </>
  ),
  stopwatch: (
    <>
      <circle cx="12" cy="13.6" r="7.8" fill={paper} />
      <path
        d="M12 6V3M9.5 2.7h5m3.3 5.4 1.6-1.6M12 9.7v4.1l2.9 1.8"
        strokeWidth="1.5"
      />
      <circle cx="12" cy="13.6" r="1.4" fill={accent} strokeWidth="1.4" />
    </>
  ),
  gantt: (
    <>
      <path d="M3 4v16h18" />
      <path
        d="M6.5 6.3h7V9h-7zm3.7 4.6h8.4v2.7h-8.4zm4.4 4.6h6.3v2.7h-6.3z"
        fill={accent}
        strokeWidth="1.4"
      />
    </>
  ),

  // Audio and video
  podcast: (
    <>
      <path
        d="M5.3 18a9 9 0 1 1 13.4 0M8 15a5.5 5.5 0 1 1 8 0"
        strokeWidth="1.5"
      />
      <circle cx="12" cy="9.5" r="1.9" fill={accent} strokeWidth="1.5" />
      <path d="M10 14.1h4l-.5 5.5a1.5 1.5 0 0 1-3 0z" fill={accent} />
    </>
  ),
  microphone: (
    <>
      <rect x="8.5" y="2.7" width="7" height="12" rx="3.5" fill={accent} />
      <path
        d="M5.3 10.8v.8a6.7 6.7 0 0 0 13.4 0v-.8M12 18.3v3.2m-3.1 0h6.2M8.7 8h2.1m-2.1 3h2.1"
        strokeWidth="1.5"
      />
    </>
  ),
  'video-edit': (
    <>
      <path d="M3 9.4h18v9.4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" fill={paper} />
      <path d="m3 9.4-.8-4L19.8 2l.8 3.9z" fill={accent} />
      <path
        d="m7.5 4.3 1.8 3.6m4.2-4.8 1.8 3.6M8 15h8m-3 0v3"
        strokeWidth="1.5"
      />
    </>
  ),
  'audio-wave': (
    <>
      <rect x="2.6" y="4.4" width="18.8" height="15.2" rx="3" fill={paper} />
      <path d="M6 10.5v3m3-5v7m3-9v11m3-9v7m3-5v3" strokeWidth="1.5" />
      <circle cx="12" cy="12" r="1.7" fill={accent} strokeWidth="1.4" />
    </>
  ),
  camera: (
    <>
      <path
        d="M5 6h3l1.5-2.5h5L16 6h3a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z"
        fill={paper}
      />
      <circle cx="12" cy="12.8" r="4.3" fill={accent} />
      <path d="M17.8 9h.1" strokeWidth="1.5" />
    </>
  ),
  subtitles: (
    <>
      <rect x="2.8" y="4.2" width="18.4" height="15.6" rx="2.5" fill={paper} />
      <rect
        x="5.5"
        y="11.7"
        width="13"
        height="5"
        rx="1.4"
        fill={accent}
        strokeWidth="1.4"
      />
      <path d="M7.7 14.2h2.7m3 0h2.9m-5.9-7 3 1.5-3 1.5" strokeWidth="1.5" />
    </>
  ),

  // Security and auditing
  'audit-shield': (
    <>
      <path
        d="M12 2.8 20 6v6.1c0 4-3.6 7.1-8 9.2-4.4-2.1-8-5.2-8-9.2V6z"
        fill={accent}
      />
      <path d="M8.8 10h6.4v5.1H8.8z" fill={paper} strokeWidth="1.5" />
      <path
        d="M10.2 10V8.7a1.8 1.8 0 0 1 3.6 0V10m-1.8 2.2v.8"
        strokeWidth="1.4"
      />
    </>
  ),
  'access-key': (
    <>
      <path
        d="M14.5 3a6.4 6.4 0 0 0-6.1 8.3L3 16.7V21h4.3v-2.6h2.6v-2.5l2.5-2.5A6.4 6.4 0 1 0 14.5 3Z"
        fill={accent}
      />
      <circle cx="16.4" cy="7.6" r="1.6" fill={paper} strokeWidth="1.4" />
    </>
  ),
  lock: (
    <>
      <path d="M7.6 10V7a4.4 4.4 0 0 1 8.8 0v3" />
      <rect x="4.6" y="10" width="14.8" height="11" rx="2.6" fill={accent} />
      <circle cx="12" cy="14.7" r="1.4" fill={paper} strokeWidth="1.5" />
      <path d="M12 16.2v1.5" strokeWidth="1.5" />
    </>
  ),
  'incident-alert': (
    <>
      <path
        d="m10.3 4-8 13.4a1.8 1.8 0 0 0 1.5 2.7h16.4a1.8 1.8 0 0 0 1.5-2.7L13.7 4a2 2 0 0 0-3.4 0Z"
        fill={accent}
      />
      <path d="M12 9v4.2m0 3.2h.1" />
    </>
  ),

  // Lab instruments
  microscope: (
    <>
      <path d="M4 21h16M7 20v-1.6c0-1 1-1.8 2-1.8h4a5.6 5.6 0 0 0 3.2-10.2M8.3 14h5" />
      <path d="m9 3 4.7 2-2.6 6-4.7-2z" fill={accent} />
      <path d="m7.3 9.5-.8 2m5.8-7.7.8-1.8" strokeWidth="1.5" />
    </>
  ),
  pipette: (
    <>
      <path d="m7 15.3 8.5-8.5 2 2L9 17.3l-2.7 1z" fill={paper} />
      <path
        d="m14 5.4 2.5-2.5q1.4-1.4 2.8 0l1.8 1.8q1.4 1.4 0 2.8L18.6 10z"
        fill={accent}
      />
      <path
        d="M4 17.5c-1.1 1.8-1.7 2.4-1.7 3.1a1.7 1.7 0 0 0 3.4 0c0-.7-.6-1.3-1.7-3.1Z"
        fill={accent}
        strokeWidth="1.4"
      />
    </>
  ),
  centrifuge: (
    <>
      <path d="M4.2 11.5h15.6l1.6 6.7v2H2.6v-2z" fill={paper} />
      <path
        d="M4.2 11.5V9c0-3 3.5-5.2 7.8-5.2S19.8 6 19.8 9v2.5z"
        fill={accent}
      />
      <circle cx="16.7" cy="16.2" r="1.5" fill={accent} strokeWidth="1.4" />
      <path d="M6.5 16.2h5m-2-8.3h5" strokeWidth="1.5" />
    </>
  ),
  thermometer: (
    <>
      <path
        d="M9.2 5a2.8 2.8 0 0 1 5.6 0v9.4a4.3 4.3 0 1 1-5.6 0z"
        fill={paper}
      />
      <path d="M12 9.2v8" strokeWidth="1.5" />
      <circle cx="12" cy="18" r="2.2" fill={accent} strokeWidth="1.4" />
      <path d="M17.2 6.1H20m-2.8 3.1h1.7m-1.7 3.1H20" strokeWidth="1.5" />
    </>
  ),
  'test-tubes': (
    <>
      <path
        d="M5 4h6m-5 0v12a2 2 0 0 0 4 0V4m3 0h6m-5 0v12a2 2 0 0 0 4 0V4"
        fill={paper}
      />
      <path
        d="M6 10h4v6a2 2 0 0 1-4 0zm8 2h4v4a2 2 0 0 1-4 0z"
        fill={accent}
        strokeWidth="1.5"
      />
      <path d="M3 11.5v9.2h18v-9.2" strokeWidth="1.5" />
    </>
  ),

  // Charts and analysis
  'scatter-plot': (
    <>
      <path d="M3 4v16h18M6 16l13-10" strokeWidth="1.5" />
      <circle cx="7.5" cy="13.5" r="1.7" fill={accent} strokeWidth="1.4" />
      <circle cx="11.8" cy="14.5" r="1.7" fill={paper} strokeWidth="1.4" />
      <circle cx="14.4" cy="8.4" r="1.7" fill={accent} strokeWidth="1.4" />
      <circle cx="19" cy="5.6" r="1.7" fill={paper} strokeWidth="1.4" />
    </>
  ),
  histogram: (
    <>
      <path d="M3 4v16h18" />
      <path
        d="M6 19.8v-5.3h3.4v5.3m0 0v-9h3.5v9m0 0v-14h3.5v14m0 0v-7.2h3.5v7.2"
        fill={accent}
        strokeWidth="1.5"
      />
    </>
  ),
  'pie-chart': (
    <>
      <path d="M11 3.7a8.7 8.7 0 1 0 9.3 9.3H11Z" fill={paper} />
      <path d="M14 2.8a8 8 0 0 1 7.2 7.2H14Z" fill={accent} />
      <path d="m11 13-5.4 5.4" strokeWidth="1.5" />
    </>
  ),
  'box-plot': (
    <>
      <path d="M3 4v16h18M5.6 10v5m0-2.5H9m8 0h3.6m0-2.5v5" strokeWidth="1.5" />
      <rect x="9" y="7.7" width="8" height="9.6" rx="1.1" fill={accent} />
      <path d="M13 8v9" strokeWidth="1.5" />
    </>
  ),
  dashboard: (
    <>
      <path d="M4.5 17.5a8.7 8.7 0 1 1 15 0Z" fill={accent} />
      <path d="M7.4 14a5 5 0 0 1 7.5-4.3M12 15l4.6-4.8" strokeWidth="1.5" />
      <circle cx="12" cy="15" r="1.6" fill={paper} strokeWidth="1.4" />
      <path d="M7.5 20.7h9" stroke={background} strokeWidth="1.5" />
    </>
  ),
};
