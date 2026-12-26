'use client';

import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import {
  Button,
  IconArchiveOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconPlusOutlineRegular,
  IconSkillOutlineRegular,
  IconChevronRightOutlineRegular,
  IconRefreshOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { AllriceBrand } from '../../components/allrice-brand';
import { AllriceMark } from '../../components/allrice-mark';

import type { useSessionArchive } from './use-session-archive';
import archiveCss from './session-archive.module.css';
import employeeSidebarCss from './employee-sidebar.module.css';
import frameUi from './dsh-upstream/AppFrame.module.css';
import sidebarUi from './dsh-upstream/SidebarRoot.module.css';
import styles from './chat-sidebar-frame.module.css';
import { SidebarWorkspaceBrand } from './sidebar-workspace-brand';

export interface ChatSidebarFrameProps {
  archive?: ReturnType<typeof useSessionArchive>;
  collapsed: boolean;
  overlay?: boolean;
  mobileHidden?: boolean;
  mobilePage?: boolean;
  style?: CSSProperties;
  employeeTree: ReactNode;
  settings: ReactNode;
  onCollapsedChange: (collapsed: boolean) => void;
  onCreateEmployee?: () => void;
  onOpenAutomations?: () => void;
  automationsActive?: boolean;
  onOpenVocationalSkills?: () => void;
  onPrefetchVocationalSkills?: () => void;
  vocationalSkillsActive?: boolean;
  onOpenEmployeeMarket?: () => void;
  employeeMarketActive?: boolean;
  onPrefetchEmployeeMarket?: () => void;
  onOpenArchive?: () => void;
  archiveInSettings?: boolean;
  employeeArchiveOpen?: boolean;
}

function EmployeeMarketIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 9h14v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V9Zm4 0V6a3 3 0 0 1 6 0v3m-10 5h14" />
    </svg>
  );
}

