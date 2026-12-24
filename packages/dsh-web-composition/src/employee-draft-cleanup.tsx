import { Button, StatusNotice } from '@allrice/ui/workbench';
import { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

function DraftCleanupRetry({ retry }: { retry(): void }) {
  const button = useRef<HTMLElement>(null);
  const [pending, setPending] = useState(false);
  useLayoutEffect(() => button.current?.focus(), []);
  return (
    <StatusNotice tone="danger">
      <p>暂时无法清理本地会话草稿，请重试。</p>
      <Button
        ref={button}
        loading={pending}
        onClick={() => {
          setPending(true);
          retry();
        }}
      >
        重试
      </Button>
    </StatusNotice>
  );
}

/** Keep the retired document closed until storage cleanup settles. */
export async function finishAccountDraftCleanup(
  cleanup: () => Promise<boolean>,
  options?: { keepEntry?: true },
) {
  if (await cleanup()) return;
  const shield = document.body.querySelector(
    ':scope > [data-allrice-account-reconnect-status="shield"]',
  );
  const mount = document.createElement('div');
  if (options?.keepEntry && !shield)
    (
      document.querySelector('[data-employee-transition]') ?? document.body
    ).prepend(mount);
  else (shield ?? document.body).replaceChildren(mount);
  const view = createRoot(mount);
  document.documentElement.inert = false;
  document.documentElement.style.removeProperty('display');
  let attempt = 0;
  try {
    do {
      await new Promise<void>((retry) => {
        view.render(<DraftCleanupRetry key={attempt++} retry={retry} />);
      });
    } while (!(await cleanup()));
  } finally {
    view.unmount();
    mount.remove();
  }
}
