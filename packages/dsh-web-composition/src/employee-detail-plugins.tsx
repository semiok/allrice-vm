import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { BrandMediaOpening } from './employee-plugin-carrier';
import {
  readBrandMediaOpening,
  type BrandMediaCalendar,
  type BrandMediaOpeningSeed,
} from './employee-brand-media-reads';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import {
  StatusNotice,
  Button,
  CapabilityGrid,
  useLocalWorkbenchQueryScope,
  useOptionalWorkbenchQueryScope,
  useWorkbenchQuery,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import {
  IconChevronRightOutlineRegular,
  IconListPenOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  brandMediaRelease,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import {
  closeEmployeeDetailsForHandoff,
  EmployeeDetailsSubview,
} from '../../../apps/web/app/chatflow/employee-details-modal';
import { createBrandMediaModuleClient } from '../../../apps/web/app/chatflow/brand-media/frontend-module-entry';
import type { AccountWorkbenchPrincipal } from '../../../apps/web/lib/d-entry/account-workbench';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import type { EmployeeTeamTaskDock } from './employee-ant-collab';
import type { EmployeePluginPanel } from './employee-plugin-carrier';
import {
  employeePluginDirectoryChanged,
  readEmployeePluginGrant,
  employeePluginGrantChanged,
} from './employee-plugin-carrier-http';
import {
  sameEmployeePluginGrant,
  sameEmployeePluginScope,
  type EmployeePluginScope,
} from './employee-plugin-carrier-authority';
import {
  requestTeamTaskPlugin,
  watchTeamTaskPluginChanges,
} from './employee-team-task-plugin-http';
import type { NewSessionGuideSources } from './employee-new-session-guide-catalog';
import {
  VocationalSkillRequestError,
  vocationalRequestError,
  vocationalSkillHeaders,
} from './employee-vocational-skills-http';
import { exampleInsertion } from './employee-plugin-example-insertion';
import { EmployeeTeamTaskGuide } from './employee-team-task-guide';
import css from './employee-detail-plugins.module.css';

const dockSlot = 'conversation.input.dock';
// Keep the original sidebar glyphs. The native button supplies their color.
const brand = {
  id: brandMediaRelease.moduleId,
  name: '品牌自媒体',
  Icon: IconListPenOutlineRegular,
} as const;
const team = {
  id: teamTaskPlugin.id,
  name: '团队任务',
  Icon: IconUsersOutlineRegular,
} as const;
const teamExample =
  '先看看有哪些同事，再请负责数据分析的同事核对这份发布计划里的关键数字。';

type Plugin = typeof brand | typeof team;
type InputDock = PropsRuntime<typeof dockSlot>;
type Editor = InputDock['inputActions'];
type TeamSnapshot = ReturnType<EmployeeTeamTaskDock['getSnapshot']>;
const getNoTeam = (): TeamSnapshot | null => null;
const subscribeNoTeam = () => () => {};
const directoryTimeoutMs = 8_000;
const directoryResource = 'employee-detail-plugins';

type EmployeeScope = Omit<EmployeePluginScope, 'threadId'> & {
  loginSessionId: string;
};
type TeamDock = EmployeeTeamTaskDock &
  Pick<NonNullable<NewSessionGuideSources['teamTasks']>, 'verify'>;
type PluginStatus = 'enabled' | 'absent' | 'failed';
function directoryKey(scope: EmployeeScope, plugin: Plugin) {
  return [
    scope.loginSessionId,
    scope.organizationId,
    scope.personId,
    scope.workspaceId,
    scope.employeeInstanceId,
    plugin.id,
  ] as const;
}

function pluginStatus(read: {
  data: boolean | undefined;
  error: Error | null;
}): PluginStatus | undefined {
  if (read.error) return 'failed';
  if (read.data === undefined) return undefined;
  return read.data ? 'enabled' : 'absent';
}

export interface EmployeePluginSelectionAdmission {
  current(): boolean;
  refresh(signal: AbortSignal, seed?: BrandMediaOpeningSeed): Promise<boolean>;
}

const modifierKeys = new Set([
  'Alt',
  'AltGraph',
  'CapsLock',
  'Control',
  'Meta',
  'NumLock',
  'ScrollLock',
  'Shift',
]);

function isSessionComposer(
  target: EventTarget | null,
  id: InputDock['sessionId'],
) {
  return (
    target instanceof HTMLElement &&
    target.isContentEditable &&
    target.hasAttribute('data-composer-input') &&
    target
      .closest('[data-conversation-session]')
      ?.getAttribute('data-conversation-session') === id
  );
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceEmployeePluginDraft: (
      panel: EmployeePluginPanel,
      text: string,
      reauthorize: (signal: AbortSignal, revoke: () => void) => Promise<void>,
    ) => Promise<void>;
  }
}

async function readPlugin(
  scope: EmployeeScope,
  plugin: Plugin,
  signal: AbortSignal,
) {
  if (plugin.id === team.id) {
    const entry = await requestTeamTaskPlugin(scope, signal);
    return (
      entry.installed &&
      entry.enabledEmployeeIds.includes(scope.employeeInstanceId)
    );
  }
  // The employee inventory is readable before opening a native conversation.
  // The carrier still requires a thread-bound grant when opening BrandMedia.
  const headers = vocationalSkillHeaders(scope);
  const { modules } = await createBrandMediaModuleClient(
    {
      workspaceId: scope.workspaceId,
      instanceId: scope.employeeInstanceId,
      organizationId: scope.organizationId,
      ownerId: scope.personId,
      headers,
    },
    async (url, options) => {
      const response = await fetch(url, {
        ...options,
        cache: 'no-store',
        headers,
      });
      if (!response.ok) throw vocationalRequestError(response);
      return response.json();
    },
  ).catalog(signal);
  signal.throwIfAborted();
  return modules.some(
    ({ enabled, binding }) =>
      enabled &&
      binding &&
      binding.instanceId === scope.employeeInstanceId &&
      binding.workspaceId === scope.workspaceId &&
      binding.ownerId === scope.personId &&
      binding.organizationId === scope.organizationId &&
      sameEmployeePluginGrant(binding, {
        ...binding,
        release: brandMediaRelease,
      }),
  );
}

export function bindEmployeeDetailPlugins(
  ctx: Context,
  principal: AccountWorkbenchPrincipal,
  loginSessionId: string,
  selection: EmployeeAccountSelection,
  selectEmployee: (
    target: Pick<DEntrySelectionInput, 'workspaceId' | 'employeeInstanceId'>,
    signal: AbortSignal,
    authorize: (signal: AbortSignal) => Promise<void>,
    admission?: EmployeePluginSelectionAdmission,
    brandMedia?: { calendar: BrandMediaCalendar },
  ) => Promise<
    | {
        root: EmployeeAccountActiveRoot;
        restore?: (
          superseded?: boolean,
        ) => Promise<EmployeeAccountActiveRoot | null> | void;
        confirm?: () => void;
        brandMediaBootstrap?: BrandMediaOpeningSeed;
        brandMediaNavigation?: AbortSignal;
      }
    | null
    | undefined
  >,
  lifetime: AbortSignal,
  teamDock?: TeamDock,
  readTeamMode?: EmployeeAccountWorkbenchPort['antCollab'],
) {
  const plugins = teamDock ? [brand, team] : [brand];
  const queryDocument = ctx.get('allriceWorkbenchQueries')?.document;
  const watchedDirectories = new WeakSet<WorkbenchQueryScope>();
  function watchDirectory(cache: WorkbenchQueryScope, scope: EmployeeScope) {
    const signal = AbortSignal.any([lifetime, cache.signal]);
    if (signal.aborted || watchedDirectories.has(cache)) return;
    watchedDirectories.add(cache);
    const invalidate = (plugin: Plugin) => {
      if (!signal.aborted)
        void cache.evict(directoryResource, ...directoryKey(scope, plugin));
    };
    const brandChanged = () => invalidate(brand);
    window.addEventListener(employeePluginDirectoryChanged, brandChanged, {
      signal,
    });
    window.addEventListener(employeePluginGrantChanged(scope), brandChanged, {
      signal,
    });
    const stopTeam =
      teamDock && watchTeamTaskPluginChanges(scope, () => invalidate(team));
    // A closed dialog can still have cached or in-flight data. Keep listening
    // until its admitted employee scope (or the login) ends.
    signal.addEventListener(
      'abort',
      () => {
        stopTeam?.();
        cache.evictResource(directoryResource, {
          predicate: ([login]) => login === loginSessionId,
        });
      },
      { once: true },
    );
  }
  const editors = new Map<InputDock['sessionId'], Editor>();
  const lastInsertion = new WeakMap<
    EmployeeAccountActiveRoot,
    { actions: Editor; span: ReturnType<Editor['captureInsertion']> }
  >();
  const onEditorMount = new Set<
    (id: InputDock['sessionId'], actions: Editor) => void
  >();
  function waitForEditor(id: InputDock['sessionId'], signal: AbortSignal) {
    signal.throwIfAborted();
    const mounted = editors.get(id);
    if (mounted) return Promise.resolve(mounted);
    return new Promise<Editor>((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener('abort', failed);
        onEditorMount.delete(ready);
      };
      function failed() {
        cleanup();
        reject(signal.reason);
      }
      function ready(sessionId: InputDock['sessionId'], actions: Editor) {
        if (sessionId !== id) return;
        cleanup();
        resolve(actions);
      }
      signal.addEventListener('abort', failed, { once: true });
      onEditorMount.add(ready);
    });
  }
  let inputFor:
    | ((
        id: InputDock['sessionId'],
      ) => ReturnType<Context['conversation']['input']['for']> | undefined)
    | undefined;
  ctx.inject(['conversation'], (native) => {
    inputFor = (id) => {
      const binding = native.sessions.binding(id);
      return binding ? native.conversation.input.for(binding.ctx) : undefined;
    };
    native.effect(() => () => {
      inputFor = undefined;
    });
  });

  async function prepareInsertion(
    owns: EmployeeAccountActiveRoot,
    example: string,
    signal: AbortSignal,
    remembered: ReturnType<typeof lastInsertion.get>,
  ) {
    const id = owns.root.target.nativeSessionId as InputDock['sessionId'];
    const actions = await waitForEditor(
      id,
      AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    );
    const live = actions.captureInsertion();
    const range =
      remembered?.actions === actions &&
      remembered.span.draftRev === live.draftRev
        ? remembered.span
        : live;
    const { span, text } = exampleInsertion(range, example);
    return () => {
      if (signal.aborted || selection.getSnapshot() !== owns) return false;
      if (editors.get(id) !== actions)
        throw Error('Editor changed before insertion');
      // Moving the caret or selecting text leaves the draft revision intact.
      const currentRange = actions.captureInsertion();
      if (currentRange.start !== live.start || currentRange.end !== live.end)
        return false;
      if (!actions.insertText(text, span))
        throw Error('Draft changed before insertion');
      return true;
    };
  }

  ctx.provide(
    'allriceEmployeePluginDraft',
    async (panel, text, reauthorize) => {
      const owns = selection.getSnapshot();
      const sameLocation = () => {
        const query = new URLSearchParams(location.search);
        return (
          query.get('workspaceId') === panel.scope.workspaceId &&
          query.get('employeeInstanceId') === panel.scope.employeeInstanceId &&
          query.get('threadId') === panel.scope.threadId
        );
      };
      if (
        !owns ||
        owns.signal.aborted ||
        panel.signal.aborted ||
        !sameEmployeePluginScope(panel.scope, owns.root.target) ||
        !sameLocation()
      )
        throw Error('当前对话已切换，请重新打开品牌自媒体。');
      const id = owns.root.target.nativeSessionId as InputDock['sessionId'];
      const remembered = lastInsertion.get(owns);
      panel.returnToChat({ restoreFocus: false });
      if (
        selection.getSnapshot() !== owns ||
        ctx.layout.panelInfo.getSnapshot().activePanelId !== null
      )
        return;
      const navigation = ctx.layout.beginNavigation();
      const handoff = new AbortController();
      const interaction = new AbortController();
      const signal = AbortSignal.any([
        owns.signal,
        navigation,
        handoff.signal,
        interaction.signal,
        AbortSignal.timeout(5000),
      ]);
      const current = () =>
        !owns.signal.aborted &&
        !navigation.aborted &&
        !interaction.signal.aborted &&
        sameLocation() &&
        selection.getSnapshot() === owns &&
        ctx.layout.panelInfo.getSnapshot().activePanelId === null;
      const options = { capture: true, signal };
      const supersede = () => interaction.abort();
      document.addEventListener('pointerdown', supersede, options);
      document.addEventListener(
        'keydown',
        (event) => {
          // Selection updates can lag behind the key's browser default action.
          if (
            event.key === 'Escape' ||
            event.key === 'Tab' ||
            (isSessionComposer(event.target, id) &&
              !modifierKeys.has(event.key))
          )
            supersede();
        },
        options,
      );
      document.addEventListener(
        'focusin',
        (event) => {
          if (
            event.target instanceof Element &&
            event.target.closest('[role="dialog"]')
          )
            supersede();
        },
        options,
      );
      try {
        const insert = await prepareInsertion(owns, text, signal, remembered);
        if (!current()) return;
        await reauthorize(signal, () => handoff.abort());
        if (current() && insert()) inputFor?.(id)?.focus();
      } catch {
        if (current())
          inputFor?.(id)?.notify('error', '暂时无法填入选题草稿，请重试。');
      } finally {
        handoff.abort();
      }
    },
  );

  ctx.slots.inject(dockSlot, () =>
    ctx.slots.register(
      { name: dockSlot, id: 'allrice-plugin-example-input' },
      function CaptureComposer({ sessionId, inputActions }: InputDock) {
        useLayoutEffect(() => {
          editors.set(sessionId, inputActions);
          onEditorMount.forEach((ready) => ready(sessionId, inputActions));
          function rememberInsertion(focused: EventTarget | null) {
            const owns = selection.getSnapshot();
            if (
              !owns ||
              owns.signal.aborted ||
              owns.root.target.nativeSessionId !== sessionId ||
              editors.get(sessionId) !== inputActions ||
              !isSessionComposer(focused, sessionId)
            )
              return;
            lastInsertion.set(owns, {
              actions: inputActions,
              span: inputActions.captureInsertion(),
            });
          }
          const rememberFocusedInput = () =>
            rememberInsertion(document.activeElement);
          const rememberBlurredInput = (event: FocusEvent) =>
            rememberInsertion(event.target);
          // Read after the native editor has committed its selection event.
          // Capture separately when navigation takes focus before the frame.
          let selectionFrame = 0;
          const onSelectionChange = () => {
            cancelAnimationFrame(selectionFrame);
            selectionFrame = requestAnimationFrame(rememberFocusedInput);
          };
          document.addEventListener('selectionchange', onSelectionChange);
          document.addEventListener('pointerdown', rememberFocusedInput, true);
          document.addEventListener('keydown', rememberFocusedInput, true);
          document.addEventListener('blur', rememberBlurredInput, true);
          return () => {
            cancelAnimationFrame(selectionFrame);
            document.removeEventListener('selectionchange', onSelectionChange);
            document.removeEventListener(
              'pointerdown',
              rememberFocusedInput,
              true,
            );
            document.removeEventListener('keydown', rememberFocusedInput, true);
            document.removeEventListener('blur', rememberBlurredInput, true);
            if (editors.get(sessionId) === inputActions)
              editors.delete(sessionId);
          };
        }, [sessionId, inputActions]);
        return null;
      },
    ),
  );

  return function EmployeeDetailPlugins({
    workspaceId,
    employeeInstanceId,
    onOpened,
    openManagement,
  }: {
    workspaceId: string;
    employeeInstanceId: string;
    onOpened: () => void;
    openManagement: () => void;
  }) {
    const scope = useMemo(
      () => ({
        loginSessionId,
        organizationId: principal.organizationId,
        personId: principal.personId,
        workspaceId,
        employeeInstanceId,
      }),
      [workspaceId, employeeInstanceId],
    );
    const inheritedScope = useOptionalWorkbenchQueryScope();
    const directoryScope = useLocalWorkbenchQueryScope(
      inheritedScope ?? undefined,
      JSON.stringify([loginSessionId, employeeInstanceId]),
      workspaceId,
      principal.personId,
      directoryResource,
      ctx,
    );
    const selected = useSyncExternalStore(
      selection.subscribe,
      selection.getSnapshot,
    );
    const teamState = useSyncExternalStore(
      teamDock?.subscribe ?? subscribeNoTeam,
      teamDock?.getSnapshot ?? getNoTeam,
    );
    const [teamRoot, setTeamRoot] = useState<EmployeeAccountActiveRoot>();
    const teamOpener = useRef<HTMLButtonElement>(null);
    const [working, setWorking] = useState(false);
    const [error, setError] = useState('');
    const opening = useRef<{
      plugin: Plugin;
      controller: AbortController;
      handedOff: boolean;
    }>(undefined);
    const guide = useRef<AbortController>(undefined);

    async function readAvailable(plugin: Plugin, signal: AbortSignal) {
      try {
        return await readPlugin(scope, plugin, signal);
      } catch (cause) {
        if (!signal.aborted && cause instanceof VocationalSkillRequestError) {
          const loss = cause.panelAccessLoss;
          if (cause.status === 401 || loss === 'login') {
            queryDocument?.denyScope('login');
            directoryScope.denyLogin();
          } else if (
            loss === 'workspace' ||
            loss === 'employee' ||
            [403, 404].includes(cause.status)
          ) {
            // A directory disclosure denial without a higher-level marker
            // still retires the targeted employee and its sibling reads.
            queryDocument?.denyScope(
              loss === 'workspace' ? 'workspace' : 'employee',
              scope,
            );
            if (!inheritedScope || !queryDocument) directoryScope.denyLogin();
          }
        }
        throw cause;
      }
    }
    const readDirectory = (plugin: Plugin) => ({
      resource: directoryResource,
      params: directoryKey(scope, plugin),
      gcTime: 60_000,
      enabled: !lifetime.aborted && (plugin.id !== team.id || !!teamDock),
      read: (signal: AbortSignal) =>
        readAvailable(
          plugin,
          AbortSignal.any([
            lifetime,
            signal,
            AbortSignal.timeout(directoryTimeoutMs),
          ]),
        ),
    });
    const brandDirectory = useWorkbenchQuery(
      readDirectory(brand),
      undefined,
      directoryScope,
    );
    const teamDirectory = useWorkbenchQuery(
      readDirectory(team),
      undefined,
      directoryScope,
    );
    const brandStatus = pluginStatus(brandDirectory);
    const teamStatus = pluginStatus(teamDirectory);
    const directory = { [brand.id]: brandStatus, [team.id]: teamStatus };
    const refreshBrand = brandDirectory.refetch;
    const refreshTeam = teamDirectory.refetch;
    const reload = useCallback(() => {
      void refreshBrand({ cancelRefetch: false });
      if (teamDock) void refreshTeam({ cancelRefetch: false });
    }, [refreshBrand, refreshTeam]);

    useLayoutEffect(
      () => watchDirectory(directoryScope, scope),
      [directoryScope, scope],
    );
    useLayoutEffect(
      () => () => {
        if (!opening.current?.handedOff) opening.current?.controller.abort();
        opening.current = undefined;
        guide.current?.abort();
        guide.current = undefined;
      },
      [scope],
    );
    useEffect(() => {
      const owner = new AbortController();
      const signal = AbortSignal.any([
        lifetime,
        directoryScope.signal,
        owner.signal,
      ]);
      const foreground = () => {
        if (!signal.aborted && !document.hidden) reload();
      };
      const timer = window.setInterval(foreground, 10_000);
      window.addEventListener('focus', foreground, { signal });
      document.addEventListener('visibilitychange', foreground, { signal });
      return () => {
        owner.abort();
        window.clearInterval(timer);
      };
    }, [directoryScope, reload]);
    useEffect(() => {
      const attempt = opening.current;
      if (!attempt) return;
      const status = attempt.plugin.id === brand.id ? brandStatus : teamStatus;
      if (status === 'absent' || status === 'failed')
        attempt.controller.abort();
    }, [brandStatus, teamStatus]);

    const allowed = plugins.filter(({ id }) => directory[id] === 'enabled');
    const loading = plugins.some(({ id }) => directory[id] === undefined);
    const failed = plugins.some(({ id }) => directory[id] === 'failed');
    const ownsTeam =
      !!teamRoot && selected === teamRoot && !teamRoot.signal.aborted;
    const canShowTeam =
      ownsTeam &&
      teamState?.root === teamRoot &&
      (teamState.granted || teamState.busy || teamState.retryable);
    const closeTeam = useCallback((message = '') => {
      guide.current?.abort();
      guide.current = undefined;
      setTeamRoot(undefined);
      setWorking(false);
      setError(message);
    }, []);
    useEffect(() => {
      if (!teamRoot) return;
      if (!ownsTeam) closeTeam();
      else if (!canShowTeam || teamStatus === 'absent')
        closeTeam('当前员工暂时无法使用团队任务。');
    }, [teamRoot, ownsTeam, canShowTeam, teamStatus, closeTeam]);

    async function open(plugin: Plugin, trigger: HTMLButtonElement) {
      if (
        working ||
        opening.current ||
        directoryScope.signal.aborted ||
        directory[plugin.id] !== 'enabled'
      )
        return;
      const attempt = {
        plugin,
        controller: new AbortController(),
        handedOff: false,
      };
      opening.current = attempt;
      const caller = AbortSignal.any([lifetime, attempt.controller.signal]);
      let signal = caller;
      let openingBrand: BrandMediaOpening | undefined;
      let brandNavigation: AbortSignal | undefined;
      let directoryRevision = 0;
      const notices = new AbortController();
      const stopTeam =
        plugin.id === team.id &&
        watchTeamTaskPluginChanges(scope, () => attempt.controller.abort());
      setWorking(true);
      setError('');
      let restoreSelection:
        | ((
            superseded?: boolean,
          ) => Promise<EmployeeAccountActiveRoot | null> | void)
        | undefined;
      try {
        const carrier =
          plugin.id === brand.id
            ? ctx.get('allriceEmployeePluginCarrier')
            : undefined;
        if (plugin.id === brand.id) {
          if (!carrier) throw Error('Employee plugin carrier unavailable');
          openingBrand = carrier.beginBrandMediaOpening(caller, trigger, () => {
            attempt.handedOff = true;
            return closeEmployeeDetailsForHandoff(onOpened);
          });
          signal = openingBrand.signal;
          const watch = { signal: AbortSignal.any([signal, notices.signal]) };
          window.addEventListener(
            employeePluginDirectoryChanged,
            () => directoryRevision++,
            watch,
          );
          window.addEventListener(
            employeePluginGrantChanged(scope),
            () => attempt.controller.abort(),
            watch,
          );
        }
        let observedRevision = directoryRevision;
        const currentRevision = () => directoryRevision === observedRevision;
        async function readCurrent(
          pending: AbortSignal,
          seed?: BrandMediaOpeningSeed,
        ) {
          const lease = AbortSignal.any([
            pending,
            AbortSignal.timeout(directoryTimeoutMs),
          ]);
          let enabled: boolean;
          do {
            observedRevision = directoryRevision;
            if (seed) {
              const target = seed.root;
              const grant = await readEmployeePluginGrant(
                target,
                brand.id,
                lease,
                loginSessionId,
              );
              lease.throwIfAborted();
              if (!grant) {
                void directoryScope
                  .evict(directoryResource, ...directoryKey(scope, brand))
                  .catch(() => {});
                return false;
              }
              await readBrandMediaOpening(
                seed,
                { scope: target, grant, signal: lease },
                lease,
              );
              enabled = true;
            } else enabled = await readAvailable(plugin, lease);
            lease.throwIfAborted();
          } while (!currentRevision());
          return enabled;
        }
        const selectedEmployee = await selectEmployee(
          { workspaceId, employeeInstanceId },
          signal,
          async (pending) => {
            const enabled = await readCurrent(pending);
            pending.throwIfAborted();
            if (enabled) return;
            if (!directoryScope.signal.aborted)
              await directoryScope.setData(
                directoryResource,
                false,
                ...directoryKey(scope, plugin),
              );
            throw Error('Employee plugin grant withdrawn');
          },
          plugin.id === brand.id
            ? {
                current: currentRevision,
                refresh: readCurrent,
              }
            : undefined,
          openingBrand && { calendar: openingBrand.calendar },
        );
        if (plugin.id === brand.id) {
          restoreSelection = selectedEmployee?.restore;
          brandNavigation = selectedEmployee?.brandMediaNavigation;
        }
        if (signal.aborted || selectedEmployee === undefined) return;
        const owns = selectedEmployee?.root;
        if (!owns || owns.signal.aborted || selection.getSnapshot() !== owns)
          throw Error('The requested employee was not selected');
        if (plugin.id === team.id) {
          const state = teamDock?.getSnapshot();
          if (!teamDock || state?.root !== owns)
            throw Error('Team task controller unavailable');
          if (!state.granted && !state.busy) teamDock.retry(owns);
          guide.current = new AbortController();
          teamOpener.current = trigger;
          setTeamRoot(owns);
        } else {
          if (!carrier) throw Error('Employee plugin carrier unavailable');
          if (!brandNavigation || brandNavigation.aborted) return;
          await carrier.open(
            brand.id,
            () =>
              inputFor?.(
                owns.root.target.nativeSessionId as InputDock['sessionId'],
              )?.focus(),
            signal,
            {
              opening: openingBrand,
              brandMediaBootstrap: selectedEmployee?.brandMediaBootstrap,
              navigation: brandNavigation,
            },
          );
          if (!signal.aborted && selection.getSnapshot() === owns) {
            selectedEmployee?.confirm?.();
            restoreSelection = undefined;
          }
        }
      } catch {
        if (!signal.aborted && !brandNavigation?.aborted) {
          if (attempt.handedOff) openingBrand?.showFailure();
          else setError(`暂时无法打开${plugin.name}，请重试。`);
        }
      } finally {
        notices.abort();
        if (stopTeam) stopTeam();
        openingBrand?.close();
        const restored = restoreSelection?.(brandNavigation?.aborted ?? true);
        if (restored && openingBrand) {
          const input = new AbortController();
          const stopWaitingForFocus = () => input.abort();
          const options = {
            signal: AbortSignal.any([lifetime, input.signal]),
            capture: true,
          };
          window.addEventListener('pointerdown', stopWaitingForFocus, options);
          window.addEventListener('keydown', stopWaitingForFocus, options);
          void restored
            .then((view) => {
              if (view && !options.signal.aborted)
                openingBrand?.restoreTriggerFocus();
            })
            .finally(() => {
              input.abort();
            });
        }
        if (opening.current === attempt) {
          opening.current = undefined;
          setWorking(false);
        }
      }
    }

    async function setTeamEnabled(enabled: boolean) {
      if (!teamRoot || !teamDock || working || !guide.current) return;
      const signal = AbortSignal.any([
        lifetime,
        teamRoot.signal,
        guide.current.signal,
        ctx.layout.beginNavigation(),
      ]);
      setError('');
      if (
        !(await teamDock.setEnabled(teamRoot, enabled, signal)) &&
        !signal.aborted
      )
        setError('暂时无法切换团队任务，请重试。');
    }

    async function insertTeamExample() {
      if (!teamRoot || !teamDock || !readTeamMode || working || !guide.current)
        return;
      const owns = teamRoot;
      const id = owns.root.target.nativeSessionId as InputDock['sessionId'];
      const exampleLifetime = AbortSignal.any([
        lifetime,
        owns.signal,
        guide.current.signal,
      ]);
      let navigation = ctx.layout.beginNavigation();
      const current = () =>
        !exampleLifetime.aborted &&
        !navigation.aborted &&
        selection.getSnapshot() === owns;
      if (!current()) return;
      setWorking(true);
      setError('');
      try {
        const grantSignal = AbortSignal.any([exampleLifetime, navigation]);
        if (
          !(await teamDock.setEnabled(owns, true, grantSignal)) ||
          !(await teamDock.verify(owns, grantSignal))
        )
          throw Error('Team task state unavailable');
        if (!current()) return;
        const remembered = lastInsertion.get(owns);
        const revealChat =
          ctx.layout.panelInfo.getSnapshot().activePanelId !== null;
        const needsMountGrant = revealChat || !editors.has(id);
        if (revealChat) {
          ctx.layout.selectPanel(null);
          navigation = ctx.layout.beginNavigation();
        }
        const delivery = AbortSignal.any([exampleLifetime, navigation]);
        const actions = await waitForEditor(
          id,
          AbortSignal.any([delivery, AbortSignal.timeout(5000)]),
        );
        if (!current()) return;
        if (needsMountGrant && !(await teamDock.verify(owns, delivery)))
          throw Error('Team task state unavailable after mounting the editor');
        const observed = teamDock.getSnapshot().preferenceVersion;
        const liveMode = await readTeamMode(
          owns.root.target,
          undefined,
          AbortSignal.any([delivery, AbortSignal.timeout(directoryTimeoutMs)]),
        );
        if (!current()) return;
        const state = teamDock.getSnapshot();
        if (
          !liveMode.enabled ||
          state.root !== owns ||
          state.preferenceVersion !== observed ||
          !state.granted ||
          !state.enabled
        )
          throw Error('Team task is no longer enabled for this conversation');
        const live = actions.captureInsertion();
        const range =
          remembered?.actions === actions &&
          remembered.span.draftRev === live.draftRev
            ? remembered.span
            : live;
        const { span, text } = exampleInsertion(range, teamExample);
        if (editors.get(id) !== actions || !actions.insertText(text, span))
          throw Error('Draft changed before insertion');
        onOpened();
        requestAnimationFrame(() => {
          if (selection.getSnapshot() === owns && !owns.signal.aborted)
            inputFor?.(id)?.focus();
        });
      } catch {
        if (current()) setError('暂时无法填入示例，请回到对话后重试。');
      } finally {
        if (!exampleLifetime.aborted && selection.getSnapshot() === owns)
          setWorking(false);
      }
    }

    const teamEnabled = teamState?.enabled === true;
    return (
      <section className={css.section} aria-label="应用插件">
        <h3>应用插件</h3>
        <CapabilityGrid mode="employee" className={css.shortcuts}>
          {allowed.map((plugin) => (
            <Button
              key={plugin.id}
              variant="outline"
              className={css.entry}
              aria-disabled={working}
              startIcon={<plugin.Icon size={16} />}
              endIcon={<IconChevronRightOutlineRegular size={16} />}
              onClick={(event) => void open(plugin, event.currentTarget)}
            >
              <span className={css.entryName}>{plugin.name}</span>
            </Button>
          ))}
        </CapabilityGrid>
        <div className={css.feedback}>
          {loading && <StatusNotice>正在读取应用插件…</StatusNotice>}
          {failed && (
            <>
              <StatusNotice tone="danger">
                暂时无法读取{allowed.length ? '部分' : ''}应用插件。
              </StatusNotice>
              <Button variant="outline" onClick={reload}>
                重试
              </Button>
            </>
          )}
          {!loading && !failed && !allowed.length && (
            <>
              <StatusNotice>暂无可在此打开的应用插件。</StatusNotice>
              <Button variant="outline" onClick={openManagement}>
                前往职业技能
              </Button>
            </>
          )}
          {error && !canShowTeam && (
            <StatusNotice tone="danger">{error}</StatusNotice>
          )}
        </div>
        {canShowTeam && teamState && (
          <EmployeeDetailsSubview
            title={team.name}
            onBack={closeTeam}
            opener={teamOpener.current}
          >
            <EmployeeTeamTaskGuide
              state={teamState}
              enabled={teamEnabled}
              working={working}
              example={teamExample}
              error={error}
              change={(enabled) => void setTeamEnabled(enabled)}
              retry={() => teamDock?.retry(teamRoot)}
              insert={() => void insertTeamExample()}
            />
          </EmployeeDetailsSubview>
        )}
      </section>
    );
  };
}
