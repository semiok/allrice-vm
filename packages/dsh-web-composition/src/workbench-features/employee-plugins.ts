import { createElement } from 'react';
import { WorkbenchQueryProvider } from '@allrice/ui/workbench';
import { brandMediaModule } from '@allrice/contracts';
import { bindEmployeeBrandMedia } from '../employee-brand-media';
import { bindEmployeePluginCarrier } from '../employee-plugin-carrier';
import { readEmployeePluginGrant } from '../employee-plugin-carrier-http';

import type { WorkbenchFeature } from './scope';

import type { EmployeeAccountWorkbenchPort } from '../employee-account-workbench';

import type { createAccountWorkbenchQueries } from './queries';

type PluginPorts = Pick<
  EmployeeAccountWorkbenchPort,
  | 'loginSessionId'
  | 'openBrandMedia'
  | 'brandMediaReadAuthority'
  | 'onSelectionStarted'
> & {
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
      brandMediaReadAuthority: port.brandMediaReadAuthority,
      ...(port.openBrandMedia && {
        async bootstrapBrandMedia(selection, calendar, signal) {
          const view = scope.selection.getSnapshot();
          if (!view || view.signal !== selection.signal)
            throw new DOMException('Session unavailable', 'AbortError');
          port.onSelectionStarted?.(signal);
          const seed = await port.openBrandMedia!(view.root.target, {
            calendar,
            signal,
            focused: true,
          });
          signal.throwIfAborted();
          if (
            scope.selection.getSnapshot() !== view ||
            seed.root !== view.root.target
          )
            throw new DOMException('Session unavailable', 'AbortError');
          return seed;
        },
      }),
      ...(queries && {
        openQueries(selection, grant, signal) {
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
            grant.release.moduleId === brandMediaModule.id
              ? port.brandMediaReadAuthority?.()
              : undefined,
          );
          return {
            scope: query,
            render: (children) =>
              createElement(WorkbenchQueryProvider, { scope: query, children }),
          };
        },
      }),
    });
    if (port.brandMediaReadAuthority) bindEmployeeBrandMedia(native);
    return () => {};
  },
};
