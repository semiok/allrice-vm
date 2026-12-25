import type {
  McpServiceAppKey,
  McpServiceDirectoryResponse,
  McpServiceEmployeesRequest,
  McpServiceEmployeesResponse,
} from '@allrice/contracts/mcp-services';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { VocationalPanelCache } from '../employee-vocational-panel-cache';
import type { VocationalSkillScope } from '../employee-vocational-skills-http';
import { McpServiceRequestError, mcpServicesClient } from './http';
import { finishMcpAuthorization } from './oauth-popup';
import type { McpService } from './presentation';

const directoryResource = 'mcp-services';
const employeeResource = 'mcp-employees';
const unavailable = '暂时无法读取 MCP 服务。';

export function useVocationalMcpServices({
  cache,
  scope,
  scopeSignal,
  workspaceSignal,
  enabled,
  employeeTab,
  canManage,
  fallbackFocus,
}: {
  cache: VocationalPanelCache;
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  workspaceSignal: AbortSignal;
  enabled: boolean;
  employeeTab: boolean;
  canManage: boolean;
  fallbackFocus(): HTMLElement | null;
}) {
  const mounted = useRef<AbortController>(null);
  const acting = useRef(false);
  const [filter, setFilter] = useState('all');
  const [localPending, setPending] = useState<McpServiceAppKey>();
  const [selection, setSelection] = useState<{
    appKey: McpServiceAppKey;
    launcher: HTMLElement;
  }>();
  const [directoryError, setDirectoryError] = useState(false);
  const [matrixErrors, setMatrixErrors] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [notice, setNotice] = useState<string>();
  const workspaceRevision = useSyncExternalStore(
    cache.subscribe,
    cache.workspaceRevision,
    cache.workspaceRevision,
  );

  useEffect(() => {
    const owner = new AbortController();
    mounted.current = owner;
    return () => {
      mounted.current = null;
      owner.abort();
    };
  }, [scopeSignal]);

  const lifetime = useCallback(
    () =>
      AbortSignal.any([
        scopeSignal,
        mounted.current?.signal ?? AbortSignal.abort(),
      ]),
    [scopeSignal],
  );
  const directory = scopeSignal.aborted
    ? undefined
    : cache.get<McpServiceDirectoryResponse>(scope, directoryResource);
  const selected = directory?.services.find(
    ({ appKey }) => appKey === selection?.appKey,
  );
  const activeServices =
    directory?.services.filter(({ status }) => status === 'active') ?? [];
  const pending =
    localPending ??
    activeServices.find(({ appKey }) =>
      cache.isUpdatingMcpEmployees(scope, appKey),
    )?.appKey;

  useEffect(() => {
    if (directory && selection && !selected) setSelection(undefined);
  }, [directory, selected, selection]);

  const fail = useCallback(
    (error: unknown) => {
      if (
        error instanceof McpServiceRequestError &&
        (error.status === 401 ||
          (error.status === 403 &&
            error.code !== 'MCP_PROVIDER_NOT_CONFIGURED'))
      )
        cache.readFailed(scope, directoryResource, error);
    },
    [cache, scope],
  );

  const readDirectory = useCallback(
    async (refresh = false) => {
      const signal = lifetime();
      if (signal.aborted || !scope.loginSessionId) return undefined;
      setDirectoryError(false);
      if (refresh) cache.cancel(scope, directoryResource);
      try {
        const current = await cache.load(
          scope,
          directoryResource,
          signal,
          (read) => mcpServicesClient.read(scope, read),
          { ...(refresh && { revalidate: true }), onFailure: fail },
        );
        if (signal.aborted) return undefined;
        setDirectoryError(false);
        return current;
      } catch (error) {
        if (
          !signal.aborted &&
          !(error instanceof DOMException && error.name === 'AbortError')
        )
          setDirectoryError(true);
        return undefined;
      }
    },
    [cache, fail, lifetime, scope],
  );

  const projectEmployees = useCallback(
    (matrix: McpServiceEmployeesResponse) => {
      const employees = matrix.employees.filter(({ employeeInstanceId }) =>
        cache.canReadEmployee(scope, employeeInstanceId),
      );
      return {
        value: { ...matrix, employees },
        roster: employees.map(({ employeeInstanceId }) => employeeInstanceId),
      };
    },
    [cache, scope],
  );

  const clearMatrixError = useCallback((key: McpServiceAppKey) => {
    setMatrixErrors((previous) => {
      if (!previous.has(key)) return previous;
      const next = new Set(previous);
      next.delete(key);
      return next;
    });
  }, []);

  const removeUnconfiguredService = useCallback(
    (appKey: McpServiceAppKey) => {
      // A provider denial may come from either side of a reauthorization.
      // The directory will confirm whether this service is currently available.
      cache.evict(scope, directoryResource);
      cache.evict(scope, employeeResource, appKey);
      if (!lifetime().aborted) clearMatrixError(appKey);
    },
    [cache, clearMatrixError, lifetime, scope],
  );

  const observeMatrix = useCallback(
    ({ appKey, status }: McpServiceEmployeesResponse) => {
      if (status === 'active') return;
      const current = cache.get<McpServiceDirectoryResponse>(
        scope,
        directoryResource,
      );
      cache.evict(scope, employeeResource, appKey);
      if (
        !current ||
        current.services.some(
          (entry) => entry.appKey === appKey && entry.status === 'active',
        )
      )
        cache.evict(scope, directoryResource);
    },
    [cache, scope],
  );

  const readEmployees = useCallback(
    async (service: McpService, refresh = false) => {
      const signal = lifetime();
      if (signal.aborted || service.status !== 'active') return false;
      const key = service.appKey;
      try {
        const matrix = await cache.load(
          scope,
          employeeResource,
          signal,
          (read) =>
            mcpServicesClient.readEmployees(scope, service.appKey, read),
          {
            variant: key,
            ...(refresh && { revalidate: true }),
            project: projectEmployees,
            observe: observeMatrix,
            onFailure(error) {
              if (
                error instanceof McpServiceRequestError &&
                error.code === 'MCP_PROVIDER_NOT_CONFIGURED'
              ) {
                removeUnconfiguredService(key);
              } else {
                fail(error);
              }
            },
          },
        );
        if (signal.aborted) return false;
        clearMatrixError(key);
        return matrix.status === 'active';
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof DOMException && error.name === 'AbortError') ||
          (error instanceof McpServiceRequestError &&
            error.code === 'MCP_PROVIDER_NOT_CONFIGURED')
        )
          return false;
        setMatrixErrors((previous) =>
          previous.has(key) ? previous : new Set(previous).add(key),
        );
        return false;
      }
    },
    [
      cache,
      clearMatrixError,
      fail,
      lifetime,
      observeMatrix,
      projectEmployees,
      removeUnconfiguredService,
      scope,
    ],
  );

  useEffect(() => {
    if (
      enabled &&
      scope.loginSessionId &&
      !directoryError &&
      !cache.hasFresh(scope, directoryResource)
    )
      void readDirectory();
  }, [
    cache,
    directory,
    directoryError,
    employeeTab,
    enabled,
    readDirectory,
    scope,
    workspaceRevision,
  ]);

  useEffect(() => {
    if (!enabled || !directory) return;
    const services = employeeTab
      ? directory.services
      : selected
        ? [selected]
        : [];
    for (const service of services) {
      if (
        service.status === 'active' &&
        !matrixErrors.has(service.appKey) &&
        !cache.hasFresh(scope, employeeResource, service.appKey)
      )
        void readEmployees(service);
    }
  }, [
    cache,
    directory,
    employeeTab,
    enabled,
    matrixErrors,
    readEmployees,
    scope,
    selected,
    workspaceRevision,
  ]);

  function matrix(service: McpService) {
    return scopeSignal.aborted
      ? undefined
      : cache.get<McpServiceEmployeesResponse>(
          scope,
          employeeResource,
          service.appKey,
        );
  }

  async function act(
    service: McpService,
    failure: string,
    work: (signal: AbortSignal) => Promise<boolean>,
  ) {
    const signal = lifetime();
    if (
      !canManage ||
      acting.current ||
      cache.isUpdatingMcpEmployees(scope, service.appKey) ||
      signal.aborted ||
      cache.blocked(scope)
    )
      return false;
    acting.current = true;
    setPending(service.appKey);
    setNotice(undefined);
    try {
      return await work(signal);
    } catch (error) {
      let message = failure;
      if (error instanceof McpServiceRequestError && !workspaceSignal.aborted) {
        if (error.code === 'MCP_PROVIDER_NOT_CONFIGURED') {
          removeUnconfiguredService(service.appKey);
          message = '此服务的授权配置已变化。';
        } else if (error.status === 409) {
          cache.evict(scope, directoryResource);
          message = '连接状态已变化，请核对当前状态后再操作。';
        } else {
          fail(error);
        }
      }
      if (!signal.aborted) setNotice(message);
      return false;
    } finally {
      acting.current = false;
      if (!signal.aborted) setPending(undefined);
    }
  }

  function setEmployees(
    service: McpService,
    input: McpServiceEmployeesRequest,
  ) {
    return act(service, '员工设置未确认，请核对当前状态。', async (signal) => {
      const before = matrix(service);
      if (!before || before.status !== 'active') return false;
      // Exclusions are owned by the app, including across a reconnect.
      const key = service.appKey;
      const draft = {
        ...before,
        employees: before.employees.map((employee) =>
          input.scope === 'all' ||
          input.employeeInstanceIds.includes(employee.employeeInstanceId)
            ? { ...employee, enabled: input.enabled }
            : employee,
        ),
      };
      const settle = cache.beginUpdate(
        scope,
        employeeResource,
        before,
        draft,
        key,
      );
      if (!settle) return false;
      try {
        const receipt = await mcpServicesClient.setEmployees(
          scope,
          service.appKey,
          input,
          AbortSignal.any([workspaceSignal, AbortSignal.timeout(30_000)]),
        );
        workspaceSignal.throwIfAborted();
        const projection = projectEmployees(receipt);
        const applied = settle(projection.value, projection.roster);
        if (applied && !signal.aborted) clearMatrixError(key);
        observeMatrix(receipt);
        return applied && receipt.status === 'active';
      } catch (error) {
        settle();
        if (
          !workspaceSignal.aborted &&
          error instanceof McpServiceRequestError &&
          error.code === 'MCP_EMPLOYEE_NOT_FOUND'
        ) {
          cache.evictWorkspaceResource(scope, employeeResource);
          if (!signal.aborted) setMatrixErrors(new Set());
        }
        throw error;
      }
    });
  }

  function connect(service: McpService) {
    return act(
      service,
      '授权未完成，请刷新连接状态后重试。',
      async (signal) => {
        const popup = window.open('', '_blank', 'popup');
        if (!popup) {
          setNotice('授权窗口被拦截，请允许弹出窗口后重试。');
          return false;
        }
        try {
          const authorization = await mcpServicesClient.connect(
            scope,
            service.appKey,
            AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          );
          const result = await finishMcpAuthorization(
            popup,
            authorization,
            signal,
          );
          const current = await readDirectory(true);
          signal.throwIfAborted();
          const serviceNow = current?.services.find(
            ({ appKey }) => appKey === service.appKey,
          );
          if (
            serviceNow?.status === 'active' &&
            serviceNow.connectionGeneration > service.connectionGeneration
          ) {
            void readEmployees(serviceNow, true);
            return true;
          }
          setNotice(
            result === 'cancelled'
              ? '授权已取消。'
              : result === 'completed' &&
                  serviceNow?.appKey === 'feishu' &&
                  serviceNow.status === 'expired'
                ? '请重新授权飞书业务权限。'
                : '授权结果尚未确认，请刷新连接状态。',
          );
          return false;
        } finally {
          if (!popup.closed) popup.close();
        }
      },
    );
  }

  function disconnect(service: McpService) {
    return act(service, '断开结果未确认，请刷新连接状态。', async (signal) => {
      const receipt = await mcpServicesClient.disconnect(
        scope,
        service,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      );
      signal.throwIfAborted();
      const before = cache.get<McpServiceDirectoryResponse>(
        scope,
        directoryResource,
      );
      if (before) {
        cache.replace(scope, directoryResource, before, {
          services: before.services.map((entry) =>
            entry.appKey === service.appKey &&
            entry.connectionGeneration === service.connectionGeneration
              ? {
                  ...entry,
                  status: receipt.status,
                  connectionGeneration: receipt.connectionGeneration,
                  externalAccountLabel: null,
                  remoteCleanupPending: receipt.remoteCleanup === 'pending',
                }
              : entry,
          ),
        });
      }
      await readDirectory(true);
      return true;
    });
  }

  return {
    directory,
    filter,
    setFilter,
    directoryError: directoryError || !scope.loginSessionId,
    directoryNeedsRefresh: cache.needsMcpRefresh(scope, directoryResource),
    unavailable,
    activeServices,
    selected,
    pending,
    notice,
    canManage,
    matrix,
    matrixFailed: (service: McpService) => matrixErrors.has(service.appKey),
    matrixNeedsRefresh: (service: McpService) =>
      cache.needsMcpRefresh(scope, employeeResource, service.appKey),
    refresh: scope.loginSessionId
      ? () => {
          void readDirectory(true).then(async (current) => {
            if (!current) return;
            const services = current.services.filter(
              (service) =>
                service.status === 'active' &&
                (employeeTab || service.appKey === selection?.appKey),
            );
            const results = await Promise.all(
              services.map((service) => readEmployees(service, true)),
            );
            if (!lifetime().aborted && results.every(Boolean))
              setNotice(undefined);
          });
        }
      : undefined,
    refreshEmployees: (service: McpService) =>
      void readEmployees(service, true),
    setEmployees,
    connect,
    disconnect,
    openDetails(service: McpService, launcher: HTMLElement) {
      setNotice(undefined);
      setSelection({ appKey: service.appKey, launcher });
    },
    closeDetails() {
      setSelection(undefined);
    },
    returnFocus: () => {
      const launcher = selection?.launcher;
      return launcher?.isConnected &&
        !launcher.matches(':disabled, [aria-disabled="true"]')
        ? launcher
        : fallbackFocus();
    },
  };
}
