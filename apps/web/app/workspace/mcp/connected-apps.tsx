'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import {
  McpConnectionSchema,
  UuidSchema,
  MCP_APPS,
  type McpAppId,
  type McpConnection,
} from '@allrice/contracts';
import styles from './connected-apps.module.css';
import {
  connectionStatusLabel,
  visibleConnection,
} from '../../../lib/connection-status';
import {
  observeSettingsLogin,
  onSettingsScopeLoss,
  publishSettingsLoginLoss,
  publishSettingsWorkspaceLoss,
  sameSettingsLogin,
  beginSettingsLoginRequest,
} from '../../chatflow/use-personal-preferences';

const scopeSchema = z.object({
  organizationId: UuidSchema,
  workspaceId: UuidSchema,
  viewerId: UuidSchema,
  sessionId: UuidSchema,
});
type ConnectionScope = z.infer<typeof scopeSchema>;
const noConnections: McpConnection[] = [];

function expectedLoginHeaders(scope: ConnectionScope | undefined) {
  return scope
    ? {
        'x-allrice-organization-id': scope.organizationId,
        'x-allrice-expected-viewer-id': scope.viewerId,
        'x-allrice-expected-session-id': scope.sessionId,
      }
    : undefined;
}

function authorizationLink(scope: ConnectionScope, connectionId: string) {
  const query = new URLSearchParams({
    workspaceId: scope.workspaceId,
    connectionId,
    expectedSessionId: scope.sessionId,
  });
  return `/api/v1/connections/authorize?${query}`;
}

export function ConnectedApps(props: {
  workspaceId: string;
  connectionId?: string | undefined;
}) {
  return <WorkspaceConnections key={props.workspaceId} {...props} />;
}

