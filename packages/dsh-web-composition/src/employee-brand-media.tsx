import type { Context } from '@deepseek-ai/cordis';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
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
  type EmployeePluginWriteTarget,
} from './employee-plugin-carrier-authority';
import type { EmployeePluginCarrier } from './employee-plugin-carrier';
import { readEmployeePluginGrant } from './employee-plugin-carrier-http';
import { createEmployeeBrandMediaClient } from './employee-brand-media-client';
import {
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
  target: EmployeePluginWriteTarget,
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
      return native.allriceEmployeePluginCarrier.register({
        moduleId,
        Panel: (panel) => (
          <EmployeeBrandMediaWorkspace
            panel={panel}
            uploadRetry={uploadRetry}
          />
        ),
        observeGrant: observeBrandMediaGrant,
      });
    });
  });
}

export function EmployeeBrandMediaLauncher({
  selection,
  active,
  carrier,
}: {
  selection: EmployeePluginSelection;
  active: AbortSignal;
  carrier: () => EmployeePluginCarrier | undefined;
}) {
  const [grant, setGrant] = useState<EmployeePluginGrant | null>();
  const [attempt, setAttempt] = useState(0);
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
    void readEmployeePluginGrant(scope, moduleId, current)
      .then(async (found) => {
        if (current.aborted) return;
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
          void readEmployeePluginGrant(scope, moduleId, current)
            .then((available) => {
              if (!current.aborted && available?.employee)
                setError('品牌自媒体连接已中断。');
            })
            .catch(() => {
              if (!current.aborted) setError('品牌自媒体连接已中断。');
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
  if (!grant && !error) return null;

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

  return (
    <div className={css.launcher}>
      {grant && (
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
