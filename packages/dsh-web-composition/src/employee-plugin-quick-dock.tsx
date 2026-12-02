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
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconListPenOutlineRegular,
  IconUsersOutlineRegular,
  Menu,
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
import { sameEmployeePluginGrant } from './employee-plugin-carrier-authority';
import {
  exampleInsertion,
  splitEmployeePluginShortcuts,
} from './employee-plugin-quick-dock-model';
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
  description: '让当前员工邀请同事分工，把复杂任务一起做完。',
  example:
    '请组建一个 3 人协作小组（竞品调研、内容主笔、视觉审查），分工完成 Q3 新品发布会方案并汇总成可审阅文档。',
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
const manageKey = 'manage';

function tone(plugin: Shortcut) {
  return {
    '--ar-plugin-tone': employeeColorPalette[plugin.color].value,
    '--ar-plugin-on-tone': employeeColorForeground(plugin.color),
  } as CSSProperties;
}

function PluginIcon({ plugin }: { plugin: Shortcut }) {
  return (
    <span className={css.icon} style={tone(plugin)} aria-hidden="true">
      <plugin.Icon size={16} />
    </span>
  );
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
      <span className={css.avatar} aria-hidden="true">
        {Array.from(name)[0]}
      </span>
      <div className={css.employeeIdentity}>
        <div className={css.caption}>当前协作员工</div>
        <strong>{name}</strong>
      </div>
      <p>在侧栏切换员工，可由另一位员工接力。</p>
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
  ctx.slots.inject(dockSlot, () =>
    ctx.slots.register(
      { name: dockSlot, id: 'allrice-plugin-example-input' },
      function CaptureComposer({ sessionId, inputActions }: InputDock) {
        useLayoutEffect(() => {
          editors.set(sessionId, inputActions);
          return () => {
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
      launcher: HTMLElement | null;
    }>();
    const [moreRoot, setMoreRoot] = useState<EmployeeAccountActiveRoot>();
    const [working, setWorking] = useState(false);
    const [error, setError] = useState('');
    const guideLifetime = useRef<AbortController | null>(null);

    useEffect(() => {
      if (!root || root.signal.aborted) return;
      const owns = root;
      const owner = new AbortController();
      const signal = AbortSignal.any([owner.signal, root.signal]);
      let checking = false;
      async function refresh() {
        if (checking || signal.aborted || document.hidden) return;
        checking = true;
        try {
          const grant = await readEmployeePluginGrant(
            owns.root.target,
            brand.id,
            AbortSignal.any([signal, AbortSignal.timeout(8000)]),
          );
          if (!signal.aborted)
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
          if (!signal.aborted) setBrandRoot(undefined);
        } finally {
          checking = false;
        }
      }
      void refresh();
      const timer = window.setInterval(() => void refresh(), 10_000);
      const onForeground = () => void refresh();
      window.addEventListener('focus', onForeground);
      window.addEventListener(employeePluginDirectoryChanged, onForeground);
      document.addEventListener('visibilitychange', onForeground);
      return () => {
        owner.abort();
        window.clearInterval(timer);
        window.removeEventListener('focus', onForeground);
        window.removeEventListener(
          employeePluginDirectoryChanged,
          onForeground,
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
    const { inline, overflow } = splitEmployeePluginShortcuts(available);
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

    function openGuide(plugin: Shortcut) {
      if (!root || root.signal.aborted) return;
      guideLifetime.current?.abort();
      guideLifetime.current = new AbortController();
      const focused = document.activeElement;
      setGuide({
        plugin,
        root,
        launcher: focused instanceof HTMLElement ? focused : null,
      });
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
      function editor() {
        const binding = ctx.sessions.binding(
          target.nativeSessionId as InputDock['sessionId'],
        );
        const actions = binding && editors.get(binding.sessionId);
        return binding && actions ? { binding, actions } : undefined;
      }
      if (!current()) return;

      setWorking(true);
      setError('');
      try {
        if (launch) {
          const carrier = ctx.get('allriceEmployeePluginCarrier');
          if (!carrier) throw Error('Missing plugin carrier');
          await carrier.open(
            shown.plugin.id,
            () => shown.launcher?.focus(),
            signal,
          );
          if (current()) {
            close();
            closeMobile();
          }
          return;
        }
        // The native editor keeps its selection while the sidebar and guide own
        // focus. Keep the insertion in this exact draft revision during writes.
        const input = editor();
        if (!input) throw Error('Missing draft editor');
        const { span, text } = exampleInsertion(
          input.actions.captureInsertion(),
          shown.plugin.example,
        );
        if (
          shown.plugin.kind === 'conversation' &&
          !teamEnabled &&
          !(await teamDock?.setEnabled(owns, true))
        )
          throw Error('Team task state unavailable');
        if (!current()) return;
        if (
          editor()?.actions !== input.actions ||
          !input.actions.insertText(text, span)
        )
          throw Error('Draft changed before insertion');
        if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null)
          ctx.layout.selectPanel(null);
        close();
        closeMobile();
        requestAnimationFrame(() => {
          if (selection.getSnapshot() === owns && !owns.signal.aborted)
            ctx.conversation.input.for(input.binding.ctx).focus();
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
      if (!(await teamDock.setEnabled(owns, enabled)) && !signal?.aborted)
        setError('暂时无法切换团队任务，请重试。');
    }

    if (
      !root ||
      (!available.length && !(teamState?.root === root && teamState.installed))
    )
      return null;

    return (
      <section className={css.section} aria-label="应用插件快捷区">
        <div className={css.sectionHeader}>
          <h2>应用插件</h2>
          {overflow > 0 ? (
            <Menu
              open={moreRoot === root}
              onClose={() => setMoreRoot(undefined)}
              anchor={
                <Button
                  size="sm"
                  variant="ghost"
                  className={css.more}
                  aria-expanded={moreRoot === root}
                  aria-haspopup="menu"
                  onClick={() =>
                    setMoreRoot(moreRoot === root ? undefined : root)
                  }
                >
                  更多 {overflow} 项
                  <IconChevronRightOutlineRegular size={16} />
                </Button>
              }
              align="end"
              portal
              listClassName={css.moreMenu}
              items={available.map((plugin) => ({
                id: plugin.id,
                label: plugin.name,
                icon: <PluginIcon plugin={plugin} />,
              }))}
              footer={[{ id: manageKey, label: '在职业技能中管理' }]}
              onSelect={(id) => {
                setMoreRoot(undefined);
                if (id === manageKey) openManagement();
                else {
                  const plugin = available.find(
                    (candidate) => candidate.id === id,
                  );
                  if (plugin) openGuide(plugin);
                }
              }}
            />
          ) : (
            !available.length && (
              <Button
                size="sm"
                variant="ghost"
                className={css.more}
                onClick={openManagement}
              >
                管理
              </Button>
            )
          )}
        </div>
        {!!inline.length && (
          <div className={css.grid}>
            {inline.map((plugin) => {
              const active =
                plugin.kind === 'conversation' ? teamEnabled : brandActive;
              return (
                <Button
                  key={plugin.id}
                  className={css.shortcut}
                  style={tone(plugin)}
                  size="sm"
                  variant="outline"
                  aria-haspopup="dialog"
                  aria-expanded={shown?.plugin === plugin}
                  data-active={active ? 'true' : undefined}
                  onClick={() => openGuide(plugin)}
                >
                  <PluginIcon plugin={plugin} />
                  <span className={css.shortcutName}>{plugin.name}</span>
                  {active && <span className={css.dot} aria-hidden="true" />}
                </Button>
              );
            })}
          </div>
        )}
        {shown && (
          <Modal
            headless
            open
            title={shown.plugin.title}
            onClose={close}
            className={css.modal}
          >
            <div className={css.guide} style={tone(shown.plugin)}>
              <header className={css.guideHeader}>
                <PluginIcon plugin={shown.plugin} />
                <div className={css.heading}>
                  <h2>{shown.plugin.title}</h2>
                  <p>{shown.plugin.description}</p>
                </div>
                <div className={css.headerActions}>
                  {shown.plugin.kind === 'conversation' && (
                    <div className={css.switchGroup}>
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
                    <li>只影响这次对话，随时可以在这里或输入框上方关闭。</li>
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
                      size="sm"
                      variant="outline"
                      disabled={working}
                      onClick={() => void useShortcut(false)}
                    >
                      填示例到对话
                    </Button>
                    <Button
                      size="sm"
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
                    size="sm"
                    variant="outline"
                    onClick={() => teamDock?.retry(shown.root)}
                  >
                    重新读取团队任务
                  </Button>
                ) : (
                  <Button
                    size="sm"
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
