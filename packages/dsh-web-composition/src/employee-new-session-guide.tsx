import {
  Button,
  IconArchiveOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconClockOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { brandMediaModule, brandMediaRelease } from '@allrice/contracts';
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
import {
  AppsArt,
  GuideArt,
  IndustryArt,
} from './employee-new-session-guide-art';
import {
  canShowNewSessionGuide,
  newSessionGuidePages,
  watchGuideBrandMedia,
  type IndustryPackGuide,
  type NewSessionGuidePage,
  type NewSessionGuideSources,
} from './employee-new-session-guide-catalog';
import {
  assertEmployeePanelSession,
  employeePanelKinds,
  employeePanelsSnapshot,
} from './employee-panels-model';
import { vocationalSkillsPanel } from './employee-vocational-skills';
import css from './employee-new-session-guide.module.css';

const cards = {
  industry: {
    title: '行业技能包',
    description: '查看当前员工可用的行业技能包。',
    Art: IndustryArt,
  },
  apps: {
    title: '流程与插件',
    description: '从已启用的流程和插件开始。',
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
    Icon: IconArchiveOutlineRegular,
    description: '查看员工交付的文件和你上传、收藏的资料。',
    example: '请把这次的讨论整理成一份交付文档，列出结论、待办和负责人。',
  },
  {
    id: 'materials',
    title: '企业资料',
    action: '打开企业资料',
    Icon: IconFolderOpenOutlineRegular,
    description: '找到公司、部门或个人资料，引用到当前对话。',
    example: '请根据我引用的企业资料整理要点，并标明每条信息来自哪里。',
  },
  {
    id: 'experience',
    title: '记忆',
    action: '打开记忆',
    Icon: IconSparkleRegular,
    description: '查看员工在工作中积累的知识和偏好。',
    example: '请先看看已有记忆里关于周报格式的偏好，再列出这次周报的提纲。',
  },
  {
    id: 'skills',
    title: '职业能力',
    action: '打开职业技能',
    Icon: IconSettingsOutlineRegular,
    description: '浏览员工可用的职业技能和应用插件。',
    example: '请看看有哪些职业技能适合完成这项工作，并说明准备怎样使用。',
  },
  {
    id: 'schedules',
    title: '定时任务',
    action: '打开自动化任务',
    Icon: IconClockOutlineRegular,
    description: '在自动化任务里查看、调整和管理定时工作。',
    example: '请每个工作日早上九点提醒我检查当天的日程。',
  },
] as const;

type GuideItem = (typeof guide)[number];
type GuideButton = NewSessionGuidePage | 'brand' | 'team';
type InputDock = PropsRuntime<'conversation.input.dock'>;
type Insertion = ReturnType<InputDock['inputActions']['captureInsertion']>;
type Example = {
  title: string;
  description: string;
  example: string;
  kind: GuideItem['id'] | 'brand' | 'team';
};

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
  description: '在对话输入框下方开启团队开关，再把工作交给团队。',
  example:
    '请让团队分工整理我提供的资料，一位梳理证据，一位核对关键结论，最后汇总分歧。',
};

function GuidePreview({ Icon }: { Icon: GuideItem['Icon'] }) {
  return (
    <span className={css.preview} aria-hidden="true">
      <span className={css.previewSheet}>
        <span className={css.icon} data-guide-illustration="">
          <Icon size={26} />
        </span>
      </span>
    </span>
  );
}

export function bindEmployeeNewSessionGuide(
  ctx: Context,
  selection: EmployeeAccountSelection,
  employeeName: (employeeId: string) => string | undefined,
  sources: NewSessionGuideSources = {},
) {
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
            {...props}
          />
        );
      },
    ),
  );
  return () => {
    removeGuide();
    removeMark();
  };
}