function WorkspaceConnections({
  workspaceId,
  connectionId,
}: {
  workspaceId: string;
  connectionId?: string | undefined;
}) {
  const [snapshot, setSnapshot] = useState<{
    connections: McpConnection[];
    githubOAuthReady: boolean;
    availableApps: Record<McpAppId, boolean>;
    scope: ConnectionScope;
  }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [credentialId, setCredentialId] = useState('');
  const [credential, setCredential] = useState('');
  const [presetToken, setPresetToken] = useState<McpAppId | null>(null);
  const [pendingLogin, setPendingLogin] = useState<string | null>(null);
  const expectedScope = useRef<ConnectionScope | undefined>(undefined);
  const lifetime = useRef<symbol | null>(null);
  const reading = useRef<{
    controller: AbortController;
    result: Promise<boolean>;
  } | null>(null);
  const writing = useRef<AbortController | null>(null);
  const connections = snapshot?.connections ?? noConnections;
  const githubOAuthReady = snapshot?.githubOAuthReady ?? false;
  const abortRead = useCallback(() => {
    reading.current?.controller.abort();
    reading.current = null;
  }, []);
  const clear = useCallback(
    (id?: string) => {
      abortRead();
      if (id) {
        setSnapshot(
          (current) =>
            current && {
              ...current,
              connections: current.connections.filter(
                (entry) => entry.id !== id,
              ),
            },
        );
      } else {
        expectedScope.current = undefined;
        setSnapshot(undefined);
      }
      setCredential('');
      setCredentialId('');
      setPresetToken(null);
      setPendingLogin(null);
    },
    [abortRead],
  );

  const refresh = useCallback(() => {
    const mounted = lifetime.current;
    if (!mounted || writing.current || document.visibilityState === 'hidden')
      return;
    if (reading.current) return reading.current.result;
    const controller = new AbortController();
    const loginRequest = beginSettingsLoginRequest();
    const active = () =>
      lifetime.current === mounted &&
      !controller.signal.aborted &&
      document.visibilityState !== 'hidden';
    const result = (async () => {
      let expected = expectedScope.current;
      let cursor: string | null = null;
      let githubOAuthReady = false;
      let availableApps = { github: true, linear: true };
      const connections: McpConnection[] = [];
      try {
        do {
          const query = new URLSearchParams({ workspaceId, view: 'visible' });
          if (cursor) query.set('afterId', cursor);
          if (UuidSchema.safeParse(connectionId).success)
            query.set('connectionId', connectionId!);
          const headers = expectedLoginHeaders(expected);
          const response = await fetch(`/api/v1/connections?${query}`, {
            cache: 'no-store',
            signal: controller.signal,
            ...(headers && { headers }),
          });
          if (!active()) return false;
          if ([401, 403, 404].includes(response.status)) {
            clear();
            if (response.status === 401)
              publishSettingsLoginLoss(expected, loginRequest);
            else publishSettingsWorkspaceLoss(workspaceId);
            setError('请登录并确认这是你的应用连接。');
            setLoading(false);
            return false;
          }
          const body = await response.json();
          if (!active()) return false;
          if (!response.ok)
            throw Error(body.error?.message ?? '暂时无法读取应用连接');
          const scope = scopeSchema.parse(body.scope);
          if (
            scope.workspaceId !== workspaceId ||
            (expected &&
              (expected.sessionId !== scope.sessionId ||
                expected.viewerId !== scope.viewerId ||
                expected.organizationId !== scope.organizationId))
          ) {
            clear();
            if (expected && !sameSettingsLogin(expected, scope))
              publishSettingsLoginLoss(expected);
            setError('登录或工作区已变化，请重新打开。');
            setLoading(false);
            return false;
          }
          expected = scope;
          expectedScope.current = scope;
          if (!observeSettingsLogin(scope, loginRequest)) {
            clear();
            setLoading(false);
            setError('登录已变化，请重新读取应用连接。');
            return false;
          }
          if (!cursor) {
            githubOAuthReady = body.apps?.github?.oauthReady === true;
            availableApps = {
              github: body.apps?.github?.available !== false,
              linear: body.apps?.linear?.available !== false,
            };
          }
          connections.push(
            ...McpConnectionSchema.array().parse(body.connections),
          );
          const next = UuidSchema.nullish().parse(body.nextCursor) ?? null;
          if (next && cursor && next <= cursor)
            throw Error('暂时无法读取应用连接');
          cursor = next;
        } while (cursor);
        if (!active() || !expected) return false;
        setSnapshot({
          connections,
          githubOAuthReady,
          availableApps,
          scope: expected,
        });
        return true;
      } catch (cause) {
        if (active())
          setError(
            cause instanceof Error ? cause.message : '暂时无法读取应用连接',
          );
        return false;
      } finally {
        if (active()) setLoading(false);
        if (reading.current?.controller === controller) reading.current = null;
      }
    })();
    reading.current = { controller, result };
    return result;
  }, [clear, connectionId, workspaceId]);

  useEffect(() => {
    lifetime.current = Symbol();
    void refresh();
    function visibilityChanged() {
      if (document.visibilityState === 'hidden') {
        abortRead();
        writing.current?.abort();
        writing.current = null;
        setSnapshot(undefined);
        setLoading(true);
        setBusy(null);
        setPendingLogin(null);
      } else void refresh();
    }
    function leave() {
      lifetime.current = null;
      abortRead();
      writing.current?.abort();
      writing.current = null;
    }
    function restore(event: PageTransitionEvent) {
      if (!event.persisted) return;
      clear();
      setBusy(null);
      setLoading(true);
      lifetime.current = Symbol();
      void refresh();
    }
    const stop = onSettingsScopeLoss(
      workspaceId,
      () => expectedScope.current,
      () => {
        writing.current?.abort();
        writing.current = null;
        clear();
        setBusy(null);
        setLoading(false);
        setError('登录已变化，请重新读取应用连接。');
      },
      { mcp: true },
    );
    document.addEventListener('visibilitychange', visibilityChanged);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', restore);
    return () => {
      stop();
      leave();
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', restore);
    };
  }, [abortRead, clear, refresh, workspaceId]);

  // Keep cards mounted while queued/running discovery is refreshed.
  useEffect(() => {
    if (
      !connections.some(
        (c) =>
          !c.disconnected && ['queued', 'running'].includes(c.discoveryState),
      )
    )
      return;
    const timer = setTimeout(() => void refresh(), 1500);
    return () => clearTimeout(timer);
  }, [connections, refresh]);

  useEffect(() => {
    if (!pendingLogin || document.visibilityState !== 'visible') return;
    const connection = connections.find((c) => c.id === pendingLogin);
    const scope = expectedScope.current;
    if (connection?.loginState === 'redirect' && scope) {
      setPendingLogin(null);
      window.location.assign(authorizationLink(scope, connection.id));
    } else if (
      connection?.loginState === 'error' ||
      connection?.discoveryState === 'error'
    ) {
      setPendingLogin(null);
    }
  }, [connections, pendingLogin]);

  function returnSession() {
    const id = UuidSchema.safeParse(
      new URLSearchParams(window.location.search).get('session'),
    ).data;
    return id ? { returnSessionId: id } : {};
  }

  async function write(
    method: 'POST' | 'PATCH',
    id: string,
    input: object,
    login: boolean,
  ) {
    const scope = expectedScope.current;
    const mounted = lifetime.current;
    if (!snapshot || !scope || busy || writing.current || !mounted) return;
    const controller = new AbortController();
    writing.current = controller;
    const active = () =>
      lifetime.current === mounted && !controller.signal.aborted;
    abortRead();
    setBusy(id);
    setError('');
    try {
      const response = await fetch('/api/v1/connections', {
        method,
        headers: {
          'content-type': 'application/json',
          ...expectedLoginHeaders(scope),
        },
        signal: controller.signal,
        body: JSON.stringify(input),
      });
      if (!active()) return;
      if ([401, 403, 404].includes(response.status)) {
        clear(response.status === 404 && method === 'PATCH' ? id : undefined);
        if (response.status === 401) publishSettingsLoginLoss(scope);
        else if (response.status === 403 || method === 'POST')
          publishSettingsWorkspaceLoss(workspaceId);
        setError('请登录并确认这是你的应用连接。');
        return;
      }
      const body = await response.json();
      if (!active()) return;
      if (!response.ok) throw Error(body.error?.message ?? '连接操作未完成');
      const value = McpConnectionSchema.parse(body.connection);
      if (
        value.workspaceId !== workspaceId ||
        (method === 'PATCH' && value.id !== id)
      ) {
        clear();
        setError('工作区或连接已变化，请重新打开。');
        return;
      }
      setCredential('');
      setCredentialId('');
      setPresetToken(null);
      writing.current = null;
      if ((await refresh()) && login && active()) setPendingLogin(value.id);
    } catch (cause) {
      if (active())
        setError(cause instanceof Error ? cause.message : '连接操作未完成');
    } finally {
      if (writing.current === controller) writing.current = null;
      if (active()) setBusy(null);
    }
  }

  function connectApp(appId: McpAppId, method: 'oauth' | 'token') {
    return write(
      'POST',
      appId,
      {
        workspaceId,
        appId,
        method,
        ...(method === 'token' ? { bearerToken: credential } : returnSession()),
      },
      method === 'oauth',
    );
  }
  function mutate(
    connection: McpConnection,
    action: 'disconnect' | 'reconnect' | 'credential' | 'login' | 'delete',
  ) {
    return write(
      'PATCH',
      connection.id,
      {
        action,
        workspaceId,
        connectionId: connection.id,
        ...(action === 'credential' ? { bearerToken: credential } : {}),
        ...(action === 'login' ? returnSession() : {}),
      },
      action === 'login',
    );
  }
  const visible = connections.filter(
    (c) => visibleConnection(c) || c.id === connectionId,
  );
  return (
    <section className={styles.apps} aria-label="已链接应用">
      <p>
        连接你的应用，让员工在你的授权范围内使用。个人连接仅你可用，断开共享应用只影响你自己。
      </p>
      {snapshot && Object.values(snapshot.availableApps).some(Boolean) && (
        <div className={styles.presets} aria-label="默认应用">
          {(
            Object.entries(MCP_APPS) as [
              McpAppId,
              (typeof MCP_APPS)[McpAppId],
            ][]
          )
            .filter(([appId]) => snapshot.availableApps[appId])
            .map(([appId, app]) => {
              const added = connections.some(
                (c) => !c.shared && !c.removed && c.endpoint === app.endpoint,
              );
              return (
                <div className={styles.card} key={appId}>
                  <h2>{app.name}</h2>
                  <p>{app.description}</p>
                  {added ? (
                    <p>已添加，可在下方管理连接。</p>
                  ) : (
                    <>
                      <div className={styles.actions}>
                        {(appId === 'linear' || githubOAuthReady) && (
                          <button
                            disabled={!!busy}
                            onClick={() => void connectApp(appId, 'oauth')}
                          >
                            连接 {app.name}
                          </button>
                        )}
                        <button
                          disabled={!!busy}
                          onClick={() => {
                            setPresetToken(appId);
                            setCredential('');
                            setCredentialId('');
                          }}
                        >
                          {appId === 'github' && !githubOAuthReady
                            ? '使用访问令牌连接'
                            : '使用访问令牌'}
                        </button>
                      </div>
                      {appId === 'github' && !githubOAuthReady && (
                        <p>
                          GitHub
                          账号登录待平台配置。现在可使用自己的访问令牌连接。
                        </p>
                      )}
                      {presetToken === appId && (
                        <form
                          className={styles.credential}
                          onSubmit={(event) => {
                            event.preventDefault();
                            void connectApp(appId, 'token');
                          }}
                        >
                          <label>
                            {app.name} 访问令牌
                            <input
                              type="password"
                              value={credential}
                              onChange={(event) =>
                                setCredential(event.target.value)
                              }
                              minLength={8}
                              maxLength={4096}
                              autoComplete="off"
                              required
                            />
                          </label>
                          <p>
                            <a
                              href={app.tokenUrl}
                              target="_blank"
                              rel="noreferrer"
                            >
                              在 {app.name} 创建访问令牌
                            </a>
                            ，选择需要访问的仓库或工作区。令牌只保存在连接凭据中，不发送到聊天。
                          </p>
                          <button disabled={!!busy || !credential}>
                            保存并连接
                          </button>
                          <button
                            type="button"
                            disabled={!!busy}
                            onClick={() => {
                              setPresetToken(null);
                              setCredential('');
                            }}
                          >
                            取消
                          </button>
                        </form>
                      )}
                    </>
                  )}
                </div>
              );
            })}
        </div>
      )}
      <button
        type="button"
        disabled={loading || refreshing || !!busy}
        onClick={async () => {
          setRefreshing(true);
          setError('');
          try {
            await refresh();
          } catch (e) {
            setError(e instanceof Error ? e.message : '暂时无法读取应用连接');
          } finally {
            setRefreshing(false);
          }
        }}
      >
        {refreshing ? '正在刷新…' : '刷新连接状态'}
      </button>
      {error && <p role="alert">{error}</p>}
      {loading ? (
        <p>正在读取应用连接…</p>
      ) : snapshot && !visible.length ? (
        <p>
          还没有连接应用。选择上方应用开始连接，其他服务也可以在聊天中告诉员工。
        </p>
      ) : null}
      {visible.map((c) => (
        <article
          key={c.id}
          className={styles.card}
          aria-label={
            c.id === connectionId ? '当前任务需要连接的应用' : undefined
          }
        >
          <div className={styles.heading}>
            <h2>{c.name}</h2>
            <span>{connectionStatusLabel(c)}</span>
          </div>
          <p>
            {new URL(c.endpoint).hostname} ·{' '}
            {c.shared ? '工作区共享' : '个人连接'}
          </p>
          <div className={styles.actions}>
            {c.managed &&
              !c.disconnected &&
              c.enabled &&
              (!c.credentialConfigured || c.discoveryState === 'error') &&
              (c.endpoint !== MCP_APPS.github.endpoint || githubOAuthReady) &&
              (c.loginState === 'redirect' && snapshot ? (
                <a href={authorizationLink(snapshot.scope, c.id)}>
                  继续账号登录
                </a>
              ) : (
                <button
                  disabled={
                    !!busy || ['preparing', 'exchanging'].includes(c.loginState)
                  }
                  onClick={() => void mutate(c, 'login')}
                >
                  {['preparing', 'exchanging'].includes(c.loginState)
                    ? '正在准备登录…'
                    : '使用账号登录'}
                </button>
              ))}
            {c.disconnected || !c.enabled ? (
              <button
                disabled={!!busy || !c.enabled}
                onClick={() => void mutate(c, 'reconnect')}
              >
                重新连接
              </button>
            ) : null}
          </div>
          {c.managed &&
            !c.disconnected &&
            c.endpoint === MCP_APPS.github.endpoint &&
            !githubOAuthReady &&
            !c.credentialConfigured && (
              <p>请在“管理连接”中填写 GitHub 访问令牌。</p>
            )}
          {c.loginState === 'error' && (
            <p role="status">账号登录未完成，请重试登录或使用访问令牌。</p>
          )}
          <details className={styles.manage}>
            <summary>管理连接</summary>
            {c.endpoint === MCP_APPS.github.endpoint &&
              c.discoveryState === 'ready' && (
                <p>
                  已连接表示可以访问
                  GitHub。具体操作取决于访问令牌的仓库权限；合并 PR 需要
                  Contents 读写权限。
                </p>
              )}
            <div className={styles.actions}>
              {c.managed &&
                !c.disconnected &&
                c.enabled &&
                !['preparing', 'exchanging'].includes(c.loginState) &&
                (c.endpoint !== MCP_APPS.github.endpoint ||
                  githubOAuthReady) && (
                  <button
                    disabled={!!busy}
                    onClick={() => void mutate(c, 'login')}
                  >
                    重新账号登录
                  </button>
                )}
              {!c.disconnected && c.enabled && (
                <button
                  disabled={!!busy}
                  onClick={() => void mutate(c, 'disconnect')}
                >
                  断开连接
                </button>
              )}
              {c.managed && !c.disconnected && (
                <button
                  disabled={!!busy}
                  onClick={() => {
                    setCredentialId(c.id);
                    setPresetToken(null);
                    setCredential('');
                  }}
                >
                  {c.credentialConfigured ? '更新凭据' : '填写连接凭据'}
                </button>
              )}
              {!c.removed && (
                <button
                  disabled={!!busy}
                  onClick={() => void mutate(c, 'delete')}
                >
                  删除连接
                </button>
              )}
            </div>
            {credentialId === c.id && c.managed && !c.disconnected && (
              <form
                className={styles.credential}
                onSubmit={(e) => {
                  e.preventDefault();
                  void mutate(c, 'credential');
                }}
              >
                <label>
                  应用访问令牌
                  <input
                    type="password"
                    value={credential}
                    onChange={(e) => setCredential(e.target.value)}
                    autoComplete="off"
                    minLength={8}
                    maxLength={4096}
                    required
                  />
                </label>
                <p>
                  适用于提供访问令牌的应用。只保存在连接凭据中，不发送到聊天。连接成功后员工会继续当前任务。
                </p>
                <button disabled={!!busy || !credential}>保存并连接</button>
              </form>
            )}
          </details>
        </article>
      ))}
    </section>
  );
}
