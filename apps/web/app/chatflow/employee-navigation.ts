import type {
  Employee,
  EmployeeProfile,
  EmployeeSessionGroup,
  Session,
  Workspace,
} from './chatflow-types';
import type { CSSProperties } from 'react';
import {
  employeeChoices,
  employeeChoiceId,
  sessionEmployeeKey,
} from './employee-instances';
import {
  employeeColorPalette,
  employeeColorForeground,
  resolveEmployeeAccent,
  type EmployeeAccentColor,
  type NativeSubagentSummary,
} from '@allrice/contracts';
import {
  deriveGroups,
  type ArchivedFilter,
  type SessionNode,
} from './dsh-upstream/workspace/tree';
import type {
  SessionListState,
  SessionStatusSnapshot,
  WorkspaceView,
} from './dsh-upstream/workspace/contracts';
import { zh } from './dsh-upstream/workspace/locales';
import type { WorkspaceBrowserProps } from './dsh-upstream/workspace/contracts';

export const employeeAccent = resolveEmployeeAccent;

export const employeeSessionPreviewLimit = 5;

export function draftReplayCookie(
  accountId: string,
  workspaceId: string,
  employeeInstanceId: string,
  threadId: string,
) {
  return {
    name: `allrice-draft-replay-${threadId}`,
    value: `${accountId}.${workspaceId}.${employeeInstanceId}`,
  };
}

/** Pinned, selected and running work take preview slots, never extra rows. */
export function employeeSessionPreview(
  sessions: readonly SessionNode[],
  activeId: string | null,
) {
  const preferred = [
    ...sessions.filter((row) => row.pinned),
    ...sessions.filter((row) => row.id === activeId),
    ...sessions.filter((row) => row.running || row.runningSubagentCount > 0),
    ...sessions,
  ];
  const ids = new Set<string>();
  for (const row of preferred) {
    if (ids.size === employeeSessionPreviewLimit) break;
    ids.add(row.id);
  }
  const rows = sessions.filter((row) => ids.has(row.id));
  return { rows, hiddenCount: sessions.length - rows.length };
}

export function employeeAccentStyle(
  name: string,
  configured?: EmployeeAccentColor,
): CSSProperties {
  const accent = employeeAccent(name, configured);
  const color = employeeColorPalette[accent];
  return {
    '--employee-start': color.value,
    '--employee-end': color.value,
    '--employee-foreground': employeeColorForeground(accent),
    '--employee-avatar-foreground': ['blue', 'violet', 'gray'].includes(accent)
      ? '#FFFFFF'
      : employeeColorForeground(accent),
    '--employee-send-foreground': ['blue', 'violet', 'gray', 'orange'].includes(
      accent,
    )
      ? '#FFFFFF'
      : employeeColorForeground(accent),
  } as CSSProperties;
}

export function employeeIntroduction(
  employee?: Employee,
  profile?: EmployeeProfile,
) {
  const introduction = [
    profile?.description,
    employee?.currentVersion.manifest.description,
  ].find((value) => value?.trim() && !/平台管理员草稿/.test(value));
  const officeOnly =
    profile?.skills.length === 1 &&
    profile.skills[0]?.name.toLowerCase() === 'office';
  return (
    introduction?.trim() ||
    (officeOnly ? '阅读和整理文档，制作报告、表格与演示文稿。' : '') ||
    profile?.identity.mission?.trim() ||
    profile?.identity.role?.trim() ||
    '告诉我你的目标，一起把工作完成。'
  )
    .split(/\r?\n|(?<=[。！？])/u)[0]!
    .trim();
}

export const employeeTranslate: WorkspaceBrowserProps['t'] = (key, params) => {
  const copy =
    key === 'close'
      ? '关闭'
      : key === 'cancel'
        ? '取消'
        : key === 'toast.archivedNotOpenable'
          ? '已归档，可查看记录与成果；恢复后可继续工作'
          : key === 'toast.stoppedAndArchived'
            ? '已归档，并已请求停止相关工作。可'
            : key === 'archive.confirm.desc'
              ? '“{title}”仍有未完成的工作。归档将停止相关任务、取消排队消息，并暂停该会话的定时任务。恢复会话不会自动重启这些工作。'
              : key === 'actions.newSession.aria'
                ? '与 {name} 新建工作'
                : key === 'copy'
                  ? '复制'
                  : zh[key];
  return copy.replace(/\{(\w+)\}/g, (_, name: string) =>
    String(params?.[name] ?? ''),
  );
};

export function employeePreferenceKey(workspace: Workspace) {
  return workspace.viewerId
    ? `allrice.employee-tree.v1:${workspace.organizationId}:${workspace.workspaceId}:${workspace.viewerId}`
    : null;
}

export function readEmployeeExpansion(
  key: string | null,
): Record<string, boolean> {
  if (!key || typeof window === 'undefined') return {};
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(([, open]) => typeof open === 'boolean'),
    );
  } catch {
    return {};
  }
}

