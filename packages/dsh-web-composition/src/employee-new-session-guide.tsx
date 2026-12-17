import {
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  brandMediaModule,
  brandMediaRelease,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import { subagentPlugin } from '@allrice/contracts/employee-application-plugin';
import { BackButton, Button, StatusNotice } from '@allrice/ui/workbench';
import { noteAccountGuidePreparation } from '../../../apps/web/lib/d-entry/account-workbench-timing';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
} from './employee-account-workbench';
import type { EmployeeTeamTaskDock } from './employee-ant-collab';
import {
  AppsArt,
  GuideArt,
  IndustryArt,
} from './employee-new-session-guide-art';
import { NewSessionGuideDetailArt } from './employee-new-session-guide-detail-art';
import { NewSessionGuideDialog } from './employee-new-session-guide-dialog';
import { ScienceGuidePanel } from './employee-new-session-science-guide';
import { NewSessionGreeting } from './employee-account-navigation-panels';
import type { ScienceGuideEntry } from './employee-vocational-industry';
import {
  canUseGuidePlugin,
  canShowNewSessionGuide,
  createGuideCatalogCache,
  draftGuideCatalogState,
  newSessionGuidePages,
  watchGuideBrandMedia,
  watchGuidePluginInstallation,
  type IndustryPackGuide,
  type GuideReadStatus,
  type GuideVisibility,
  type NewSessionGuidePage,
  type NewSessionGuideSources,
} from './employee-new-session-guide-catalog';
import { exampleInsertion } from './employee-plugin-example-insertion';
import {
  subagentPluginClient,
  teamTaskPluginClient,
} from './employee-team-task-plugin-http';
import {
  assertEmployeePanelSession,
  employeePanelKinds,
  employeePanelsSnapshot,
} from './employee-panels-model';
import { vocationalSkillsPanel } from './employee-vocational-skills';
import type { VocationalSkillScope } from './employee-vocational-skills-http';
import css from './employee-new-session-guide.module.css';

const cards = {
  industry: {
    title: '科研专用能力',
    description: '浏览并引用当前员工可用的科研资源、技能和示例。',
    Art: IndustryArt,
  },
  apps: {
    title: '应用插件',
    description: '从已启用的应用插件开始。',
    Art: AppsArt,
  },
  guide: {
    title: '使用指南',
    description: '找资料、看交付，熟悉工作台的常用入口。',
    Art: GuideArt,
  },
} satisfies Record<NewSessionGuidePage, object>;

const guide = [
  {
    id: 'files',
    title: '交付资料',
    action: '打开交付成果',
    description: '查看员工交付的文件和你上传、收藏的资料。',
    example: '请把这次的讨论整理成一份交付文档，列出结论、待办和负责人。',
  },
  {
    id: 'materials',
    title: '企业资料',
    action: '打开企业资料',
    description: '找到公司、部门或个人资料，引用到当前对话。',
    example: '请根据我引用的企业资料整理要点，并标明每条信息来自哪里。',
  },
  {
    id: 'skills',
    title: '职业能力',
    action: '打开职业技能',
    description: '浏览员工可用的职业技能和应用插件。',
    example: '请看看有哪些职业技能适合完成这项工作，并说明准备怎样使用。',
  },
  {
    id: 'schedules',
    title: '定时任务',
    action: '打开自动化任务',
    description: '在自动化任务里查看、调整和管理定时工作。',
    example: '请每个工作日早上九点提醒我检查当天的日程。',
  },
] as const;

type GuideItem = (typeof guide)[number];
type PluginExample = 'brand' | 'team' | 'subagent';
type GuideButton = NewSessionGuidePage | GuideItem['id'] | PluginExample;
type InputDock = PropsRuntime<'conversation.input.dock'>;
type Insertion = ReturnType<InputDock['inputActions']['captureInsertion']>;
type Example = {
  title: string;
  description: string;
  example: string;
} & (
  | { kind: GuideItem['id'] | PluginExample }
  | { kind: 'science'; pack: IndustryPackGuide; entry: ScienceGuideEntry }
);
type GuideSources = Omit<NewSessionGuideSources, 'watchIndustry'> & {
  watchIndustry(
    scope: VocationalSkillScope,
    signal: AbortSignal,
    publish: (
      packs: readonly IndustryPackGuide[],
      status?: GuideReadStatus,
    ) => void,
    visibility: GuideVisibility,
  ): void;
  readonly teamTasks?: Pick<EmployeeTeamTaskDock, 'getSnapshot' | 'subscribe'>;
  catalogScope(
    target: Pick<DEntrySelectionInput, 'workspaceId' | 'employeeInstanceId'>,
    signal: AbortSignal,
  ): { key: string; signal: AbortSignal } | undefined;
};
export interface DraftGuideInput {
  target: VocationalSkillScope;
  name: string;
  signal: AbortSignal;
  teamAllowed: boolean;
  current(): boolean;
  insert(text: string): void;
}
const noTeam = () => null;
const subscribeNoTeam = () => () => {};