function NewSessionGuide({
  ctx,
  root,
  selection,
  employeeName,
  sources,
  sessionId,
  inputActions,
}: InputDock & {
  ctx: Context;
  root: EmployeeAccountActiveRoot;
  selection: EmployeeAccountSelection;
  employeeName: (employeeId: string) => string | undefined;
  sources: NewSessionGuideSources;
}) {
  const name = useSyncExternalStore(selection.subscribe, () =>
    employeeName(root.root.target.employeeInstanceId),
  );
  const [industry, setIndustry] = useState<readonly IndustryPackGuide[]>([]);
  const [brandMedia, setBrandMedia] = useState(false);
  const [teamTasks, setTeamTasks] = useState(false);
  const [page, setPage] = useState<NewSessionGuidePage>();
  const [detail, setDetail] = useState<Example>();
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState('');
  const draftSpan = useRef<Insertion>(undefined);
  const returnTo = useRef<NewSessionGuidePage>(undefined);
  const buttons = useRef(new Map<GuideButton, HTMLButtonElement>());
  const backButton = useRef<HTMLButtonElement>(null);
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
    function captureLeavingInput(event: FocusEvent) {
      if (
        event.target instanceof HTMLElement &&
        event.target.isContentEditable &&
        !root.signal.aborted &&
        selection.getSnapshot() === root &&
        ctx.sidebarRight.mounted.getSnapshot() === sessionId
      )
        draftSpan.current = inputActions.captureInsertion();
    }
    // Capture before the native editor handles blur and releases its selection.
    document.addEventListener('focusout', captureLeavingInput, true);
    return () =>
      document.removeEventListener('focusout', captureLeavingInput, true);
  }, [ctx, inputActions, root, selection, sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([root.signal, controller.signal]);
    const scope = root.root.target;
    setIndustry([]);
    setBrandMedia(false);
    setTeamTasks(false);
    watchGuideBrandMedia(scope, signal, setBrandMedia);
    sources.watchIndustry?.(scope, signal, (packs) => {
      if (!signal.aborted) setIndustry(packs);
    });
    sources.teamTasks?.watch(root, signal, (enabled) => {
      if (!signal.aborted) setTeamTasks(enabled);
    });
    return () => controller.abort();
  }, [root, sources]);

  const pages = newSessionGuidePages(industry, brandMedia, teamTasks);
  const shownPage = page && pages.includes(page) ? page : undefined;
  const shownDetail =
    shownPage &&
    (detail?.kind !== 'brand' || brandMedia) &&
    (detail?.kind !== 'team' || teamTasks)
      ? detail
      : undefined;

  useLayoutEffect(() => {
    if (shownPage) backButton.current?.focus();
    else if (returnTo.current && document.activeElement === document.body)
      (
        buttons.current.get(returnTo.current) ?? buttons.current.get('guide')
      )?.focus();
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
      !alive.current ||
      root.signal.aborted ||
      selection.getSnapshot() !== root ||
      ctx.layout.panelInfo.getSnapshot().activePanelId !== null ||
      ctx.sidebarRight.mounted.getSnapshot() !== sessionId
    )
      return;
    return ctx.sessions.binding(sessionId);
  }

  function rememberButton(key: GuideButton, node: HTMLButtonElement | null) {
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
        current()
      )
        (backButton.current ?? buttons.current.get('guide'))?.focus();
    });
  }

  function capture() {
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement.isContentEditable
    )
      draftSpan.current = inputActions.captureInsertion();
  }

  function showPage(next: NewSessionGuidePage) {
    if (!current()) return;
    draftSpan.current ??= inputActions.captureInsertion();
    setNotice('');
    returnTo.current = next;
    setPage(next);
  }

  function showExample(example: Example) {
    if (!current()) return;
    const span = inputActions.captureInsertion();
    if (!draftSpan.current || draftSpan.current.draftRev !== span.draftRev)
      draftSpan.current = span;
    setNotice('');
    setDetail(example);
  }

  async function insertExample(example: Example) {
    if (detailRequest.current) return;
    const binding = current();
    const span = draftSpan.current;
    if (binding && span && example.kind === 'team') {
      const operation = new AbortController();
      detailRequest.current = operation;
      setOpening(true);
      try {
        const allowed = await sources.teamTasks?.verify(root, operation.signal);
        if (
          operation.signal.aborted ||
          current() !== binding ||
          allowed === undefined
        )
          return;
        if (!allowed) {
          setDetail(undefined);
          setNotice('当前员工暂时无法使用团队任务。');
          return;
        }
      } finally {
        finishDetailRequest(operation);
      }
    }
    if (
      !binding ||
      !span ||
      !inputActions.insertText(example.example, { ...span, start: span.end })
    ) {
      setNotice('草稿已变化或对话已切换，请重新打开示例。');
      draftSpan.current = undefined;
      setDetail(undefined);
      return;
    }
    draftSpan.current = undefined;
    setDetail(undefined);
    requestAnimationFrame(() => {
      if (current() === binding)
        ctx.conversation.input.for(binding.ctx).focus();
    });
  }

  function openGuideItem(id: GuideItem['id']) {
    if (!current()) return;
    if (id === 'skills' || id === 'schedules') {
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

  async function openBrandMedia() {
    if (!current() || !brandMedia || opening) return;
    const operation = new AbortController();
    detailRequest.current = operation;
    setOpening(true);
    setNotice('');
    try {
      await ctx.allriceEmployeePluginCarrier.open(
        brandMediaRelease.moduleId,
        undefined,
        AbortSignal.any([root.signal, operation.signal]),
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
      {notice && (
        <p className={css.notice} role="alert">
          {notice}
        </p>
      )}
      {shownPage ? (
        <div className={css.details} data-guide-detail={shownPage}>
          <Button
            ref={backButton}
            size="sm"
            variant="ghost"
            icon={<IconChevronLeftOutlineRegular />}
            onClick={() => setPage(undefined)}
          >
            返回新会话
          </Button>
          <h2>{cards[shownPage].title}</h2>
          {shownPage === 'guide' && (
            <p className={css.intro}>
              看看工作台的每个入口在哪里、能帮你做什么。
            </p>
          )}
          {shownPage === 'guide' && (
            <div className={css.list}>
              {guide.map(({ id, title, description, example, Icon }) => (
                <Button
                  key={id}
                  className={css.row}
                  variant="outline"
                  onClick={() =>
                    showExample({ kind: id, title, description, example })
                  }
                >
                  <GuidePreview Icon={Icon} />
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
              <p className={css.intro}>打开已启用的插件，或把示例带入对话。</p>
              <div className={css.list}>
                {(
                  [
                    {
                      key: 'brand',
                      available: brandMedia,
                      example: brandExample,
                      Icon: IconSparkleRegular,
                    },
                    {
                      key: 'team',
                      available: teamTasks,
                      example: teamExample,
                      Icon: IconSettingsOutlineRegular,
                    },
                  ] as const
                ).map(
                  ({ key, available, example, Icon }) =>
                    available && (
                      <Button
                        key={key}
                        ref={(node) => rememberButton(key, node)}
                        className={css.row}
                        variant="outline"
                        onClick={() => showExample(example)}
                      >
                        <GuidePreview Icon={Icon} />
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
            </>
          )}
          {shownPage === 'industry' && (
            <div className={css.list}>
              {industry.map((pack) => (
                <Button
                  key={pack.id}
                  className={css.row}
                  variant="outline"
                  onClick={() => {
                    if (current()) pack.open(root.signal);
                  }}
                >
                  <span className={css.rowCopy}>
                    <strong>{pack.title}</strong>
                    <span>{pack.description}</span>
                  </span>
                  <IconChevronRightOutlineRegular size={16} />
                </Button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          <header className={css.welcome}>
            <h1>{name ? `你好，我是${name}` : '你好'}</h1>
            <p>
              {pages.length === 1
                ? '可以直接写下任务，或先了解工作台的入口。'
                : '看一个接近手头工作的例子，或直接写下任务。'}
            </p>
          </header>
          <div className={css.grid} data-guide-pages={pages.length}>
            {pages.map((item) => {
              const { title, description, Art } = cards[item];
              return (
                <Button
                  key={item}
                  ref={(node) => rememberButton(item, node)}
                  className={css.card}
                  variant="outline"
                  data-guide-page={item}
                  onPointerDown={capture}
                  onClick={() => showPage(item)}
                >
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
                </Button>
              );
            })}
          </div>
        </>
      )}
      {shownDetail && (
        <Modal
          open
          title={shownDetail.title}
          closeLabel="关闭示例"
          className={css.dialog}
          onClose={() => {
            detailRequest.current?.abort();
            setDetail(undefined);
          }}
          footer={
            <>
              {actionItem && (
                <Button
                  variant="outline"
                  onClick={() => openGuideItem(actionItem.id)}
                >
                  {actionItem.action}
                </Button>
              )}
              {shownDetail.kind === 'brand' && (
                <Button
                  variant="outline"
                  disabled={opening}
                  onClick={() => void openBrandMedia()}
                >
                  打开品牌自媒体
                </Button>
              )}
              <Button
                variant="primary"
                disabled={opening}
                onClick={() => void insertExample(shownDetail)}
              >
                用这个示例
              </Button>
            </>
          }
        >
          <div className={css.example}>
            <p>{shownDetail.description}</p>
            <blockquote>{shownDetail.example}</blockquote>
          </div>
        </Modal>
      )}
    </section>
  );
}