/** DSH's blank rows only appear while the same session is selected. */
export function isEmployeeSessionVisible(
  session: Session & { blank?: boolean },
  activeId: string | null,
) {
  return session.id === activeId || !session.blank || !!session.archivedAt;
}

/** Pure projection into the native tree; no backend workspace is created. */
export function employeeGroups(
  workspace: Workspace,
  sessions: (Session & { blank?: boolean })[],
  activeId: string | null,
  expansion: Record<string, boolean>,
  archivedFilter: ArchivedFilter = 'default',
  summaries: EmployeeSessionGroup[] = [],
  nativeSummaries: Record<string, NativeSubagentSummary | null | 'error'> = {},
) {
  const assignments = new Map(
    employeeChoices(workspace).map((employee) => [
      employeeChoiceId(employee),
      employee,
    ]),
  );
  const counts = new Map(summaries.map((g) => [sessionEmployeeKey(g), g]));
  const ids = [...new Set([...assignments.keys(), ...counts.keys()])];
  const sessionColors = new Map<string, EmployeeAccentColor>();
  for (const session of sessions) {
    const id = sessionEmployeeKey(session);
    if (!ids.includes(id)) ids.push(id);
    if (session.employeeAccentColor && !sessionColors.has(id))
      sessionColors.set(id, session.employeeAccentColor);
  }
  const nativeGroups: WorkspaceView[] = ids.map((id) => {
    const employee = assignments.get(id);
    const history = sessions.filter(
      (session) => sessionEmployeeKey(session) === id,
    );
    return {
      workspaceId: id,
      title:
        employee?.currentVersion.manifest.name ??
        `${history[0]?.employeeName ?? counts.get(id)?.employeeName ?? '历史员工'}（已撤回）`,
      // No filesystem semantics or host operations are attached to these groups.
      path: '',
      createdAt: '',
      sessionIds: history.map((session) => session.id),
    };
  });
  const list: SessionListState = {
    ids: sessions.map((session) => session.id),
    byId: Object.fromEntries(
      sessions.map((session) => [
        session.id,
        {
          id: session.id,
          displayTitle: session.title,
          blank: session.blank === true && !session.archivedAt,
          running: session.running ?? false,
          updatedAt: Date.parse(session.updatedAt),
          retainedBy: { mainView: session.id === activeId ? 1 : 0 },
        },
      ]),
    ),
    projectionsBySession: {},
  };
  const statuses: SessionStatusSnapshot = new Map(
    sessions.map((session) => [
      session.id,
      {
        running: session.running ?? false,
        completionUnread: session.completionOutcome === 'succeeded',
        ...(session.pendingInteraction
          ? { pendingInteraction: { kind: session.pendingInteraction } }
          : {}),
      },
    ]),
  );
  const defaultEmployee =
    employeeChoices(workspace).find((employee) => employee.isDefault) ??
    employeeChoices(workspace)[0];
  const defaultId = defaultEmployee
    ? employeeChoiceId(defaultEmployee)
    : undefined;
  const activeSession = sessions.find((session) => session.id === activeId);
  const activeGroup = activeSession
    ? sessionEmployeeKey(activeSession)
    : undefined;
  const nativeChildCounts = new Map(
    sessions.map((session) => {
      const summary = nativeSummaries[session.id];
      return [
        session.id,
        session.runningSubagentCount ??
          (summary && summary !== 'error'
            ? summary.descendants.filter(
                (child) =>
                  child.kind === 'child' &&
                  child.parentId === summary.rootId &&
                  child.running === true,
              ).length
            : 0),
      ];
    }),
  );
  const working = new Set(
    sessions
      .filter(
        (session) =>
          !session.archivedAt &&
          !session.teamSession &&
          (session.running || (nativeChildCounts.get(session.id) ?? 0) > 0),
      )
      .map(sessionEmployeeKey),
  );
  return deriveGroups(
    list,
    nativeGroups,
    {
      pinnedSessionIds: sessions
        .filter((s) => s.pinnedAt && !s.archivedAt)
        .map((s) => s.id),
      archivedSessionIds: sessions.filter((s) => s.archivedAt).map((s) => s.id),
      archivedFilter,
    },
    statuses,
    {
      expandedGroups: ids.filter(
        (id) => expansion[id] ?? id === (activeGroup ?? defaultId),
      ),
    },
  ).map((group) => ({
    ...group,
    working: working.has(group.key),
    historicalAccent:
      counts.get(group.key)?.accentColor ?? sessionColors.get(group.key),
    sessions: group.sessions.map((session) => ({
      ...session,
      runningSubagentCount: nativeChildCounts.get(session.id) ?? 0,
    })),
    sessionCount: Math.max(
      group.sessionCount,
      counts.get(group.key)?.count ?? 0,
      archivedFilter === 'default'
        ? (assignments.get(group.key)?.workCount ?? 0)
        : 0,
    ),
    createdAt: undefined,
  }));
}
