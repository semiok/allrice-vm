import type { Context } from '@deepseek-ai/cordis';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BrandMediaPluginPicker,
  createBrandMediaModuleClient,
  useBrandMediaModuleEntry,
} from '../../../apps/web/app/chatflow/brand-media/frontend-module-entry';
import { useEmployeeCapabilitiesPluginLayer } from '../../../apps/web/app/chatflow/employee-capabilities-panel';
import { useCapabilityEscape } from '../../../apps/web/app/chatflow/use-capability-escape';
import { EmployeePluginSection } from '../../../apps/web/app/chatflow/employee-capability-presentation';
import {
  Button,
  IconChevronRightOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { brandMediaModule, brandMediaRelease } from '@allrice/contracts';
import {
  EmployeePluginUnavailableError,
  sameEmployeePluginGrant,
  sameEmployeePluginScope,
  type EmployeePluginGrant,
  type EmployeePluginSelection,
} from './employee-plugin-carrier-authority';
import type { EmployeePluginCarrier } from './employee-plugin-carrier';
import {
  employeePluginDirectoryChanged,
  employeePluginGrantChanged,
  readEmployeePluginDirectory,
} from './employee-plugin-carrier-http';
import {
  createEmployeeBrandMediaClient,
  type EmployeeBrandMediaTarget,
} from './employee-brand-media-client';
import {
  EmployeeBrandMediaOpening,
  EmployeeBrandMediaWorkspace,
  type BrandMediaUploadRetry,
} from './employee-brand-media-workspace';
import { BrandMediaReadError } from './employee-brand-media-files';
import css from './employee-brand-media.module.css';

const moduleId = brandMediaRelease.moduleId;
type LauncherFocus = {
  selection: EmployeePluginSelection;
  grant: EmployeePluginGrant;
  cancel(): void;
};
const focusReturns = new WeakMap<AbortSignal, LauncherFocus>();

function restoreLauncher(
  button: HTMLButtonElement | null,
  selection: EmployeePluginSelection,
  grant: EmployeePluginGrant | null | undefined,
) {
  const pending = focusReturns.get(selection.signal);
  if (
    !pending ||
    !button?.isConnected ||
    button.disabled ||
    selection.signal.aborted ||
    !sameEmployeePluginScope(pending.selection.scope, selection.scope) ||
    !sameEmployeePluginGrant(pending.grant, grant ?? null)
  )
    return;
  button.focus({ preventScroll: true });
  if (button === document.activeElement) pending.cancel();
}

function returnLauncherFocus(
  selection: EmployeePluginSelection,
  grant: EmployeePluginGrant,
) {
  const { signal } = selection;
  if (signal.aborted) return;
  focusReturns.get(signal)?.cancel();
  const completed = new AbortController();
  const lifetime = AbortSignal.any([signal, completed.signal]);
  const intent: LauncherFocus = {
    selection,
    grant,
    cancel() {
      completed.abort();
      if (focusReturns.get(signal) === intent) focusReturns.delete(signal);
    },
  };
  focusReturns.set(signal, intent);
  // The launcher can remount with the native Dock on return. Later user
  // input supersedes the automatic return before a delayed grant can focus it.
  for (const event of ['pointerdown', 'keydown'])
    document.addEventListener(event, intent.cancel, {
      capture: true,
      signal: lifetime,
    });
}

export function observeBrandMediaGrant(
  target: EmployeeBrandMediaTarget,
  opening: AbortSignal,
  revoke: () => void,
) {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => opening.removeEventListener('abort', aborted);
    function aborted() {
      cleanup();
      reject(new EmployeePluginUnavailableError());
    }
    if (opening.aborted) {
      aborted();
      return;
    }
    opening.addEventListener('abort', aborted, { once: true });
    function unavailable(error: unknown) {
      cleanup();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event(employeePluginDirectoryChanged));
        window.dispatchEvent(
          new Event(employeePluginGrantChanged(target.scope)),
        );
      }
      revoke();
      reject(error);
    }
    void createEmployeeBrandMediaClient(target)
      .observe(
        () => {
          cleanup();
          resolve();
        },
        () => unavailable(new EmployeePluginUnavailableError()),
      )
      .catch(unavailable);
  });
}

