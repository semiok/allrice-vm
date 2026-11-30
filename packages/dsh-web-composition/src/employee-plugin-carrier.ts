import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import { createElement, type ComponentType } from 'react';
import {
  EmployeePluginUnavailableError,
  sameEmployeePluginGrant,
  sameEmployeePluginScope,
  type EmployeePluginAccess,
  type EmployeePluginScope,
  type EmployeePluginWriteTarget,
} from './employee-plugin-carrier-authority';
import {
  trackEmployeePluginSelection,
  type PluginNativeSessionId,
} from './employee-plugin-carrier-selection';

export interface EmployeePluginCarrierOwner {
  readonly signal: AbortSignal;
  /** Resolve only an application-registered native address in the owner scope. */
  resolveScope(id: PluginNativeSessionId): EmployeePluginScope | null;
  subscribe(listener: () => void): () => void;
}

export interface EmployeePluginPanel {
  readonly signal: AbortSignal;
  returnToChat(): void;
  /** The endpoint must also check the supplied grant in its write transaction. */
  write<T>(
    submit: (target: EmployeePluginWriteTarget) => Promise<T>,
  ): Promise<T>;
}

export interface EmployeePluginRegistration {
  readonly moduleId: string;
  readonly access: EmployeePluginAccess;
  readonly Panel: ComponentType<EmployeePluginPanel>;
}

export interface EmployeePluginCarrier {
  register(registration: EmployeePluginRegistration): () => void;
  open(moduleId: string): Promise<void>;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceEmployeePluginCarrier: EmployeePluginCarrier;
  }
}

export function bindEmployeePluginCarrier(
  ctx: Context,
  owner: EmployeePluginCarrierOwner,
) {
  return ctx.plugin({
    inject: ['layout', 'slots', 'sidebarRight', 'sessions'],
    apply(native: Context) {
      const registrations = new Map<string, EmployeePluginRegistration>();
      const lifetime = new AbortController();
      const ownerSignal = AbortSignal.any([owner.signal, lifetime.signal]);
      const sessionSelection = trackEmployeePluginSelection(native);
      const getScope = () => {
        const nativeId = sessionSelection.selected();
        return nativeId ? owner.resolveScope(nativeId) : null;
      };
      type Use = {
        readonly registration: EmployeePluginRegistration;
        readonly abort: AbortController;
        current(): boolean;
      };
      type Active = Use & {
        readonly key: MainPanelId;
        readonly panel: EmployeePluginPanel;
      };
      let pending: Use | undefined;
      let active: Active | undefined;

      const keyFor = (moduleId: string) =>
        `allrice.employee-plugin.${moduleId}` as MainPanelId;
      const selected = () =>
        native.layout.panelInfo.getSnapshot().activePanelId;

      function exit(use: Active, returnToChat: boolean) {
        if (active !== use) return;
        active = undefined;
        use.abort.abort();
        if (returnToChat && selected() === use.key)
          native.layout.selectPanel(null);
      }

      function checkOwner() {
        if (pending && !pending.current()) pending.abort.abort();
        if (active && !active.current()) exit(active, true);
      }

      const offOwner = owner.subscribe(checkOwner);
      const offSelection = sessionSelection.subscribe(checkOwner);
      const offLayout = native.layout.panelInfo.subscribe(() => {
        const key = selected();
        if (active && key !== active.key) exit(active, false);
        if (
          !active &&
          key &&
          [...registrations.keys()].some((id) => keyFor(id) === key)
        )
          native.layout.selectPanel(null);
      });
      ownerSignal.addEventListener('abort', checkOwner, { once: true });
      native.effect(() => () => {
        lifetime.abort();
        offOwner();
        offSelection();
        offLayout();
      });

      native.provide('allriceEmployeePluginCarrier', {
        register(registration) {
          ownerSignal.throwIfAborted();
          const { moduleId, access, Panel } = registration;
          if (registrations.has(moduleId))
            throw new Error(`Duplicate employee plugin: ${moduleId}`);
          const key = keyFor(moduleId);
          const remove = native.slots.inject('main', () =>
            native.slots.register({ name: 'main', key }, () => {
              const use = active;
              if (use?.registration !== registration || !use.current())
                return null;
              return createElement(
                'div',
                {
                  style: { blockSize: '100%', minBlockSize: 0 },
                  onKeyDown(event: React.KeyboardEvent) {
                    if (
                      event.key !== 'Escape' ||
                      event.defaultPrevented ||
                      event.nativeEvent.isComposing
                    )
                      return;
                    event.preventDefault();
                    event.stopPropagation();
                    use.panel.returnToChat();
                  },
                },
                createElement(Panel, use.panel),
              );
            }),
          );
          registrations.set(moduleId, registration);
          const offAccess = access.subscribe(checkOwner);
          const dispose = () => {
            if (registrations.get(moduleId) !== registration) return;
            registrations.delete(moduleId);
            checkOwner();
            offAccess();
            remove();
            ownerSignal.removeEventListener('abort', dispose);
          };
          ownerSignal.addEventListener('abort', dispose, { once: true });
          if (ownerSignal.aborted) dispose();
          return dispose;
        },
        async open(moduleId) {
          const registration = registrations.get(moduleId);
          const scopeSnapshot = getScope();
          const grantSnapshot =
            registration &&
            scopeSnapshot &&
            registration.access.getGrant(scopeSnapshot);
          if (
            ownerSignal.aborted ||
            !registration ||
            !scopeSnapshot ||
            !grantSnapshot ||
            grantSnapshot.release.moduleId !== moduleId
          )
            throw new EmployeePluginUnavailableError();

          const scope = Object.freeze({ ...scopeSnapshot });
          const grant = Object.freeze({
            revision: grantSnapshot.revision,
            release: Object.freeze({ ...grantSnapshot.release }),
          });
          pending?.abort.abort();
          const abort = new AbortController();
          const signal = AbortSignal.any([ownerSignal, abort.signal]);
          const current = () =>
            !signal.aborted &&
            registrations.get(moduleId) === registration &&
            sameEmployeePluginScope(scope, getScope()) &&
            sameEmployeePluginGrant(grant, registration.access.getGrant(scope));
          const attempt = { registration, abort, current };
          pending = attempt;
          try {
            const openSignal = AbortSignal.any([
              signal,
              native.layout.beginNavigation(),
            ]);
            if (
              !(await registration.access.revalidate(
                scope,
                grant,
                openSignal,
              )) ||
              !current() ||
              openSignal.aborted
            )
              throw new EmployeePluginUnavailableError();
            if (active?.registration === registration && active.current())
              return;
            const use: Active = {
              ...attempt,
              key: keyFor(moduleId),
              panel: {
                signal,
                returnToChat: () => exit(use, true),
                async write(submit) {
                  if (active !== use || !current())
                    throw new EmployeePluginUnavailableError();
                  const allowed = await registration.access.revalidate(
                    scope,
                    grant,
                    signal,
                  );
                  if (!allowed || active !== use || !current()) {
                    exit(use, true);
                    throw new EmployeePluginUnavailableError();
                  }
                  const result = await submit({ scope, grant, signal });
                  signal.throwIfAborted();
                  return result;
                },
              },
            };
            if (active) exit(active, false);
            active = use;
            try {
              native.layout.selectPanel(use.key);
            } catch (error) {
              exit(use, true);
              throw error;
            }
          } finally {
            if (pending === attempt) pending = undefined;
          }
        },
      });
    },
  });
}
