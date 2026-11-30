'use client';

import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import { useEffect, useRef, useState } from 'react';
import {
  EmployeeSceneDialog,
  EmployeeSceneList,
} from './employee-scene-dialog';
import {
  useEmployeeSceneCatalog,
  type SceneSelection,
} from './use-employee-scene-catalog';
import type { ComponentProps } from 'react';

type Initial = NonNullable<
  ComponentProps<typeof EmployeeSceneDialog>['initial']
>;

export function EmployeeCapabilitiesWorkflow(props: {
  organizationId: string;
  scopeId: string;
  workspaceId: string;
  viewerId: string;
  instanceId: string;
  nativeThreadId: string;
  employeeName: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  ownerSignal: AbortSignal;
  onStart: (
    scene: SceneSelection,
    requireCurrent: () => Promise<void>,
  ) => Promise<void>;
  onDeliveries: () => void;
}) {
  const catalog = useEmployeeSceneCatalog(props);
  const [initial, setInitial] = useState<Initial | true>();
  const load = useRef(catalog.ensureLoaded);
  load.current = catalog.ensureLoaded;
  useEffect(() => {
    load.current();
  }, [catalog.key]);
  return (
    <>
      <EmployeeSceneList
        controller={catalog}
        employeeName={props.employeeName}
        embedded
        onChoose={(entry) => setInitial({ page: 'detail', entry })}
        onCreate={() => setInitial({ page: 'source' })}
      />
      {catalog.needsAuthorityRead && !initial && !catalog.error && (
        <Button
          size="sm"
          variant="outline"
          disabled={catalog.loading}
          onClick={() => void catalog.load(true)}
        >
          重新读取工作场景
        </Button>
      )}
      {catalog.mutation?.uncertain && !initial && (
        <Button size="sm" variant="outline" onClick={() => setInitial(true)}>
          核对上次操作
        </Button>
      )}
      {initial && (
        <EmployeeSceneDialog
          open
          controller={catalog}
          employeeName={props.employeeName}
          initial={initial === true ? undefined : initial}
          onClose={() => setInitial(undefined)}
          onBackToList={() => setInitial(undefined)}
          onStart={async (scene) => {
            await props.onStart(scene, () =>
              catalog.requireCurrentSelection(scene),
            );
            if (!props.signal.aborted) setInitial(undefined);
          }}
          onDeliveries={props.onDeliveries}
        />
      )}
    </>
  );
}
