import { type EmployeePluginSelectionAdmission } from '../employee-detail-plugins';
import type { Context } from '@deepseek-ai/cordis';
import { type DEntrySelectionInput } from '@allrice/contracts';
import {
  employeeChoice,
  sessionEmployeeKey,
} from '../../../../apps/web/app/chatflow/employee-instances';
import { type AccountWorkbenchRoot } from '../../../../apps/web/lib/d-entry/account-workbench';
import { type EmployeeSidebarSnapshot } from '../employee-sidebar';
import type {
  BrandMediaCalendar,
  BrandMediaOpeningSeed,
} from '../employee-brand-media-reads';

import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountWorkbenchPort,
} from '../employee-account-workbench';

export interface WorkbenchThreadOpening {
  authority?: AbortSignal;
  open?(
    selection: DEntrySelectionInput,
    signal: AbortSignal,
  ): Promise<BrandMediaOpeningSeed>;
  accept(seed: BrandMediaOpeningSeed): void;
  continueWith(navigation: AbortSignal): void;
}

type SelectionOptions = {
  admission?: EmployeePluginSelectionAdmission;
  expectedRoot?: AccountWorkbenchRoot;
  restoreAddress?: string;
  opening?: WorkbenchThreadOpening;
};

export function createPluginNavigation({
  native,
  port,
  active,
  getSelected,
  cancelStartupRestore,
  suspendDraft,
  retirePendingPanel,
  selectionOrder,
  navigationPending,
  requestController,
  getSidebar,
  select,
  observeFocus,
  restoreFocus,
  retainAddress,
}: {
  native: Pick<Context, 'layout'>;
  port: Pick<
    EmployeeAccountWorkbenchPort,
    | 'brandMediaReadAuthority'
    | 'openBrandMedia'
    | 'onSelectionStarted'
    | 'onSelectionCommitted'
    | 'isHostSelectionCurrent'
  >;
  active: AbortSignal;
  getSelected(): EmployeeAccountActiveRoot | null;
  cancelStartupRestore(): void;
  suspendDraft(): void;
  retirePendingPanel(): void;
  selectionOrder(): number;
  navigationPending(): boolean;
  requestController(): AbortController | undefined;
  getSidebar(): EmployeeSidebarSnapshot | null;
  select(
    selection: DEntrySelectionInput,
    create: false,
    source: 'plugin' | 'user' | 'restore',
    signal: AbortSignal | undefined,
    options: SelectionOptions,
  ): Promise<EmployeeAccountActiveRoot | null> | undefined;
  observeFocus(
    root: AccountWorkbenchRoot,
    result: Promise<void> | undefined,
  ): void;
  restoreFocus(
    selection: DEntrySelectionInput,
    address?: string,
  ): Promise<void> | undefined;
  retainAddress(
    selection: DEntrySelectionInput,
    address?: string,
    previousAuthority?: AbortSignal,
  ): void;
}) {
  let pluginPreflight:
    | {
        employeeInstanceId: string;
        preserveDuringWithdrawal(withdraw: () => void): void;
      }
    | undefined;
  async function selectPluginEmployee(
    {
      workspaceId,
      employeeInstanceId,
    }: Pick<DEntrySelectionInput, 'workspaceId' | 'employeeInstanceId'>,
    signal: AbortSignal,
    authorize: (signal: AbortSignal) => Promise<void>,
    admission?: EmployeePluginSelectionAdmission,
    brandMedia?: { calendar: BrandMediaCalendar },
  ) {
    signal.throwIfAborted();
    cancelStartupRestore();
    suspendDraft();
    const brandAuthority = brandMedia && port.brandMediaReadAuthority?.();
    const restoreAddress =
      brandMedia && typeof location !== 'undefined' ? location.href : undefined;
    const retainedBeforePreflight = brandMedia ? getSelected() : null;
    // Retire the pending view before the plugin owns a navigation. The
    // abandoned history's panel cleanup would otherwise cancel preflight.
    retirePendingPanel();
    const panelBeforePreflight =
      native.layout.panelInfo.getSnapshot().activePanelId;
    const orderBeforePreflight = selectionOrder();
    const preflight = new AbortController();
    const preflightSignal = AbortSignal.any([active, signal, preflight.signal]);
    if (brandMedia) port.onSelectionStarted?.(signal);
    let navigation = native.layout.beginNavigation();
    const abandon = () => preflight.abort();
    const intent = {
      employeeInstanceId,
      preserveDuringWithdrawal(withdraw: () => void) {
        if (preflightSignal.aborted) return withdraw();
        const order = selectionOrder();
        // Hiding the retired root also consumes the native navigation.
        // Keep this newer employee's click cancellable across that change.
        navigation.removeEventListener('abort', abandon);
        try {
          withdraw();
        } finally {
          if (
            pluginPreflight === intent &&
            !preflightSignal.aborted &&
            order === selectionOrder()
          ) {
            if (navigation.aborted)
              navigation = native.layout.beginNavigation();
            navigation.addEventListener('abort', abandon, { once: true });
          } else abandon();
        }
      },
    };
    pluginPreflight = intent;
    navigation.addEventListener('abort', abandon, { once: true });
    let authorized = false;
    try {
      await authorize(preflightSignal);
      authorized = !preflightSignal.aborted;
      if (!authorized) return;
    } catch (error) {
      if (preflightSignal.aborted) return;
      throw error;
    } finally {
      navigation.removeEventListener('abort', abandon);
      const ownsPreflight = pluginPreflight === intent;
      if (ownsPreflight) pluginPreflight = undefined;
      if (
        ownsPreflight &&
        !authorized &&
        retainedBeforePreflight &&
        (!preflight.signal.aborted || signal.aborted) &&
        orderBeforePreflight === selectionOrder() &&
        getSelected() === retainedBeforePreflight &&
        native.layout.panelInfo.getSnapshot().activePanelId ===
          panelBeforePreflight
      ) {
        const { root } = retainedBeforePreflight;
        if (brandAuthority?.aborted)
          retainAddress(root.target, restoreAddress, brandAuthority);
        else observeFocus(root, restoreFocus(root.target, restoreAddress));
      }
    }

    const matches = (entry: EmployeeAccountActiveRoot | null | undefined) =>
      entry?.root.target.workspaceId === workspaceId &&
      entry.root.target.employeeInstanceId === employeeInstanceId;
    const focused = getSelected();
    const focusedEmployee = focused && matches(focused) ? focused : null;
    if (focusedEmployee && !admission) return { root: focusedEmployee };
    if (focusedEmployee && admission) {
      const order = selectionOrder();
      const ownsFocus = () =>
        order === selectionOrder() &&
        !active.aborted &&
        !navigationPending() &&
        getSelected() === focusedEmployee &&
        (brandMedia !== undefined ||
          port.isHostSelectionCurrent?.(focusedEmployee.root.target) === true);
      const stillFocused = () =>
        !signal.aborted && !brandAuthority?.aborted && ownsFocus();
      if (stillFocused()) {
        if (
          !admission.current() &&
          !(await admission.refresh(
            AbortSignal.any([signal, focusedEmployee.signal]),
          ))
        )
          return null;
        if (!stillFocused() || !admission.current()) return null;
        return {
          root: focusedEmployee,
          ...(brandMedia && {
            brandMediaNavigation: navigation,
            confirm() {
              // History may have moved while the previous native view
              // stayed mounted. Commit its address only after the open.
              if (stillFocused())
                observeFocus(
                  focusedEmployee.root,
                  port.onSelectionCommitted?.(
                    focusedEmployee.root.target,
                    false,
                  ),
                );
            },
            restore(superseded = false) {
              if (!ownsFocus()) return;
              const { root } = focusedEmployee;
              if (superseded || brandAuthority?.aborted)
                retainAddress(root.target, restoreAddress, brandAuthority);
              else
                observeFocus(root, restoreFocus(root.target, restoreAddress));
            },
          }),
        };
      }
    }
    const workspace = getSidebar()?.tree.workspace;
    if (
      workspace?.workspaceId !== workspaceId ||
      !employeeChoice(workspace, employeeInstanceId)
    )
      return null;
    const threadId =
      focusedEmployee?.root.target.threadId ??
      getSidebar()?.tree.sessions.find(
        (thread) => sessionEmployeeKey(thread) === employeeInstanceId,
      )?.id;
    let brandMediaBootstrap: BrandMediaOpeningSeed | undefined;
    let brandMediaNavigation: AbortSignal | undefined;
    const pending = select(
      { workspaceId, employeeInstanceId, threadId },
      false,
      admission ? 'plugin' : 'user',
      AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      {
        admission,
        restoreAddress,
        ...(brandMedia && {
          opening: {
            authority: brandAuthority,
            open:
              port.openBrandMedia &&
              ((target, signal) =>
                port.openBrandMedia!(target, {
                  calendar: brandMedia.calendar,
                  signal,
                })),
            accept(seed) {
              brandMediaBootstrap = seed;
            },
            continueWith(navigation) {
              brandMediaNavigation = navigation;
            },
          },
        }),
      },
    );
    const choosing = requestController();
    const chosen = await pending;
    const next = getSelected();
    if (!next || !matches(next) || requestController() !== choosing)
      return null;
    const ownsFocus = () =>
      !active.aborted &&
      !(brandMedia && pluginPreflight) &&
      requestController() === choosing &&
      getSelected() === next;
    const rememberSelection = (replace: boolean) => {
      if (!brandAuthority?.aborted && ownsFocus())
        observeFocus(
          next.root,
          port.onSelectionCommitted?.(next.root.target, replace),
        );
    };
    const restore = (superseded = false) => {
      if (focused === next || !ownsFocus()) return;
      if (superseded || brandAuthority?.aborted) {
        retainAddress(next.root.target, restoreAddress, brandAuthority);
        return;
      }
      if (native.layout.panelInfo.getSnapshot().activePanelId !== null) return;
      // The acknowledged target stays open if the earlier root is gone.
      if (!focused || focused.root.signal.aborted) {
        if (brandMedia)
          observeFocus(
            next.root,
            restoreFocus(next.root.target, restoreAddress),
          );
        else rememberSelection(true);
        return;
      }
      const { workspaceId, employeeInstanceId, threadId } = focused.root.target;
      return select(
        { workspaceId, employeeInstanceId, threadId },
        false,
        'restore',
        brandAuthority,
        { expectedRoot: focused.root, restoreAddress },
      );
    };
    if (chosen === next)
      return {
        root: next,
        restore,
        brandMediaBootstrap,
        brandMediaNavigation,
        confirm: admission
          ? () => {
              if (!signal.aborted) rememberSelection(false);
            }
          : undefined,
      };
    if (admission && signal.aborted)
      restore(
        brandMedia !== undefined && brandMediaNavigation?.aborted !== false,
      );
    return null;
  }

  function preserveDuringWithdrawal(
    employeeInstanceId: string | undefined,
    withdraw: () => void,
  ) {
    if (
      employeeInstanceId &&
      pluginPreflight &&
      pluginPreflight.employeeInstanceId !== employeeInstanceId
    )
      pluginPreflight.preserveDuringWithdrawal(withdraw);
    else withdraw();
  }

  return {
    selectPluginEmployee,
    hasPreflight: () => Boolean(pluginPreflight),
    preserveDuringWithdrawal,
  };
}
