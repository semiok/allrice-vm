import type {
  McpServiceAppKey,
  McpServiceDirectoryResponse,
  McpServiceEmployeesRequest,
  McpServiceEmployeesResponse,
} from '@allrice/contracts/mcp-services';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { VocationalPanelCache } from '../employee-vocational-panel-cache';
import type { VocationalSkillScope } from '../employee-vocational-skills-http';
import { McpServiceRequestError, mcpServicesClient } from './http';
import { finishMcpAuthorization } from './oauth-popup';
import type { McpService } from './presentation';

const directoryResource = 'mcp-services';
const employeeResource = 'mcp-employees';
const employeeKey = (service: McpService) =>
  JSON.stringify([service.appKey, service.connectionGeneration]);
const unavailable = '暂时无法读取 MCP 服务。';

export function useVocationalMcpServices({
  cache,
  scope,
  scopeSignal,
  enabled,
  employeeTab,
  canManage,
}: {
  cache: VocationalPanelCache;
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  enabled: boolean;
  employeeTab: boolean;
  canManage: boolean;
}) {
  const mounted = useRef<AbortController>(null);
  const acting = useRef(false);
  const [filter, setFilter] = useState('all');
  const [pending, setPending] = useState<McpServiceAppKey>();
  const [selection, setSelection] = useState<{
    appKey: McpServiceAppKey;
    launcher: HTMLElement;
  }>();
  const [directoryError, setDirectoryError] = useState(false);
  const [matrixErrors, setMatrixErrors] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [notice, setNotice] = useState<string>();
  const [, render] = useReducer((version: number) => version + 1, 0);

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
          (read) =>
            mcpServicesClient.read(scope, AbortSignal.any([read, scopeSignal])),
          { ...(refresh && { revalidate: true }), onFailure: fail },
        );
        if (signal.aborted) return undefined;
        setDirectoryError(false);
        render();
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
    [cache, fail, lifetime, scope, scopeSignal],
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

  const removeUnconfiguredService = useCallback(
    (service: McpService) => {
      const before = cache.get<McpServiceDirectoryResponse>(
        scope,
        directoryResource,
      );
      if (before) {
        cache.replace(scope, directoryResource, before, {
          services: before.services.filter(
            ({ appKey, connectionGeneration }) =>
              appKey !== service.appKey ||
              connectionGeneration !== service.connectionGeneration,
          ),
        });
      }
      cache.evict(scope, employeeResource, employeeKey(service));
      render();
      void readDirectory(true);
    },
    [cache, readDirectory, scope],
  );

  const readEmployees = useCallback(
    async (service: McpService, refresh = false) => {
      const signal = lifetime();
      if (signal.aborted || service.status !== 'active') return;
      const key = employeeKey(service);
      try {
        const matrix = await cache.load(
          scope,
          employeeResource,
          signal,
          (read) =>
            mcpServicesClient.readEmployees(
              scope,
              service.appKey,
              AbortSignal.any([read, scopeSignal]),
            ),
          {
            variant: key,
            ...(refresh && { revalidate: true }),
            project: projectEmployees,
            onFailure: fail,
          },
        );
        if (signal.aborted) return;
        setMatrixErrors((previous) => {
          const next = new Set(previous);
          next.delete(key);
          return next;
        });
        if (matrix.status !== 'active') void readDirectory(true);
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof DOMException && error.name === 'AbortError')
        )
          return;
        if (
          error instanceof McpServiceRequestError &&
          error.code === 'MCP_PROVIDER_NOT_CONFIGURED'
        ) {
          removeUnconfiguredService(service);
        }
        setMatrixErrors((previous) => new Set(previous).add(key));
      }
    },
    [
      cache,
      fail,
      lifetime,
      projectEmployees,
      readDirectory,
      removeUnconfiguredService,
      scope,
      scopeSignal,
    ],
  );

  useEffect(() => {
    if (enabled && !directory && scope.loginSessionId && !directoryError)
      void readDirectory();
  }, [directory, directoryError, enabled, readDirectory, scope.loginSessionId]);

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
        !cache.get(scope, employeeResource, employeeKey(service))
      )
        void readEmployees(service);
    }
  }, [cache, directory, employeeTab, enabled, readEmployees, scope, selected]);

  function matrix(service: McpService) {
    return scopeSignal.aborted
      ? undefined
      : cache.get<McpServiceEmployeesResponse>(
          scope,
          employeeResource,
          employeeKey(service),
        );
  }

  async function act(
    service: McpService,
    failure: string,
    work: (signal: AbortSignal) => Promise<boolean>,
  ) {
    const signal = lifetime();
    if (!canManage || acting.current || signal.aborted || cache.blocked(scope))
      return false;
    acting.current = true;
    setPending(service.appKey);
    setNotice(undefined);
    try {
      return await work(signal);
    } catch (error) {
      if (!signal.aborted) {
        fail(error);
        if (error instanceof McpServiceRequestError && error.status === 409) {
          setNotice('连接状态已变化，请核对当前状态后再操作。');
          void readDirectory(true);
        } else if (
          error instanceof McpServiceRequestError &&
          error.code === 'MCP_PROVIDER_NOT_CONFIGURED'
        ) {
          removeUnconfiguredService(service);
          setNotice('此服务的授权配置已变化。');
        } else {
          setNotice(failure);
        }
      }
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
      const key = employeeKey(service);
      const draft = {
        ...before,
        employees: before.employees.map((employee) =>
          input.scope === 'all' ||
          input.employeeInstanceIds.includes(employee.employeeInstanceId)
            ? { ...employee, enabled: input.enabled }
            : employee,
        ),
      };
      if (!cache.replace(scope, employeeResource, before, draft, key))
        return false;
      render();
      try {
        const receipt = await mcpServicesClient.setEmployees(
          scope,
          service.appKey,
          input,
          AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        );
        signal.throwIfAborted();
        const projection = projectEmployees(receipt);
        const applied = cache.replace(
          scope,
          employeeResource,
          draft,
          projection.value,
          key,
          projection.roster,
        );
        if (receipt.status !== 'active') void readDirectory(true);
        return applied && receipt.status === 'active';
      } catch (error) {
        if (signal.aborted) {
          if (cache.get(scope, employeeResource, key) === draft)
            cache.evict(scope, employeeResource, key);
        } else {
          cache.replace(scope, employeeResource, draft, before, key);
          if (
            error instanceof McpServiceRequestError &&
            [401, 403, 404].includes(error.status)
          )
            cache.evict(scope, employeeResource, key);
          if (!(
            error instanceof McpServiceRequestError &&
            [401, 403].includes(error.status)
          ))
            void readEmployees(service, true);
          render();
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
            cache.evict(scope, employeeResource, employeeKey(service));
            return true;
          }
          setNotice(
            result === 'cancelled'
              ? '授权已取消。'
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
        cache.evict(scope, employeeResource, employeeKey(service));
        render();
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
    unavailable,
    activeServices,
    selected,
    pending,
    notice,
    canManage,
    matrix,
    matrixFailed: (service: McpService) =>
      matrixErrors.has(employeeKey(service)),
    refresh: () => void readDirectory(true),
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
    returnFocus: () => selection?.launcher ?? null,
  };
}
