'use client';

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { EmployeeCreateDialog } from '../employee-create-dialog';
import { EmptyEmployeeEntry, EntryStatus } from './employee-entry-status';
import { EmployeeEntryTransition } from './employee-entry-transition';

export function EmployeeFirstStart({
  organizationId,
  workspaceId,
  viewerId,
}: {
  organizationId: string;
  workspaceId: string;
  viewerId: string;
}) {
  const [open, setOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const createButton = useRef<HTMLButtonElement>(null);
  const restoreCreateFocus = useRef(false);
  useLayoutEffect(() => {
    if (open || starting || !restoreCreateFocus.current) return;
    restoreCreateFocus.current = false;
    createButton.current?.focus({ preventScroll: true });
  }, [open, starting]);
  const headers = useMemo(
    () => ({
      'x-allrice-organization-id': organizationId,
      'x-allrice-workspace-id': workspaceId,
      'x-allrice-expected-viewer-id': viewerId,
    }),
    [organizationId, workspaceId, viewerId],
  );

  return (
    <>
      <main
        inert={open || starting}
        aria-hidden={open || starting || undefined}
      >
        <EmptyEmployeeEntry
          createButton={createButton}
          onCreate={() => setOpen(true)}
        />
      </main>
      {open && (
        <EmployeeCreateDialog
          personal
          workspace={{ organizationId, workspaceId, viewerId }}
          headers={headers}
          onClose={() => {
            restoreCreateFocus.current = true;
            setOpen(false);
          }}
          onCreated={(instance) => {
            const query = new URLSearchParams({
              workspaceId: instance.workspaceId,
              employeeInstanceId: instance.id,
            });
            setStarting(true);
            setOpen(false);
            window.location.assign(`/chatflow/4.0?${query}`);
          }}
        />
      )}
      {starting && (
        <EmployeeEntryTransition>
          <EntryStatus status="account-preparing" settled={false} />
        </EmployeeEntryTransition>
      )}
    </>
  );
}
