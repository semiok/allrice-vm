import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import { createElement, useSyncExternalStore, type ComponentType } from 'react';
import { flushSync } from 'react-dom';
import { brandMediaModule } from '@allrice/contracts';
import type { EmployeeAccountQueryBinding } from './employee-account-workbench';
import {
  Button,
  IconChevronLeftOutlineRegular,
  IconInfoOutlineRegular,
  SegmentedTabs,
  TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives';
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
import css from './employee-brand-media.module.css';

export interface EmployeePluginCarrierOwner {
  readonly signal: AbortSignal;
  /** Resolve only an application-registered native address in the owner scope. */
  resolveScope(id: PluginNativeSessionId): EmployeePluginSelection | null;
  readGrant(
    scope: EmployeePluginScope,
    moduleId: string,
    signal: AbortSignal,
  ): Promise<EmployeePluginGrant | null>;
  openQueries?(
    selection: EmployeePluginSelection,
    grant: EmployeePluginGrant,
    signal: AbortSignal,
  ): EmployeeAccountQueryBinding;
  subscribe(listener: () => void): () => void;
}

export interface EmployeePluginPanel extends EmployeePluginWriteTarget {
  readonly queries?: EmployeeAccountQueryBinding['scope'];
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

const openingTabs = [
  {
    value: 'calendar',
    label: '排期表',
    id: 'brand-calendar-tab',
    panelId: 'brand-calendar',
  },
  {
    value: 'topics',
    label: '选题库',
    id: 'brand-topics-tab',
    panelId: 'brand-topics',
  },
  {
    value: 'articles',
    label: '文章库',
    id: 'brand-articles-tab',
    panelId: 'brand-articles',
  },
] as const;

function PluginOpening({
  moduleId,
  close,
}: {
  moduleId: string;
  close(): void;
}) {
  const brand = moduleId === brandMediaModule.id;
  return createElement(
    'section',
    {
      className: css.surface,
      'data-allrice-plugin-pending': moduleId,
    },
    createElement(
      'header',
      { className: css['surface-header'] },
      createElement(
        Button,
        {
          size: 'sm',
          icon: createElement(IconChevronLeftOutlineRegular, { size: 16 }),
          onClick: close,
        },
        '返回聊天',
      ),
      brand &&
        createElement(
          'h1',
          null,
          createElement(
            'span',
            { className: css['brand-icon'], 'aria-hidden': true },
            '文',
          ),
          brandMediaModule.displayName,
        ),
      brand &&
        createElement(
          'div',
          { inert: true, 'aria-hidden': true },
          createElement(SegmentedTabs, {
            items: openingTabs,
            value: 'calendar',
            onChange: () => undefined,
            label: '品牌自媒体工作区',
            className: css.navigation,
          }),
        ),
      brand &&
        createElement(
          Button,
          {
            size: 'sm',
            variant: 'outline',
            className: css.help,
            icon: createElement(IconInfoOutlineRegular, { size: 16 }),
            disabled: true,
          },
          '使用说明',
        ),
    ),
    createElement(
      'p',
      { className: css.empty, role: 'status' },
      createElement(TextShimmer, {
        active: true,
        children: brand ? '正在加载品牌自媒体…' : '正在加载工作区…',
      }),
    ),
  );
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
        returnToChat: EmployeePluginPanel['returnToChat'];
      };
      type View = {
        readonly use: Active;
        readonly panel?: EmployeePluginPanel;
        readonly queries?: EmployeeAccountQueryBinding;
      };
      let pending: (Use & { openSignal: AbortSignal }) | undefined;
      let view: View | undefined;
      let bindingNavigation: { signal?: AbortSignal } | undefined;
      const viewListeners = new Set<() => void>();
      const subscribeView = (listener: () => void) => {
        viewListeners.add(listener);
        return () => viewListeners.delete(listener);
      };
      const publishView = (next?: View) => {
        view = next;
        viewListeners.forEach((listener) => listener());
      };

      const keyFor = (moduleId: string) =>
        `allrice.employee-plugin.${moduleId}` as MainPanelId;
      const selected = () =>
        native.layout.panelInfo.getSnapshot().activePanelId;

      function exit(use: Active, returnToChat: boolean) {
        if (view?.use !== use) return;
        publishView();
        use.abort.abort();
        if (returnToChat && !view && selected() === use.key)
          native.layout.selectPanel(null);
      }

      function checkOwner() {
        if (pending && !pending.current()) pending.abort.abort();
        if (view && !view.use.current()) exit(view.use, true);
      }

      const offOwner = owner.subscribe(checkOwner);
      const offSelection = sessionSelection.subscribe(checkOwner);
      const offLayout = native.layout.panelInfo.subscribe(() => {
        if (bindingNavigation) pending?.abort.abort();
        const key = selected();
        if (view && key !== view.use.key) exit(view.use, false);
        if (
          !view &&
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
          const getView = () =>
            view?.use.registration === registration && view.use.current()
              ? view
              : undefined;
          function Surface({ snapshot }: { snapshot: typeof getView }) {
            const displayed = useSyncExternalStore(subscribeView, snapshot);
            if (!displayed) return null;
            const { use, panel, queries } = displayed;
            const content = panel
              ? createElement(Panel, panel)
              : createElement(PluginOpening, {
                  moduleId,
                  close: () => use.returnToChat(),
                });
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
                  use.returnToChat();
                },
              },
              queries ? queries.render(content) : content,
            );
          }
          const remove = native.slots.inject('main', () =>
            native.slots.register({ name: 'main', key }, () =>
              getView() ? createElement(Surface, { snapshot: getView }) : null,
            ),
          );
          registrations.set(moduleId, registration);
          const offAccess = definition.subscribeRevoked?.(() => {
            registration.revision++;
            if (pending?.registration === registration) pending.abort.abort();
            if (view?.use.registration === registration) exit(view.use, true);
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
          const retained =
            view?.panel &&
            view.use.registration === registration &&
            view.use.current()
              ? view
              : undefined;
          const use: Active = {
            registration,
            abort,
            current,
            key: keyFor(moduleId),
            returnToChat(options) {
              if (view?.use !== use) return;
              if (pending?.abort !== abort) pending?.abort.abort();
              if (options?.restoreFocus === false || !restoreFocus) {
                exit(use, true);
                return;
              }
              // The remounted native composer focuses itself on commit.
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
          };
          const assertOpening = () => {
            if (pending !== attempt || !current() || attempt.openSignal.aborted)
              throw new EmployeePluginUnavailableError();
          };
          const openingSignal = (navigation: AbortSignal) =>
            AbortSignal.any([signal, navigation, ...(caller ? [caller] : [])]);
          let offOpening: (() => void) | undefined;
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
            attempt.openSignal = openingSignal(navigation.signal);
            assertOpening();
            if (!retained) {
              const previousView = view;
              publishView({ use });
              previousView?.use.abort.abort();
              assertOpening();
              native.layout.selectPanel(use.key);
              // selectPanel consumes the previous DSH navigation. The shell's
              // authority wait belongs to the new navigation inside this panel.
              if (
                view?.use !== use ||
                selected() !== use.key ||
                pending !== attempt ||
                caller?.aborted
              )
                throw new EmployeePluginUnavailableError();
              attempt.openSignal = openingSignal(
                native.layout.beginNavigation(),
              );
            }
            const { openSignal } = attempt;
            const interrupt = () => abort.abort();
            openSignal.addEventListener('abort', interrupt, { once: true });
            offOpening = () =>
              openSignal.removeEventListener('abort', interrupt);
            assertOpening();
            const grantSnapshot = await owner.readGrant(
              scope,
              moduleId,
              openSignal,
            );
            assertOpening();
            if (!grantSnapshot || grantSnapshot.release.moduleId !== moduleId) {
              if (retained && view === retained) exit(retained.use, true);
              throw new EmployeePluginUnavailableError();
            }
            const grant = Object.freeze({
              revision: grantSnapshot.revision,
              release: Object.freeze({ ...grantSnapshot.release }),
              ...(grantSnapshot.employee && {
                employee: Object.freeze({ ...grantSnapshot.employee }),
              }),
            });
            if (retained?.panel) {
              if (
                view === retained &&
                retained.use.current() &&
                sameEmployeePluginGrant(retained.panel.grant, grant)
              )
                return;
              if (view === retained) exit(retained.use, true);
              throw new EmployeePluginUnavailableError();
            }
            const target = Object.freeze({ scope, grant, signal });
            if (registration.observeGrant)
              await registration.observeGrant(target, openSignal, () =>
                abort.abort(),
              );
            assertOpening();
            const queries = owner.openQueries?.(selection, grant, signal);
            queries?.scope.signal.throwIfAborted();
            queries?.scope.signal.addEventListener('abort', interrupt, {
              once: true,
              signal,
            });
            assertOpening();
            const panel: EmployeePluginPanel = {
              ...target,
              queries: queries?.scope,
              returnToChat: use.returnToChat,
              async write(submit) {
                if (view?.use !== use || !current())
                  throw new EmployeePluginUnavailableError();
                try {
                  const fresh = await owner.readGrant(scope, moduleId, signal);
                  if (
                    !sameEmployeePluginGrant(grant, fresh) ||
                    view?.use !== use ||
                    !current()
                  )
                    throw new EmployeePluginUnavailableError();
                  const result = await submit(target);
                  if (view?.use !== use || !current())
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
            };
            publishView({ use, panel, queries });
          } finally {
            offOpening?.();
            if (pending === attempt) pending = undefined;
            if (view?.use !== use) abort.abort();
            else if (!view.panel) exit(use, true);
          }
        },
      });
    },
  });
}
