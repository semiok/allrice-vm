import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Button,
  Checkbox,
  DisclosureRow,
  Input,
  IconCloseOutlineRegular,
  IconEllipsisOutlineRegular,
  IconGlobeOutlineRegular,
  IconPlusOutlineRegular,
  IconQueueOutlineRegular,
  IconRefreshOutlineRegular,
  IconShieldOutlineRegular,
  IconUserOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@allrice/ui/workbench';
import type {
  SidebarBrowserControl,
  SidebarBrowserInput,
  SidebarBrowserView,
} from '@allrice/contracts';
import {
  connectSidebarBrowser,
  type sidebarBrowserStatus,
  sidebarBrowserUrl,
  sidebarBrowserPoint,
  type SidebarSelection,
} from './sidebar-browser-connection';
import css from './sidebar-browser-panel.module.css';
import { sidebarBrowserAddress } from './sidebar-browser-address';

export type SidebarBrowserStatus = ReturnType<typeof sidebarBrowserStatus>;
type Logins = Array<{ origin: string; lastUsedAt: string }>;
type LoginConsent = { id: string; fence: number; origin: string };
const loginCanvasHint = '先点「接管操作」，登录完成后点「交还给 AI」。';
function loginSiteOrigin(address: string | null) {
  if (!address) return null;
  try {
    const url = new URL(address);
    return url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}
const statusLabels = {
  starting: '正在打开',
  queued: '等待启动',
  agent: 'AI 浏览中',
  login: '等待接管',
  taking_over: '正在接管',
  human: '你在操作',
  resuming: '正在读取',
  closing: '正在关闭',
  unconfirmed: '等待回收确认',
  closed: '浏览已结束',
} satisfies Record<SidebarBrowserView['mode'], string>;

export function SidebarBrowserCard({
  source,
  open,
}: {
  source: SidebarBrowserStatus;
  open(): void;
}) {
  const { view } = useSyncExternalStore(
    source.subscribe,
    source.snapshot,
    source.snapshot,
  );
  const [expanded, setExpanded] = useState(false);
  const [collapsedLogin, setCollapsedLogin] = useState<string | null>(null);
  if (!view || view.mode === 'closed') return null;
  const mode = view.mode;
  const loginKey = mode === 'login' ? `${view.id}:${view.fence}` : null;
  const detailOpen = loginKey ? collapsedLogin !== loginKey : expanded;
  const waitingForCapacity =
    mode === 'queued' && Boolean(view.occupyingEmployee);
  return (
    <div className={css.thread} data-allrice-sidebar-browser-card="">
      <div className={css.threadRow}>
        <DisclosureRow
          icon={<IconGlobeOutlineRegular size={15} />}
          title={`云端浏览器 · ${waitingForCapacity ? '等待接力' : statusLabels[mode]}`}
          open={detailOpen}
          expandable
          expandOnRowClick
          onToggle={() => {
            if (loginKey) setCollapsedLogin(detailOpen ? loginKey : null);
            else setExpanded((value) => !value);
          }}
          className={css.disclosure}
        >
          {detailOpen && (
            <div className={css.threadDetail}>
              {mode === 'login' ? (
                '需要登录后继续 · 接管后可直接扫码或输入'
              ) : mode === 'human' ? (
                '隐私保护中 · 画面与输入不进入 AI'
              ) : waitingForCapacity ? (
                '当前浏览结束后自动为你接力'
              ) : (
                <>
                  <span className={css.desktopLabel}>
                    可在右栏查看页面与当前进度
                  </span>
                  <span className={css.mobileLabel}>
                    可在浏览器查看页面与当前进度
                  </span>
                </>
              )}
            </div>
          )}
        </DisclosureRow>
        <Button variant="ghost" size="sm" onClick={open}>
          <span className={css.desktopLabel}>
            {loginKey ? '前往右栏登录' : '查看右栏'}
          </span>
          <span className={css.mobileLabel}>
            {loginKey ? '前往浏览器登录' : '查看浏览器'}
          </span>
        </Button>
      </div>
    </div>
  );
}

export function SidebarBrowserPanel({
  selection,
  source,
  authority,
  requestOpen,
}: {
  selection: SidebarSelection;
  source: SidebarBrowserStatus;
  authority: AbortSignal;
  requestOpen(
    url: string,
    dismissUnknownRequestId?: string,
  ): Promise<
    | { kind: 'success' | 'error'; text?: string }
    | { kind: 'pending' | 'unconfirmed-failure'; requestId: string }
  >;
}) {
  const { view, availability } = useSyncExternalStore(
    source.subscribe,
    source.snapshot,
    source.snapshot,
  );
  const [controlPending, setControlPending] = useState(false);
  const [ready, setReady] = useState(false);
  const [painted, setPainted] = useState(false);
  const [inputAvailable, setInputAvailable] = useState(false);
  const [zoomAvailable, setZoomAvailable] = useState(false);
  const [address, setAddress] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [handoff, setHandoff] = useState<'sent' | 'reconnecting' | null>(null);
  const [replacedId, setReplacedId] = useState<string>();
  const [loginConsent, setLoginConsent] = useState<LoginConsent | null>(null);
  const [zoom, setZoom] = useState(1);
  const [opening, setOpening] = useState(false);
  const [destination, setDestination] = useState('');
  const [openError, setOpenError] = useState('');
  const [unknownOpen, setUnknownOpen] = useState<{
    requestId: string;
    url: string;
  }>();
  const [submittingOpen, setSubmittingOpen] = useState(false);
  const openInFlight = useRef(false);
  const openForm = useId();
  const [loginDialog, setLoginDialog] = useState(false);
  const [logins, setLogins] = useState<Logins | null>(null);
  const [clearTarget, setClearTarget] = useState<string | null | undefined>(
    undefined,
  );
  const [clearing, setClearing] = useState(false);
  const [loginError, setLoginError] = useState('');
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const takeoverButton = useRef<HTMLButtonElement>(null);
  const focus = useRef<HTMLInputElement>(null);
  const pointer = useRef<HTMLSpanElement>(null);
  const transport = useRef<ReturnType<typeof connectSidebarBrowser> | null>(
    null,
  );
  const composition = useRef(false);
  const committed = useRef<{ text: string } | null>(null);
  const lastMove = useRef(0);
  const mode = view?.mode ?? 'closed';
  const canView = mode === 'agent' || mode === 'login' || mode === 'human';
  const id = view?.id;
  const fence = view?.fence;
  const human = mode === 'human';
  const canOperate = human && inputAvailable && !controlPending;
  const replaced = Boolean(id && replacedId === id);
  const pending = availability === 'pending';
  const loginOrigin = loginSiteOrigin(address);
  const saveLoginOrigin =
    loginConsent &&
    loginConsent.id === id &&
    loginConsent.fence === fence &&
    loginConsent.origin === loginOrigin
      ? loginOrigin
      : null;

  useEffect(() => setLoginConsent(null), [id, fence, loginOrigin]);
  useEffect(() => setZoom(1), [id]);

  useEffect(() => {
    const surface = canvas.current;
    if (!surface || !id || !fence || !canView || replaced || authority.aborted)
      return;
    let connection: ReturnType<typeof connectSidebarBrowser> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    function disconnect() {
      clearTimeout(timer);
      timer = undefined;
      connection?.close();
      connection = undefined;
      transport.current = null;
      composition.current = false;
      committed.current = null;
      if (focus.current) focus.current.value = '';
      setPainted(false);
      setReady(false);
      setInputAvailable(false);
      setZoomAvailable(false);
      setControlPending(false);
      source.setViewerConnected(false);
      setAddress(null);
      setHandoff((pending) => (pending === 'sent' ? 'reconnecting' : pending));
    }
    function visible() {
      if (document.hidden) {
        disconnect();
        return;
      }
      if (connection || timer || authority.aborted) return;
      connection = connectSidebarBrowser(
        selection,
        { id: id!, fence: fence! },
        surface!,
        {
          ready: (state) => {
            failures = 0;
            source.setViewerConnected(true);
            setReady(true);
            setAddress(state.address);
            if (state.mode === 'human')
              setHandoff((pending) =>
                pending === 'reconnecting' ? null : pending,
              );
          },
          viewport: (current) => setZoom(current.zoom),
          inputAvailable: setInputAvailable,
          zoomAvailable: setZoomAvailable,
          painted: (current) => {
            setPainted(current);
            if (!current) {
              pointer.current
                ?.getAnimations()
                .forEach((animation) => animation.cancel());
              composition.current = false;
              committed.current = null;
              if (focus.current) focus.current.value = '';
            }
          },
          point: (x, y) => {
            const marker = pointer.current;
            const frame = connection?.paintedRect();
            const area = stage.current?.getBoundingClientRect();
            if (
              !marker ||
              !frame ||
              !area ||
              !(x >= 0 && x <= 1 && y >= 0 && y <= 1)
            )
              return;
            marker.style.left = `${frame.left - area.left - (stage.current?.clientLeft ?? 0) + x * frame.width}px`;
            marker.style.top = `${frame.top - area.top - (stage.current?.clientTop ?? 0) + y * frame.height}px`;
            marker.getAnimations().forEach((animation) => animation.cancel());
            marker.animate(
              [
                { opacity: 0.9, transform: 'translate(-50%, -50%) scale(.7)' },
                { opacity: 0, transform: 'translate(-50%, -50%) scale(1.4)' },
              ],
              matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : 380,
            );
          },
          notice: (value) => {
            setNotice(value);
            setHandoff(null);
            setControlPending(false);
          },
          disconnected: (superseded) => {
            disconnect();
            source.refresh();
            if (superseded) {
              setReplacedId(id);
              return;
            }
            if (authority.aborted || document.hidden) return;
            const wait = Math.min(15_000, 1100 * 2 ** failures);
            failures = Math.min(failures + 1, 4);
            timer = setTimeout(() => {
              timer = undefined;
              visible();
            }, wait);
          },
        },
      );
      transport.current = connection;
    }
    visible();
    document.addEventListener('visibilitychange', visible);
    authority.addEventListener('abort', disconnect, { once: true });
    return () => {
      authority.removeEventListener('abort', disconnect);
      document.removeEventListener('visibilitychange', visible);
      disconnect();
    };
  }, [authority, canView, fence, id, replaced, selection, source]);

  useEffect(() => {
    if (!handoff || !ready || mode !== 'agent') return;
    const hide = setTimeout(() => setHandoff(null), 1750);
    return () => clearTimeout(hide);
  }, [handoff, mode, ready]);

  useEffect(() => {
    const surface = stage.current;
    if (!surface || !ready || replaced) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let targetWidth = 0;
    let targetHeight = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || document.hidden) return;
      const width = Math.round(entry.contentRect.width);
      const height = Math.round(entry.contentRect.height);
      if (width === targetWidth && height === targetHeight) return;
      clearTimeout(timer);
      targetWidth = width;
      targetHeight = height;
      if (width < 1 || height < 1) return;
      timer = setTimeout(() => {
        if (document.hidden || !surface.getClientRects().length) {
          targetWidth = targetHeight = 0;
          return;
        }
        transport.current?.resize({ width, height });
      }, 100);
    });
    observer.observe(surface);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [id, fence, ready, replaced]);

  useEffect(() => {
    const surface = canvas.current;
    if (!surface || !human || controlPending) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const connection = transport.current;
      const point = sidebarBrowserPoint(
        connection?.paintedRect() ?? null,
        event.clientX,
        event.clientY,
      );
      if (!point) return;
      connection?.input({
        type: 'wheel',
        ...point,
        dx: Math.min(2000, Math.max(-2000, event.deltaX)),
        dy: Math.min(2000, Math.max(-2000, event.deltaY)),
      });
    };
    surface.addEventListener('wheel', wheel, { passive: false });
    return () => surface.removeEventListener('wheel', wheel);
  }, [controlPending, human, replaced]);

  useEffect(() => {
    if (!loginDialog || authority.aborted) return;
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, authority]);
    setLogins(null);
    setLoginError('');
    void fetch(sidebarBrowserUrl(selection, { view: 'logins' }), {
      signal,
      cache: 'no-store',
    })
      .then(async (response) => {
        if (!response.ok) throw Error();
        const result = (await response.json()) as { logins: Logins };
        if (!signal.aborted) setLogins(result.logins);
      })
      .catch(() => {
        if (!signal.aborted) setLoginError('暂时无法读取已保存的登录状态。');
      });
    return () => abort.abort();
  }, [selection, loginDialog, authority]);

  function control(action: SidebarBrowserControl['action']) {
    if (!ready || !fence || controlPending) return;
    const sent = transport.current?.control({
      action,
      fence,
      requestId: crypto.randomUUID(),
      saveLoginOrigin: action === 'return' ? saveLoginOrigin : null,
    });
    if (sent) {
      setNotice('');
      setControlPending(true);
      if (action === 'return') setHandoff('sent');
    }
  }
  async function clearLogin() {
    if (authority.aborted || clearing || clearTarget === undefined) return;
    setClearing(true);
    setLoginError('');
    try {
      const response = await fetch(
        sidebarBrowserUrl(selection, { view: 'logins' }),
        {
          method: 'POST',
          signal: authority,
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ origin: clearTarget }),
        },
      );
      if (!response.ok) throw Error();
      const result = (await response.json()) as { logins: Logins };
      if (!authority.aborted) {
        setLogins(result.logins);
        setClearTarget(undefined);
      }
    } catch {
      if (!authority.aborted) setLoginError('清除未确认，请重试。');
    } finally {
      if (!authority.aborted) setClearing(false);
    }
  }
  function sendInput(event: SidebarBrowserInput) {
    if (!canOperate) return false;
    return transport.current?.input(event) ?? false;
  }
  async function submitOpen(url: string, dismissUnknownRequestId?: string) {
    if (openInFlight.current || authority.aborted) return;
    openInFlight.current = true;
    setSubmittingOpen(true);
    setOpenError('');
    try {
      const result = await requestOpen(url, dismissUnknownRequestId);
      if (authority.aborted) return;
      if (result.kind === 'unconfirmed-failure') {
        setUnknownOpen({ requestId: result.requestId, url });
        setOpenError(
          '原请求已结束，暂时无法确认是否受理。可结束核对后手动重新提交。',
        );
        return;
      }
      setUnknownOpen(undefined);
      if (result.kind === 'pending') {
        setOpenError('正在核对原打开请求。可在当前会话的任务队列查看状态。');
        return;
      }
      if (result.kind === 'error') {
        setOpenError(result.text || '未能提交打开请求，请重试。');
        return;
      }
      setOpening(false);
      setDestination('');
      setNotice('打开请求已提交给当前员工。');
      source.refresh();
    } catch {
      if (!authority.aborted)
        setOpenError('暂未确认打开请求，请查看会话中的发送状态。');
    } finally {
      openInFlight.current = false;
      if (!authority.aborted) setSubmittingOpen(false);
    }
  }
  const shownAddress =
    address && address !== 'about:blank' ? address : view?.address;
  const domain = shownAddress?.replace(/^https?:\/\//, '');
  const banner =
    mode === 'login'
      ? '需要登录后继续'
      : human
        ? '隐私保护中'
        : mode === 'resuming'
          ? '正在交还给 AI'
          : handoff && mode === 'agent'
            ? '已交还给 AI'
            : '';
  if (availability === 'denied') return null;
  return (
    <section className={css.panel} aria-label="云端浏览器">
      <div className={css.toolbar}>
        <div className={css.address} title={domain || undefined}>
          {shownAddress?.startsWith('https:') ? (
            <IconShieldOutlineRegular size={14} />
          ) : (
            <IconGlobeOutlineRegular size={14} />
          )}
          <span>{domain || '云端浏览器'}</span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          aria-label="刷新网页"
          disabled={!canOperate}
          onClick={() => sendInput({ type: 'refresh' })}
        >
          <IconRefreshOutlineRegular size={16} />
        </Button>
        {view && canView && (
          <div className={css.actions}>
            <span className={css.badge} role="status">
              {human ? (
                <IconUserOutlineRegular size={14} />
              ) : (
                <i data-ai={mode === 'agent' || undefined} />
              )}
              {statusLabels[mode]}
            </span>
            {mode !== 'login' && (
              <Button
                size="sm"
                variant="primary"
                className={css.takeover}
                disabled={!ready || controlPending}
                onClick={() => control(human ? 'return' : 'takeover')}
              >
                {human ? '交还给 AI' : '接管操作'}
              </Button>
            )}
          </div>
        )}
        <Popover>
          <PopoverTrigger
            render={
              <Button size="sm" variant="ghost" aria-label="浏览器更多操作">
                <IconEllipsisOutlineRegular size={17} />
              </Button>
            }
          />
          <PopoverContent className={css.menu} align="end">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setLoginDialog(true);
                setClearTarget(undefined);
              }}
            >
              已保存的登录状态
            </Button>
            {human && (
              <div className={css.actions} aria-label="缩放">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="缩小"
                  disabled={!canOperate || !zoomAvailable || zoom <= 1}
                  onClick={() =>
                    sendInput({ type: 'zoom', scale: Math.max(1, zoom - 0.25) })
                  }
                >
                  −
                </Button>
                <span>{Math.round(zoom * 100)}%</span>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="放大"
                  disabled={!canOperate || !zoomAvailable || zoom >= 1.5}
                  onClick={() =>
                    sendInput({
                      type: 'zoom',
                      scale: Math.min(1.5, zoom + 0.25),
                    })
                  }
                >
                  +
                </Button>
              </div>
            )}
            {canView && (
              <Button
                size="sm"
                variant="ghost"
                disabled={!ready || controlPending}
                onClick={() => control('close')}
              >
                关闭浏览器
              </Button>
            )}
          </PopoverContent>
        </Popover>
      </div>
      {banner && (
        <div
          className={css.banner}
          data-login={mode === 'login' || undefined}
          role="status"
        >
          <IconShieldOutlineRegular size={15} />
          <div className={css.bannerCopy}>
            <strong>{banner}</strong>
            <span>
              {human
                ? '画面与输入不进入 AI。登录或操作完成后，点「交还给 AI」。'
                : mode === 'login'
                  ? '接管后可扫码或输入验证码，登录完成后点「交还给 AI」。'
                  : '正在读取页面内容'}
            </span>
          </div>
          {mode === 'login' && (
            <Button
              size="md"
              variant="primary"
              className={css.takeover}
              disabled={!ready || controlPending}
              ref={takeoverButton}
              onClick={() => control('takeover')}
            >
              接管操作
            </Button>
          )}
        </div>
      )}
      {replaced && canView && (
        <div className={css.empty}>
          <span role="status">已在其他窗口打开</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setReplacedId(undefined)}
          >
            重新接管查看
          </Button>
        </div>
      )}
      {canView && !replaced && (
        <div ref={stage} className={css.stage} data-human={human || undefined}>
          <canvas
            ref={canvas}
            className={css.canvas}
            aria-label="实时网页画面"
            onPointerMove={(event) => {
              if (!canOperate || performance.now() - lastMove.current < 50)
                return;
              lastMove.current = performance.now();
              const point = sidebarBrowserPoint(
                transport.current?.paintedRect() ?? null,
                event.clientX,
                event.clientY,
              );
              if (point) sendInput({ type: 'move', ...point });
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              if (!human) {
                if (mode === 'login') {
                  event.preventDefault();
                  setNotice(loginCanvasHint);
                  takeoverButton.current?.focus({ preventScroll: true });
                }
                return;
              }
              if (!canOperate) return;
              const point = sidebarBrowserPoint(
                transport.current?.paintedRect() ?? null,
                event.clientX,
                event.clientY,
              );
              if (!point) return;
              // Prevent the compatibility mouse event from blurring the IME sink.
              event.preventDefault();
              focus.current?.focus({ preventScroll: true });
              sendInput({ type: 'click', ...point });
            }}
          />
          <span ref={pointer} className={css.focusPoint} aria-hidden="true" />
          {!painted && (
            <div className={css.waiting} role="status">
              {ready ? '正在读取页面画面…' : '正在连接浏览器…'}
            </div>
          )}
          {human && (
            <Input
              ref={focus}
              className={css.inputSink}
              aria-label="网页键盘输入"
              aria-disabled={!canOperate}
              tabIndex={canOperate ? undefined : -1}
              autoComplete="off"
              spellCheck={false}
              onBlur={() => {
                composition.current = false;
                sendInput({ type: 'blur' });
              }}
              onCompositionStart={() => {
                composition.current = canOperate;
                committed.current = null;
              }}
              onCompositionUpdate={(event) => {
                if (composition.current)
                  sendInput({ type: 'composition', text: event.data });
              }}
              onCompositionEnd={(event) => {
                const shouldCommit = composition.current;
                composition.current = false;
                const candidate = { text: event.data };
                committed.current = candidate;
                if (shouldCommit)
                  sendInput({ type: 'commit', text: event.data });
                const sink = event.currentTarget;
                setTimeout(() => {
                  if (committed.current === candidate) committed.current = null;
                  if (!composition.current) sink.value = '';
                }, 0);
              }}
              onInput={(event) => {
                const input = event.nativeEvent as InputEvent;
                if (
                  composition.current ||
                  input.isComposing ||
                  input.inputType === 'insertCompositionText'
                )
                  return;
                const value = input.data ?? event.currentTarget.value;
                const previous = committed.current;
                committed.current = null;
                event.currentTarget.value = '';
                if (
                  value &&
                  !(
                    input.inputType === 'insertFromComposition' ||
                    (input.inputType === 'insertText' &&
                      previous?.text === value)
                  )
                )
                  sendInput({ type: 'text', text: value });
              }}
              onKeyDown={(event) => {
                if (
                  composition.current ||
                  event.nativeEvent.isComposing ||
                  event.key === 'Process' ||
                  event.keyCode === 229
                )
                  return;
                committed.current = null;
                const key =
                  event.key === 'Tab' && event.shiftKey
                    ? 'Shift+Tab'
                    : (event.metaKey || event.ctrlKey) &&
                        event.key.toLowerCase() === 'a'
                      ? 'ControlOrMeta+a'
                      : event.key;
                if (!remoteKeys.has(key as RemoteKey)) return;
                if (key === 'Escape') {
                  event.currentTarget.blur();
                  return;
                }
                if (!canOperate) return;
                event.preventDefault();
                sendInput({ type: 'key', key: key as RemoteKey });
              }}
            />
          )}
        </div>
      )}
      {human && (
        <Checkbox
          checked={Boolean(saveLoginOrigin)}
          disabled={
            !id || !fence || !loginOrigin || !ready || handoff === 'sent'
          }
          onChange={(checked) =>
            setLoginConsent(
              checked && id && fence && loginOrigin
                ? { id, fence, origin: loginOrigin }
                : null,
            )
          }
          label="保存此站点的登录状态"
          className={css.save}
        />
      )}
      {(pending ||
        mode === 'starting' ||
        mode === 'taking_over' ||
        mode === 'resuming' ||
        mode === 'closing' ||
        mode === 'unconfirmed') && (
        <div className={css.empty} role="status">
          {pending ? '正在读取浏览状态…' : statusLabels[mode]}
        </div>
      )}
      {mode === 'queued' && (
        <div className={css.empty} role="status">
          <IconQueueOutlineRegular size={24} />
          {view?.occupyingEmployee ? (
            <>
              <strong>云端浏览器正由 {view.occupyingEmployee} 使用中</strong>
              <span>结束后自动为你接力</span>
            </>
          ) : (
            <strong>等待浏览器任务启动</strong>
          )}
        </div>
      )}
      {availability === 'unavailable' && (
        <div className={css.empty} role="status">
          暂时无法读取浏览状态。
        </div>
      )}
      {availability === 'available' && mode === 'closed' && (
        <div className={css.empty}>
          <IconGlobeOutlineRegular size={25} />
          <strong>{view ? '浏览已结束' : '云端浏览器待机'}</strong>
          {view && <span>云端实例已释放</span>}
          <Button
            size="sm"
            variant="outline"
            icon={<IconPlusOutlineRegular size={14} />}
            onClick={() => {
              setOpening(true);
              setOpenError('');
              setUnknownOpen(undefined);
            }}
          >
            手动打开浏览器
          </Button>
        </div>
      )}
      {notice && (
        <div className={css.notice} role="status">
          {notice}
        </div>
      )}
      <Dialog open={opening} onOpenChange={setOpening}>
        <DialogContent size="compact">
          <DialogHeader
            close={
              <DialogClose
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label="关闭"
                  >
                    <IconCloseOutlineRegular size={16} />
                  </Button>
                }
              />
            }
          >
            <DialogTitle>打开云端浏览器</DialogTitle>
            <DialogDescription>
              地址会作为请求发送给当前员工，并显示在会话中。
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <form
              id={openForm}
              noValidate
              className={css.openSite}
              onSubmit={(event) => {
                event.preventDefault();
                if (openInFlight.current || authority.aborted) return;
                const site = sidebarBrowserAddress(destination);
                if (!site) {
                  setOpenError(
                    destination.trim()
                      ? '请输入有效的 HTTPS 网站地址，网址不能包含账号、密码或非 443 端口。'
                      : '请输入网站地址。',
                  );
                  return;
                }
                void submitOpen(site);
              }}
            >
              <Input
                type="text"
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="off"
                value={destination}
                onChange={(event) => {
                  setDestination(event.currentTarget.value);
                  setOpenError('');
                }}
                placeholder="例如 xiaohongshu.com"
                aria-label="网站地址"
                aria-invalid={Boolean(openError)}
                aria-describedby={openError ? openForm + '-error' : undefined}
                disabled={submittingOpen}
                className={css.openSiteInput}
                required
              />
              {openError && (
                <span
                  id={openForm + '-error'}
                  className={css.openError}
                  role="alert"
                >
                  {openError}
                </span>
              )}
              {unknownOpen && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={submittingOpen}
                  onClick={() =>
                    void submitOpen(unknownOpen.url, unknownOpen.requestId)
                  }
                >
                  结束核对原请求
                </Button>
              )}
            </form>
          </DialogBody>
          <DialogFooter>
            <DialogClose
              render={
                <Button type="button" variant="ghost" size="sm">
                  取消
                </Button>
              }
            />
            <Button
              type="submit"
              form={openForm}
              size="sm"
              variant="primary"
              disabled={submittingOpen}
            >
              {submittingOpen ? '正在提交…' : '由当前员工打开'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={loginDialog} onOpenChange={setLoginDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>已保存的登录状态</DialogTitle>
            <DialogClose
              render={
                <Button size="sm" variant="ghost" aria-label="关闭登录状态">
                  <IconCloseOutlineRegular size={16} />
                </Button>
              }
            />
          </DialogHeader>
          <DialogBody>
            <p className={css.muted}>
              站点登录状态私有加密保存，仅用于当前账号在本工作区打开同一站点。
            </p>
            {!logins && !loginError && <p role="status">正在读取登录状态…</p>}
            {logins?.length === 0 && <p>暂无已保存的登录状态</p>}
            <ul className={css.logins}>
              {logins?.map((login) => (
                <li key={login.origin}>
                  <div>
                    <strong>{new URL(login.origin).host}</strong>
                    <small>
                      最近使用{' '}
                      {new Date(login.lastUsedAt).toLocaleString('zh-CN')}
                    </small>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={clearing}
                    aria-label={`清除 ${new URL(login.origin).host} 的登录态`}
                    onClick={() => setClearTarget(login.origin)}
                  >
                    清除登录态
                  </Button>
                </li>
              ))}
            </ul>
            {clearTarget !== undefined && (
              <div className={css.banner} role="status">
                {clearTarget
                  ? `清除 ${new URL(clearTarget).host} 的登录态？`
                  : '清除全部已保存的登录态？'}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={clearing}
                  onClick={() => setClearTarget(undefined)}
                >
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={clearing}
                  onClick={() => void clearLogin()}
                >
                  确认清除
                </Button>
              </div>
            )}
            {loginError && <p role="status">{loginError}</p>}
          </DialogBody>
          <DialogFooter>
            {Boolean(logins?.length) && (
              <Button
                size="sm"
                variant="outline"
                disabled={clearing}
                onClick={() => setClearTarget(null)}
              >
                清除全部登录态
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

const remoteKeys = new Set([
  'Tab',
  'Shift+Tab',
  'Enter',
  'Backspace',
  'Delete',
  'Escape',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'ControlOrMeta+a',
] as const);
type RemoteKey = Extract<SidebarBrowserInput, { type: 'key' }>['key'];