const brandExample: Example = {
  kind: 'brand',
  title: brandMediaModule.displayName,
  description: '用品牌自媒体整理选题、撰写内容和安排发布。',
  example:
    '请从我提供的活动资料里提取三个品牌选题，给出适合的发布渠道和内容提纲。',
};
const teamExample: Example = {
  kind: 'team',
  title: '团队任务',
  description: '开启当前员工的团队任务后，可以把一项工作交给账号内的同事。',
  example: '先看看有哪些同事，再把核对这份资料里关键结论的任务交给合适的同事。',
};
const subagentExample: Example = {
  kind: 'subagent',
  title: subagentPlugin.name,
  description: subagentPlugin.description,
  example: '请使用子智能体并行核对资料中的关键结论和对应证据，再汇总发现。',
};

export function bindEmployeeNewSessionGuide(
  ctx: Context,
  selection: EmployeeAccountSelection,
  employeeName: (employeeId: string) => string | undefined,
  sources: GuideSources,
) {
  const preloads = new WeakMap<AbortSignal, () => void>();
  const releasePreload = (root: AbortSignal) => preloads.get(root)?.();
  const cache = createGuideCatalogCache((scope, signal, update, visibility) => {
    const pluginScope = { ...scope, loginSessionId: sources.loginSessionId };
    watchGuideBrandMedia(
      scope,
      sources.loginSessionId,
      sources.brandEmployees,
      signal,
      (brandInstalled, status) =>
        update({ brandInstalled, brandStatus: status }),
      (brandMedia) => update({ brandMedia }),
      {
        current() {
          const target = selection.getSnapshot()?.root.target;
          return target?.organizationId === scope.organizationId &&
            target.personId === scope.personId &&
            target.workspaceId === scope.workspaceId &&
            target.employeeInstanceId === scope.employeeInstanceId
            ? target
            : undefined;
        },
        subscribe: selection.subscribe,
      },
    );
    watchGuidePluginInstallation(
      teamTaskPluginClient,
      pluginScope,
      signal,
      (teamInstalled, teamAllowed, status) =>
        update({
          teamInstalled,
          teamAllowed,
          teamStatus: status,
        }),
      visibility,
      false,
    );
    watchGuidePluginInstallation(
      subagentPluginClient,
      pluginScope,
      signal,
      (subagentInstalled, subagentAllowed, status) =>
        update({
          subagentInstalled,
          subagentAllowed,
          subagentStatus: status,
        }),
      visibility,
    );
    sources.watchIndustry(
      scope,
      signal,
      (industry, status) => update({ industry, industryStatus: status }),
      visibility,
    );
  });
  const ownerKeys = new WeakMap<EmployeeAccountActiveRoot, number>();
  let lastOwnerKey = 0;
  const hero = 'conversation.hero.brand.mark';
  const removeMark = ctx.slots.inject(hero, () =>
    // The account guide owns the greeting. Keep the other native hero seats.
    ctx.slots.register({ name: hero, priority: -110 }, () => (
      <span data-allrice-hero-brand className={css.hiddenMark} hidden />
    )),
  );
  const removeGuide = ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register(
      { name: 'conversation.input.dock', id: 'allrice-new-session-guide' },
      (props: InputDock) => {
        const root = useSyncExternalStore(
          selection.subscribe,
          selection.getSnapshot,
        );
        const hasTargets = props.useConversation(
          (value) => value.activeTargets.size > 0,
        );
        if (
          !root ||
          root.signal.aborted ||
          root.root.target.nativeSessionId !== props.sessionId ||
          !canShowNewSessionGuide(props.session, props.input, hasTargets)
        )
          return null;
        let key = ownerKeys.get(root);
        if (key === undefined) {
          key = ++lastOwnerKey;
          ownerKeys.set(root, key);
        }
        return (
          <NewSessionGuide
            key={key}
            ctx={ctx}
            root={root}
            selection={selection}
            employeeName={employeeName}
            sources={sources}
            cache={cache}
            releasePreload={releasePreload}
            {...props}
          />
        );
      },
    ),
  );
  return {
    watchDraftTeam(
      target: VocationalSkillScope,
      signal: AbortSignal,
      publish: (allowed: boolean | undefined) => void,
    ) {
      const scoped = sources.catalogScope(target, signal);
      if (!scoped) return;
      const report = () => {
        const { teamStatus, teamAllowed } = cache.get(
          scoped.key,
          scoped.signal,
        );
        publish(
          teamStatus === 'ready' || teamStatus === 'denied'
            ? teamAllowed
            : undefined,
        );
      };
      const off = cache.subscribe(report);
      signal.addEventListener('abort', off, { once: true });
      report();
    },
    renderDraft(draft: DraftGuideInput) {
      return (
        <NewSessionGuide
          ctx={ctx}
          draft={draft}
          selection={selection}
          employeeName={employeeName}
          sources={sources}
          cache={cache}
          releasePreload={releasePreload}
        />
      );
    },
    async prepare(
      root: EmployeeAccountActiveRoot['root'],
      signal: AbortSignal,
    ) {
      const { target } = root;
      const scope = sources.catalogScope(target, signal);
      if (!scope || signal.aborted || scope.signal.aborted) return;
      noteAccountGuidePreparation(root.signal);
      const stop = cache.watch(scope.key, scope.signal, target);
      if (!stop) return;
      releasePreload(root.signal);
      const active = AbortSignal.any([signal, scope.signal]);
      const release = () => {
        preloads.delete(root.signal);
        active.removeEventListener('abort', release);
        stop();
      };
      preloads.set(root.signal, release);
      if (active.aborted) release();
      else active.addEventListener('abort', release, { once: true });
      // The mounted guide takes over this watch when history is ready.
    },
    dispose() {
      removeGuide();
      removeMark();
      cache.dispose();
    },
  };
}

