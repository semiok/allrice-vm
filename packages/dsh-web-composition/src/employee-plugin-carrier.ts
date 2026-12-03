import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import { createElement, type ComponentType } from 'react';
import { flushSync } from 'react-dom';
import {
  EmployeePluginUnavailableError,
  sameEmployeePluginGrant,
  sameEmployeePluginScope,
  type EmployeePluginGrant,
  type EmployeePluginScope,
  type EmployeePluginSelection,
  type EmployeePluginWriteTarget,
} from './employee-plugin-carrier-authority';
import {
  trackEmployeePluginSelection,
  type PluginNativeSessionId,
} from './employee-plugin-carrier-selection';

export interface EmployeePluginCarrierOwner {
  readonly signal: AbortSignal;
  /** Resolve only an application-registered native address in the owner scope. */
  resolveScope(id: PluginNativeSessionId): EmployeePluginSelection | null;
  readGrant(
    scope: EmployeePluginScope,
    moduleId: string,
    signal: AbortSignal,
  ): Promise<EmployeePluginGrant | null>;
  subscribe(listener: () => void): () => void;
}

export interface EmployeePluginPanel extends EmployeePluginWriteTarget {
  returnToChat(options?: { restoreFocus?: boolean }): void;
  /** The endpoint must check the supplied grant in its write transaction.
   * Surface an explicit access denial as EmployeePluginUnavailableError. */
  write<T>(
    submit: (target: EmployeePluginWriteTarget) => Promise<T>,
  ): Promise<T>;
}

export interface EmployeePluginRegistration {
  readonly moduleId: string;
  readonly Panel: ComponentType<EmployeePluginPanel>;
  /** An observed revocation can only invalidate a lease. Grants come from the owner. */
  subscribeRevoked?(listener: () => void): () => void;
  observeGrant?(
    target: EmployeePluginWriteTarget,
    opening: AbortSignal,
    revoke: () => void,
  ): Promise<void>;
}

