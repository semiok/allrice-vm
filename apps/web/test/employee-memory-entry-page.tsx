// Real U1 entry/DSH shell; HTTP is intercepted by the browser suite only.
import { createRoot } from 'react-dom/client';
import { useState } from 'react';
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
function DetailsHost() {
  const [target, setTarget] = useState(id(7));
  return (
    <>
      <button id="switch-target" onClick={() => setTarget(id(17))}>
        切换详情员工（测试控件）
      </button>
      <EmployeeDetailsDialog
        open
        scopeId={scopeId}
        instanceId={target}
        workspaceId={id(4)}
        headers={headers}
        organizationView={
          query.has('shared')
            ? { organizationId: id(3), userId: id(5) }
            : undefined
        }
        onClose={() => {}}
        personaOnly
        scopeDenied={query.has('denied')}
      />
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <>
    <ProductThemeSync />
    <DetailsHost />
  </>,
);
