import { accountEntryWaitingCss } from './account-entry-waiting-style';

// The rc.2 renderer documents [data-dsh-boot] as its hydration handoff.
// Keep that DOM intact and show the account document’s own status in its place.
const styles = `<style>
#app > [data-dsh-boot], #allrice-workbench-loading {
  display: none;
}
#app:is(:empty, :has(> [data-dsh-boot])) + #allrice-workbench-loading {
  position: fixed;
  inset: 0;
  display: grid;
  place-items: center;
  box-sizing: border-box;
  padding: var(--ar-space-6, 24px);
}
${accountEntryWaitingCss}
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
}
</style>`;

const overlay = `<div id="allrice-workbench-loading" data-allrice-account-wait-surface><section role="status" data-allrice-account-wait aria-atomic="true"><div data-allrice-account-wait-indicator aria-hidden="true"><svg class="allrice-loading-spinner" width="28" height="28" viewBox="0 0 28 28"><circle class="allrice-loading-track" cx="14" cy="14" r="11.08"/><circle class="allrice-loading-arc" cx="14" cy="14" r="11.08"/></svg></div><h1>正在加载工作台…</h1><p>准备好后会自动继续。</p></section></div>`;

export const accountWorkbenchLoading = { styles, overlay };

export function accountWorkbenchEntryScript(source: string) {
  return `<script type="module" src="${source}" onerror="const query = new URLSearchParams(location.search); query.set('openError', 'failed'); location.replace('/chatflow/4.0?' + query)"></script>`;
}