export function bindEmployeeBrandMedia(ctx: Context) {
  return ctx.inject(['allriceEmployeePluginCarrier'], (native) => {
    native.effect(() => {
      // The main slot can unmount during a transport interruption. Retain
      // only the pending receipt, not the File or any browser storage.
      const uploadRetry: BrandMediaUploadRetry = {};
      const loginSessionId =
        typeof window === 'undefined'
          ? undefined
          : window.__ALLRICE_ACCOUNT_WORKBENCH__?.loginSessionId;
      return native.allriceEmployeePluginCarrier.register({
        moduleId,
        Opening: EmployeeBrandMediaOpening,
        Panel: (panel) => (
          <EmployeeBrandMediaWorkspace
            panel={panel}
            uploadRetry={uploadRetry}
            loginSessionId={loginSessionId}
          />
        ),
        async readOpeningMonth(target, calendar, signal) {
          const month = await createEmployeeBrandMediaClient({
            ...target,
            loginSessionId,
          }).read({ view: 'calendar', ...calendar }, signal);
          if (
            month.view !== 'calendar' ||
            month.items.some(
              (item) =>
                item.workspaceId !== target.scope.workspaceId ||
                item.instanceId !== target.scope.employeeInstanceId,
            )
          )
            throw new EmployeePluginUnavailableError();
          return month;
        },
        observeGrant: (target, signal, revoke) =>
          observeBrandMediaGrant({ ...target, loginSessionId }, signal, revoke),
      });
    });
  });
}

