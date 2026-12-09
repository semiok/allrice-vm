'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  defaultUserPreferences,
  MembershipSchema,
  UserPreferencesSchema,
  UuidSchema,
  type UserPreferences,
  type UserPreferencesInput,
} from '@allrice/contracts';
import { z } from 'zod';
import { setAppearance } from '../../lib/theme/appearance';
import type { Workspace } from './chatflow-types';
import { readJson } from './chatflow-utils';

const loginContextSchema = z.object({
  sessionId: UuidSchema,
  organizationId: UuidSchema,
  actor: z.object({ id: UuidSchema, type: z.literal('user') }),
  workspaceId: UuidSchema.nullish(),
  memberships: MembershipSchema.array().optional(),
});
type SettingsLogin = {
  sessionId: string;
  organizationId: string;
  viewerId: string;
};
export type ScopedSettingsLogin = SettingsLogin & { signal: AbortSignal };
type SettingsLoginProof = SettingsLogin & { mcpUnavailableIn?: string };
const settingsAccessEvent = 'allrice:settings-access';
type SettingsAccessUpdate =
  | { type: 'login_observed'; login: SettingsLogin }
  | { type: 'login_lost'; login: SettingsLogin | undefined }
  | { type: 'workspace_lost'; workspaceId: string }
  | { type: 'mcp_access_lost'; workspaceId: string; login: SettingsLogin };
let observedLogin: SettingsLogin | undefined;
let nextLoginRequest = 0;
let latestLoginDecision = 0;

function sameBrowserLogin(left: SettingsLogin, right: SettingsLogin) {
  return left.sessionId === right.sessionId && left.viewerId === right.viewerId;
}

function publishSettingsAccess(update: SettingsAccessUpdate) {
  window.dispatchEvent(
    new CustomEvent(settingsAccessEvent, { detail: update }),
  );
}

export function beginSettingsLoginRequest() {
  return ++nextLoginRequest;
}

// A delayed proof may agree with a newer login, but cannot replace it.
export function observeSettingsLogin(
  login: SettingsLogin,
  loginRequest: number,
) {
  const same = observedLogin && sameBrowserLogin(observedLogin, login);
  if (loginRequest < latestLoginDecision) return !!same;
  observedLogin = login;
  latestLoginDecision = loginRequest;
  if (!same) publishSettingsAccess({ type: 'login_observed', login });
  return true;
}

function observeSettingsLoginProof(
  login: SettingsLoginProof,
  loginRequest: number,
) {
  if (!observeSettingsLogin(login, loginRequest)) return false;
  // Only a fresh session response can attest to membership. A later successful
  // preferences response says nothing about read access to MCP connections.
  if (login.mcpUnavailableIn)
    publishMcpAccessLoss(login.mcpUnavailableIn, login);
  return true;
}

export function publishSettingsLoginLoss(
  login?: SettingsLogin,
  loginRequest?: number,
) {
  if (
    !login &&
    loginRequest !== undefined &&
    loginRequest < latestLoginDecision
  )
    return;
  if (!login || !observedLogin || sameBrowserLogin(observedLogin, login)) {
    observedLogin = undefined;
    latestLoginDecision = ++nextLoginRequest;
  }
  publishSettingsAccess({ type: 'login_lost', login });
}

export function publishSettingsWorkspaceLoss(workspaceId: string) {
  publishSettingsAccess({ type: 'workspace_lost', workspaceId });
}

export function publishMcpAccessLoss(
  workspaceId: string,
  login: SettingsLogin,
) {
  publishSettingsAccess({ type: 'mcp_access_lost', workspaceId, login });
}

