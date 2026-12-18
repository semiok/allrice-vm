import type { Context } from '@deepseek-ai/cordis';
import type {
  InputTriggerCandidate,
  InputTriggerCrumb,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import type { SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots';
import {
  MATERIALS_SCIENCE_PACK_ID,
  ScienceMentionItemKindSchema,
  decodeScienceMention,
  encodeScienceMention,
  type MeIndustryPackView,
  type ScienceMentionItemKind,
} from '@allrice/contracts';
import { z } from 'zod';
import { sameAccountWorkbenchRoot } from '../../../apps/web/lib/d-entry/account-workbench-directory';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from './employee-account-workbench';
import {
  invalidateIndustryPackCache,
  peekCachedIndustryPacks,
  readScopedIndustryPacks,
  sciencePackScopeKey,
  subscribeIndustryPackChanges,
  switchIndustryPackScope,
  type SciencePackClientScope,
} from './employee-science-pack-http';

export const scienceMentionSourceName = 'allrice-science-pack-mention';
export const scienceMentionFolder = '材料科研';
export const scienceMentionPath = `${scienceMentionFolder}/`;
const scienceMentionPrefix = '[allrice-science:v1:';
const scienceRootSection = '行业能力';

const categoryFolders = [
  {
    id: 'software',
    label: '软件与环境',
    path: `${scienceMentionPath}软件与环境/`,
    section: '材料科研 · 软件与环境',
  },
  {
    id: 'datasets',
    label: '参考数据集',
    path: `${scienceMentionPath}参考数据集/`,
    section: '材料科研 · 参考数据集',
  },
  {
    id: 'models',
    label: '机器学习势模型',
    path: `${scienceMentionPath}机器学习势模型/`,
    section: '材料科研 · 机器学习势模型',
  },
  {
    id: 'examples',
    label: '专用技能与示例任务',
    path: `${scienceMentionPath}专用技能与示例任务/`,
    section: '材料科研 · 专用技能与示例任务',
  },
] as const;

type CategoryId = (typeof categoryFolders)[number]['id'];

export function isScienceMentionPath(query: string) {
  // r1-exempt(format): Routes the fixed virtual science pack directory prefix.
  return query.startsWith(scienceMentionPath);
}

function matchCategoryFolder(query: string) {
  for (const folder of categoryFolders) {
    // r1-exempt(format): Routes a fixed virtual science pack category prefix.
    if (query.startsWith(folder.path)) return folder;
  }
  return undefined;
}

export type ScienceSearchEntry = Readonly<{
  categoryId: CategoryId;
  section: string;
  itemKind: ScienceMentionItemKind;
  itemId: string;
  name: string;
  chipLabel: string;
  description: string;
  hint?: string;
  draftPrompt?: string;
  requiresLocalVolume: boolean;
  searchTokens: readonly string[];
}>;

export function buildScienceCatalogEntries(
  pack: MeIndustryPackView,
): ScienceSearchEntry[] {
  const entries: ScienceSearchEntry[] = [];

  for (const item of pack.catalog.software) {
    entries.push({
      categoryId: 'software',
      section: '材料科研 · 软件与环境',
      itemKind: 'software',
      itemId: item.id,
      name: `${item.name} @${item.version}`,
      chipLabel: `材料科研:${item.name}@${item.version}`,
      description: item.summary,
      hint: `${item.memoryHintMiB} MiB`,
      requiresLocalVolume: item.requiresLocalVolume,
      searchTokens: [
        item.id,
        item.name,
        item.version,
        item.envArtifactId,
        ...item.aliases,
        item.summary,
      ],
    });
  }

  for (const item of pack.catalog.datasets) {
    entries.push({
      categoryId: 'datasets',
      section: '材料科研 · 参考数据集',
      itemKind: 'dataset',
      itemId: item.id,
      name: item.name,
      chipLabel: `材料科研:${item.name}`,
      description: item.summary,
      hint: item.mode === 'local-ro' ? '离线只读盘' : '宿主代理',
      requiresLocalVolume: item.requiresLocalVolume,
      searchTokens: [
        item.id,
        item.name,
        item.version,
        item.volumeArtifactId ?? '',
        ...item.aliases,
        item.summary,
      ],
    });
  }

  for (const item of pack.catalog.models) {
    entries.push({
      categoryId: 'models',
      section: '材料科研 · 机器学习势模型',
      itemKind: 'model',
      itemId: item.id,
      name: `${item.name} @${item.version}`,
      chipLabel: `材料科研:${item.name}@${item.version}`,
      description: item.summary,
      hint: `${item.memoryHintMiB} MiB`,
      requiresLocalVolume: item.requiresLocalVolume,
      searchTokens: [
        item.id,
        item.name,
        item.version,
        item.volumeArtifactId,
        ...item.aliases,
        item.summary,
      ],
    });
  }

  for (const item of pack.catalog.examples) {
    entries.push({
      categoryId: 'examples',
      section: '材料科研 · 专用技能与示例任务',
      itemKind: 'example',
      itemId: item.id,
      name: item.title,
      chipLabel: `材料科研:${item.title}`,
      description: item.summary,
      hint: '带入示例草稿',
      draftPrompt: item.draftPrompt,
      requiresLocalVolume: item.requiresLocalVolume,
      searchTokens: [
        item.id,
        item.matId,
        item.skillId,
        item.title,
        ...item.aliases,
        item.summary,
      ],
    });
  }

  for (const item of pack.catalog.skills) {
    entries.push({
      categoryId: 'examples',
      section: '材料科研 · 专用技能与示例任务',
      itemKind: 'skill',
      itemId: item.id,
      name: item.title,
      chipLabel: `材料科研:${item.name}`,
      description: item.summary,
      hint: item.matIds.join('/'),
      requiresLocalVolume: item.requiresLocalVolume,
      searchTokens: [
        item.id,
        item.name,
        item.title,
        item.category,
        ...item.matIds,
        ...item.tags,
        item.summary,
      ],
    });
  }

  return entries;
}

/** Deterministic 0ms local fuzzy match ranking exact id/name prefix above alias/summary hits. */
export function searchScienceCatalogEntries(
  entries: readonly ScienceSearchEntry[],
  rawQuery: string,
  options?: { categoryId?: CategoryId; limit?: number },
): ScienceSearchEntry[] {
  const filtered = options?.categoryId
    ? entries.filter((entry) => entry.categoryId === options.categoryId)
    : entries;
  const normalized = rawQuery.trim().toLowerCase();
  if (!normalized) {
    return options?.limit ? filtered.slice(0, options.limit) : [...filtered];
  }
  const terms = normalized.split(/\s+/).filter(Boolean);
  const scored: Array<{ entry: ScienceSearchEntry; score: number }> = [];

  for (const entry of filtered) {
    const idLower = entry.itemId.toLowerCase();
    const nameLower = entry.name.toLowerCase();
    const haystack = entry.searchTokens.map((t) => t.toLowerCase());
    if (!terms.every((term) => haystack.some((token) => token.includes(term))))
      continue;
    let score = 10;
    if (idLower === normalized || nameLower === normalized) score += 100;
    else if (idLower.startsWith(normalized) || nameLower.startsWith(normalized))
      score += 60;
    else if (haystack.some((token) => token === normalized)) score += 50;
    else if (haystack.some((token) => token.startsWith(normalized)))
      score += 30;
    if (entry.itemKind === 'software' || entry.itemKind === 'model') score += 5;
    if (entry.itemKind === 'example') score += 3;
    scored.push({ entry, score });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score || a.entry.name.localeCompare(b.entry.name, 'zh-CN'),
  );
  const limit = options?.limit ?? 8;
  return scored.slice(0, limit).map((row) => row.entry);
}

const pickPayloadSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('crumb'),
      path: z.string(),
      quoted: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('item'),
      version: z.literal(1),
      sessionId: z.string().min(1),
      documentId: z.string().uuid(),
      packId: z.literal(MATERIALS_SCIENCE_PACK_ID),
      packVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
      releaseDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      itemKind: ScienceMentionItemKindSchema,
      itemId: z.string().min(1).max(120),
      label: z.string().min(1).max(160),
      draftPrompt: z.string().max(1000).optional(),
      unavailable: z.boolean().optional(),
    })
    .strict(),
]);

