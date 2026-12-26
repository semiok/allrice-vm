import { readFileSync } from 'node:fs';
import {
  accountPreparingText,
  readWorkspaceStartHandoff,
  workspaceStartDisplayDelayMs,
  workspaceStartHandoffKey,
} from './account-workbench-timing';

// This response bypasses the Next shell and must paint while the managed entry
// is still downloading. Inline the approved CSS module with the account
// class namespace and keep its animation names private to the account document.
// The shared workbench-load reveal runs before the managed bundle arrives.
function inlineEntryStyles() {
  return readFileSync(
    new URL(
      '../../app/chatflow/4.0/employee-entry-status.module.css',
      import.meta.url,
    ),
    'utf8',
  )
    .replace(/:global\(([^)]+)\)/g, '$1')
    .replace(/\.([a-zA-Z][\w-]*)/g, '.allrice-entry-$1')
    .replace(/(@keyframes |animation: )([a-zA-Z]\w*)/g, '$1allrice-entry-$2')
    .replaceAll(
      'var(--dsw-alias-border-l1)',
      'var(--dsw-alias-border-l1, rgb(0 0 0 / .04))',
    )
    .replaceAll(
      'var(--dsw-alias-border-l2)',
      'var(--dsw-alias-border-l2, rgb(0 0 0 / .1))',
    );
}

const presentations = {
  'workbench-load': ['正在加载工作台', '准备好后会自动打开'],
  reconnect: ['正在重新连接', '连接恢复后会自动继续'],
  'workspace-start': accountPreparingText,
} as const;

function renderWait(scene: keyof typeof presentations, id = scene) {
  const [title, description] = presentations[scene];
  const illustration = (
    illustrationFrame
      .replace('SCENE', scene)
      .replace(
        'INTERRUPTED',
        scene === 'reconnect' ? ' data-interrupted="true"' : '',
      ) + illustrationGlyphs[scene]
  ).replaceAll('DRAWING', 'allrice-account-' + id);
  return `<section class="allrice-entry-panel"><div role="status" aria-atomic="true" data-allrice-account-wait>${illustration}</svg></div><div class="allrice-entry-copy"><h1>${title}</h1><p>${description}</p></div></div><div class="allrice-entry-actions"></div></section>`;
}

// Keep the native renderer's documented hydration handoff intact.
function renderStyles() {
  return `<style data-allrice-account-wait-style>
html, body, #app {
  height: 100%;
  height: 100dvh;
  max-height: 100dvh;
  width: 100%;
  max-width: 100%;
  overflow: hidden;
  overscroll-behavior: none;
}
${inlineEntryStyles()}
[data-allrice-account-wait-surface] {
  --ar-entry-canvas: var(--dsw-alias-bg-base, var(--ar-account-boot-bg, #fff));
  --ar-entry-ink: var(--dsw-alias-label-primary, light-dark(#0f1115, #f9fafb));
  --ar-entry-caption: var(--dsw-alias-label-secondary, light-dark(#5e6368, #cfd3d6));
  --ar-entry-trace: color-mix(in srgb, var(--ar-entry-signal) 47%, var(--ar-entry-canvas));
  --ar-entry-mist: color-mix(in srgb, var(--ar-entry-signal) 10%, var(--ar-entry-canvas));
  --ar-entry-signal: var(--dsw-static-deepseek-400, #679efe);
  --ar-scrim: var(--dsw-alias-bg-mask-1, rgb(0 0 0 / .5));
  --ar-space-2: 8px;
  --ar-space-4: 16px;
  --ar-space-5: 20px;
  --ar-space-6: 24px;
  --ar-space-10: 40px;
  --ar-ease: var(--ds-transition-timing-function-ease-in-out, ease-in-out);
  --ar-font-weight-strong: 600;
  --ar-account-wait-font: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif);
  --ar-font-title: 600 24px/32px var(--ar-account-wait-font);
  --ar-font-reading: 400 15px/26px var(--ar-account-wait-font);
  --ar-font-body: 400 14px/22px var(--ar-account-wait-font);
  color-scheme: light;
}
@media (max-width: 600px) {
  [data-allrice-account-wait-surface] {
    --ar-font-title: 600 20px/28px var(--ar-account-wait-font);
  }
}
body[data-ds-dark-theme] [data-allrice-account-wait-surface] {
  color-scheme: dark;
  --ar-entry-canvas: var(--dsw-alias-bg-base, var(--ar-account-boot-bg, #151517));
}
:root[data-ds-theme-source="system"] [data-allrice-account-wait-surface] {
  color-scheme: light dark;
}
#app > [data-dsh-boot], #allrice-workbench-loading {
  display: none;
}
#app:is(:empty, :has(> [data-dsh-boot])) + #allrice-workbench-loading,
[data-allrice-account-reconnect-status="shield"] {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  display: grid;
  box-sizing: border-box;
}
#allrice-workbench-loading[data-entry-loading-scene="workspace-start"],
[data-allrice-account-reconnect-status="shield"][data-entry-loading-scene="workspace-start"] {
  visibility: hidden;
  animation: allrice-entry-reveal 0s var(--ar-workspace-start-delay, ${workspaceStartDisplayDelayMs}ms) forwards;
}
@keyframes allrice-entry-reveal { to { visibility: visible; } }
</style>`;
}