export function onSettingsScopeLoss(
  workspaceId: string | undefined,
  currentLogin: () => SettingsLogin | null | undefined,
  onLoss: () => void,
  options?: { mcp: true },
) {
  function listener(event: Event) {
    if (!(event instanceof CustomEvent) || !event.detail) return;
    const update = event.detail as SettingsAccessUpdate;
    const login = currentLogin();
    if (update.type === 'workspace_lost') {
      if (update.workspaceId === workspaceId) onLoss();
    } else if (update.type === 'mcp_access_lost') {
      if (
        options?.mcp &&
        update.workspaceId === workspaceId &&
        (!login || sameSettingsLogin(login, update.login))
      )
        onLoss();
    } else if (update.type === 'login_observed') {
      if (login && !sameBrowserLogin(login, update.login)) onLoss();
    } else if (
      !update.login ||
      !login ||
      sameBrowserLogin(login, update.login)
    ) {
      onLoss();
    }
  }
  window.addEventListener(settingsAccessEvent, listener);
  return () => window.removeEventListener(settingsAccessEvent, listener);
}

export const settingsAccessLost = (status: number) =>
  [401, 403, 404].includes(status);

export function settingsLoginHeaders(
  login: SettingsLogin,
  workspaceId?: string,
) {
  return {
    'x-allrice-settings-scope': '1',
    'x-allrice-organization-id': login.organizationId,
    'x-allrice-expected-viewer-id': login.viewerId,
    'x-allrice-expected-session-id': login.sessionId,
    ...(workspaceId && { 'x-allrice-workspace-id': workspaceId }),
  };
}

class SettingsLoginError extends Error {
  constructor(readonly status: number) {
    super('请先登录，再重新读取设置。');
  }
}

async function readSettingsLogin(
  signal: AbortSignal,
  headers?: Record<string, string>,
): Promise<SettingsLoginProof> {
  const response = await fetch('/api/v1/auth/session', {
    cache: 'no-store',
    signal,
    ...(headers && { headers }),
  });
  if (!response.ok) throw new SettingsLoginError(response.status);
  const { sessionId, organizationId, actor, workspaceId, memberships } =
    loginContextSchema.parse((await response.json()).context);
  signal.throwIfAborted();
  const mcpUnavailable =
    workspaceId &&
    memberships &&
    !memberships.some(
      (member) =>
        member.active &&
        member.userId === actor.id &&
        member.organizationId === organizationId &&
        (member.workspaceId === null || member.workspaceId === workspaceId) &&
        (member.role === 'admin' || member.role === 'member'),
    );
  return {
    sessionId,
    organizationId,
    viewerId: actor.id,
    ...(mcpUnavailable && { mcpUnavailableIn: workspaceId }),
  };
}

export function sameSettingsLogin(left: SettingsLogin, right: SettingsLogin) {
  return (
    left.sessionId === right.sessionId &&
    left.organizationId === right.organizationId &&
    left.viewerId === right.viewerId
  );
}

// Legacy pages receive a workspace but no login session from their caller.
// Use the existing session endpoint to fence the component lifetime.
export function useSettingsLoginScope(workspaceId?: string) {
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    workspaceId: string;
    login?: ScopedSettingsLogin;
    error?: string;
  }>();
  useEffect(() => {
    if (!workspaceId) return;
    let current: ScopedSettingsLogin | undefined;
    let lifetime: AbortController | undefined;
    let checking: AbortController | undefined;
    function cancel(keepLogin = false) {
      checking?.abort();
      checking = undefined;
      lifetime?.abort();
      lifetime = undefined;
      if (!keepLogin) current = undefined;
    }
    function check() {
      if (checking || document.visibilityState === 'hidden') return;
      const request = new AbortController();
      const loginRequest = beginSettingsLoginRequest();
      checking = request;
      void readSettingsLogin(request.signal, {
        'x-allrice-workspace-id': workspaceId!,
      })
        .then((login) => {
          if (request.signal.aborted) return;
          const unchanged =
            current &&
            !current.signal.aborted &&
            sameSettingsLogin(current, login);
          if (!unchanged) {
            lifetime?.abort();
            lifetime = new AbortController();
            current = { ...login, signal: lifetime.signal };
          }
          if (!observeSettingsLoginProof(login, loginRequest)) {
            cancel();
            setSnapshot({
              workspaceId: workspaceId!,
              error: '登录已变化，请重新读取设置。',
            });
            return;
          }
          if (!unchanged)
            setSnapshot({ workspaceId: workspaceId!, login: current! });
        })
        .catch((cause: unknown) => {
          if (request.signal.aborted) return;
          const previous = current;
          cancel();
          setSnapshot({
            workspaceId: workspaceId!,
            error:
              cause instanceof SettingsLoginError
                ? cause.message
                : '暂时无法读取登录状态。',
          });
          if (cause instanceof SettingsLoginError && cause.status === 401)
            publishSettingsLoginLoss(previous, loginRequest);
          else if (
            cause instanceof SettingsLoginError &&
            settingsAccessLost(cause.status)
          )
            publishSettingsWorkspaceLoss(workspaceId!);
        })
        .finally(() => {
          if (checking === request) checking = undefined;
        });
    }
    function visibilityChanged() {
      if (document.visibilityState === 'hidden') {
        cancel(true);
        setSnapshot(
          current ? { workspaceId: workspaceId!, login: current } : undefined,
        );
      } else check();
    }
    function leave() {
      cancel();
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) {
        setSnapshot(undefined);
        check();
      }
    }
    setSnapshot(undefined);
    check();
    const stop = onSettingsScopeLoss(
      workspaceId,
      () => current,
      () => {
        cancel();
        setSnapshot({ workspaceId, error: '登录已变化，请重新读取设置。' });
      },
    );
    document.addEventListener('visibilitychange', visibilityChanged);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', restore);
    return () => {
      stop();
      cancel();
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', restore);
    };
  }, [workspaceId, revision]);
  return {
    snapshot: snapshot?.workspaceId === workspaceId ? snapshot : undefined,
    retry: () => setRevision((value) => value + 1),
  };
}

