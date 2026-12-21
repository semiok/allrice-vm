import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import {
  createElement,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ComponentType,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { brandMediaModule } from '@allrice/contracts';
import {
  closeTopModal,
  isBehindModal,
  TextShimmer,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { EmployeeAccountQueryBinding } from './employee-account-workbench';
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
import {
  brandMediaInitialCalendar,
  readBrandMediaOpening,
  type BrandMediaCalendar,
  type BrandMediaMonth,
  type BrandMediaOpeningSeed,
} from './employee-brand-media-reads';
import {
  employeePluginDirectoryChanged,
  employeePluginGrantChanged,
} from './employee-plugin-carrier-http';
import css from './employee-brand-media.module.css';

const brandMediaBack = Symbol('Return from BrandMedia opening');
const shelfDialogHandoffs = new WeakSet<Element>();

// A hover may already own the handshake. Cancel only this navigation's wait.
async function waitForGrant<T>(ready: Promise<T>, opening: AbortSignal) {
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(new EmployeePluginUnavailableError());
  });
  if (opening.aborted) cancel();
  else opening.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([ready, cancelled]);
  } finally {
    opening.removeEventListener('abort', cancel);
  }
}

export function isBrandMediaShelfHandoff(launcher: HTMLElement | null) {
  const dialog = launcher?.closest('[role="dialog"]');
  return !!dialog && shelfDialogHandoffs.has(dialog);
}

export interface EmployeePluginCarrierOwner {
  readonly signal: AbortSignal;
  /** The native account switch will perform its own panel reveal. */
  revealingSession?(): boolean;
  /** Resolve only an application-registered native address in the owner scope. */
  resolveScope(id: PluginNativeSessionId): EmployeePluginSelection | null;
  readGrant(
    scope: EmployeePluginScope,
    moduleId: string,
    signal: AbortSignal,
  ): Promise<EmployeePluginGrant | null>;
  brandMediaReadAuthority?(): AbortSignal;
  bootstrapBrandMedia?(
    selection: EmployeePluginSelection,
    calendar: BrandMediaCalendar,
    signal: AbortSignal,
  ): Promise<BrandMediaOpeningSeed>;
  openQueries?(
    selection: EmployeePluginSelection,
    grant: EmployeePluginGrant,
    signal: AbortSignal,
    capabilityAuthority?: AbortSignal,
  ): EmployeeAccountQueryBinding;
  subscribe(listener: () => void): () => void;
}

export interface EmployeePluginPanel extends EmployeePluginWriteTarget {
  readonly queries?: EmployeeAccountQueryBinding['scope'];
  readonly brandMediaBootstrap?: BrandMediaOpeningSeed;
  readonly brandMediaOpeningMonth?: BrandMediaMonth;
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
  readAuthority?: (() => AbortSignal) | undefined;
  bootstrap?: EmployeePluginCarrierOwner['bootstrapBrandMedia'];
  readonly Opening?: ComponentType<{ onBack(): void }>;
  readOpeningMonth?(
    target: EmployeePluginWriteTarget,
    calendar: BrandMediaCalendar,
    signal: AbortSignal,
  ): Promise<BrandMediaMonth>;
  /** An observed revocation can only invalidate a lease. Grants come from the owner. */
  subscribeRevoked?(listener: () => void): () => void;
  observeGrant?(
    target: EmployeePluginWriteTarget,
    opening: AbortSignal,
    revoke: () => void,
  ): Promise<void>;
  prefetch?(
    target: EmployeePluginWriteTarget,
    queries: EmployeeAccountQueryBinding['scope'],
    signal: AbortSignal,
  ): Promise<void>;
}

export interface BrandMediaOpening {
  readonly calendar: BrandMediaCalendar;
  readonly signal: AbortSignal;
  close(): void;
  showFailure(): void;
  restoreTriggerFocus(): void;
}