let styles: string | undefined;
const overlays = new Map<'workbench-load' | 'workspace-start', string>();
export const accountWorkbenchLoading = {
  get styles() {
    return (styles ??= renderStyles());
  },
  get overlay() {
    return this.overlayFor(false);
  },
  overlayFor(newSession: boolean) {
    const scene = newSession ? 'workspace-start' : 'workbench-load';
    const cached = overlays.get(scene);
    if (cached) return cached;
    const markup =
      `<div id="allrice-workbench-loading" class="allrice-entry-status" data-allrice-account-wait-surface data-entry-loading-scene="${scene}">${renderWait(scene, 'workbench-load')}</div>` +
      (['reconnect', 'workspace-start'] as const)
        .map(
          (name) =>
            `<template data-allrice-wait-template="${name}"><div class="allrice-entry-status" data-allrice-account-wait-surface data-allrice-account-reconnect-status="shield">${renderWait(name)}</div></template>`,
        )
        .join('');
    overlays.set(scene, markup);
    return markup;
  },
};

function projectWorkspaceStart(
  scope: string,
  storageKey: string,
  displayDelay: number,
  read: typeof readWorkspaceStartHandoff,
) {
  const handedOff = read(scope, storageKey);
  const now = Date.now();
  const startedAt = handedOff ?? Math.min(performance.timeOrigin || now, now);
  const root = document.documentElement;
  root.dataset.allriceWorkspaceStartedAt = String(startedAt);
  root.style.setProperty(
    '--ar-workspace-start-delay',
    Math.max(0, displayDelay - (now - startedAt)) + 'ms',
  );
  if (handedOff !== undefined) {
    try {
      sessionStorage.removeItem(storageKey);
    } catch {
      // The stored timestamp is only valid for this startup scope.
    }
  }
}

export function accountWorkspaceStartMarkup(scope: string) {
  return `<script>(${projectWorkspaceStart.toString()})(${JSON.stringify(scope).replaceAll('<', '\\u003c')},${JSON.stringify(workspaceStartHandoffKey)},${workspaceStartDisplayDelayMs},${readWorkspaceStartHandoff.toString()})</script>`;
}

export function accountWorkbenchEntryScript(source: string) {
  return `<script type="module" src="${source}" onerror="const query = new URLSearchParams(location.search); query.delete('mode'); query.set('openError', 'failed'); location.replace('/?' + query)"></script>`;
}