/** Shared AllRice navigation markup; data and command owners are supplied. */
export function ChatSidebarFrame({
  archive,
  collapsed,
  overlay = false,
  mobileHidden = false,
  mobilePage = false,
  style,
  employeeTree,
  settings,
  onCollapsedChange,
  onCreateEmployee,
  onOpenAutomations,
  automationsActive = false,
  onOpenVocationalSkills,
  onPrefetchVocationalSkills,
  vocationalSkillsActive = false,
  onOpenEmployeeMarket,
  employeeMarketActive = false,
  onPrefetchEmployeeMarket,
  onOpenArchive,
  archiveInSettings = false,
  employeeArchiveOpen = false,
}: ChatSidebarFrameProps) {
  const sidebar = useRef<HTMLElement>(null);
  const showingArchive = archive?.filter === 'only';
  const prefetchTimer = useRef<number | undefined>(undefined);
  const cancelPrefetch = () => window.clearTimeout(prefetchTimer.current);
  const schedulePrefetch = (prefetch?: () => void) => {
    cancelPrefetch();
    if (prefetch) prefetchTimer.current = window.setTimeout(prefetch, 80);
  };
  const scheduleSkillsPrefetch = () =>
    schedulePrefetch(
      vocationalSkillsActive ? undefined : onPrefetchVocationalSkills,
    );
  const scheduleMarketPrefetch = () =>
    schedulePrefetch(
      employeeMarketActive ? undefined : onPrefetchEmployeeMarket,
    );
  useEffect(
    () => cancelPrefetch,
    [onPrefetchVocationalSkills, onPrefetchEmployeeMarket],
  );
  useEffect(() => {
    if (!onPrefetchEmployeeMarket) return;
    if (typeof window.requestIdleCallback === 'function') {
      const idle = window.requestIdleCallback(onPrefetchEmployeeMarket);
      return () => window.cancelIdleCallback(idle);
    }
    const timer = window.setTimeout(onPrefetchEmployeeMarket, 250);
    return () => window.clearTimeout(timer);
  }, [onPrefetchEmployeeMarket]);
  useEffect(() => {
    if (!overlay || mobileHidden) return;
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    // Expanding the mobile rail can mount the create dialog in the same
    // commit. The newly opened dialog owns focus before this effect runs.
    if (
      previous?.closest('[aria-modal="true"]') &&
      !sidebar.current?.contains(previous)
    )
      return;
    sidebar.current?.focus();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, [overlay, mobileHidden]);

  const activeOverlay = overlay && !mobileHidden;
  const activeMobilePage = mobilePage && !mobileHidden;
  const hasMarket = Boolean(onOpenEmployeeMarket);
  const headerBrand = (
    <div
      className={
        hasMarket ? `${sidebarUi.brand} ${styles.headerBrand}` : sidebarUi.brand
      }
    >
      {hasMarket ? (
        <SidebarWorkspaceBrand
          mobile={activeMobilePage}
          onCreateEmployee={onCreateEmployee}
        />
      ) : (
        <AllriceBrand />
      )}
    </div>
  );

  const archiveButton = (placement: 'header' | 'legacy' | 'footer') =>
    !archiveInSettings &&
    (archive || onOpenArchive) && (
      <Tooltip
        label="查看归档"
        side={placement === 'footer' ? 'top' : 'bottom'}
        align="end"
      >
        <Button
          size={placement === 'legacy' ? 'sm' : 'md'}
          variant={placement === 'legacy' ? undefined : 'ghost'}
          className={
            placement === 'legacy'
              ? archiveCss.archiveButton
              : styles.mobileHeaderButton
          }
          type="button"
          aria-label="查看归档"
          aria-pressed={employeeArchiveOpen || showingArchive}
          onClick={() => {
            if (onOpenArchive) onOpenArchive();
            else archive?.setFilter(showingArchive ? 'default' : 'only');
          }}
        >
          <IconArchiveOutlineRegular size={18} />
        </Button>
      </Tooltip>
    );

  const archiveBanners = (
    <>
      {showingArchive && !collapsed && (
        <div className={archiveCss.archiveHeader}>
          <Button
            size="sm"
            type="button"
            onClick={() => archive?.setFilter('default')}
          >
            <IconChevronRightOutlineRegular
              size={14}
              className={archiveCss.backIcon}
            />
            返回当前工作
          </Button>
          <span>已归档</span>
        </div>
      )}
      {archive?.error && !collapsed && (
        <p className={archiveCss.error} role="alert">
          {archive.error}
          <Button
            size="sm"
            type="button"
            onClick={archive.reload}
            disabled={archive.loading}
          >
            重新加载会话
          </Button>
        </p>
      )}
      {archive?.loadError && !collapsed && (
        <div
          className={archiveCss.loadNotice}
          role="alert"
          aria-label="会话列表状态"
          aria-busy={archive.loading}
        >
          <div className={archiveCss.loadNoticeContent}>
            <span className={archiveCss.loadNoticeTitle}>
              {archive.loading ? '正在更新会话…' : '会话暂未更新'}
            </span>
            <span className={archiveCss.loadNoticeDescription}>
              {archive.sessions.length ? '已保留最近会话' : '请稍后重试'}
            </span>
          </div>
          <Button
            size="sm"
            className={archiveCss.loadRetry}
            type="button"
            aria-label="重新加载会话列表"
            onClick={archive.reload}
            disabled={archive.loading}
          >
            <IconRefreshOutlineRegular
              size={15}
              className={archive.loading ? archiveCss.retrying : undefined}
            />
            <span>{archive.loading ? '更新中' : '重试'}</span>
          </Button>
        </div>
      )}
    </>
  );

  return (
    <aside
      id="chat-sidebar"
      ref={sidebar}
      style={style}
      data-mobile-hidden={mobileHidden ? '' : undefined}
      inert={mobileHidden ? true : undefined}
      aria-hidden={mobileHidden ? true : undefined}
      tabIndex={activeOverlay ? -1 : undefined}
      role={activeOverlay ? 'dialog' : undefined}
      aria-label={activeOverlay ? '任务与历史' : undefined}
      aria-modal={activeOverlay ? true : undefined}
      data-mobile-page={activeMobilePage ? '' : undefined}
      className={`${frameUi.sidebarCol} ${styles.surface} ${activeOverlay ? styles.sidebarOverlay : ''}`}
      onKeyDown={(event) => {
        if (
          !activeOverlay ||
          !event.currentTarget.contains(event.target as Node)
        )
          return;
        if (event.key === 'Escape') {
          event.stopPropagation();
          onCollapsedChange(true);
        }
        if (event.key === 'Tab') {
          const nodes = [
            ...sidebar.current!.querySelectorAll<HTMLElement>(
              'button:not([disabled]),a[href],summary,[tabindex]:not([tabindex="-1"])',
            ),
          ].filter(
            (n) =>
              n !== sidebar.current &&
              n.getClientRects().length > 0 &&
              !n.closest('[inert],[aria-hidden="true"]') &&
              (!n.closest('details:not([open])') || n.tagName === 'SUMMARY'),
          );
          const first = nodes[0],
            last = nodes.at(-1);
          if (
            event.shiftKey &&
            (document.activeElement === first ||
              document.activeElement === sidebar.current)
          ) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }
      }}
    >
      {activeOverlay && !activeMobilePage ? (
        <div
          className={styles.sidebarBackdrop}
          aria-hidden="true"
          onClick={() => onCollapsedChange(true)}
        />
      ) : null}
      <div
        className={
          mobileHidden
            ? sidebarUi.root
            : activeMobilePage
              ? `${sidebarUi.root} ${styles.sidebar} ${styles.mobilePage}`
              : `${sidebarUi.root} ${
                  collapsed ? sidebarUi.collapsed : styles.sidebar
                }`
        }
      >
        {mobileHidden ? null : activeMobilePage ? (
          <>
            <div className={styles.mobileHeader}>
              {headerBrand}
              <div className={styles.mobileHeaderActions}>
                {!onOpenEmployeeMarket && archiveButton('header')}
                <Button
                  size="md"
                  variant="ghost"
                  className={styles.mobileHeaderButton}
                  type="button"
                  aria-label="收起侧边栏"
                  onClick={() => onCollapsedChange(true)}
                >
                  <IconCloseOutlineRegular size={18} />
                </Button>
              </div>
            </div>

            <div className={styles.mobileScroll}>
              <div className={styles.mobileQuickActions}>
                {onOpenAutomations && (
                  <Button
                    size="md"
                    variant="ghost"
                    className={styles.mobileActionRow}
                    type="button"
                    aria-label="自动化任务"
                    title="自动化任务"
                    aria-current={automationsActive ? 'page' : undefined}
                    onClick={onOpenAutomations}
                  >
                    <IconClockOutlineRegular size={18} />
                    <span>自动化任务</span>
                  </Button>
                )}
                {onOpenVocationalSkills && (
                  <Button
                    size="md"
                    variant="ghost"
                    className={styles.mobileActionRow}
                    type="button"
                    aria-label="职业技能"
                    title="职业技能"
                    aria-current={vocationalSkillsActive ? 'page' : undefined}
                    onPointerEnter={scheduleSkillsPrefetch}
                    onPointerLeave={cancelPrefetch}
                    onFocus={scheduleSkillsPrefetch}
                    onBlur={cancelPrefetch}
                    onPointerDown={cancelPrefetch}
                    onClick={() => {
                      cancelPrefetch();
                      onOpenVocationalSkills();
                    }}
                  >
                    <IconSkillOutlineRegular size={18} />
                    <span>职业技能</span>
                  </Button>
                )}
                {onOpenEmployeeMarket && (
                  <Button
                    size="md"
                    variant="ghost"
                    className={styles.mobileActionRow}
                    aria-label="员工市场"
                    aria-current={employeeMarketActive ? 'page' : undefined}
                    onPointerEnter={scheduleMarketPrefetch}
                    onPointerLeave={cancelPrefetch}
                    onFocus={scheduleMarketPrefetch}
                    onBlur={cancelPrefetch}
                    onPointerDown={cancelPrefetch}
                    onClick={() => {
                      cancelPrefetch();
                      onOpenEmployeeMarket();
                    }}
                  >
                    <EmployeeMarketIcon />
                    <span>员工市场</span>
                  </Button>
                )}
                {!onOpenEmployeeMarket && onCreateEmployee && (
                  <Button
                    size="md"
                    variant="ghost"
                    className={styles.mobileActionRow}
                    type="button"
                    aria-label="创建员工"
                    onClick={onCreateEmployee}
                  >
                    <IconPlusOutlineRegular size={18} />
                    <span>创建员工</span>
                  </Button>
                )}
              </div>

              <div className={styles.mobileSectionDivider} aria-hidden="true" />
              {!onOpenEmployeeMarket && (
                <p className={styles.mobileSectionLabel}>AI 员工与会话</p>
              )}

              {archiveBanners}
              <div className={styles.mobileTreeArea}>{employeeTree}</div>
            </div>
          </>
        ) : (
          <>
            <div
              className={
                hasMarket && !collapsed
                  ? `${sidebarUi.logoRow} ${styles.workspaceHeader}`
                  : sidebarUi.logoRow
              }
            >
              {!collapsed && headerBrand}
              <Button
                size="sm"
                aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
                className={`${sidebarUi.iconButton} ${sidebarUi.toggle}`}
                onClick={() => onCollapsedChange(!collapsed)}
                type="button"
              >
                {collapsed ? (
                  <>
                    <span
                      className={`${sidebarUi.railMark} ${styles.railMark}`}
                    >
                      <AllriceMark />
                    </span>
                    <span
                      aria-hidden="true"
                      className={`${sidebarUi.panelIcon} ${styles.sidebarToggle}`}
                    >
                      ›
                    </span>
                  </>
                ) : (
                  <span aria-hidden="true" className={styles.sidebarToggle}>
                    ‹
                  </span>
                )}
              </Button>
            </div>

            {!onOpenEmployeeMarket && (
              <div
                className={!collapsed ? archiveCss.newWorkActions : undefined}
              >
                {onCreateEmployee && (
                  <Button
                    size="sm"
                    className={`${sidebarUi.newSession} ${!collapsed ? archiveCss.newWorkButton : ''}`}
                    onClick={onCreateEmployee}
                    type="button"
                    aria-label="创建员工"
                  >
                    <IconPlusOutlineRegular size={16} aria-hidden="true" />
                    <span className={sidebarUi.newSessionLabel}>创建员工</span>
                  </Button>
                )}
                {!collapsed && archiveButton('legacy')}
              </div>
            )}
            {onOpenAutomations && (
              <Button
                className={`${styles.automationNavigation} ${collapsed && onOpenVocationalSkills ? styles.catalogNavigationCollapsed : ''}`}
                type="button"
                aria-label="自动化任务"
                title="自动化任务"
                aria-current={automationsActive ? 'page' : undefined}
                onClick={onOpenAutomations}
              >
                <IconClockOutlineRegular size={18} />
                <span className={sidebarUi.newSessionLabel}>自动化任务</span>
              </Button>
            )}
            {onOpenVocationalSkills && (
              <Button
                className={`${styles.automationNavigation} ${collapsed ? styles.catalogNavigationCollapsed : ''}`}
                type="button"
                aria-label="职业技能"
                title="职业技能"
                aria-current={vocationalSkillsActive ? 'page' : undefined}
                onPointerEnter={scheduleSkillsPrefetch}
                onPointerLeave={cancelPrefetch}
                onFocus={scheduleSkillsPrefetch}
                onBlur={cancelPrefetch}
                onPointerDown={cancelPrefetch}
                onClick={() => {
                  cancelPrefetch();
                  onOpenVocationalSkills();
                }}
              >
                <IconSkillOutlineRegular size={18} />
                <span className={sidebarUi.newSessionLabel}>职业技能</span>
              </Button>
            )}
            {onOpenEmployeeMarket && (
              <Button
                className={`${styles.automationNavigation} ${collapsed ? styles.catalogNavigationCollapsed : ''}`}
                type="button"
                aria-label="员工市场"
                title="员工市场"
                aria-current={employeeMarketActive ? 'page' : undefined}
                onPointerEnter={scheduleMarketPrefetch}
                onPointerLeave={cancelPrefetch}
                onFocus={scheduleMarketPrefetch}
                onBlur={cancelPrefetch}
                onPointerDown={cancelPrefetch}
                onClick={() => {
                  cancelPrefetch();
                  onOpenEmployeeMarket();
                }}
              >
                <EmployeeMarketIcon />
                <span className={sidebarUi.newSessionLabel}>员工市场</span>
              </Button>
            )}
            {onOpenEmployeeMarket && !collapsed && (
              <div className={styles.employeeDivider} aria-hidden="true" />
            )}
            {archiveBanners}
            <div className={sidebarUi.regionArea}>
              {!collapsed &&
                !onOpenVocationalSkills &&
                !onOpenEmployeeMarket && (
                  <p className={employeeSidebarCss.label}>AI 员工</p>
                )}
              {employeeTree}
            </div>
          </>
        )}
        <div
          className={
            activeMobilePage ? styles.mobileFooter : sidebarUi.footArea
          }
        >
          {onOpenEmployeeMarket ? (
            <div
              className={styles.footerActions}
              data-sidebar-footer
              data-rail={collapsed || undefined}
            >
              <div className={styles.settingsSeat}>{settings}</div>
              {archiveButton('footer')}
            </div>
          ) : (
            settings
          )}
        </div>
      </div>
    </aside>
  );
}