type PickPayload = z.infer<typeof pickPayloadSchema>;

function encodePick(payload: PickPayload) {
  return JSON.stringify(payload);
}

function parsePick(raw: string): PickPayload | undefined {
  try {
    const parsed = pickPayloadSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function scopeFromView(
  view: EmployeeAccountActiveRoot,
  loginSessionId: string | undefined,
): SciencePackClientScope {
  const { organizationId, workspaceId, personId, employeeInstanceId } =
    view.root.target;
  return {
    organizationId,
    workspaceId,
    personId,
    employeeInstanceId,
    loginSessionId,
  };
}

function findEnabledPackForEmployee(
  packs: readonly MeIndustryPackView[],
  employeeInstanceId: string,
): MeIndustryPackView | undefined {
  const pack = packs.find(
    (entry) => entry.packId === MATERIALS_SCIENCE_PACK_ID,
  );
  if (!pack) return undefined;
  const employee = pack.employees.find(
    (entry) =>
      entry.instanceId.toLowerCase() === employeeInstanceId.toLowerCase(),
  );
  if (!employee || !employee.enabled) return undefined;
  return pack;
}

export function bindEmployeeScienceMention(
  ctx: Context,
  workbench: Pick<
    EmployeeAccountWorkbenchPort,
    'signal' | 'loginSessionId' | 'subscribeDirectory'
  > & {
    queryReadAuthority?(): AbortSignal | undefined;
    isVisible?(): boolean;
  },
  selection: EmployeeAccountSelection,
) {
  const documentId = crypto.randomUUID();
  const lifetime = new AbortController();
  const active = AbortSignal.any([workbench.signal, lifetime.signal]);
  let readAuthority: AbortSignal | undefined;
  let packKey: ReturnType<typeof sciencePackScopeKey> | null = null;

  function activeViewForSession(
    sessionId: string,
  ): EmployeeAccountActiveRoot | null {
    const view = selection.getSnapshot();
    if (
      !view ||
      workbench.isVisible?.() === false ||
      view.signal.aborted ||
      view.root.signal.aborted ||
      active.aborted ||
      view.root.target.nativeSessionId !== sessionId
    )
      return null;
    return view;
  }

  const onReadAuthorityAbort = () => switchIndustryPackScope(null);
  let inputFor:
    | ((
        id: SessionIdOf,
      ) =>
        | { notify?: (level: 'info' | 'error', text: string) => void }
        | undefined)
    | undefined;

  function syncAuthority() {
    const view = selection.getSnapshot();
    const signal = workbench.queryReadAuthority?.();
    const key =
      view && !view.signal.aborted && !signal?.aborted
        ? sciencePackScopeKey(scopeFromView(view, workbench.loginSessionId))
        : null;
    if (key === packKey && signal === readAuthority) return;
    if (signal !== readAuthority) {
      readAuthority?.removeEventListener('abort', onReadAuthorityAbort);
      readAuthority = signal;
      if (!signal?.aborted)
        signal?.addEventListener('abort', onReadAuthorityAbort, { once: true });
    }
    packKey = key;
    switchIndustryPackScope(key);
  }

  async function resolveAuthorizedPack(
    view: EmployeeAccountActiveRoot,
    signal: AbortSignal,
    bypassCache = false,
  ): Promise<MeIndustryPackView | undefined> {
    const authority = workbench.queryReadAuthority?.();
    if (authority?.aborted || workbench.isVisible?.() === false) return;
    const scope = scopeFromView(view, workbench.loginSessionId);
    if (!bypassCache) {
      const cached = peekCachedIndustryPacks(scope);
      if (cached)
        return findEnabledPackForEmployee(
          cached.packs,
          scope.employeeInstanceId,
        );
    }
    const attempt = AbortSignal.any([
      active,
      view.signal,
      signal,
      view.root.signal,
      ...(authority ? [authority] : []),
    ]);
    try {
      const response = await readScopedIndustryPacks(scope, attempt, {
        bypassCache,
        ...(bypassCache && { authorizationAttempt: signal }),
      });
      const current = activeViewForSession(view.root.target.nativeSessionId);
      if (
        attempt.aborted ||
        !current ||
        current.signal !== view.signal ||
        current.root.signal !== view.root.signal ||
        workbench.queryReadAuthority?.() !== authority ||
        !sameAccountWorkbenchRoot(current.root.target, view.root.target)
      )
        return undefined;
      return findEnabledPackForEmployee(
        response.packs,
        scope.employeeInstanceId,
      );
    } catch {
      return undefined;
    }
  }

  function toCandidate(
    entry: ScienceSearchEntry,
    pack: MeIndustryPackView,
    sessionId: string,
  ): InputTriggerCandidate {
    const degraded =
      pack.volumeHealth === 'degraded_missing_disk' &&
      entry.requiresLocalVolume;
    return {
      name: entry.name,
      description: degraded
        ? `环境盘未就绪 · ${entry.description}`
        : entry.description,
      hint: degraded ? '环境盘未就绪' : entry.hint,
      icon: 'file',
      section: entry.section,
      value: encodePick({
        kind: 'item',
        version: 1,
        sessionId,
        documentId,
        packId: pack.packId,
        packVersion: pack.contentVersion,
        releaseDigest: pack.releaseDigest,
        itemKind: entry.itemKind,
        itemId: entry.itemId,
        label: entry.chipLabel,
        ...(entry.draftPrompt ? { draftPrompt: entry.draftPrompt } : {}),
        ...(degraded ? { unavailable: true } : {}),
      }),
    };
  }

  function makeRootFolderCandidate(
    pack: MeIndustryPackView,
    quoted: boolean,
  ): InputTriggerCandidate {
    return {
      name: scienceMentionFolder,
      description:
        pack.volumeHealth === 'degraded_missing_disk'
          ? '环境盘未就绪 · 暂不可运行本地计算盘任务'
          : `软件 ${pack.catalog.software.length} · 数据 ${pack.catalog.datasets.length} · 模型 ${pack.catalog.models.length} · 示例 ${pack.catalog.examples.length} (v${pack.contentVersion})`,
      hint: pack.volumeHealth === 'degraded_missing_disk' ? '未就绪' : '已启用',
      icon: 'folder',
      section: scienceRootSection,
      drill: true,
      value: encodePick({
        kind: 'crumb',
        path: scienceMentionPath,
        quoted,
      }),
    };
  }

  function makeCategoryCandidates(
    pack: MeIndustryPackView,
    quoted: boolean,
  ): InputTriggerCandidate[] {
    const summaries: Record<CategoryId, { count: number; desc: string }> = {
      software: {
        count: pack.catalog.software.length,
        desc: pack.catalog.software.map((s) => s.name).join('、'),
      },
      datasets: {
        count: pack.catalog.datasets.length,
        desc: pack.catalog.datasets.map((d) => d.name).join('、'),
      },
      models: {
        count: pack.catalog.models.length,
        desc: pack.catalog.models.map((m) => m.name).join('、'),
      },
      examples: {
        count: pack.catalog.examples.length + pack.catalog.skills.length,
        desc: 'MAT01 / MAT05 / MAT08 / MAT11 / MAT18 / MAT20 一键带入草稿',
      },
    };
    return categoryFolders.map((folder) => ({
      name: folder.label,
      description: summaries[folder.id].desc,
      hint: `${summaries[folder.id].count} 项`,
      icon: 'folder',
      section: '材料科研分类浏览',
      drill: true,
      value: encodePick({
        kind: 'crumb',
        path: folder.path,
        quoted,
      }),
    }));
  }

  ctx.inject(['conversation'], (native) => {
    inputFor = (id) => {
      const binding = native.sessions?.binding(id);
      return binding ? native.conversation.input.for(binding.ctx) : undefined;
    };
    native.effect(() => () => {
      inputFor = undefined;
    });
  });

  ctx.inject(['uiConversation'], (native) => {
    const conversation = native.uiConversation;
    if (!conversation) return;
    native.effect(() =>
      conversation.userText.register({
        id: 'allrice-science-mention',
        order: 21,
        match(text, from) {
          let start = text.indexOf(scienceMentionPrefix, from);
          while (start >= 0) {
            const end = text.indexOf(']', start) + 1;
            if (end > start) {
              const raw = text.slice(start, end);
              try {
                const mention = decodeScienceMention(raw);
                if (mention) {
                  return {
                    id: 'text',
                    start,
                    end,
                    data: { text: raw, display: '@' + mention.label },
                  };
                }
              } catch {
                // Non-mention literal text stays untouched.
              }
            }
            start = text.indexOf(
              scienceMentionPrefix,
              start + scienceMentionPrefix.length,
            );
          }
          return undefined;
        },
      }),
    );
  });

  ctx.inject(['inputTriggers', 'sidebarRight'], (native) => {
    const offSelection = selection.subscribe(syncAuthority);
    const offDirectory = workbench.subscribeDirectory(syncAuthority);
    const offPackChanges = subscribeIndustryPackChanges(() => {
      invalidateIndustryPackCache();
    }, active);

    syncAuthority();

    native.effect(() =>
      native.inputTriggers.registerSource({
        trigger: '@',
        name: scienceMentionSourceName,
        // Strictly ordered after 企业资料 (0) and before sessionReference (1) / deliverable (2).
        order: 0.5,
        showGroupTitle: false,
        header({ sessionId }, { query, quoted = false }) {
          if (!isScienceMentionPath(query)) return undefined;
          const view = activeViewForSession(sessionId);
          if (!view) return undefined;
          const scope = scopeFromView(view, workbench.loginSessionId);
          const cached = peekCachedIndustryPacks(scope);
          const pack = cached
            ? findEnabledPackForEmployee(cached.packs, scope.employeeInstanceId)
            : undefined;
          if (!pack) return undefined;
          const crumbs: InputTriggerCrumb[] = [
            {
              label: '全部',
              value: encodePick({ kind: 'crumb', path: '', quoted }),
            },
          ];
          const category = matchCategoryFolder(query);
          if (category) {
            crumbs.push({
              label: scienceMentionFolder,
              value: encodePick({
                kind: 'crumb',
                path: scienceMentionPath,
                quoted,
              }),
            });
            crumbs.push({
              label: category.label,
              value: encodePick({
                kind: 'crumb',
                path: category.path,
                quoted,
              }),
              current: true,
            });
          } else {
            crumbs.push({
              label: scienceMentionFolder,
              value: encodePick({
                kind: 'crumb',
                path: scienceMentionPath,
                quoted,
              }),
              current: true,
            });
          }
          return crumbs;
        },
        async candidates({ sessionId }, { query, quoted = false, signal }) {
          if (signal.aborted) return [];
          const view = activeViewForSession(sessionId);
          if (!view) return [];
          const pack = await resolveAuthorizedPack(view, signal);
          if (!pack || signal.aborted) return [];

          const entries = buildScienceCatalogEntries(pack);

          if (!query) {
            return [makeRootFolderCandidate(pack, quoted)];
          }

          if (isScienceMentionPath(query)) {
            const category = matchCategoryFolder(query);
            if (category) {
              const subSearch = query.slice(category.path.length);
              return searchScienceCatalogEntries(entries, subSearch, {
                categoryId: category.id,
                limit: 20,
              }).map((entry) => toCandidate(entry, pack, sessionId));
            }
            const subQuery = query.slice(scienceMentionPath.length).trim();
            if (!subQuery) {
              return makeCategoryCandidates(pack, quoted);
            }
            return searchScienceCatalogEntries(entries, subQuery, {
              limit: 12,
            }).map((entry) => toCandidate(entry, pack, sessionId));
          }

          // Root-level 0ms local fuzzy search (e.g. @LAMMPS / @pymatgen / @MACE / @材料科研).
          const matches = searchScienceCatalogEntries(entries, query, {
            limit: 8,
          }).map((entry) => toCandidate(entry, pack, sessionId));
          if (scienceMentionFolder.includes(query.trim())) {
            return [makeRootFolderCandidate(pack, quoted), ...matches];
          }
          return matches;
        },
        onPick({ session, candidate }) {
          if (!candidate.value) return;
          const view = activeViewForSession(session.sessionId);
          if (!view) return;
          const payload = parsePick(candidate.value);
          if (!payload) return;

          if (payload.kind === 'crumb') {
            return {
              text: (payload.quoted ? '@"' : '@') + payload.path,
              continue: true,
            };
          }

          if (payload.unavailable) {
            inputFor?.(session.sessionId)?.notify?.(
              'error',
              '材料科研环境盘未就绪，暂不可使用本地计算盘能力。',
            );
            return;
          }

          if (
            payload.sessionId !== session.sessionId ||
            payload.documentId !== documentId
          )
            return;

          // Example items fill the native composer draft without auto-submitting or starting a Run.
          if (payload.itemKind === 'example' && payload.draftPrompt) {
            return { text: payload.draftPrompt };
          }

          return {
            insert: {
              source: scienceMentionSourceName,
              ref: candidate.value,
              appearance: 'file' as const,
              label: payload.label,
              clipboardText: `@[${payload.label}]`,
            },
          };
        },
        codec: {
          clipboardText(raw) {
            const payload = parsePick(raw);
            return payload && payload.kind === 'item'
              ? `@[${payload.label}]`
              : '@材料科研';
          },
          async serialize(raw, signal) {
            const payload = parsePick(raw);
            if (
              !payload ||
              payload.kind !== 'item' ||
              payload.unavailable ||
              payload.documentId !== documentId
            )
              throw new Error('材料科研引用不可用');
            const mounted = native.sidebarRight.mounted.getSnapshot();
            if (mounted !== undefined && mounted !== payload.sessionId)
              throw new Error('当前对话已切换，请重新选择材料科研引用');
            const view = activeViewForSession(payload.sessionId);
            if (!view) throw new Error('当前员工会话不可用');
            const pack = await resolveAuthorizedPack(view, signal, true);
            if (!pack || pack.volumeHealth === 'degraded_missing_disk') {
              const entries = pack ? buildScienceCatalogEntries(pack) : [];
              const target = entries.find(
                (entry) =>
                  entry.itemKind === payload.itemKind &&
                  entry.itemId === payload.itemId,
              );
              if (!pack || target?.requiresLocalVolume !== false)
                throw new Error('当前员工已停用材料科研行业包或环境盘未就绪');
            }
            return `\n${encodeScienceMention({
              packId: payload.packId,
              packVersion: payload.packVersion,
              releaseDigest: payload.releaseDigest,
              itemKind: payload.itemKind,
              itemId: payload.itemId,
              label: payload.label,
            })}\n`;
          },
        },
      }),
    );

    native.effect(() => () => {
      offSelection();
      offDirectory();
      offPackChanges();
      readAuthority?.removeEventListener('abort', onReadAuthorityAbort);
      lifetime.abort();
    });
  });
}