export interface EmployeePluginCarrier {
  beginBrandMediaOpening(
    caller: AbortSignal,
    trigger?: HTMLElement,
    dismissSource?: () => HTMLElement | void,
  ): BrandMediaOpening;
  register(registration: EmployeePluginRegistration): () => void;
  prefetch?(
    moduleId: string,
    grant: EmployeePluginGrant,
    caller?: AbortSignal,
  ): Promise<void>;
  revokeGrant?(moduleId: string): void;
  open(
    moduleId: string,
    restoreFocus?: () => void,
    caller?: AbortSignal,
    options?: {
      brandMediaBootstrap?: BrandMediaOpeningSeed;
      opening?: BrandMediaOpening;
      launcher?: HTMLElement;
      navigation?: AbortSignal;
    },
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
        prefetch?: EmployeePluginRegistration['prefetch'];
        Opening?: EmployeePluginRegistration['Opening'];
        readOpeningMonth?: EmployeePluginRegistration['readOpeningMonth'];
        readAuthority?: EmployeePluginRegistration['readAuthority'];
        bootstrap?: EmployeePluginRegistration['bootstrap'];
      };
      const registrations = new Map<string, Registration>();
      const readAuthority = (moduleId: string) =>
        registrations.get(moduleId)?.readAuthority?.() ??
        (moduleId === brandMediaModule.id
          ? owner.brandMediaReadAuthority?.()
          : undefined);
      type GrantLease = {
        selection: EmployeePluginSelection;
        grant: EmployeePluginGrant;
        ready: Promise<void>;
        abort: AbortController;
        cleanup(): void;
      };
      const grantLeases = new Map<string, GrantLease>();
      const revokeGrantLease = (moduleId: string) => {
        const lease = grantLeases.get(moduleId);
        if (!lease) return;
        grantLeases.delete(moduleId);
        lease.cleanup();
        lease.abort.abort();
      };
      const ensureGrantLease = (
        moduleId: string,
        observe: NonNullable<Registration['observeGrant']>,
        selection: EmployeePluginSelection,
        grant: EmployeePluginGrant,
        opening?: AbortSignal,
      ) => {
        const existing = grantLeases.get(moduleId);
        if (
          existing &&
          !existing.abort.signal.aborted &&
          existing.selection.signal === selection.signal &&
          sameEmployeePluginScope(existing.selection.scope, selection.scope) &&
          sameEmployeePluginGrant(existing.grant, grant)
        ) {
          return existing;
        }
        revokeGrantLease(moduleId);
        const leaseAbort = new AbortController();
        const brandAuthority = readAuthority(moduleId);
        if (
          ownerSignal.aborted ||
          selection.signal.aborted ||
          brandAuthority?.aborted
        ) {
          leaseAbort.abort();
        }
        const revoke = () => {
          if (grantLeases.get(moduleId)?.abort === leaseAbort)
            revokeGrantLease(moduleId);
        };
        const grantEvent = employeePluginGrantChanged(selection.scope);
        ownerSignal.addEventListener('abort', revoke, { once: true });
        selection.signal.addEventListener('abort', revoke, { once: true });
        brandAuthority?.addEventListener('abort', revoke, { once: true });
        if (typeof window !== 'undefined') {
          window.addEventListener(employeePluginDirectoryChanged, revoke);
          window.addEventListener(grantEvent, revoke);
        }
        const cleanup = () => {
          ownerSignal.removeEventListener('abort', revoke);
          selection.signal.removeEventListener('abort', revoke);
          brandAuthority?.removeEventListener('abort', revoke);
          if (typeof window !== 'undefined') {
            window.removeEventListener(employeePluginDirectoryChanged, revoke);
            window.removeEventListener(grantEvent, revoke);
          }
        };
        // Only the handshake belongs to the opening navigation. The stream
        // follows the cached grant through hover, open and return to chat.
        const signal = leaseAbort.signal;
        const ready = Promise.resolve().then(() => {
          signal.throwIfAborted();
          return observe(
            { scope: selection.scope, grant, signal },
            opening ? AbortSignal.any([signal, opening]) : signal,
            revoke,
          );
        });
        const lease: GrantLease = {
          selection,
          grant,
          ready,
          abort: leaseAbort,
          cleanup,
        };
        grantLeases.set(moduleId, lease);
        void ready.catch(revoke);
        return lease;
      };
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
        readonly queries?: EmployeeAccountQueryBinding;
      };
      let pending: (Use & { openSignal: AbortSignal }) | undefined;
      let active: Active | undefined;
      let bindingNavigation: { signal?: AbortSignal } | undefined;
      let brandOpening: BrandMediaOpening | undefined;
      let brandOpeningOrder = 0;
      let opening:
        | {
            signal: AbortSignal;
            moduleId: string;
            dialog?: Element | null;
            main?: HTMLElement | null;
            bounds?: HTMLElement | null;
            Shell?: EmployeePluginRegistration['Opening'];
            onBack?: () => void;
            focusBack?: boolean;
            failure?: boolean;
          }
        | undefined;
      const openingListeners = new Set<() => void>();
      let unwatchOpening: (() => void) | undefined;
      function publishOpening(next?: typeof opening) {
        unwatchOpening?.();
        unwatchOpening = undefined;
        opening = next;
        openingListeners.forEach((listener) => listener());
      }
      const openingSnapshot = () => opening;
      function subscribeOpening(listener: () => void) {
        openingListeners.add(listener);
        return () => openingListeners.delete(listener);
      }
      function Opening() {
        const state = useSyncExternalStore(subscribeOpening, openingSnapshot);
        const layer = useRef<HTMLDivElement>(null);
        const dialog = state?.dialog?.isConnected ? state.dialog : undefined;
        const header = dialog?.querySelector(':scope > header');
        const main = state?.main?.isConnected ? state.main : undefined;
        const bounds = state?.bounds?.isConnected ? state.bounds : main;
        useLayoutEffect(() => {
          if (!layer.current) return;
          const covered = (dialog ? [...dialog.children] : [main]).filter(
            (node): node is HTMLElement =>
              node instanceof HTMLElement &&
              node !== layer.current &&
              node !== header &&
              !node.inert,
          );
          covered.forEach((node) => (node.inert = true));
          return () => covered.forEach((node) => (node.inert = false));
        }, [state, dialog, header, main]);
        useLayoutEffect(() => {
          if (state?.focusBack)
            layer.current
              ?.querySelector<HTMLElement>('[data-brand-media-back]')
              ?.focus({ preventScroll: true });
        }, [state]);
        useLayoutEffect(() => {
          const element = layer.current;
          const parent = element?.offsetParent;
          if (!bounds || !element || !parent) return;
          // The shell is in DSH's overlay slot. Match the mounted source
          // panel's bounds while the native sidebar or viewport changes.
          const position = () => {
            const outer = parent.getBoundingClientRect();
            const inner = bounds.getBoundingClientRect();
            element.style.inset = [
              inner.top - outer.top,
              outer.right - inner.right,
              outer.bottom - inner.bottom,
              inner.left - outer.left,
            ]
              .map((value) => `${value}px`)
              .join(' ');
          };
          position();
          const resize = new ResizeObserver(position);
          resize.observe(bounds);
          resize.observe(parent);
          return () => {
            resize.disconnect();
            element.style.removeProperty('inset');
          };
        }, [bounds, state]);
        if (!state) return null;
        if (state.failure)
          return createElement(Toast, {
            text: '暂时无法打开品牌自媒体，请重试。',
            onDone: () => {
              if (opening === state) publishOpening();
            },
          });
        if (state.Shell && state.onBack) {
          // The source dialog's close action must keep its original hit area.
          const insetBlockStart =
            header && dialog
              ? header.getBoundingClientRect().bottom -
                dialog.getBoundingClientRect().top
              : undefined;
          const content = createElement(
            'div',
            {
              className: css['opening-layer'],
              ref: layer,
              'data-in-dialog': Boolean(dialog),
              'data-allrice-plugin-pending': state.moduleId,
              style: { insetBlockStart },
              onKeyDown(event: React.KeyboardEvent) {
                if (
                  !state.focusBack ||
                  event.key !== 'Escape' ||
                  event.defaultPrevented ||
                  event.repeat ||
                  event.shiftKey ||
                  event.altKey ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.nativeEvent.isComposing
                )
                  return;
                event.preventDefault();
                event.stopPropagation();
                state.onBack?.();
              },
            },
            createElement(state.Shell, { onBack: state.onBack }),
          );
          return dialog ? createPortal(content, dialog) : content;
        }
        const content = createElement(
          'section',
          {
            className: css.surface,
            'data-allrice-plugin-pending': state.moduleId,
            style: { blockSize: 'auto', pointerEvents: 'none' },
          },
          createElement(
            'header',
            { className: css['surface-header'] },
            createElement(
              'p',
              { role: 'status' },
              createElement(TextShimmer, {
                active: true,
                children:
                  state.moduleId === brandMediaModule.id
                    ? '正在加载品牌自媒体…'
                    : '正在加载工作区…',
              }),
            ),
          ),
        );
        if (state.dialog?.isConnected)
          return createPortal(content, state.dialog);
        return createElement(
          'div',
          {
            style: {
              position: 'absolute',
              insetBlockStart: 'var(--dsh-frame-overlay-top, 20px)',
              insetInline: 0,
              display: 'grid',
              justifyItems: 'center',
              pointerEvents: 'none',
            },
          },
          content,
        );
      }
      native.slots.inject('shell.overlay', () =>
        native.slots.register(
          { name: 'shell.overlay', id: 'allrice.employee-plugin.opening' },
          () => createElement(Opening),
        ),
      );

      function showOpening(state: NonNullable<typeof opening>) {
        publishOpening(state);
        const hide = () => {
          if (opening === state) publishOpening();
        };
        if (state.signal.aborted) hide();
        else if (opening === state) {
          state.signal.addEventListener('abort', hide, { once: true });
          unwatchOpening = () =>
            state.signal.removeEventListener('abort', hide);
        }
      }

      function beginBrandMediaOpening(
        caller: AbortSignal,
        launcher?: HTMLElement,
        dismissSource?: () => HTMLElement | void,
      ) {
        const moduleId = brandMediaModule.id;
        const Shell = registrations.get(moduleId)?.Opening;
        const controller = new AbortController();
        const authority = readAuthority(moduleId);
        const signal = AbortSignal.any([
          ownerSignal,
          caller,
          controller.signal,
          ...(authority ? [authority] : []),
        ]);
        signal.throwIfAborted();
        const previous = brandOpening;
        const order = ++brandOpeningOrder;
        const trigger =
          launcher ??
          (typeof document === 'undefined'
            ? undefined
            : document.activeElement);
        const source = getScope();
        const sourceDialog = trigger?.closest('[role="dialog"]');
        const doc = trigger?.ownerDocument;
        const shelf = doc?.querySelector<HTMLElement>(
          '[data-allrice-vocational-catalog]',
        );
        // The shelf retains its own request while its registered dialog closes.
        // The new-session guide still owns its cancellable example dialog.
        const closeDialog =
          dismissSource ??
          (sourceDialog &&
          shelf?.getClientRects().length &&
          trigger instanceof HTMLElement &&
          !isBehindModal(trigger)
            ? () => {
                shelfDialogHandoffs.add(sourceDialog);
                try {
                  closeTopModal(trigger.ownerDocument);
                } finally {
                  shelfDialogHandoffs.delete(sourceDialog);
                }
              }
            : undefined);
        const dialog = closeDialog ? undefined : sourceDialog;
        // Stock AppFrame keeps the main column immediately before its
        // right-bar grid item, even while changing the selected main panel.
        const center = doc
          ?.querySelector('[data-shell-overlay]')
          ?.parentElement?.querySelector(
            ':scope > [data-rightbar-col]',
          )?.previousElementSibling;
        const main =
          !dialog && (center && center instanceof HTMLElement ? center : shelf);
        let returnFocus = trigger;
        let focusAfterBack: Element | null;
        const use: BrandMediaOpening = {
          calendar: brandMediaInitialCalendar(),
          signal,
          close: () => controller.abort(),
          showFailure() {
            if (!closeDialog || signal.aborted || brandOpening !== use) return;
            const focused = doc?.activeElement;
            const hadFocus =
              opening?.signal === signal &&
              !!focused?.closest('[data-allrice-plugin-pending]');
            const notice = { moduleId, signal: ownerSignal, failure: true };
            if (!hadFocus) showOpening(notice);
            else {
              flushSync(() => showOpening(notice));
              if (
                opening === notice &&
                getScope()?.scope === source?.scope &&
                returnFocus instanceof HTMLElement &&
                returnFocus.isConnected &&
                doc?.activeElement === doc?.body
              )
                returnFocus.focus({ preventScroll: true });
            }
          },
          restoreTriggerFocus() {
            if (
              order !== brandOpeningOrder ||
              signal.reason !== brandMediaBack ||
              ownerSignal.aborted ||
              authority?.aborted ||
              opening ||
              !(returnFocus instanceof HTMLElement) ||
              !returnFocus.isConnected ||
              getScope()?.scope !== source?.scope
            )
              return;
            const focused = document.activeElement;
            if (
              focused !== focusAfterBack &&
              focused !== returnFocus &&
              dialog?.contains(focused)
            )
              return;
            returnFocus.focus({ preventScroll: true });
          },
        };
        brandOpening = use;
        signal.addEventListener(
          'abort',
          () => {
            if (brandOpening === use) brandOpening = undefined;
          },
          { once: true },
        );
        previous?.close();
        if (closeDialog) {
          const opener = flushSync(closeDialog);
          const focused = opener?.isConnected ? opener : doc?.activeElement;
          if (
            focused &&
            focused !== doc?.body &&
            !sourceDialog?.contains(focused)
          )
            returnFocus = focused;
        }
        if (Shell && !signal.aborted && brandOpening === use)
          showOpening({
            moduleId,
            signal,
            dialog,
            main: main || undefined,
            bounds:
              closeDialog && shelf?.getClientRects().length ? shelf : undefined,
            Shell,
            focusBack: !!closeDialog,
            onBack() {
              if (brandOpening !== use || signal.aborted) return;
              flushSync(() => controller.abort(brandMediaBack));
              focusAfterBack = document.activeElement;
              if (!(returnFocus instanceof HTMLElement)) return;
              // The shelf releases its disabled button after the cancelled
              // open settles. Detail entries remain focusable inside the dialog.
              if (returnFocus.matches(':disabled')) {
                const focused = document.activeElement;
                const input = new AbortController();
                const stop = () => input.abort();
                const options = {
                  capture: true,
                  signal: AbortSignal.any([ownerSignal, input.signal]),
                };
                window.addEventListener('pointerdown', stop, options);
                window.addEventListener('keydown', stop, options);
                requestAnimationFrame(() => {
                  if (
                    !options.signal.aborted &&
                    document.activeElement === focused
                  )
                    use.restoreTriggerFocus();
                  stop();
                });
              } else use.restoreTriggerFocus();
            },
          });
        return use;
      }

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
        if (active && !active.current())
          exit(active, !owner.revealingSession?.());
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
        beginBrandMediaOpening,
        register(definition) {
          ownerSignal.throwIfAborted();
          const { moduleId, Panel } = definition;
          if (registrations.has(moduleId))
            throw new Error(`Duplicate employee plugin: ${moduleId}`);
          const registration = {
            revision: 0,
            observeGrant: definition.observeGrant,
            prefetch: definition.prefetch,
            Opening: definition.Opening,
            readOpeningMonth: definition.readOpeningMonth,
            readAuthority: definition.readAuthority,
            bootstrap: definition.bootstrap,
          };
          const key = keyFor(moduleId);
          const remove = native.slots.inject('main', () =>
            native.slots.register({ name: 'main', key }, () => {
              const use = active;
              if (use?.registration !== registration || !use.current())
                return null;
              const content = createElement(Panel, use.panel);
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
                use.queries?.render(content) ?? content,
              );
            }),
          );
          registrations.set(moduleId, registration);
          const offAccess = definition.subscribeRevoked?.(() => {
            registration.revision++;
            revokeGrantLease(moduleId);
            if (pending?.registration === registration) pending.abort.abort();
            if (active?.registration === registration) exit(active, true);
          });
          const dispose = () => {
            if (registrations.get(moduleId) !== registration) return;
            registrations.delete(moduleId);
            revokeGrantLease(moduleId);
            if (moduleId === brandMediaModule.id) brandOpening?.close();
            checkOwner();
            offAccess?.();
            remove();
            ownerSignal.removeEventListener('abort', dispose);
          };
          ownerSignal.addEventListener('abort', dispose, { once: true });
          if (ownerSignal.aborted) dispose();
          return dispose;
        },
        revokeGrant(moduleId) {
          revokeGrantLease(moduleId);
        },
        async prefetch(moduleId, grant, caller) {
          if (ownerSignal.aborted || caller?.aborted) return;
          const registration = registrations.get(moduleId);
          const selection = getScope();
          if (
            !registration?.prefetch ||
            !registration.observeGrant ||
            !selection ||
            selection.signal.aborted
          )
            return;
          const brandAuthority = readAuthority(moduleId);
          if (brandAuthority?.aborted) {
            revokeGrantLease(moduleId);
            return;
          }
          const frozenGrant = Object.freeze({
            revision: grant.revision,
            release: Object.freeze({ ...grant.release }),
            ...(grant.employee && {
              employee: Object.freeze({ ...grant.employee }),
            }),
          });
          const lease = ensureGrantLease(
            moduleId,
            registration.observeGrant,
            selection,
            frozenGrant,
          );
          try {
            await lease.ready;
          } catch {
            return;
          }
          if (lease.abort.signal.aborted || caller?.aborted) return;
          const queries = owner.openQueries?.(
            selection,
            frozenGrant,
            lease.abort.signal,
            brandAuthority,
          );
          if (!queries || queries.scope.signal.aborted) return;
          const prefetchSignal = caller
            ? AbortSignal.any([lease.abort.signal, caller])
            : lease.abort.signal;
          try {
            await registration.prefetch(
              {
                scope: selection.scope,
                grant: frozenGrant,
                signal: prefetchSignal,
              },
              queries.scope,
              prefetchSignal,
            );
          } catch {
            // Prefetch failures are non-fatal; explicit open handles errors.
          }
        },
        async open(moduleId, restoreFocus, caller, options) {
          const registration = registrations.get(moduleId);
          const selection = getScope();
          if (
            ownerSignal.aborted ||
            caller?.aborted ||
            (options?.opening &&
              (options.opening !== brandOpening ||
                options.opening.signal.aborted)) ||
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
          signal.addEventListener('abort', checkOwner, { once: true });
          pending = attempt;
          let offOpening: (() => void) | undefined;
          let localOpening: BrandMediaOpening | undefined;
          const assertOpening = () => {
            if (pending !== attempt || !current() || attempt.openSignal.aborted)
              throw new EmployeePluginUnavailableError();
          };
          try {
            previous?.abort.abort();
            if (brandOpening && brandOpening !== options?.opening)
              brandOpening.close();
            if (pending !== attempt || !current())
              throw new EmployeePluginUnavailableError();
            let navigation = bindingNavigation;
            if (options?.navigation) {
              navigation = { signal: options.navigation };
            } else if (navigation) {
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
            if (!navigation.signal || navigation.signal.aborted)
              throw new EmployeePluginUnavailableError();
            const switching =
              active?.registration !== registration || !active.current();
            if (
              switching &&
              moduleId === brandMediaModule.id &&
              registration.Opening &&
              !options?.opening
            )
              localOpening = beginBrandMediaOpening(signal, options?.launcher);
            const presentation = options?.opening ?? localOpening;
            const openSignal = AbortSignal.any([
              signal,
              navigation.signal,
              ...(caller ? [caller] : []),
              ...(presentation ? [presentation.signal] : []),
            ]);
            attempt.openSignal = openSignal;
            assertOpening();
            const interrupt = () => abort.abort();
            openSignal.addEventListener('abort', interrupt, { once: true });
            offOpening = () =>
              openSignal.removeEventListener('abort', interrupt);
            if (switching && !presentation) {
              // Keep the source mounted while checking access. The guide and
              // capability shelf cancel their intent when main unmounts.
              const launcher =
                typeof document === 'undefined'
                  ? undefined
                  : document.activeElement;
              showOpening({
                signal,
                moduleId,
                dialog: launcher?.closest('[role="dialog"]'),
              });
            }
            assertOpening();
            const bootstrapSource =
              registration.bootstrap ??
              (moduleId === brandMediaModule.id
                ? owner.bootstrapBrandMedia?.bind(owner)
                : undefined);
            const seed =
              options?.brandMediaBootstrap ??
              (switching && bootstrapSource
                ? bootstrapSource(
                    selection,
                    presentation?.calendar ?? brandMediaInitialCalendar(),
                    openSignal,
                  )
                : undefined);
            const bootstrap = Promise.resolve(seed).then((openingSeed) => {
              assertOpening();
              if (openingSeed) {
                openingSeed.signal.throwIfAborted();
                openingSeed.signal.addEventListener('abort', interrupt, {
                  once: true,
                  signal,
                });
              }
              return openingSeed;
            });
            // Bind the peer lifetime while grant confirmation and SSE are
            // still in progress, including when the response loses its peer.
            void bootstrap.catch(() => {
              if (!openSignal.aborted) localOpening?.showFailure();
              interrupt();
            });
            const grantSnapshot = await owner.readGrant(
              scope,
              moduleId,
              openSignal,
            );
            assertOpening();
            if (!grantSnapshot || grantSnapshot.release.moduleId !== moduleId) {
              revokeGrantLease(moduleId);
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
              revokeGrantLease(moduleId);
              exit(active, true);
              throw new EmployeePluginUnavailableError();
            }
            const target = Object.freeze({ scope, grant, signal });
            const queryLease =
              registration.observeGrant && owner.openQueries
                ? ensureGrantLease(
                    moduleId,
                    registration.observeGrant,
                    selection,
                    grant,
                    openSignal,
                  )
                : undefined;
            queryLease?.abort.signal.throwIfAborted();
            queryLease?.abort.signal.addEventListener('abort', interrupt, {
              once: true,
              signal,
            });
            const ready = Promise.all([
              bootstrap,
              queryLease
                ? queryLease.ready
                : registration.observeGrant?.(target, openSignal, interrupt),
            ]);
            const [brandMediaBootstrap] = await (queryLease
              ? waitForGrant(ready, openSignal)
              : ready);
            assertOpening();
            let brandMediaOpeningMonth: BrandMediaMonth | undefined;
            if (brandMediaBootstrap) {
              const { calendar } = await readBrandMediaOpening(
                brandMediaBootstrap,
                target,
                openSignal,
              );
              assertOpening();
              // Keep the source open through any full-month read. A populated
              // snapshot predates the live grant and its articles can change.
              if (!calendar.complete || calendar.items.length) {
                brandMediaOpeningMonth = await registration.readOpeningMonth?.(
                  target,
                  brandMediaBootstrap.calendar,
                  openSignal,
                );
                assertOpening();
              }
            }
            const queries = queryLease
              ? owner.openQueries?.(
                  selection,
                  grant,
                  queryLease.abort.signal,
                  readAuthority(moduleId),
                )
              : undefined;
            queries?.scope.signal.throwIfAborted();
            queries?.scope.signal.addEventListener('abort', interrupt, {
              once: true,
              signal,
            });
            const previousUse = active;
            const use: Active = {
              ...attempt,
              key: keyFor(moduleId),
              grant,
              queries,
              panel: {
                ...target,
                queries: queries?.scope,
                brandMediaBootstrap,
                brandMediaOpeningMonth,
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
                    ) {
                      revokeGrantLease(moduleId);
                      exit(use, true);
                    }
                    throw error;
                  }
                },
              },
            };
            assertOpening();
            // A valid native select consumes the waiting navigation itself.
            // The admitted panel now belongs to the root and module lifetime.
            offOpening();
            active = use;
            try {
              native.layout.selectPanel(use.key);
            } catch (error) {
              if (active === use) active = previousUse;
              throw error;
            }
            previousUse?.abort.abort();
            if (active !== use || !current())
              throw new EmployeePluginUnavailableError();
          } catch (error) {
            if (localOpening?.signal.reason !== brandMediaBack) {
              localOpening?.showFailure();
              throw error;
            }
          } finally {
            offOpening?.();
            localOpening?.close();
            if (opening?.signal === signal) publishOpening();
            if (pending === attempt) pending = undefined;
            if (active?.abort !== abort) abort.abort();
          }
        },
      });
    },
  });
}
