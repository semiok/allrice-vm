'use client';

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  IconArchiveOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { Workspace } from '../chatflow-types';
import { OpenEmployeeArchive } from './employee-sidebar-management';
import archiveStyles from '../session-archive.module.css';
import { EmployeeCreateDialog } from '../employee-create-dialog';
import styles from './employee-native-page.module.css';
import { EntryStatus } from './employee-entry-status';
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
  const [showArchive, setShowArchive] = useState(false);
  const createButton = useRef<HTMLButtonElement>(null);
  const restoreCreateFocus = useRef(false);
  useLayoutEffect(() => {
    if (open || starting || !restoreCreateFocus.current) return;
    restoreCreateFocus.current = false;
    createButton.current?.focus({ preventScroll: true });
  }, [open, starting]);
  const workspace = useMemo<Workspace>(
    () => ({
      organizationId,
      workspaceId,
      viewerId,
      canAdminister: false,
      employees: [],
      employeeProfiles: [],
      sessions: [],
      sessionModels: [],
    }),
    [organizationId, workspaceId, viewerId],
  );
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
        className={styles.status}
        inert={open || starting}
        aria-hidden={open || starting || undefined}
      >
        <section>
          <h1>还没有 AI 员工</h1>
          <p>创建员工后，就可以开始对话。</p>
          <div className={archiveStyles.newWorkActions}>
            <Button
              ref={createButton}
              variant="primary"
              onClick={() => setOpen(true)}
            >
              创建员工
            </Button>
            <Tooltip label="查看归档">
              <Button
                variant="outline"
                type="button"
                aria-label="查看归档"
                onClick={() => setShowArchive(true)}
              >
                <IconArchiveOutlineRegular size={18} />
              </Button>
            </Tooltip>
          </div>
        </section>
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
        {showArchive && (
          <OpenEmployeeArchive
            workspace={workspace}
            management={{
              scopeId: viewerId,
              headers,
              onEmployeeChanged: (instance) => {
                if (!instance.archivedAt)
                  window.location.assign(
                    '/chatflow/4.0?' +
                      new URLSearchParams({
                        workspaceId: instance.workspaceId,
                        employeeInstanceId: instance.id,
                      }),
                  );
              },
              onSessionChanged: () => {},
            }}
            onClose={() => setShowArchive(false)}
          />
        )}
      </main>
      {starting && (
        <EmployeeEntryTransition>
          <EntryStatus
            status="account-preparing"
            settled={false}
            retry={() => location.reload()}
          />
        </EmployeeEntryTransition>
      )}
    </>
  );
}
