import type { EmployeeWorkbenchQueryHub } from '../employee-account-workbench';
import { bindEmployeeScienceMention } from '../employee-science-mention';
import { bindSciencePackQueryHub } from '../employee-science-pack-http';
import { bindEmployeeScienceReviewBoard } from '../employee-science-review-board';
import type { WorkbenchFeature } from './scope';

export const queryFeature: WorkbenchFeature<{
  watchFileChanges(signal: AbortSignal): void;
}> = {
  id: 'workbench-queries',
  activeViews: [
    'conversation',
    'draft',
    'automation',
    'employee-detail',
    'plugin',
  ],
  mount({ signal, ports }) {
    ports.watchFileChanges(signal);
    return () => {};
  },
};

export const scienceFeature: WorkbenchFeature<{
  queryHub: EmployeeWorkbenchQueryHub;
  loginSessionId: string;
}> = {
  id: 'science',
  activeViews: ['conversation'],
  mount(scope) {
    const { native, signal, retainedSelection, ports } = scope;
    const dispose = bindSciencePackQueryHub(ports.queryHub);
    const reads = {
      signal,
      loginSessionId: ports.loginSessionId,
      queryReadAuthority: scope.queryReadAuthority,
      getDirectory: () => {
        const workspace = scope.workspace();
        return workspace ? { workspace } : null;
      },
      subscribeDirectory: scope.subscribe,
      isVisible: () => Boolean(scope.current()),
    };
    bindEmployeeScienceMention(native, reads, retainedSelection);
    bindEmployeeScienceReviewBoard(native, reads, retainedSelection);
    return dispose;
  },
};