export function usePersonalPreferences(
  workspace: (Workspace & { loginSessionId?: string | null }) | null,
  headers: Record<string, string>,
) {
  const viewerId = workspace?.viewerId;
  const organizationId = workspace?.organizationId;
  const workspaceId = workspace?.workspaceId;
  const loginSessionId = workspace?.loginSessionId;
  const bootstrapPreferences = workspace?.preferences;
  const scope = `${organizationId}/${workspaceId}/${viewerId}/${loginSessionId}`;
  const bootstrapLogin = useMemo(
    () =>
      viewerId && organizationId && loginSessionId
        ? { viewerId, organizationId, sessionId: loginSessionId }
        : null,
    [viewerId, organizationId, loginSessionId],
  );
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const currentBootstrap = useRef(bootstrapPreferences);
  currentBootstrap.current = bootstrapPreferences;
  const previousWorkspaceLogin = useRef(bootstrapLogin);
  useEffect(() => {
    const previous = previousWorkspaceLogin.current;
    previousWorkspaceLogin.current = bootstrapLogin;
    if (
      previous &&
      (!bootstrapLogin || !sameBrowserLogin(previous, bootstrapLogin))
    )
      publishSettingsLoginLoss(previous);
  }, [bootstrapLogin]);
  const request = useRef<AbortController | null>(null);
  const reading = useRef<{ scope: string; result: Promise<boolean> } | null>(
    null,
  );
  const login = useRef<SettingsLogin | null>(null);
  const saving = useRef(false);
  const [confirmedLogin, setConfirmedLogin] = useState<SettingsLogin | null>(
    null,
  );
  const [confirmedBootstrap, setConfirmedBootstrap] =
    useState<UserPreferences>();
  const needsReadback = useRef(false);
  const [snapshot, setSnapshot] = useState<{
    scope: string;
    sessionId?: string;
    preferences?: UserPreferences;
    pending: boolean;
    denied?: boolean;
    error?: string;
  } | null>(null);
  const own = snapshot?.scope === scope ? snapshot : null;
  const eligibleBootstrap = own?.denied ? null : bootstrapLogin;
  const execute = useCallback(
    async (update?: UserPreferencesInput) => {
      if (!viewerId || saving.current) return false;
      request.current?.abort();
      const controller = new AbortController();
      const loginRequest = beginSettingsLoginRequest();
      request.current = controller;
      saving.current = update !== undefined;
      const current = () =>
        currentScope.current === scope && request.current === controller;
      setSnapshot((previous) => ({
        ...(previous?.scope === scope ? previous : {}),
        scope,
        pending: true,
        error: undefined,
      }));
      const timeout = window.setTimeout(() => controller.abort(), 10_000);
      let denied = false;
      try {
        let identity = login.current ?? eligibleBootstrap;
        if (!identity) {
          identity = await readSettingsLogin(controller.signal, headers);
          if (!current() || controller.signal.aborted) return false;
          if (
            identity.viewerId === viewerId &&
            identity.organizationId === organizationId
          )
            login.current = identity;
          if (!observeSettingsLoginProof(identity, loginRequest)) {
            denied = true;
            throw Error('登录已变化，请重新读取个人偏好。');
          }
        }
        if (!current() || controller.signal.aborted) return false;
        if (
          identity.viewerId !== viewerId ||
          identity.organizationId !== organizationId
        ) {
          denied = true;
          throw Error('账号已变化，请刷新后重试');
        }
        login.current = identity;
        const response = await fetch('/api/v1/me/preferences', {
          method: update === undefined ? 'GET' : 'PATCH',
          headers: {
            ...headers,
            ...settingsLoginHeaders(identity),
            'content-type': 'application/json',
          },
          ...(update === undefined ? {} : { body: JSON.stringify(update) }),
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!current() || controller.signal.aborted) return false;
        denied = settingsAccessLost(response.status) || response.status === 409;
        if (denied) {
          login.current = null;
          setConfirmedLogin(null);
          setSnapshot({ scope, pending: false, denied: true });
          if (response.status === 401) publishSettingsLoginLoss(identity);
        }
        const result = await readJson<{
          viewerId: string;
          preferences: unknown;
        }>(response);
        if (result.viewerId !== viewerId) {
          denied = true;
          throw Error('账号已变化，请刷新后重试');
        }
        if (current() && !controller.signal.aborted) {
          if (!observeSettingsLogin(identity, loginRequest)) {
            denied = true;
            throw Error('登录已变化，请重新读取个人偏好。');
          }
          const preferences = UserPreferencesSchema.parse(result.preferences);
          if (currentBootstrap.current === bootstrapPreferences) {
            setConfirmedLogin(identity);
            setConfirmedBootstrap(bootstrapPreferences);
          }
          setSnapshot({
            scope,
            sessionId: identity.sessionId,
            preferences,
            pending: false,
          });
          return true;
        }
      } catch (error) {
        if (current()) {
          denied ||=
            error instanceof SettingsLoginError &&
            settingsAccessLost(error.status);
          if (denied) {
            login.current = null;
            setConfirmedLogin(null);
          }
          setSnapshot((previous) => ({
            ...(!denied && previous?.scope === scope ? previous : {}),
            ...(denied && { denied }),
            scope,
            pending: false,
            error:
              error instanceof Error && error.name !== 'AbortError'
                ? error.message
                : '个人偏好读取或保存超时，请重试',
          }));
          if (error instanceof SettingsLoginError && error.status === 401)
            publishSettingsLoginLoss(
              eligibleBootstrap ?? undefined,
              loginRequest,
            );
          else if (
            workspaceId &&
            error instanceof SettingsLoginError &&
            settingsAccessLost(error.status)
          )
            publishSettingsWorkspaceLoss(workspaceId);
        }
      } finally {
        window.clearTimeout(timeout);
        if (current()) {
          request.current = null;
          saving.current = false;
        }
      }
      return false;
    },
    [
      viewerId,
      scope,
      headers,
      organizationId,
      workspaceId,
      eligibleBootstrap,
      bootstrapPreferences,
    ],
  );
  const reload = useCallback(() => {
    if (reading.current?.scope === scope) return reading.current.result;
    const result = execute();
    reading.current = { scope, result };
    function finish() {
      if (reading.current?.result === result) reading.current = null;
    }
    void result.then(finish, finish);
    return result;
  }, [execute, scope]);
  const latestReload = useRef(reload);
  latestReload.current = reload;
  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
      reading.current = null;
      login.current = null;
      saving.current = false;
      needsReadback.current = false;
    },
    [headers, scope],
  );
  useEffect(() => {
    let checking: AbortController | undefined;
    function cancelRequests() {
      checking?.abort();
      checking = undefined;
      request.current?.abort();
      request.current = null;
      reading.current = null;
      saving.current = false;
    }
    function invalidate() {
      cancelRequests();
      login.current = null;
      needsReadback.current = false;
      setConfirmedLogin(null);
      setSnapshot({
        scope,
        pending: false,
        denied: true,
        error: '登录已变化，请重新读取个人偏好。',
      });
    }
    function recheck() {
      const previous = login.current ?? bootstrapLogin;
      if (!previous || checking || document.visibilityState !== 'visible')
        return;
      function previousLoginStillSelected() {
        const selected = login.current ?? bootstrapLogin;
        return selected && sameSettingsLogin(selected, previous!);
      }
      const controller = new AbortController();
      const loginRequest = beginSettingsLoginRequest();
      checking = controller;
      void readSettingsLogin(controller.signal, headers)
        .then((next) => {
          if (controller.signal.aborted || !previousLoginStillSelected())
            return;
          if (!observeSettingsLoginProof(next, loginRequest)) {
            invalidate();
          } else if (sameSettingsLogin(previous, next)) {
            setConfirmedLogin(next);
            setConfirmedBootstrap(bootstrapPreferences);
            if (needsReadback.current) {
              needsReadback.current = false;
              void latestReload.current();
            }
          } else {
            invalidate();
            publishSettingsLoginLoss(previous);
          }
        })
        .catch((cause: unknown) => {
          if (
            !controller.signal.aborted &&
            previousLoginStillSelected() &&
            cause instanceof SettingsLoginError &&
            settingsAccessLost(cause.status)
          ) {
            invalidate();
            if (cause.status === 401) publishSettingsLoginLoss(previous);
            else if (workspaceId) publishSettingsWorkspaceLoss(workspaceId);
          }
        })
        .finally(() => {
          if (checking === controller) checking = undefined;
        });
    }
    function visibilityChanged() {
      if (document.visibilityState === 'hidden') {
        if (saving.current) needsReadback.current = true;
        cancelRequests();
        setConfirmedLogin(null);
        setSnapshot((current) =>
          current?.scope === scope ? { ...current, pending: false } : current,
        );
      } else recheck();
    }
    function leave() {
      if (login.current || bootstrapLogin) invalidate();
      else cancelRequests();
    }
    recheck();
    const stop = onSettingsScopeLoss(
      workspaceId,
      () => login.current ?? bootstrapLogin,
      invalidate,
    );
    document.addEventListener('visibilitychange', visibilityChanged);
    window.addEventListener('pagehide', leave);
    return () => {
      stop();
      checking?.abort();
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.removeEventListener('pagehide', leave);
    };
  }, [bootstrapLogin, bootstrapPreferences, headers, scope, workspaceId]);
  const confirmed =
    confirmedLogin?.viewerId === viewerId &&
    confirmedLogin?.organizationId === organizationId &&
    confirmedBootstrap === bootstrapPreferences
      ? confirmedLogin
      : null;
  const fromWorkspace =
    eligibleBootstrap &&
    confirmed &&
    sameSettingsLogin(confirmed, eligibleBootstrap);
  const fromRequest =
    confirmed && own?.sessionId === confirmed.sessionId
      ? own.preferences
      : undefined;
  const value = fromRequest ?? {
    ...defaultUserPreferences,
    ...(fromWorkspace && workspace?.preferences),
  };
  // Each newly read or saved value is what the server holds: the theme follows.
  const appearance =
    viewerId && (fromWorkspace || fromRequest || own?.denied || !bootstrapLogin)
      ? value.appearance
      : null;
  useEffect(() => {
    if (appearance) setAppearance(appearance);
  }, [appearance]);
  return {
    scope:
      own?.sessionId && own.sessionId !== loginSessionId
        ? `${scope}/${own.sessionId}`
        : scope,
    value,
    pending: own?.pending ?? false,
    error: own?.error,
    available: !!viewerId && !own?.denied && (!bootstrapLogin || !!confirmed),
    reload,
    setPreferences: (value: UserPreferencesInput) => execute(value),
    setStreamingOutput: (value: boolean) => execute({ streamingOutput: value }),
  };
}
