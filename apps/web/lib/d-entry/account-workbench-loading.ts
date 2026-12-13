import { accountEntryWaitingCss } from './account-entry-waiting-style';

// The rc.2 renderer documents [data-dsh-boot] as its hydration handoff.
// Keep that DOM intact and show the account document’s own status in its place.
const waitOverlayCss = `#app > [data-dsh-boot], #allrice-workbench-loading {
  display: none;
}
#app:is(:empty, :has(> [data-dsh-boot])) + #allrice-workbench-loading,
[data-allrice-account-wait-surface][data-allrice-account-reconnect-status="shield"] {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  display: grid;
  place-items: center;
  box-sizing: border-box;
  padding: var(--ar-space-6, 24px);
}
${accountEntryWaitingCss}
[data-allrice-account-reconnect-status="notice"] {
  position: fixed;
  inset-block-start: var(--ar-space-4, 16px);
  inset-inline-end: var(--ar-space-4, 16px);
  z-index: 2147483647;
  padding: var(--ar-space-2, 8px) var(--ar-space-4, 16px);
  border-radius: var(--ar-radius-md, 8px);
  pointer-events: none;
}
[data-allrice-account-reconnect-status="notice"] [data-allrice-account-wait] {
  display: grid;
  grid-template-columns: auto auto;
  column-gap: var(--ar-space-2, 8px);
  align-items: center;
  text-align: start;
}
[data-allrice-account-reconnect-status="notice"] [data-allrice-account-wait-indicator] {
  grid-row: span 2;
  height: auto;
  margin: 0;
}
[data-allrice-account-reconnect-status="notice"] [data-allrice-account-wait] > h1 {
  margin: 0;
  font: 600 14px/22px var(--allrice-account-wait-font);
}
.allrice-loading-spinner {
  fill: none;
  stroke: currentColor;
  stroke-width: 2.33;
  stroke-linecap: round;
  transform-origin: center;
  animation: allrice-workbench-spin 1.5s linear infinite;
}
.allrice-loading-track { opacity: 0.25; }
.allrice-loading-arc {
  stroke-dasharray: 13.93 100;
  animation: allrice-workbench-sweep 1.5s ease-in-out infinite;
}
@keyframes allrice-workbench-spin {
  to { transform: rotate(360deg); }
}
@keyframes allrice-workbench-sweep {
  50% { stroke-dasharray: 27.85 100; stroke-dashoffset: -6.96; }
}
@media (prefers-reduced-motion: reduce) {
  .allrice-loading-spinner, .allrice-loading-arc { animation: none; }
  .allrice-loading-arc { stroke-dasharray: 20.89 100; stroke-dashoffset: -3.48; }
}`;

const styles = `<style data-allrice-account-wait-style>
html, body, #app {
  height: 100%;
  height: 100dvh;
  max-height: 100dvh;
  width: 100%;
  max-width: 100%;
  overflow: hidden;
  overscroll-behavior: none;
}
${waitOverlayCss}
</style>`;

const overlay = `<div id="allrice-workbench-loading" data-allrice-account-wait-surface><section role="status" data-allrice-account-wait aria-atomic="true"><div data-allrice-account-wait-indicator aria-hidden="true"><svg class="allrice-loading-spinner" width="28" height="28" viewBox="0 0 28 28"><circle class="allrice-loading-track" cx="14" cy="14" r="11.08"/><circle class="allrice-loading-arc" cx="14" cy="14" r="11.08"/></svg></div><h1>正在加载工作台…</h1><p>准备好后会自动继续。</p></section></div>`;

export const accountWorkbenchLoading = { styles, overlay };

const svgNamespace = 'http://www.w3.org/2000/svg';

export type AccountWaitOverlayClasses = {
  surface?: string;
  card?: string;
  indicator?: string;
  spinner?: string;
  track?: string;
  arc?: string;
  title?: string;
  description?: string;
};

export function createAccountWaitOverlay(
  doc: Document,
  options: {
    title: string;
    description: string;
    reconnect?: 'notice' | 'shield';
    classes?: AccountWaitOverlayClasses;
  },
): HTMLDivElement {
  const { classes } = options;
  const surface = doc.createElement('div');
  surface.setAttribute('data-allrice-account-wait-surface', '');
  if (options.reconnect)
    surface.setAttribute(
      'data-allrice-account-reconnect-status',
      options.reconnect,
    );
  if (classes?.surface) surface.className = classes.surface;

  if (
    typeof doc.createElementNS !== 'function' ||
    typeof surface.append !== 'function'
  ) {
    surface.setAttribute('role', 'status');
    surface.textContent = options.title;
    return surface;
  }

  if (
    doc.head &&
    typeof doc.querySelector === 'function' &&
    typeof doc.head.append === 'function' &&
    !doc.querySelector('style[data-allrice-account-wait-style]')
  ) {
    const style = doc.createElement('style');
    style.setAttribute('data-allrice-account-wait-style', '');
    style.textContent = waitOverlayCss;
    doc.head.append(style);
  }

  const section = doc.createElement('section');
  section.setAttribute('role', 'status');
  section.setAttribute('data-allrice-account-wait', '');
  section.setAttribute('aria-atomic', 'true');
  if (classes?.card) section.className = classes.card;

  const indicator = doc.createElement('div');
  indicator.setAttribute('data-allrice-account-wait-indicator', '');
  indicator.setAttribute('aria-hidden', 'true');
  if (classes?.indicator) indicator.className = classes.indicator;

  const svg = doc.createElementNS(svgNamespace, 'svg');
  svg.setAttribute(
    'class',
    ['allrice-loading-spinner', classes?.spinner].filter(Boolean).join(' '),
  );
  svg.setAttribute('width', '28');
  svg.setAttribute('height', '28');
  svg.setAttribute('viewBox', '0 0 28 28');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.33');
  svg.setAttribute('stroke-linecap', 'round');

  const track = doc.createElementNS(svgNamespace, 'circle');
  track.setAttribute(
    'class',
    ['allrice-loading-track', classes?.track].filter(Boolean).join(' '),
  );
  track.setAttribute('cx', '14');
  track.setAttribute('cy', '14');
  track.setAttribute('r', '11.08');

  const arc = doc.createElementNS(svgNamespace, 'circle');
  arc.setAttribute(
    'class',
    ['allrice-loading-arc', classes?.arc].filter(Boolean).join(' '),
  );
  arc.setAttribute('cx', '14');
  arc.setAttribute('cy', '14');
  arc.setAttribute('r', '11.08');

  svg.append(track, arc);
  indicator.append(svg);

  const heading = doc.createElement('h1');
  heading.textContent = options.title;
  if (classes?.title) heading.className = classes.title;

  const copy = doc.createElement('p');
  copy.textContent = options.description;
  if (classes?.description) copy.className = classes.description;

  section.append(indicator, heading, copy);
  surface.append(section);
  return surface;
}

export function accountWorkbenchEntryScript(source: string) {
  return `<script type="module" src="${source}" onerror="const query = new URLSearchParams(location.search); query.set('openError', 'failed'); location.replace('/chatflow/4.0?' + query)"></script>`;
}
