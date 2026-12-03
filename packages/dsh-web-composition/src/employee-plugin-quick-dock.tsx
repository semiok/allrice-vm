import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import {
  Button,
  IconCloseOutlineRegular,
  IconListPenOutlineRegular,
  IconUsersOutlineRegular,
  Modal,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  brandMediaRelease,
  employeeColorForeground,
  employeeColorPalette,
} from '@allrice/contracts';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import { employeeAccent } from '../../../apps/web/app/chatflow/employee-navigation';
import type { Employee } from '../../../apps/web/app/chatflow/chatflow-types';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
} from './employee-account-workbench';
import type { EmployeeTeamTaskDock } from './employee-ant-collab';
import {
  employeePluginDirectoryChanged,
  readEmployeePluginGrant,
} from './employee-plugin-carrier-http';
import {
  sameEmployeePluginGrant,
  sameEmployeePluginScope,
} from './employee-plugin-carrier-authority';
import type { EmployeePluginPanel } from './employee-plugin-carrier';
import { exampleInsertion } from './employee-plugin-quick-dock-model';
import {
  EmployeePluginIcon,
  EmployeePluginShortcuts,
  employeePluginTone,
  morePluginShortcuts,
} from './employee-plugin-shortcuts';
import css from './employee-plugin-quick-dock.module.css';

const dockSlot = 'conversation.input.dock';
const brand = {
  id: brandMediaRelease.moduleId,
  name: '品牌自媒体',
  title: '品牌自媒体（BrandMedia）',
  description: '统一管理选题、文章和排期。',
  example: '帮我基于本月热点补充 3 个公众号选题，并给第一篇起草提纲。',
  color: 'orange',
  Icon: IconListPenOutlineRegular,
  kind: 'workspace',
} as const;
const team = {
  id: teamTaskPlugin.id,
  name: '团队任务',
  title: '团队任务',
  description: '把一项工作交给账号内的同事，回到当前对话查看进度。',
  example:
    '先看看有哪些同事，再请负责数据分析的同事核对这份发布计划里的关键数字。',
  color: 'blue',
  Icon: IconUsersOutlineRegular,
  kind: 'conversation',
} as const;

type Shortcut = typeof brand | typeof team;
type InputDock = PropsRuntime<typeof dockSlot>;
type Editor = InputDock['inputActions'];
type TeamSnapshot = ReturnType<EmployeeTeamTaskDock['getSnapshot']>;
const noTeam: TeamSnapshot | null = null;
const getNoTeam = () => noTeam;
const subscribeNoTeam = () => () => {};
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

function SelectedEmployee({ employee }: { employee: Employee }) {
  const { name, appearance } = employee.currentVersion.manifest;
  const accent = employeeAccent(name, appearance?.accentColor);
  return (
    <div
      className={css.employee}
      style={
        {
          '--ar-collaborator-tone': employeeColorPalette[accent].value,
          '--ar-collaborator-on-tone': employeeColorForeground(accent),
        } as CSSProperties
      }
    >
      <div className={css.caption}>当前协作员工</div>
      <div className={css.employeeIdentity}>
        <span className={css.avatar} aria-hidden="true">
          {Array.from(name)[0]}
        </span>
        <strong>{name}</strong>
      </div>
      <p>切换员工即可接力</p>
    </div>
  );
}

