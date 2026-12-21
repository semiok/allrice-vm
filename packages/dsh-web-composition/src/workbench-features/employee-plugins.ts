import { createElement } from 'react';
import { WorkbenchQueryProvider } from '@allrice/ui/workbench';
import { bindEmployeePluginCarrier } from '../employee-plugin-carrier';
import { readEmployeePluginGrant } from '../employee-plugin-carrier-http';

import type { WorkbenchFeature } from './scope';

import type { EmployeeAccountWorkbenchPort } from '../employee-account-workbench';

import type { createAccountWorkbenchQueries } from './queries';

type PluginPorts = Pick<EmployeeAccountWorkbenchPort, 'loginSessionId'> & {
  revealingSession(): boolean;
  queries: ReturnType<typeof createAccountWorkbenchQueries>['queries'];
};

export const employeePluginFeature: WorkbenchFeature<PluginPorts> = {
  id: 'employee-plugins',
  activeViews: ['conversation', 'employee-detail', 'plugin'],
  mount(scope) {
    const { native, signal: active, ports: port } = scope;
    const { queries } = port;
    bindEmployeePluginCarrier(native, {
      signal: active,
      revealingSession: port.revealingSession,
      subscribe: scope.subscribe,
      resolveScope(nativeId) {
        const view = scope.selection.getSnapshot();
        return view?.root.target.nativeSessionId === nativeId
          ? { scope: view.root.target, signal: view.signal }
          : null;
      },
      readGrant: (scope, moduleId, signal) =>
        readEmployeePluginGrant(scope, moduleId, signal, port.loginSessionId),
      ...(queries && {
        openQueries(selection, grant, signal, capabilityAuthority) {
          const view = scope.selection.getSnapshot();
          if (!view || view.signal !== selection.signal)
            throw new DOMException('Session unavailable', 'AbortError');
          const query = queries.openScope(
            view,
            {
              moduleId: grant.release.moduleId,
              moduleRevision: grant.revision,
            },
            signal,
            capabilityAuthority,
          );
          return {
            scope: query,
            render: (children) =>
              createElement(WorkbenchQueryProvider, { scope: query, children }),
          };
        },
      }),
    });
    return () => {};
  },
};
