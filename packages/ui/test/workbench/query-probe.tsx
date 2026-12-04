'use client';

import { useEffect, useState } from 'react';
import { onlineManager } from '@tanstack/react-query';
import {
  createWorkbenchQueryDocument,
  useWorkbenchQuery,
  WorkbenchQueryProvider,
  type WorkbenchQueryScope,
  type WorkbenchRead,
} from '@allrice/ui/workbench';

const identity = {
  documentGeneration: 'browser-document',
  organizationId: 'tenant',
  personId: 'account',
};
const address = {
  workspaceId: 'workspace',
  employeeInstanceId: 'employee',
  rootId: 'admitted-root',
  moduleId: 'capability',
  moduleRevision: 1,
};
type View = { scope: WorkbenchQueryScope; request: WorkbenchRead<string> };

function Read({ request }: { request: WorkbenchRead<string> }) {
  const snapshot = useWorkbenchQuery(request);
  return (
    <output data-workbench-probe>{snapshot.data ?? snapshot.status}</output>
  );
}

export function QueryProbe() {
  const [view, setView] = useState<View>();
  const [mounted, setMounted] = useState(true);
  useEffect(() => {
    const owner = createWorkbenchQueryDocument(
      identity,
      new AbortController().signal,
    );
    const online = onlineManager.isOnline();
    let authority: AbortController;
    let scope: WorkbenchQueryScope;
    let settle: (value: string) => void;
    let pending: Promise<string>;
    let waiting: Promise<string>;
    let active: AbortSignal;
    const actions = {
      start() {
        onlineManager.setOnline(false);
        authority = new AbortController();
        scope = owner.openScope(address, authority.signal);
        pending = new Promise<string>((resolve) => {
          settle = resolve;
        });
        const request = {
          resource: 'inventory',
          staleTime: Infinity,
          read(signal: AbortSignal) {
            active = signal;
            return pending;
          },
        };
        waiting = scope.fetch(request);
        setView({ scope, request });
      },
      mounted: setMounted,
      async complete() {
        if (active.aborted)
          throw Error(
            'Shared read was cancelled while the scope was still authorized',
          );
        settle('first grant');
        try {
          return await waiting;
        } finally {
          onlineManager.setOnline(online);
        }
      },
      afterWrite() {
        pending = Promise.resolve('after write receipt');
        return scope.invalidate('inventory');
      },
      revoke: () => authority.abort(),
      admit() {
        authority = new AbortController();
        scope = owner.openScope(address, authority.signal);
        setView({
          scope,
          request: {
            resource: 'inventory',
            staleTime: Infinity,
            read: async () => 'second grant',
          },
        });
      },
    };
    Object.assign(window, { __workbenchQueryProbe: actions });
    return () => {
      owner.dispose();
      onlineManager.setOnline(online);
      Reflect.deleteProperty(window, '__workbenchQueryProbe');
    };
  }, []);
  return view && mounted ? (
    <div hidden>
      <WorkbenchQueryProvider
        scope={view.scope}
        fallback={<output data-workbench-probe>revoked</output>}
      >
        <Read request={view.request} />
      </WorkbenchQueryProvider>
    </div>
  ) : null;
}
