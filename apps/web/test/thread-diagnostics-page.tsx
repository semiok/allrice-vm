import { createRoot } from 'react-dom/client';
import { AdminShell } from '../components/admin/admin-shell';
import { ThreadDiagnosticsPanel } from '../app/runtime-console/thread-diagnostics/panel';

createRoot(document.getElementById('root')!).render(
  <AdminShell
    items={[{ label: '运行诊断', icon: 'gauge', active: true, onSelect() {} }]}
  >
    <ThreadDiagnosticsPanel />
  </AdminShell>,
);