function GuideCardContent({ page }: { page: NewSessionGuidePage }) {
  const { title, description, Art } = cards[page];
  return (
    <>
      <span className={css.visualField}>
        <Art />
      </span>
      <span className={css.copy}>
        <span className={css.title}>
          <strong>{title}</strong>
          <IconChevronRightOutlineRegular size={14} />
        </span>
        <span className={css.description}>{description}</span>
      </span>
    </>
  );
}

function GuideGreeting({
  name,
  pageCount,
}: {
  name?: string;
  pageCount: number;
}) {
  return (
    <NewSessionGreeting name={name}>
      {pageCount === 1
        ? '可以直接写下任务，或先了解工作台的入口。'
        : '看一个接近手头工作的例子，或直接写下任务。'}
    </NewSessionGreeting>
  );
}

function NewSessionGuide({
  ctx,
  root,
  selection,
  employeeName,
  sources,
  cache,
  releasePreload,
  sessionId,
  inputActions,
  draft,
}: (
  | ({ root: EmployeeAccountActiveRoot; draft?: undefined } & Pick<
      InputDock,
      'sessionId' | 'inputActions'
    >)
  | {
      draft: DraftGuideInput;
      root?: undefined;
      sessionId?: undefined;
      inputActions?: undefined;
    }
) & {
  ctx: Context;
  selection: EmployeeAccountSelection;
  employeeName: (employeeId: string) => string | undefined;
  sources: GuideSources;
  cache: ReturnType<typeof createGuideCatalogCache>;
  releasePreload(root: AbortSignal): void;
}) {
  const target = draft?.target ?? root!.root.target;
  const lifetime = draft?.signal ?? root!.signal;
  const name = useSyncExternalStore(
    selection.subscribe,
    () => draft?.name ?? employeeName(target.employeeInstanceId),
  );
  const catalogScope = sources.catalogScope(target, lifetime);
  const catalogKey = catalogScope?.key;
  const catalogAuthority = catalogScope?.signal;
  const firstCatalog = useSyncExternalStore(cache.subscribe, () =>
    cache.get(catalogKey, catalogAuthority),
  );
  const {
    industry,
    brandInstalled,
    brandMedia: boundBrandMedia,
    teamInstalled,
    subagentInstalled,
    subagentAllowed,
  } = firstCatalog;
  const brandMedia = !draft && boundBrandMedia;
  const draftCatalogState = draft && draftGuideCatalogState(firstCatalog);
  useEffect(() => {
    if (!catalogKey || !catalogAuthority) return;
    const stop = cache.watch(catalogKey, catalogAuthority, target);
    if (root) releasePreload(root.root.signal);
    return stop;
  }, [cache, catalogKey, catalogAuthority, releasePreload, root, target]);
  const team = useSyncExternalStore(
    sources.teamTasks?.subscribe ?? subscribeNoTeam,
    sources.teamTasks?.getSnapshot ?? noTeam,
  );
  const teamTasks =
    draft?.teamAllowed ?? (!!team && team.root === root && team.granted);
  const [page, setPage] = useState<NewSessionGuidePage>();
  const [detail, setDetail] = useState<Example>();
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState('');
  const draftSpan = useRef<Insertion>(undefined);
  const returnTo = useRef<{ page: NewSessionGuidePage; top: number }>(
    undefined,
  );
  const detailLauncher = useRef<HTMLElement>(null);
  const buttons = useRef(new Map<GuideButton, HTMLElement>());
  const backButton = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const alive = useRef(false);
  const detailRequest = useRef<AbortController>(undefined);

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      detailRequest.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!root || !inputActions) return;
    function captureLeavingInput(event: FocusEvent) {
      if (
        event.target instanceof HTMLElement &&
        event.target.isContentEditable &&
        !lifetime.aborted &&
        selection.getSnapshot() === root &&
        ctx.sidebarRight.mounted.getSnapshot() === sessionId
      )
        draftSpan.current = inputActions.captureInsertion();
    }
    // Capture before the native editor handles blur and releases its selection.
    document.addEventListener('focusout', captureLeavingInput, true);
    return () =>
      document.removeEventListener('focusout', captureLeavingInput, true);
  }, [ctx, inputActions, lifetime, root, selection, sessionId]);

  const brand = brandMedia || brandInstalled;
  const subagent = subagentInstalled;
  const teamInstallation =
    team && team.root === root && !team.busy ? team.installed : teamInstalled;
  const pages = newSessionGuidePages(
    industry,
    Boolean(brand || teamInstallation || subagent),
  );
  const shownPage = page && pages.includes(page) ? page : undefined;
  const shownDetail =
    shownPage &&
    (detail?.kind !== 'brand' || brandMedia) &&
    (detail?.kind !== 'team' || teamTasks) &&
    (detail?.kind !== 'subagent' || subagentAllowed) &&
    (detail?.kind !== 'science' ||
      industry.some(
        (pack) =>
          pack.id === detail.pack.id &&
          pack.releaseRevision === detail.pack.releaseRevision,
      ))
      ? detail
      : undefined;

  useLayoutEffect(() => {
    const body = scroll.current;
    const home = returnTo.current;
    if (body) body.scrollTop = shownPage ? 0 : (home?.top ?? 0);
    if (shownPage) backButton.current?.focus({ preventScroll: true });
    else {
      returnTo.current = undefined;
      if (home && document.activeElement === document.body)
        (buttons.current.get(home.page) ?? buttons.current.get('guide'))?.focus(
          {
            preventScroll: true,
          },
        );
    }
  }, [shownPage]);

  useLayoutEffect(() => {
    if (detail && !shownDetail && shownPage) backButton.current?.focus();
    return () => detailRequest.current?.abort();
  }, [detail, shownDetail, shownPage]);

  useEffect(() => {
    if (page && !shownPage) setPage(undefined);
    if (detail && !shownDetail) setDetail(undefined);
  }, [detail, page, shownDetail, shownPage]);

  function current() {
    if (
      !root ||
      !sessionId ||
      !alive.current ||
      root.signal.aborted ||
      selection.getSnapshot() !== root ||
      ctx.layout.panelInfo.getSnapshot().activePanelId !== null ||
      ctx.sidebarRight.mounted.getSnapshot() !== sessionId
    )
      return;
    return ctx.sessions.binding(sessionId);
  }

  function rememberButton(key: GuideButton, node: HTMLElement | null) {
    if (node) {
      buttons.current.set(key, node);
      return;
    }
    const removed = buttons.current.get(key);
    buttons.current.delete(key);
    if (!removed || removed !== document.activeElement) return;
    queueMicrotask(() => {
      if (
        !removed.isConnected &&
        document.activeElement === document.body &&
        (draft?.current() ?? current())
      )
        (backButton.current ?? buttons.current.get('guide'))?.focus();
    });
  }

  function capture() {
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement.isContentEditable
    )
      draftSpan.current = inputActions?.captureInsertion();
  }

  function showPage(next: NewSessionGuidePage) {
    if (!(draft?.current() ?? current())) return;
    draftSpan.current ??= inputActions?.captureInsertion();
    setNotice('');
    returnTo.current = { page: next, top: scroll.current?.scrollTop ?? 0 };
    setPage(next);
  }

  function showExample(example: Example, launcher: HTMLElement) {
    if (!(draft?.current() ?? current())) return;
    const span = inputActions?.captureInsertion();
    if (
      span &&
      (!draftSpan.current || draftSpan.current.draftRev !== span.draftRev)
    )
      draftSpan.current = span;
    detailLauncher.current = launcher;
    setNotice('');
    setDetail(example);
  }

  function closeDetail() {
    detailRequest.current?.abort();
    setDetail(undefined);
  }

  async function insertExample(example: Example) {
    if (detailRequest.current) return;
    if (draft) {
      if (!draft.current()) return;
      let text = example.example;
      if (example.kind === 'science' || example.kind === 'subagent') {
        const operation = new AbortController();
        detailRequest.current = operation;
        setOpening(true);
        const signal = AbortSignal.any([draft.signal, operation.signal]);
        try {
          const confirmed =
            example.kind === 'science'
              ? await example.pack.confirmEntry(example.entry.id, signal)
              : await subagentPluginClient
                  .request(
                    { ...draft.target, loginSessionId: sources.loginSessionId },
                    signal,
                  )
                  .then((plugin) =>
                    canUseGuidePlugin(plugin, draft.target.employeeInstanceId)
                      ? text
                      : undefined,
                  );
          if (signal.aborted || !draft.current()) return;
          if (!confirmed) throw Error('Example unavailable');
          text = confirmed;
        } catch {
          if (!signal.aborted && draft.current()) {
            setDetail(undefined);
            setNotice('此示例暂时无法带入对话。');
          }
          return;
        } finally {
          finishDetailRequest(operation);
        }
      }
      draft.insert(text);
      setDetail(undefined);
      if (example.kind === 'science') setPage(undefined);
      return;
    }
    if (!root || !inputActions) return;
    const binding = current();
    const span = draftSpan.current;
    let prompt = example.example;
    if (binding && span && example.kind === 'science') {
      const operation = new AbortController();
      detailRequest.current = operation;
      setOpening(true);
      try {
        const value = await example.pack.confirmEntry(
          example.entry.id,
          operation.signal,
        );
        if (operation.signal.aborted || current() !== binding) return;
        if (!value) {
          setDetail(undefined);
          setNotice('此科研条目暂时无法带入对话。');
          return;
        }
        prompt = value;
      } finally {
        finishDetailRequest(operation);
      }
    } else if (
      binding &&
      span &&
      (example.kind === 'team' || example.kind === 'subagent')
    ) {
      const scope = root.root.target;
      const operation = new AbortController();
      detailRequest.current = operation;
      setOpening(true);
      // An invalidation can arrive before the in-flight grant read resolves.
      const stopWatchingGrant =
        example.kind === 'subagent'
          ? subagentPluginClient.watch(scope, () => operation.abort())
          : undefined;
      try {
        const allowed =
          example.kind === 'team'
            ? await sources.teamTasks?.verify(root, operation.signal)
            : await subagentPluginClient
                .request(
                  { ...scope, loginSessionId: sources.loginSessionId },
                  AbortSignal.any([root.signal, operation.signal]),
                )
                .then(
                  (plugin) =>
                    canUseGuidePlugin(plugin, scope.employeeInstanceId),
                  () => false,
                );
        if (
          operation.signal.aborted ||
          current() !== binding ||
          allowed === undefined
        )
          return;
        if (!allowed) {
          setDetail(undefined);
          setNotice(`当前员工暂时无法使用${example.title}。`);
          return;
        }
      } finally {
        stopWatchingGrant?.();
        finishDetailRequest(operation);
      }
    }
    const insertion =
      span &&
      (example.kind === 'science'
        ? exampleInsertion(span, prompt)
        : { text: prompt, span: { ...span, start: span.end } });
    if (
      !binding ||
      !insertion ||
      !inputActions.insertText(insertion.text, insertion.span)
    ) {
      setNotice('草稿已变化或对话已切换，请重新打开示例。');
      draftSpan.current = undefined;
      setDetail(undefined);
      return;
    }
    draftSpan.current = undefined;
    setDetail(undefined);
    if (example.kind === 'science') setPage(undefined);
    requestAnimationFrame(() => {
      if (current() === binding)
        ctx.conversation.input.for(binding.ctx).focus();
    });
  }

  function openGuideItem(id: GuideItem['id']) {
    if (!sessionId || !current()) return;
    if (id === 'skills' || id === 'schedules') {
      setDetail(undefined);
      ctx.layout.selectPanel(
        id === 'skills' ? vocationalSkillsPanel : ('schedules' as MainPanelId),
      );
      return;
    }
    const binding = ctx.get('allriceEmployeePanels');
    if (!binding) return;
    assertEmployeePanelSession(ctx, sessionId);
    const snapshot = employeePanelsSnapshot(binding, sessionId);
    if (!snapshot?.[id]) {
      setDetail(undefined);
      setNotice('当前对话暂时无法打开此面板。');
      return;
    }
    ctx.sidebarRight.openTab(employeePanelKinds[id]);
    setDetail(undefined);
  }

  async function openBrandMedia(launcher: HTMLElement) {
    if (!root || !current() || !brandMedia || opening) return;
    const operation = new AbortController();
    detailRequest.current = operation;
    setOpening(true);
    setNotice('');
    try {
      await ctx.allriceEmployeePluginCarrier.open(
        brandMediaRelease.moduleId,
        undefined,
        AbortSignal.any([root.signal, operation.signal]),
        { launcher },
      );
    } catch {
      if (!operation.signal.aborted && current()) {
        setDetail(undefined);
        setNotice('暂时无法打开品牌自媒体，请核对当前员工的权限。');
      }
    } finally {
      finishDetailRequest(operation);
    }
  }

  function finishDetailRequest(operation: AbortController) {
    if (detailRequest.current === operation) {
      detailRequest.current = undefined;
      if (alive.current) setOpening(false);
    }
  }

  const actionItem = guide.find(({ id }) => id === shownDetail?.kind);
  const exampleCopy = shownDetail && (
    <div className={css.example}>
      <p>{shownDetail.description}</p>
      <blockquote>{shownDetail.example}</blockquote>
    </div>
  );
  const grid = (
    <div className={css.grid} data-guide-pages={pages.length}>
      {pages.map((item) => (
        <Button
          key={item}
          ref={(node) => rememberButton(item, node)}
          className={css.card}
          variant="outline"
          size="tile"
          data-guide-page={item}
          onPointerDown={capture}
          onClick={() => showPage(item)}
        >
          <GuideCardContent page={item} />
        </Button>
      ))}
    </div>
  );
  return (
    <section
      className={css.shell}
      aria-label="新建对话引导"
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          shownDetail ||
          !shownPage
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        setPage(undefined);
      }}
    >
      {(shownPage || notice) && (
        <header className={css.header}>
          <div className={css.column}>
            {shownPage && (
              <BackButton
                ref={backButton}
                className={css.guideBack}
                startIcon={<IconChevronLeftOutlineRegular size={16} />}
                onClick={() => setPage(undefined)}
              >
                返回新会话
              </BackButton>
            )}
            {notice && (
              <p className={css.notice} role="alert">
                {notice}
              </p>
            )}
          </div>
        </header>
      )}
      <div className={css.scroll} ref={scroll} data-allrice-guide-scroll>
        <div className={shownPage ? css.column : `${css.column} ${css.home}`}>
          {shownPage ? (
            <div className={css.details} data-guide-detail={shownPage}>
              <h2>{cards[shownPage].title}</h2>
              {shownPage === 'guide' && (
                <p className={css.intro}>
                  看看工作台的每个入口在哪里、能帮你做什么。
                </p>
              )}
              {shownPage === 'guide' && (
                <div className={css.list}>
                  {guide.map(({ id, title, description, example }) => (
                    <Button
                      key={id}
                      ref={(node) => rememberButton(id, node)}
                      className={css.row}
                      variant="outline"
                      size="tile"
                      onClick={(event) =>
                        showExample(
                          { kind: id, title, description, example },
                          event.currentTarget,
                        )
                      }
                    >
                      <NewSessionGuideDetailArt kind={id} />
                      <span className={css.rowCopy}>
                        <span className={css.rowTitle}>
                          <strong>{title}</strong>
                          <IconChevronRightOutlineRegular size={14} />
                        </span>
                        <span>{description}</span>
                      </span>
                    </Button>
                  ))}
                </div>
              )}
              {shownPage === 'apps' && (
                <>
                  <p className={css.intro}>
                    打开已启用的应用插件，或把示例带入对话。
                  </p>
                  <div className={css.list}>
                    {(
                      [
                        {
                          key: 'brand',
                          available: brandMedia,
                          example: brandExample,
                        },
                        {
                          key: 'team',
                          available: teamTasks,
                          example: teamExample,
                        },
                        {
                          key: 'subagent',
                          available: subagentAllowed,
                          example: subagentExample,
                        },
                      ] as const
                    ).map(
                      ({ key, available, example }) =>
                        available && (
                          <Button
                            key={key}
                            ref={(node) => rememberButton(key, node)}
                            className={css.row}
                            variant="outline"
                            size="tile"
                            onClick={(event) =>
                              showExample(example, event.currentTarget)
                            }
                          >
                            <NewSessionGuideDetailArt kind={key} />
                            <span className={css.rowCopy}>
                              <span className={css.rowTitle}>
                                <strong>{example.title}</strong>
                                <IconChevronRightOutlineRegular size={14} />
                              </span>
                              <span>{example.description}</span>
                            </span>
                          </Button>
                        ),
                    )}
                  </div>
                  {!brandMedia && !teamTasks && !subagentAllowed && (
                    <p className={css.intro}>当前员工暂无已启用的应用插件。</p>
                  )}
                </>
              )}
              {shownPage === 'industry' && (
                <ScienceGuidePanel
                  packs={industry}
                  open={(pack, entry, launcher) =>
                    showExample(
                      {
                        kind: 'science',
                        pack,
                        entry,
                        title: entry.title,
                        description: entry.description,
                        example: entry.prompt,
                      },
                      launcher,
                    )
                  }
                />
              )}
            </div>
          ) : (
            <>
              <GuideGreeting name={name} pageCount={draft ? 2 : pages.length} />
              {draft ? (
                <div
                  className={css.draftGuideCatalog}
                  data-guide-catalog-state={draftCatalogState}
                >
                  {draftCatalogState === 'loading' ? (
                    <div
                      className={css.draftGuideSkeleton}
                      role="status"
                      aria-label="正在加载工作台引导"
                    />
                  ) : draftCatalogState === 'unavailable' ? (
                    <StatusNotice tone="neutral">
                      暂时无法加载工作台引导。
                    </StatusNotice>
                  ) : (
                    grid
                  )}
                </div>
              ) : (
                grid
              )}
            </>
          )}
        </div>
      </div>
      <NewSessionGuideDialog
        title={shownDetail?.title}
        opening={opening}
        onClose={closeDetail}
        onInsert={() => {
          if (shownDetail) void insertExample(shownDetail);
        }}
        action={
          !draft && shownDetail?.kind === 'brand'
            ? { label: '打开品牌自媒体', run: openBrandMedia }
            : !draft && actionItem
              ? {
                  label: actionItem.action,
                  run: () => openGuideItem(actionItem.id),
                }
              : undefined
        }
        insertLabel={
          shownDetail?.kind === 'science' &&
          ['datasets', 'models'].includes(shownDetail.entry.kind)
            ? '引用到对话'
            : undefined
        }
        returnFocus={() =>
          detailLauncher.current?.isConnected
            ? detailLauncher.current
            : undefined
        }
      >
        {exampleCopy}
      </NewSessionGuideDialog>
    </section>
  );
}