export interface EmployeePluginCarrier {
  register(registration: EmployeePluginRegistration): () => void;
  open(
    moduleId: string,
    restoreFocus?: () => void,
    caller?: AbortSignal,
  ): Promise<void>;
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
      type Registration = {
        revision: number;
        observeGrant?: EmployeePluginRegistration['observeGrant'];
      };
      const registrations = new Map<string, Registration>();
      const lifetime = new AbortController();
      const ownerSignal = AbortSignal.any([owner.signal, lifetime.signal]);
      const sessionSelection = trackEmployeePluginSelection(native);
      const getScope = () => {
        const nativeId = sessionSelection.selected();
        return nativeId ? owner.resolveScope(nativeId) : null;
      };
      type Use = {
        readonly registration: Registration;
        readonly abort: AbortController;
        current(): boolean;
      };
      type Active = Use & {
        readonly key: MainPanelId;
        readonly grant: EmployeePluginGrant;
        readonly panel: EmployeePluginPanel;
      };
      let pending: (Use & { openSignal: AbortSignal }) | undefined;
      let active: Active | undefined;
      let bindingNavigation: { signal?: AbortSignal } | undefined;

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
        if (bindingNavigation) pending?.abort.abort();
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
        register(definition) {
          ownerSignal.throwIfAborted();
          const { moduleId, Panel } = definition;
          if (registrations.has(moduleId))
            throw new Error(`Duplicate employee plugin: ${moduleId}`);
          const registration = {
            revision: 0,
            observeGrant: definition.observeGrant,
          };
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
                      (event.target instanceof Element &&
                        event.target.closest('[role="dialog"]')) ||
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
          const offAccess = definition.subscribeRevoked?.(() => {
            registration.revision++;
            if (pending?.registration === registration) pending.abort.abort();
            if (active?.registration === registration) exit(active, true);
          });
          const dispose = () => {
            if (registrations.get(moduleId) !== registration) return;
            registrations.delete(moduleId);
            checkOwner();
            offAccess?.();
            remove();
            ownerSignal.removeEventListener('abort', dispose);
          };
          ownerSignal.addEventListener('abort', dispose, { once: true });
          if (ownerSignal.aborted) dispose();
          return dispose;
        },
        async open(moduleId, restoreFocus, caller) {
          const registration = registrations.get(moduleId);
          const selection = getScope();
          if (
            ownerSignal.aborted ||
            caller?.aborted ||
            !registration ||
            !selection ||
            selection.signal.aborted
          )
            throw new EmployeePluginUnavailableError();

          const scope = Object.freeze({ ...selection.scope });
          const revision = registration.revision;
          const previous = pending;
          const abort = new AbortController();
          const signal = AbortSignal.any([
            ownerSignal,
            selection.signal,
            abort.signal,
          ]);
          signal.addEventListener('abort', checkOwner, { once: true });
          const current = () => {
            if (signal.aborted || registrations.get(moduleId) !== registration)
              return false;
            const next = getScope();
            return (
              next?.signal === selection.signal &&
              sameEmployeePluginScope(scope, next.scope)
            );
          };
          const attempt = { registration, abort, current, openSignal: signal };
          pending = attempt;
          try {
            previous?.abort.abort();
            if (pending !== attempt || !current())
              throw new EmployeePluginUnavailableError();
            let navigation = bindingNavigation;
            if (navigation) {
              // A reentrant open shares the signal DSH is already creating.
              await Promise.resolve();
            } else {
              navigation = {};
              bindingNavigation = navigation;
              try {
                navigation.signal = native.layout.beginNavigation();
              } finally {
                bindingNavigation = undefined;
              }
            }
            if (!navigation.signal) throw new EmployeePluginUnavailableError();
            const openSignal = AbortSignal.any([
              signal,
              navigation.signal,
              ...(caller ? [caller] : []),
            ]);
            attempt.openSignal = openSignal;
            if (pending !== attempt || openSignal.aborted)
              throw new EmployeePluginUnavailableError();
            const grantSnapshot = await owner.readGrant(
              scope,
              moduleId,
              openSignal,
            );
            if (pending !== attempt || !current() || openSignal.aborted)
              throw new EmployeePluginUnavailableError();
            if (!grantSnapshot || grantSnapshot.release.moduleId !== moduleId) {
              if (active?.registration === registration) exit(active, true);
              throw new EmployeePluginUnavailableError();
            }
            const grant = Object.freeze({
              revision: grantSnapshot.revision,
              release: Object.freeze({ ...grantSnapshot.release }),
              ...(grantSnapshot.employee && {
                employee: Object.freeze({ ...grantSnapshot.employee }),
              }),
            });
            if (active?.registration === registration && active.current()) {
              if (sameEmployeePluginGrant(active.grant, grant)) return;
              exit(active, true);
              throw new EmployeePluginUnavailableError();
            }
            const target = Object.freeze({ scope, grant, signal });
            if (registration.observeGrant)
              await registration.observeGrant(target, openSignal, () =>
                abort.abort(),
              );
            const use: Active = {
              ...attempt,
              key: keyFor(moduleId),
              grant,
              panel: {
                ...target,
                returnToChat(options) {
                  if (active !== use) return;
                  pending?.abort.abort();
                  if (options?.restoreFocus === false || !restoreFocus) {
                    exit(use, true);
                    return;
                  }
                  // The remounted native composer focuses itself on commit.
                  // Restore the launcher's focus after that effect has run.
                  flushSync(() => exit(use, true));
                  queueMicrotask(() => {
                    if (
                      ownerSignal.aborted ||
                      selection.signal.aborted ||
                      registrations.get(moduleId) !== registration ||
                      registration.revision !== revision ||
                      (pending && !pending.openSignal.aborted) ||
                      selected() !== null
                    )
                      return;
                    const next = getScope();
                    if (
                      next?.signal === selection.signal &&
                      sameEmployeePluginScope(scope, next.scope)
                    )
                      restoreFocus();
                  });
                },
                async write(submit) {
                  if (active !== use || !current())
                    throw new EmployeePluginUnavailableError();
                  try {
                    const fresh = await owner.readGrant(
                      scope,
                      moduleId,
                      signal,
                    );
                    if (
                      !sameEmployeePluginGrant(grant, fresh) ||
                      active !== use ||
                      !current()
                    )
                      throw new EmployeePluginUnavailableError();
                    const result = await submit(target);
                    if (active !== use || !current())
                      throw new EmployeePluginUnavailableError();
                    return result;
                  } catch (error) {
                    if (
                      !current() ||
                      (error instanceof Error &&
                        error.name === 'EmployeePluginUnavailableError')
                    )
                      exit(use, true);
                    throw error;
                  }
                },
              },
            };
            if (active) exit(active, false);
            if (pending !== attempt || !current() || openSignal.aborted)
              throw new EmployeePluginUnavailableError();
            active = use;
            try {
              native.layout.selectPanel(use.key);
            } catch (error) {
              exit(use, true);
              throw error;
            }
          } finally {
            if (pending === attempt) pending = undefined;
            if (active?.abort !== abort) abort.abort();
          }
        },
      });
    },
  });
}
