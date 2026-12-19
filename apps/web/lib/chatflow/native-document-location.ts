import uiSource from '../../app/dsh-upstream/upstream.json';

export const nativeDocumentVersion = uiSource.componentSets
  .find(({ id }) => id === 'native-document')!
  .packages!.find(
    ({ name }) => name === '@deepseek-ai/dsh-client-ui-sidebar-documentpreview',
  )!.version;

export function nativeDocumentUrl(chunk: 'pdf' | 'excel') {
  return `/api/dsh-ui/${chunk}?version=${encodeURIComponent(nativeDocumentVersion)}`;
}

export function warmNativePdfWhenIdle(signal: AbortSignal) {
  if (signal.aborted) return;
  let idle: number | undefined;
  const delay = window.setTimeout(() => {
    const warm = () => {
      if (signal.aborted || document.hidden) return;
      void fetch(nativeDocumentUrl('pdf'), {
        credentials: 'same-origin',
        priority: 'low',
        signal,
      })
        .then((response) => response.arrayBuffer())
        .catch(() => {});
    };
    if (typeof window.requestIdleCallback === 'function')
      idle = window.requestIdleCallback(warm);
    else warm();
  }, 2_000);
  signal.addEventListener(
    'abort',
    () => {
      window.clearTimeout(delay);
      if (idle !== undefined) window.cancelIdleCallback(idle);
    },
    { once: true },
  );
}