export function bindEmployeePluginQuickDock(
  ctx: Context,
  selection: EmployeeAccountSelection,
  employeeFor: (id: string) => Employee | undefined,
  teamDock?: EmployeeTeamTaskDock,
) {
  const editors = new Map<InputDock['sessionId'], Editor>();
  const lastInsertion = new WeakMap<
    EmployeeAccountActiveRoot,
    { actions: Editor; span: ReturnType<Editor['captureInsertion']> }
  >();
  const launchers = new Map<string, HTMLButtonElement>();
  function mountLauncher(id: string, button: HTMLButtonElement | null) {
    if (button) launchers.set(id, button);
    else launchers.delete(id);
  }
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

  return function EmployeePluginQuickDock({
    closeMobile,
    openManagement,
  }: {
    closeMobile: () => void;
    openManagement: () => void;
  }) {
    const root = useSyncExternalStore(
      selection.subscribe,
      selection.getSnapshot,
    );
    const teamState = useSyncExternalStore(
      teamDock?.subscribe ?? subscribeNoTeam,
      teamDock?.getSnapshot ?? getNoTeam,
    );
    const [brandRoot, setBrandRoot] = useState<EmployeeAccountActiveRoot>();
    const [guide, setGuide] = useState<{
      plugin: Shortcut;
      root: EmployeeAccountActiveRoot;
      launcherId: string;
    }>();
    const [working, setWorking] = useState(false);
    const [error, setError] = useState('');
    const guideLifetime = useRef<AbortController | null>(null);

    useEffect(() => {
      if (!root || root.signal.aborted) return;
      const owns = root;
      const owner = new AbortController();
      const signal = AbortSignal.any([owner.signal, root.signal]);
      let pending: AbortController | undefined;
      async function refresh(invalidate = false) {
        if (signal.aborted) return;
        if (invalidate) {
          pending?.abort();
          pending = undefined;
        }
        if (document.hidden || pending) return;
        const request = new AbortController();
        pending = request;
        const requestSignal = AbortSignal.any([signal, request.signal]);
        try {
          const grant = await readEmployeePluginGrant(
            owns.root.target,
            brand.id,
            AbortSignal.any([requestSignal, AbortSignal.timeout(8000)]),
          );
          if (!requestSignal.aborted)
            setBrandRoot(
              grant?.employee &&
                sameEmployeePluginGrant(grant, {
                  ...grant,
                  release: brandMediaRelease,
                })
                ? owns
                : undefined,
            );
        } catch {
          if (!requestSignal.aborted) setBrandRoot(undefined);
        } finally {
          if (pending === request) pending = undefined;
        }
      }
      void refresh();
      const timer = window.setInterval(() => void refresh(), 10_000);
      const onForeground = () => void refresh();
      const onDirectoryChange = () => void refresh(true);
      window.addEventListener('focus', onForeground);
      window.addEventListener(
        employeePluginDirectoryChanged,
        onDirectoryChange,
      );
      document.addEventListener('visibilitychange', onForeground);
      return () => {
        owner.abort();
        window.clearInterval(timer);
        window.removeEventListener('focus', onForeground);
        window.removeEventListener(
          employeePluginDirectoryChanged,
          onDirectoryChange,
        );
        document.removeEventListener('visibilitychange', onForeground);
      };
    }, [root]);

    const employee = root && employeeFor(root.root.target.employeeInstanceId);
    const teamGranted = teamState?.root === root && teamState?.granted;
    const brandGranted = root !== null && brandRoot === root;
    const available: Shortcut[] = [];
    if (brandGranted) available.push(brand);
    if (teamGranted) available.push(team);
    const shown =
      guide?.root === root && available.includes(guide.plugin)
        ? guide
        : undefined;
    const panel = useSyncExternalStore(
      ctx.layout.panelInfo.subscribe,
      ctx.layout.panelInfo.getSnapshot,
    );
    const brandActive =
      panel.activePanelId === `allrice.employee-plugin.${brand.id}`;
    const teamEnabled = teamGranted && teamState.enabled === true;

    useEffect(() => {
      if (guide && !shown) close();
    }, [guide, shown]);

    useEffect(() => () => guideLifetime.current?.abort(), []);

    function close() {
      guideLifetime.current?.abort();
      setGuide(undefined);
      setWorking(false);
      setError('');
    }

    function openGuide(plugin: Shortcut, launcherId: string) {
      if (!root || root.signal.aborted) return;
      guideLifetime.current?.abort();
      guideLifetime.current = new AbortController();
      launchers.get(launcherId)?.focus();
      setGuide({ plugin, root, launcherId });
      setError('');
      setWorking(false);
    }

    async function useShortcut(launch: boolean) {
      if (!shown || working || !guideLifetime.current) return;
      const owns = shown.root;
      const target = owns.root.target;
      const signal = AbortSignal.any([
        owns.signal,
        guideLifetime.current.signal,
      ]);
      const current = () => !signal.aborted && selection.getSnapshot() === owns;
      const id = target.nativeSessionId as InputDock['sessionId'];
      if (!current()) return;

      setWorking(true);
      setError('');
      try {
        if (launch) {
          const carrier = ctx.get('allriceEmployeePluginCarrier');
          if (!carrier) throw Error('Missing plugin carrier');
          await carrier.open(
            shown.plugin.id,
            () => {
              const button =
                launchers.get(shown.launcherId) ??
                launchers.get(shown.plugin.id) ??
                launchers.get(morePluginShortcuts);
              if (button?.isConnected && button.getClientRects().length)
                button.focus();
              else inputFor?.(id)?.focus();
            },
            signal,
          );
          if (current()) {
            close();
            closeMobile();
          }
          return;
        }
        // Main panels can unmount the composer. Return to the retained
        // conversation and wait for that exact editor before claiming a range.
        const remembered = lastInsertion.get(owns);
        if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null)
          ctx.layout.selectPanel(null);
        const insert = await prepareInsertion(
          owns,
          shown.plugin.example,
          signal,
          remembered,
        );
        if (!current()) return;
        if (
          shown.plugin.kind === 'conversation' &&
          !teamEnabled &&
          !(await teamDock?.setEnabled(owns, true, signal))
        )
          throw Error('Team task state unavailable');
        if (!current() || !insert()) return;
        close();
        closeMobile();
        requestAnimationFrame(() => {
          if (selection.getSnapshot() === owns && !owns.signal.aborted)
            inputFor?.(id)?.focus();
        });
      } catch {
        if (current())
          setError(
            launch
              ? '暂时无法打开品牌自媒体，请重试。'
              : '暂时无法填入示例，请回到对话后重试。',
          );
      } finally {
        if (current()) setWorking(false);
      }
    }

    async function setTeamEnabled(enabled: boolean) {
      if (!shown || !teamDock || working) return;
      const owns = shown.root;
      const signal = guideLifetime.current?.signal;
      setError('');
      if (
        !(await teamDock.setEnabled(owns, enabled, signal)) &&
        !signal?.aborted
      )
        setError('暂时无法切换团队任务，请重试。');
    }

    if (
      !root ||
      (!available.length && !(teamState?.root === root && teamState.installed))
    )
      return null;

    return (
      <section className={css.section} aria-label="应用插件快捷区">
        <EmployeePluginShortcuts
          key={root.root.target.nativeSessionId}
          available={available}
          expanded={shown?.plugin.id}
          isActive={(plugin) =>
            plugin.kind === 'conversation' ? teamEnabled : brandActive
          }
          mountLauncher={mountLauncher}
          onOpen={openGuide}
          openManagement={openManagement}
        />
        {shown && (
          <Modal
            headless
            open
            title={shown.plugin.title}
            onClose={close}
            className={css.modal}
          >
            <div className={css.guide} style={employeePluginTone(shown.plugin)}>
              <header className={css.guideHeader}>
                <EmployeePluginIcon plugin={shown.plugin} />
                <div className={css.heading}>
                  <h2>{shown.plugin.title}</h2>
                  <p>{shown.plugin.description}</p>
                </div>
                <div className={css.headerActions}>
                  {shown.plugin.kind === 'conversation' && (
                    <div className={css.switchGroup} data-on={teamEnabled}>
                      <span>{teamEnabled ? '已开启' : '未开启'}</span>
                      <Switch
                        className={css.switch}
                        checked={teamEnabled}
                        disabled={
                          teamState?.enabled === undefined ||
                          teamState.busy ||
                          working
                        }
                        label="团队任务"
                        onChange={(enabled) => void setTeamEnabled(enabled)}
                      />
                    </div>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="关闭"
                    data-modal-autofocus
                    className={css.close}
                    onClick={close}
                  >
                    <IconCloseOutlineRegular size={16} />
                  </Button>
                </div>
              </header>
              <div className={css.guideBody}>
                {shown.plugin.kind === 'workspace' ? (
                  <>
                    {employee && <SelectedEmployee employee={employee} />}
                    <ul className={css.guideNotes}>
                      <li>
                        在同一个工作空间协作，按当前员工的权限查看选题、文章和排期。
                      </li>
                    </ul>
                  </>
                ) : (
                  <ul className={css.guideNotes}>
                    <li>
                      开启后，当前员工可以请同事帮忙，并把各自的成果汇总给你。
                    </li>
                    <li>只影响这次对话，随时可以在这里或输入框下方关闭。</li>
                  </ul>
                )}
                <div className={css.example}>
                  <span className={css.caption}>试试这样说</span>
                  <p>{shown.plugin.example}</p>
                </div>
                {error && (
                  <p className={css.error} role="alert">
                    {error}
                  </p>
                )}
              </div>
              <footer className={css.footer}>
                {shown.plugin.kind === 'workspace' ? (
                  <>
                    <Button
                      size="md"
                      variant="outline"
                      disabled={working}
                      onClick={() => void useShortcut(false)}
                    >
                      填示例到对话
                    </Button>
                    <Button
                      size="md"
                      variant="primary"
                      className={css.primary}
                      disabled={working}
                      onClick={() => void useShortcut(true)}
                    >
                      打开品牌自媒体
                    </Button>
                  </>
                ) : teamState?.enabled === undefined && !teamState?.busy ? (
                  <Button
                    size="md"
                    variant="outline"
                    onClick={() => teamDock?.retry(shown.root)}
                  >
                    重新读取团队任务
                  </Button>
                ) : (
                  <Button
                    size="md"
                    variant="primary"
                    className={css.primary}
                    disabled={teamState?.busy || working}
                    onClick={() => void useShortcut(false)}
                  >
                    {teamEnabled ? '填入示例到对话' : '开启并填入示例'}
                  </Button>
                )}
              </footer>
            </div>
          </Modal>
        )}
      </section>
    );
  };
}
