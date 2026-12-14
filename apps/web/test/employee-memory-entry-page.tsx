// Real U1 entry/DSH shell; HTTP is intercepted by the browser suite only.
import { createRoot } from 'react-dom/client';
import {
  createWorkbenchQueryDocument,
  WorkbenchQueryProvider,
} from '@allrice/ui/workbench';
import { useState, useMemo, type ReactNode } from 'react';
import { nativeMemoryUnknownText } from '@allrice/contracts';
import { checkEmployeeMemoryReceipt } from '../lib/memory/employee-memory-client';
import { bindEmployeeMemoryToolViews } from '../../../packages/dsh-web-composition/src/employee-memory-tool-view';
import { EmployeeDetailsDialog } from '../app/chatflow/employee-details-dialog';
import { setAppearance } from '../lib/theme/appearance';
import { useThemeSync } from '../components/theme/theme-controller';
import '../app/dsh-upstream/design-platform.css';
import '../app/dsh-upstream/base.css';
import '../app/dsh-upstream/scrollbar.css';
import '@allrice/ui/tokens.css';
import '../app/styles/base.css';
import '@allrice/ui/styles.css';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const query = new URLSearchParams(location.search);
const headers = {
  'x-allrice-expected-session-id': id(100),
  'x-allrice-expected-viewer-id': id(5),
};
const scopeId = `${id(3)}/${id(4)}/${id(5)}`;
setAppearance(query.get('theme') === 'dark' ? 'dark' : 'light');

function ProductThemeSync() {
  useThemeSync(location.pathname);
  return null;
}

// Test controls vary only the same public props used by the tenant host.
const authority = new AbortController();
const cache = createWorkbenchQueryDocument(
  { documentGeneration: id(99), organizationId: id(3), personId: id(5) },
  authority.signal,
);
function DetailsHost() {
  const [target, setTarget] = useState(id(7));
  const [open, setOpen] = useState(true);
  const scope = useMemo(
    () =>
      cache.openEmployeeScope(
        {
          workspaceId: id(4),
          employeeInstanceId: target,
          moduleId: 'employee',
        },
        authority.signal,
      ),
    [target],
  );
  return (
    <>
      <button id="switch-target" onClick={() => setTarget(id(17))}>
        切换详情员工（测试控件）
      </button>
      <button id="reopen" onClick={() => setOpen(true)}>
        重新打开（测试控件）
      </button>
      <WorkbenchQueryProvider scope={scope}>
        <EmployeeDetailsDialog
          open={open}
          scopeId={scopeId}
          instanceId={target}
          workspaceId={id(4)}
          headers={headers}
          organizationView={
            query.has('shared')
              ? { organizationId: id(3), userId: id(5) }
              : undefined
          }
          onClose={() => setOpen(false)}
          personaOnly
          scopeDenied={query.has('denied')}
        />
      </WorkbenchQueryProvider>
    </>
  );
}

function NativeReceipt() {
  let card: ReactNode;
  bindEmployeeMemoryToolViews(
    {
      slots: {
        inject(_key: string, register: () => void) {
          register();
        },
        register(
          { key }: { key: string },
          render: (props: object) => ReactNode,
        ) {
          if (key === 'mcp__allrice__memory_remember')
            card = render({
              phase: 'result',
              sessionId: id(110),
              block: {
                isError: false,
                content: [
                  {
                    type: 'text',
                    text:
                      nativeMemoryUnknownText +
                      '. Keep the original operation with reference ' +
                      id(2200) +
                      '.',
                  },
                ],
              },
            });
          return () => {};
        },
      },
    } as unknown as Parameters<typeof bindEmployeeMemoryToolViews>[0],
    (_session, reference, signal) =>
      checkEmployeeMemoryReceipt(
        { workspaceId: id(4), instanceId: id(7), headers },
        reference,
        signal,
      ),
  );
  return card;
}

createRoot(document.getElementById('root')!).render(
  <>
    <ProductThemeSync />
    {query.has('native-receipt') ? <NativeReceipt /> : <DetailsHost />}
  </>,
);
