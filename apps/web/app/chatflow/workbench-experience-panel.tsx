'use client';

import { useCallback, useMemo, useRef, useState } from 'react';
import { EmployeeMemoryManager } from './employee-memory-manager';
import {
  personalEmployeeMemorySourceReader,
  type MemoryWriteStore,
} from '../../lib/memory/employee-memory-client';
import {
  createEmployeeMemoryDrafts,
  type EmployeeMemoryDrafts,
} from '../../lib/memory/employee-memory-drafts';
import css from './workbench-experience-panel.module.css';

/** The retained dock kind hosts current employee memory only. */
export function WorkbenchExperiencePanel(props: {
  scopeId: string;
  workspaceId: string;
  employees: Array<{ id: string; name: string }>;
  headers: Record<string, string>;
  active: boolean;
  memoryRequest: { instanceId: string; revision: number };
  memoryWrites?: MemoryWriteStore;
  memoryDrafts?: Map<string, EmployeeMemoryDrafts>;
}) {
  const localMemoryWrites = useRef<MemoryWriteStore>(new Map());
  const [localDrafts] = useState(() => new Map<string, EmployeeMemoryDrafts>());
  const roster = props.memoryDrafts ?? localDrafts;
  const { instanceId } = props.memoryRequest;
  let drafts = roster.get(instanceId);
  if (!drafts) {
    drafts = createEmployeeMemoryDrafts();
    roster.set(instanceId, drafts);
  }
  const onSignInRequired = useCallback(() => {
    for (const store of roster.values()) store.clear();
  }, [roster]);
  const readSource = useMemo(
    () => personalEmployeeMemorySourceReader(props.headers),
    [props.headers],
  );
  return (
    <section
      className={css.panel}
      aria-label="记忆"
      hidden={!props.active}
      style={!props.active ? { display: 'none' } : undefined}
    >
      <div className={css.body} style={{ padding: 0, overflow: 'hidden' }}>
        <EmployeeMemoryManager
          key={`${props.scopeId}/${props.workspaceId}/${props.memoryRequest.instanceId}`}
          scopeId={props.scopeId}
          workspaceId={props.workspaceId}
          instanceId={props.memoryRequest.instanceId}
          employeeName={
            props.employees.find(
              (item) => item.id === props.memoryRequest.instanceId,
            )?.name
          }
          headers={props.headers}
          writes={props.memoryWrites ?? localMemoryWrites.current}
          drafts={drafts}
          onSignInRequired={onSignInRequired}
          readSource={readSource}
          active={props.active}
        />
      </div>
    </section>
  );
}