// Static SVG from EntryIllustration, for the raw account response before any
// React runtime loads. The route test compares every scene to the approved JSX.
const illustrationFrame = `<div class="allrice-entry-illustration" data-entry-scene="SCENE" aria-hidden="true">
<svg class="allrice-entry-field" focusable="false">
<defs>
<pattern id="DRAWING-dots" width="16" height="16" patternUnits="userSpaceOnUse">
<circle cx="8" cy="8" r=".94" class="allrice-entry-fieldDot">
</circle>
</pattern>
<radialGradient id="DRAWING-mist">
<stop offset=".08" class="allrice-entry-fieldMist" stop-opacity=".72">
</stop>
<stop offset="1" class="allrice-entry-fieldMist" stop-opacity="0">
</stop>
</radialGradient>
<radialGradient id="DRAWING-dotsFade">
<stop offset=".05" stop-color="white" stop-opacity=".68">
</stop>
<stop offset=".58" stop-color="white" stop-opacity=".36">
</stop>
<stop offset="1" stop-color="white" stop-opacity="0">
</stop>
</radialGradient>
<mask id="DRAWING-dotsMask">
<rect width="100%" height="100%" fill="url(#DRAWING-dotsFade)">
</rect>
</mask>
</defs>
<rect width="100%" height="100%" fill="url(#DRAWING-mist)">
</rect>
<rect width="100%" height="100%" fill="url(#DRAWING-dots)" mask="url(#DRAWING-dotsMask)">
</rect>
</svg>
<svg class="allrice-entry-scene" viewBox="40 0 520 200" focusable="false" data-moving="true"INTERRUPTED>
<defs>
<g id="DRAWING-logo" fill="currentColor">
<path d="M256 12C214 69 214 182 256 228C298 182 298 69 256 12Z">
</path>
<path d="M112 118C154 125 191 161 202 209C158 200 123 164 112 118Z">
</path>
<path d="M14 258C66 218 161 218 216 258C161 298 66 298 14 258Z">
</path>
<path d="M111 396C123 351 158 316 202 307C192 351 158 385 111 396Z">
</path>
<path d="M256 494C214 438 214 330 256 286C298 330 298 438 256 494Z">
</path>
<path d="M399 397C354 385 320 351 310 307C354 317 389 353 399 397Z">
</path>
<path d="M498 258C446 218 351 218 296 258C351 298 446 298 498 258Z">
</path>
<path d="M411 110C359 119 315 164 300 219C350 209 395 164 411 110Z" fill="#f2bd16">
</path>
</g>
<g id="DRAWING-grain">
<circle cx="64" cy="64" r="64" fill="#DBE9FB">
</circle>
<g class="allrice-entry-grain">
<path d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z" fill="#233D60">
</path>
<path d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z" fill="#88B6F1">
</path>
</g>
</g>
<g id="DRAWING-mintSeed">
<circle cx="64" cy="64" r="64" fill="#D3EDE1">
</circle>
<g class="allrice-entry-grain">
<path d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z" fill="#18473D">
</path>
<path d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z" fill="#77D3AE">
</path>
</g>
</g>
<g id="DRAWING-irisSeed">
<circle cx="64" cy="64" r="64" fill="#E7E1F9">
</circle>
<g class="allrice-entry-grain">
<path d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z" fill="#3A3063">
</path>
<path d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z" fill="#B2A0F9">
</path>
</g>
</g>
<linearGradient id="DRAWING-paper" x2=".25" y2="1">
<stop stop-color="#fff">
</stop>
<stop offset="1" stop-color="#f3f7fc">
</stop>
</linearGradient>
<linearGradient id="DRAWING-folderBack" x2=".3" y2="1">
<stop stop-color="#95bdf0">
</stop>
<stop offset=".96" stop-color="#588bcf">
</stop>
</linearGradient>
<linearGradient id="DRAWING-folderFront" x1=".32" y1="0" x2=".48" y2="1">
<stop stop-color="#e0efff">
</stop>
<stop offset=".1" stop-color="#c7e1ff">
</stop>
<stop offset=".87" stop-color="#99c3f5">
</stop>
<stop offset="1" stop-color="#8fb9ef">
</stop>
</linearGradient>
<linearGradient id="DRAWING-folderEdge" x2="0" y2="1">
<stop stop-color="#fff">
</stop>
<stop offset="1" stop-color="#6298d6" stop-opacity=".7">
</stop>
</linearGradient>
<linearGradient id="DRAWING-cloud" x2=".2" y2="1">
<stop stop-color="#fbfdff">
</stop>
<stop offset="1" stop-color="#edf3fb">
</stop>
</linearGradient>
<linearGradient id="DRAWING-teal" x2=".3" y2="1">
<stop stop-color="#c0e9dc">
</stop>
<stop offset="1" stop-color="#8ad3ba">
</stop>
</linearGradient>
<linearGradient id="DRAWING-lens" x2="1" y2=".6">
<stop stop-color="#fff" stop-opacity=".72">
</stop>
<stop offset="1" stop-color="#fff" stop-opacity=".05">
</stop>
</linearGradient>
<linearGradient id="DRAWING-fade">
<stop stop-color="white" stop-opacity="0">
</stop>
<stop offset=".18" stop-color="white">
</stop>
<stop offset=".82" stop-color="white">
</stop>
<stop offset="1" stop-color="white" stop-opacity="0">
</stop>
</linearGradient>
<mask id="DRAWING-veil" maskUnits="userSpaceOnUse" x="40" y="0" width="520" height="200">
<rect width="520" height="200" fill="url(#DRAWING-fade)" x="40">
</rect>
</mask>
<path id="DRAWING-star" d="M0 -9Q1 -1 8 0Q1 1 0 9Q-1 1 -8 0Q-1 -1 0 -9" fill="currentColor">
</path>
<linearGradient id="DRAWING-mintPaper" x2=".2" y2="1">
<stop stop-color="#e6faf1">
</stop>
<stop offset="1" stop-color="#bde4d4">
</stop>
</linearGradient>
<linearGradient id="DRAWING-irisPaper" x2=".2" y2="1">
<stop stop-color="#f2eeff">
</stop>
<stop offset="1" stop-color="#d2c8f3">
</stop>
</linearGradient>
<linearGradient id="DRAWING-shieldBlue" x2=".4" y2="1">
<stop stop-color="#83abe4">
</stop>
<stop offset="1" stop-color="#416da8">
</stop>
</linearGradient>
<linearGradient id="DRAWING-honey" x2=".15" y2="1">
<stop stop-color="#ffe9b9">
</stop>
<stop offset="1" stop-color="#ffce75">
</stop>
</linearGradient>
<linearGradient id="DRAWING-invitation" x2=".3" y2="1">
<stop stop-color="#d8f7e9">
</stop>
<stop offset="1" stop-color="#89dabc">
</stop>
</linearGradient>
</defs>
<g mask="url(#DRAWING-veil)">
<path class="allrice-entry-trace" d="M40 120H111 M489 80H560" opacity=".75">
</path>
<path class="allrice-entry-trace" d="M40 72H53 Q74 72 74 95T96 120H111 M489 80H504Q526 80 526 104T547 128H560" opacity=".58">
</path>
<path class="allrice-entry-trace" d="M40 157H80Q97 157 97 140T117 120 M483 80Q503 80 503 60T522 40H560" opacity=".32">
</path>
<g class="allrice-entry-terminals">
<circle cx="74" cy="92" r="3.1">
</circle>
<circle cx="526" cy="109" r="3.1">
</circle>
</g>
</g>
<path class="allrice-entry-connection" d="M148 120H192C215 120 213 100 236 100H262 M338 100H364C387 100 385 80 408 80H452">
</path>
<g class="allrice-entry-motion">
<path class="allrice-entry-signalTail" d="M148 120H192C215 120 213 100 236 100H262" pathLength="100">
</path>
<path class="allrice-entry-signal" d="M148 120H192C215 120 213 100 236 100H262" pathLength="100">
</path>
<g class="allrice-entry-outbound">
<path class="allrice-entry-signalTail" d="M338 100H364C387 100 385 80 408 80H452" pathLength="100">
</path>
<path class="allrice-entry-signal" d="M338 100H364C387 100 385 80 408 80H452" pathLength="100">
</path>
</g>
<g transform="translate(218 55)">
<use href="#DRAWING-star" class="allrice-entry-spark">
</use>
</g>
<g transform="translate(374 45) scale(.85)">
<use href="#DRAWING-star" class="allrice-entry-goldSpark" color="#e6a239">
</use>
</g>
<g transform="translate(387 147) scale(.57)">
<use href="#DRAWING-star" class="allrice-entry-spark">
</use>
</g>
</g>`;