export function EmployeeBrandMediaLauncher({
  selection,
  active,
  carrier,
  employeeName,
}: {
  selection: EmployeePluginSelection;
  active: AbortSignal;
  carrier: () => EmployeePluginCarrier | undefined;
  employeeName?: string;
}) {
  const [grant, setGrant] = useState<EmployeePluginGrant | null>();
  const [attempt, setAttempt] = useState(0);
  const [directoryReady, setDirectoryReady] = useState(false);
  const setPluginLayer = useEmployeeCapabilitiesPluginLayer();
  const [error, setError] = useState('');
  const [opening, setOpening] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const {
    organizationId,
    personId,
    workspaceId,
    employeeInstanceId,
    threadId,
  } = selection.scope;
  const { signal } = selection;
  useEffect(() => {
    const lifecycle = new AbortController();
    const current = AbortSignal.any([active, signal, lifecycle.signal]);
    const scope = {
      organizationId,
      personId,
      workspaceId,
      employeeInstanceId,
      threadId,
    };
    void readEmployeePluginDirectory(scope, current)
      .then(async (modules) => {
        if (current.aborted) return;
        const found = modules?.find(
          ({ release }) => release.moduleId === moduleId,
        );
        setDirectoryReady(modules !== null);
        if (
          !found?.employee ||
          !sameEmployeePluginGrant(found, {
            ...found,
            release: brandMediaRelease,
          })
        ) {
          setGrant(null);
          return;
        }
        let valid = true;
        const reconnect = () => {
          valid = false;
          if (current.aborted) return;
          setGrant(null);
          void readEmployeePluginDirectory(scope, current)
            .then((modules) => {
              if (current.aborted) return;
              setDirectoryReady(modules !== null);
              if (modules?.some(({ release }) => release.moduleId === moduleId))
                setError('品牌自媒体连接已中断。');
            })
            .catch(() => {
              if (current.aborted) return;
              setDirectoryReady(false);
              setError('品牌自媒体连接已中断。');
            });
        };
        await observeBrandMediaGrant(
          { scope, grant: found, signal: current },
          current,
          reconnect,
        );
        if (valid && !current.aborted) setGrant(found);
      })
      .catch((error: unknown) => {
        if (current.aborted) return;
        setGrant(null);
        setDirectoryReady(false);
        if (!(error instanceof EmployeePluginUnavailableError))
          setError('暂时无法读取品牌自媒体的启用状态。');
      });
    return () => lifecycle.abort();
  }, [
    active,
    signal,
    attempt,
    organizationId,
    personId,
    workspaceId,
    employeeInstanceId,
    threadId,
  ]);
  useLayoutEffect(() => {
    restoreLauncher(trigger.current, selection, grant);
  }, [selection, grant, opening]);
  async function open() {
    const pluginCarrier = carrier();
    if (!pluginCarrier || !grant || active.aborted || signal.aborted) return;
    setError('');
    setOpening(true);
    try {
      await pluginCarrier.open(
        moduleId,
        () => {
          returnLauncherFocus(selection, grant);
          restoreLauncher(trigger.current, selection, grant);
        },
        active,
        { launcher: trigger.current ?? undefined },
      );
    } catch {
      if (!active.aborted && !signal.aborted) {
        setError('品牌自媒体暂时无法打开，请核对当前员工和对话权限。');
        setAttempt((previous) => previous + 1);
      }
    } finally {
      if (!active.aborted && !signal.aborted) setOpening(false);
    }
  }

  function showPicker() {
    if (!setPluginLayer || !employeeName || active.aborted || signal.aborted)
      return;
    setPluginLayer(
      <AccountBrandMediaPicker
        selection={selection}
        active={active}
        employeeName={employeeName}
        close={() => {
          setPluginLayer(null);
          window.dispatchEvent(new Event(employeePluginDirectoryChanged));
          setAttempt((previous) => previous + 1);
        }}
      />,
    );
  }

  if (!employeeName && !grant && !error) return null;

  return (
    <div className={css.launcher}>
      {employeeName ? (
        <EmployeePluginSection
          headingId="employee-account-plugin-heading"
          compactOpen
          plugins={
            grant
              ? [
                  {
                    id: moduleId,
                    name: brandMediaModule.displayName,
                    description: '想选题、写文章、安排发布计划',
                    href: '#brand-media',
                    onOpen: () => void open(),
                    openButtonRef: trigger,
                    opening,
                  },
                ]
              : []
          }
          onAdd={directoryReady ? showPicker : undefined}
        />
      ) : (
        grant && (
          <Button
            ref={trigger}
            variant="outline"
            aria-label={`打开 ${brandMediaModule.displayName}`}
            disabled={opening}
            icon={<IconChevronRightOutlineRegular size={16} />}
            onClick={() => void open()}
          >
            {brandMediaModule.displayName}
          </Button>
        )
      )}
      {error && (
        <BrandMediaReadError
          message={error}
          retry={() => {
            setError('');
            setAttempt((previous) => previous + 1);
          }}
        />
      )}
    </div>
  );
}

function AccountBrandMediaPicker({
  selection,
  active,
  employeeName,
  close,
}: {
  selection: EmployeePluginSelection;
  active: AbortSignal;
  employeeName: string;
  close: () => void;
}) {
  const {
    organizationId,
    personId,
    workspaceId,
    employeeInstanceId,
    threadId,
  } = selection.scope;
  const scope = useMemo(
    () => ({
      organizationId,
      ownerId: personId,
      workspaceId,
      instanceId: employeeInstanceId,
      panelThreadId: threadId,
      headers: {
        'x-allrice-organization-id': organizationId,
        'x-allrice-expected-viewer-id': personId,
        'x-allrice-workspace-id': workspaceId,
      },
    }),
    [organizationId, personId, workspaceId, employeeInstanceId, threadId],
  );
  const lifetime = useMemo(
    () => AbortSignal.any([selection.signal, active]),
    [selection.signal, active],
  );
  const client = useMemo(() => createBrandMediaModuleClient(scope), [scope]);
  const controller = useBrandMediaModuleEntry(
    threadId,
    client,
    lifetime,
    () => {
      window.dispatchEvent(
        new Event(employeePluginGrantChanged(selection.scope)),
      );
      close();
    },
  );
  const picker = useRef<HTMLElement>(null);
  useCapabilityEscape(picker, true, () => {
    if (!controller.busy) close();
  });
  return (
    <BrandMediaPluginPicker
      controller={{ ...controller, setPicker: close }}
      pickerRef={picker}
      employeeName={employeeName}
    />
  );
}