const illustrationGlyphs = {
  'workbench-load': `<g class="allrice-entry-glyph" data-slot="left" transform="translate(132 120) scale(0.48)">
<g>
<circle r="54" stroke="#dae3ee" stroke-width="1" fill="url(#DRAWING-paper)">
</circle>
<circle r="52" stroke="#fff" stroke-width="3" fill="none">
</circle>
<g transform="translate(-47 -47) scale(.734375)">
<circle cx="64" cy="64" r="64" fill="#DBE9FB">
</circle>
<g class="allrice-entry-grain">
<path d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z" fill="#233D60">
</path>
<path d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z" fill="#88B6F1">
</path>
</g>
<g class="allrice-entry-arc">
<path d="M9 64 A55 55 0 0 1 64 9" stroke="#233D60" stroke-width="7" fill="none" stroke-linecap="round">
</path>
<circle cx="80" cy="11.5" r="4" fill="#88B6F1">
</circle>
</g>
</g>
</g>
</g>
<g class="allrice-entry-glyph" data-slot="center" transform="translate(300 100) scale(1)">
<g>
<rect x="-70" y="-47" width="140" height="96" rx="15" stroke="#ced9e8" stroke-width="1.4" fill="url(#DRAWING-paper)">
</rect>
<rect x="-67" y="-44" width="134" height="90" rx="12" fill="#edf3fb">
</rect>
<g fill="#adbfd8">
<circle cx="-56" cy="-33" r="2.4">
</circle>
<circle cx="-48" cy="-33" r="2.4">
</circle>
<circle cx="-40" cy="-33" r="2.4">
</circle>
</g>
<path d="M-56 -12h15 M-56 -1h12 M-56 10h17" stroke="#c4d3e7" stroke-linecap="round" stroke-width="3.5">
</path>
<rect x="-30" y="-42" width="96" height="86" rx="10" fill="#fff" stroke="#dde6f3">
</rect>
<g transform="translate(-19 -27) scale(.151)">
<use href="#DRAWING-grain">
</use>
</g>
<g stroke-linecap="round" stroke-width="4">
<path class="allrice-entry-typing" stroke="#799ccc" d="M8 -21h28">
</path>
<path class="allrice-entry-typingSecond" stroke="#cbd8ec" d="M8 -13h43">
</path>
</g>
<rect x="-20" y="10" width="76" height="23" rx="8" fill="#f6f9fd" stroke="#d5dfed">
</rect>
<path class="allrice-entry-caret" d="M-11 17v9" stroke-width="1.4" stroke-linecap="round" stroke="#6895d5">
</path>
<circle cx="45" cy="21.5" r="7" fill="#3b506a">
</circle>
<path d="M45 25v-7m-3 3 3-3 3 3" fill="none" stroke="white" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
</path>
</g>
</g>
<g class="allrice-entry-glyph" data-slot="right" transform="translate(468 80) scale(0.43)">
<g>
<path d="M-26-28h45Q45-28 45-5V10Q45 25 32 31L35 45 16 33H-12Q-26 33-26 18Z" fill="url(#DRAWING-teal)" stroke="#8ccfb9" stroke-width="2">
</path>
<path d="M-25-40H13Q34-40 34-20V-7Q34 17 12 17H-13L-34 31 -30 14Q-46 11-46-7V-18Q-46-40-25-40Z" stroke="#ced9e4" stroke-width="2" fill="url(#DRAWING-paper)">
</path>
<g fill="#548f82">
<circle cx="-21" cy="-11" r="4">
</circle>
<circle cx="-6" cy="-11" r="4">
</circle>
<circle cx="9" cy="-11" r="4">
</circle>
</g>
</g>
</g>`,
  reconnect: `<g class="allrice-entry-glyph" data-slot="left" transform="translate(132 120) scale(0.48)">
<g>
<circle r="54" stroke="#dae3ee" stroke-width="1" fill="url(#DRAWING-paper)">
</circle>
<circle r="52" stroke="#fff" stroke-width="3" fill="none">
</circle>
<g transform="translate(-47 -47) scale(.734375)">
<circle cx="64" cy="64" r="64" fill="#DBE9FB">
</circle>
<g class="allrice-entry-grain">
<path d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z" fill="#233D60">
</path>
<path d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z" fill="#88B6F1">
</path>
</g>
<g class="allrice-entry-arc">
<path d="M9 64 A55 55 0 0 1 64 9" stroke="#233D60" stroke-width="7" fill="none" stroke-linecap="round">
</path>
<circle cx="80" cy="11.5" r="4" fill="#88B6F1">
</circle>
</g>
</g>
</g>
</g>
<g class="allrice-entry-glyph" data-slot="center" transform="translate(300 100) scale(1)">
<g>
<circle r="52" fill="url(#DRAWING-cloud)" stroke="#d2dfef">
</circle>
<circle r="49" fill="none" stroke="#fff" stroke-width="3">
</circle>
<g transform="rotate(-35)" fill="none" stroke-linecap="round" stroke-width="7">
<g class="allrice-entry-plug">
<path d="M-4-14H-14A14 14 0 0 0-14 14H-4" stroke="#284667">
</path>
</g>
<g class="allrice-entry-plugRight">
<path d="M4-14H14A14 14 0 0 1 14 14H4" stroke="#7daee4">
</path>
</g>
<path class="allrice-entry-caret" d="M-10 0H10" stroke="#537fae">
</path>
</g>
</g>
</g>
<g class="allrice-entry-glyph" data-slot="right" transform="translate(468 80) scale(0.43)">
<g>
<rect x="-70" y="-47" width="140" height="96" rx="15" stroke="#ced9e8" stroke-width="1.4" fill="url(#DRAWING-paper)">
</rect>
<rect x="-67" y="-44" width="134" height="90" rx="12" fill="#edf3fb">
</rect>
<g fill="#adbfd8">
<circle cx="-56" cy="-33" r="2.4">
</circle>
<circle cx="-48" cy="-33" r="2.4">
</circle>
<circle cx="-40" cy="-33" r="2.4">
</circle>
</g>
<path d="M-56 -12h15 M-56 -1h12 M-56 10h17" stroke="#c4d3e7" stroke-linecap="round" stroke-width="3.5">
</path>
<rect x="-30" y="-42" width="96" height="86" rx="10" fill="#fff" stroke="#dde6f3">
</rect>
<g transform="translate(-19 -27) scale(.151)">
<use href="#DRAWING-grain">
</use>
</g>
<g stroke-linecap="round" stroke-width="4">
<path class="allrice-entry-typing" stroke="#799ccc" d="M8 -21h28">
</path>
<path class="allrice-entry-typingSecond" stroke="#cbd8ec" d="M8 -13h43">
</path>
</g>
<rect x="-20" y="10" width="76" height="23" rx="8" fill="#f6f9fd" stroke="#d5dfed">
</rect>
<path class="allrice-entry-caret" d="M-11 17v9" stroke-width="1.4" stroke-linecap="round" stroke="#6895d5">
</path>
<circle cx="45" cy="21.5" r="7" fill="#3b506a">
</circle>
<path d="M45 25v-7m-3 3 3-3 3 3" fill="none" stroke="white" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
</path>
</g>
</g>`,
  'workspace-start': `<g class="allrice-entry-glyph" data-slot="left" transform="translate(132 120) scale(0.43)">
<g>
<rect x="-49" y="-49" width="98" height="98" rx="28" fill="url(#DRAWING-paper)" stroke="#dbe2ed" stroke-width="1.6">
</rect>
<use href="#DRAWING-logo" transform="translate(-32 -32) scale(.125)" color="#1b2028">
</use>
</g>
</g>
<g class="allrice-entry-glyph" data-slot="center" transform="translate(300 100) scale(1)">
<g>
<path d="M-61 30V-33Q-61-45-49-45H-23Q-17-45-12-40L-7-35Q-4-32 2-32H49Q61-32 61-20V30Q61 46 46 46H-46Q-61 46-61 30" fill="url(#DRAWING-folderBack)" stroke="#7ba4d9">
</path>
<g transform="rotate(-9)">
<rect x="-45" y="-48" width="89" height="75" rx="9" fill="#ecf3ff" stroke="#a7c5ed">
</rect>
</g>
<g class="allrice-entry-paper">
<g transform="rotate(7)">
<rect x="-36" y="-56" width="81" height="81" rx="8" fill="url(#DRAWING-paper)" stroke="#d0ddef">
</rect>
<use href="#DRAWING-logo" transform="translate(-26 -46) scale(.037)" color="#233e60">
</use>
<path d="M0 -41h30M0 -34h18" stroke="#beccdf" stroke-width="3" stroke-linecap="round">
</path>
</g>
</g>
<path d="M-60 32L-66-4Q-68-16-56-16H58Q69-16 67-4L61 32Q59 47 45 47H-45Q-58 47-60 32Z" fill="#6d9fd7">
</path>
<path d="M-60 31L-66-5Q-68-17-56-17H58Q69-17 67-5L61 31Q59 45 45 45H-45Q-58 45-60 31Z" fill="url(#DRAWING-folderFront)" stroke="url(#DRAWING-folderEdge)" stroke-width="1.5">
</path>
<path d="M-55-14H54" stroke="url(#DRAWING-lens)" stroke-linecap="round" stroke-width="1.5">
</path>
<path d="M20 28h20" stroke="#fff" opacity=".83" stroke-width="4" stroke-linecap="round">
</path>
</g>
</g>
<g class="allrice-entry-glyph" data-slot="right" transform="translate(468 80) scale(0.48)">
<g>
<circle r="54" stroke="#dae3ee" stroke-width="1" fill="url(#DRAWING-paper)">
</circle>
<circle r="52" stroke="#fff" stroke-width="3" fill="none">
</circle>
<g transform="translate(-47 -47) scale(.734375)">
<circle cx="64" cy="64" r="64" fill="#DBE9FB">
</circle>
<g class="allrice-entry-grain">
<path d="M31 84 C27 68 37 52 53 44 Q65 38 78 34 L75 43 Q88 34 96 26 C93 45 87 62 75 75 C65 87 44 94 31 84Z" fill="#233D60">
</path>
<path d="M34 90 C65 94 83 72 94 47 C94 66 88 87 73 96 C60 104 43 102 34 90Z" fill="#88B6F1">
</path>
</g>
<g class="allrice-entry-arc">
<path d="M9 64 A55 55 0 0 1 64 9" stroke="#233D60" stroke-width="7" fill="none" stroke-linecap="round">
</path>
<circle cx="80" cy="11.5" r="4" fill="#88B6F1">
</circle>
</g>
</g>
</g>
</g>`,
};
