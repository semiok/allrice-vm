import { isTeamReturnVocationalToolName } from '../account-delegation-wire.js';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type { GenerateOptions, HarnessError } from '@deepseek-ai/dsh-llm';
import type * as NativeScope from '@deepseek-ai/dsh-scope';
import type { ShellExecutor } from '@deepseek-ai/dsh-shell';
import type { renderSkillContent } from '@deepseek-ai/dsh-skill';
import type { ToolArgsError, ToolDefinition } from '@deepseek-ai/dsh-tools';
import { DEntryDelegationToolName } from '../account-delegation-wire.js';
import type { NativeWebModelAdapter } from '../launch.js';
import {
  accountEmployeeDispatchTools,
  accountEmployeeToolUnavailable as unavailable,
} from './native-proof.js';
import { refreshVocationalPolicy } from './vocational-policy.js';
import type { ScheduleListFormat } from './schedule-policy.js';

export type ShellExecutorClass = abstract new (ctx: Context) => ShellExecutor;
export type CordisPlugin = Parameters<Context['plugin']>[0];

export type PreparedVocationalTools = readonly string[] | 'projection';

export type VocationalRegistration = {
  definition(agent: Agent, name: string): ToolDefinition | undefined;
  definitions(agent: Agent): readonly ToolDefinition[];
  refresh(
    agent: Agent,
    signal: AbortSignal,
    prepared?: PreparedVocationalTools,
  ): Promise<boolean>;
};

const scheduleTools = [
  'schedule_create',
  'schedule_list',
  'schedule_edit',
] as const;
const nativeScheduleTools = [...scheduleTools, 'schedule_view'] as const;
const nativeTools = [
  ['@deepseek-ai/dsh-tool-bash', ['bash']],
  ['@deepseek-ai/dsh-tool-todo', ['todo_write']],
  ['@deepseek-ai/dsh-tool-skill', ['skill']],
  ['@deepseek-ai/dsh-tool-schedule', nativeScheduleTools],
  ['@deepseek-ai/dsh-tool-web', ['web_search']],
  ['@deepseek-ai/dsh-tool-present', ['present']],
] as const;
const subagentTools = [
  ['@deepseek-ai/dsh-tool-subagent', ['subagent']],
  [
    '@deepseek-ai/dsh-tool-subagent-control',
    ['send_message', 'interrupt_agent', 'list_agents'],
  ],
] as const;
// DSH rc.2 gateway restricts forwarded interactive question answers to owner
// Peers (`dsh-api-gateway` GW:965/1011). Account workbench Peers are non-owner
// `allrice-d-entry` principals and the Worker owner runs with
// `interactions:'none'`, so `ctx.userQuestions` tools (`ask_user_question` and
// `exit_plan_mode`) have no interactive answer channel. Keep both withheld
// packages in `managedToolPackages` so `hostControls` strips them from stock
// presets (including nested `cordis:group` entries) rather than letting presets
// mount them directly.
const withheldToolPackages = [
  ['@deepseek-ai/dsh-tool-ask-user', ['ask_user_question']],
  ['@deepseek-ai/dsh-plan-mode', ['exit_plan_mode']],
] as const;
const mountedToolPackages = [...nativeTools, ...subagentTools];
const managedToolPackages = [...mountedToolPackages, ...withheldToolPackages];
const blockedPresetTools = new Set([
  '@deepseek-ai/dsh-tool-agent-team',
  '@deepseek-ai/dsh-tool-cordis',
  '@deepseek-ai/dsh-plugin-manager/tools',
  '@deepseek-ai/dsh-tool-cua',
]);
type NativeToolPackage = (typeof mountedToolPackages)[number][0];
export const isSubagentTool = (name: string) =>
  subagentTools.some(([, names]) => names.some((known) => known === name));
export const requiresRootAgent = (name: string) =>
  name === 'web_search' ||
  name === 'materials_project_query' ||
  name === 'present' ||
  name === DEntryDelegationToolName ||
  scheduleTools.some((tool) => tool === name);

type PresetPluginRow = PresetDefinition['plugins'][number];

function isGroupPluginRow(row: PresetPluginRow): boolean {
  return (
    row.name === 'cordis:group' ||
    row.name === '@deepseek-ai/cordis-plugin-group' ||
    (row as { group?: boolean }).group === true
  );
}

function findManagedPlugin(
  rows: readonly PresetPluginRow[],
  pkg: string,
): PresetPluginRow | undefined {
  for (const row of rows) {
    if ((row as { disabled?: boolean }).disabled === true) continue;
    if (row.name === pkg) return row;
    if (isGroupPluginRow(row) && Array.isArray(row.config)) {
      const nested = findManagedPlugin(row.config, pkg);
      if (nested) return nested;
    }
  }
  return undefined;
}

export function accountEmployeePresetTools(
  plugins: PresetDefinition['plugins'],
) {
  // The account composition mounts the admitted subset once and withholds
  // interactive question packages (`ask_user_question`, `exit_plan_mode`). A
  // preset may still provide context and other capabilities, but cannot shadow
  // or re-mount this managed set.
  function hostControls(rows: readonly PresetPluginRow[]): PresetPluginRow[] {
    return rows
      .filter(
        ({ name }) =>
          !managedToolPackages.some(([pkg]) => name === pkg) &&
          !blockedPresetTools.has(name) &&
          // The stock file tools use the preset filesystem, and read
          // registration also directs the model away from managed Bash.
          name !== '@deepseek-ai/dsh-tool-fs' &&
          name !== '@deepseek-ai/dsh-tool-fs-search',
      )
      .map((row) =>
        isGroupPluginRow(row) && Array.isArray(row.config)
          ? { ...row, config: hostControls(row.config) }
          : row,
      );
  }
  return hostControls(plugins);
}

export type AccountEmployeeToolModules = {
  shell: ShellExecutorClass;
  HarnessError: typeof HarnessError;
  ToolArgsError: typeof ToolArgsError;
  renderSkillContent: typeof renderSkillContent;
  scheduleList: ScheduleListFormat;
  delegationDepthOf(agent: Agent): number;
  tools: ReadonlyMap<NativeToolPackage, CordisPlugin>;
};

export async function loadAccountEmployeeToolModules(
  cliPath: string,
  webSearchEnabled = false,
): Promise<AccountEmployeeToolModules> {
  const cliRequire = createRequire(cliPath);
  const webRequire = createRequire(
    cliRequire.resolve('@deepseek-ai/dsh-web-app/package.json'),
  );
  const baseRequire = createRequire(
    cliRequire.resolve('@deepseek-ai/dsh-base/package.json'),
  );
  const shellRequire = createRequire(
    baseRequire.resolve('@deepseek-ai/dsh-bash-sandbox'),
  );
  const shell = (
    await import(
      pathToFileURL(shellRequire.resolve('@deepseek-ai/dsh-shell')).href
    )
  ).default as ShellExecutorClass;
  const tools = new Map<NativeToolPackage, CordisPlugin>();
  for (const [name] of mountedToolPackages) {
    if (name === '@deepseek-ai/dsh-tool-web' && !webSearchEnabled) continue;
    const pkg = pathToFileURL(webRequire.resolve(name)).href;
    tools.set(name, (await import(pkg)) as CordisPlugin);
  }
  // The copied Guest control module has no DSH packages in its ancestors.
  // Resolve helpers from the same packages as the sealed native tools.
  const scheduleRequire = createRequire(
    webRequire.resolve('@deepseek-ai/dsh-tool-schedule'),
  );
  const skillRequire = createRequire(
    webRequire.resolve('@deepseek-ai/dsh-tool-skill'),
  );
  const toolModule = skillRequire.resolve('@deepseek-ai/dsh-tools');
  const toolRequire = createRequire(toolModule);
  const [
    { delegationDepthOf },
    { HarnessError },
    { ToolArgsError },
    { renderSkillContent },
    scheduleList,
  ] = await Promise.all([
    import(
      pathToFileURL(scheduleRequire.resolve('@deepseek-ai/dsh-subagent')).href
    ) as Promise<Pick<AccountEmployeeToolModules, 'delegationDepthOf'>>,
    import(
      pathToFileURL(toolRequire.resolve('@deepseek-ai/dsh-llm')).href
    ) as Promise<Pick<AccountEmployeeToolModules, 'HarnessError'>>,
    import(pathToFileURL(toolModule).href) as Promise<
      Pick<AccountEmployeeToolModules, 'ToolArgsError'>
    >,
    import(
      pathToFileURL(skillRequire.resolve('@deepseek-ai/dsh-skill')).href
    ) as Promise<Pick<AccountEmployeeToolModules, 'renderSkillContent'>>,
    import(
      pathToFileURL(scheduleRequire.resolve('@deepseek-ai/dsh-schedule')).href
    ) as Promise<ScheduleListFormat>,
  ]);
  if (
    typeof delegationDepthOf !== 'function' ||
    typeof HarnessError !== 'function' ||
    typeof ToolArgsError !== 'function' ||
    typeof renderSkillContent !== 'function' ||
    typeof scheduleList.formatScheduleLocalTime !== 'function'
  )
    throw Error(unavailable);
  return {
    shell,
    tools,
    delegationDepthOf,
    HarnessError,
    ToolArgsError,
    renderSkillContent,
    scheduleList,
  };
}

const computerUseTools = [
  'cua',
  'cua_run_code',
  'cua_get_api_reference',
  'cua_reset',
];

export function createAccountEmployeeToolRegistry(ctx: Context) {
  const withheldNames = [...computerUseTools, 'schedule_view', 'wait_agent'];
  function assertNoComputerUseTool() {
    if (computerUseTools.some((name) => ctx.tools.get(name)))
      throw Error(unavailable);
  }
  assertNoComputerUseTool();
  ctx.tools.guard(({ name }) =>
    withheldNames.includes(name) ? unavailable : undefined,
  );
  ctx.on(
    'agent/created',
    ({ agent }) => {
      agent.ctx.tools.restrict({ deny: withheldNames });
      return undefined;
    },
    { global: true },
  );
  const admitted = new Map<string, ToolDefinition>();
  const subagentDefinitions = new Map<string, ToolDefinition>();
  const memoryNames = [
    'mcp__allrice__memory_read',
    'mcp__allrice__memory_remember',
  ];
  const dynamicAdmittedNames = [...memoryNames, 'materials_project_query'];
  ctx.on(
    'tools/change',
    () => {
      assertNoComputerUseTool();
      for (const name of dynamicAdmittedNames) {
        const definition = admitted.get(name);
        if (definition && ctx.tools.get(name) !== definition)
          admitted.delete(name);
      }
    },
    { global: true },
  );
  async function mountTools(input: {
    modules: AccountEmployeeToolModules;
    plugins: PresetDefinition['plugins'];
    webSearchEnabled?: boolean;
    subagents: boolean;
  }) {
    async function mount(
      scope: Context,
      pkg: NativeToolPackage,
      names: readonly string[],
      definitions = admitted,
    ) {
      const plugin = input.modules.tools.get(pkg);
      const source = findManagedPlugin(input.plugins, pkg);
      const subagent = subagentTools.some(([name]) => name === pkg);
      if (
        !plugin ||
        (!source && !subagent) ||
        names.some((name) => ctx.tools.get(name))
      )
        throw Error(unavailable);
      const config =
        pkg === '@deepseek-ai/dsh-tool-bash'
          ? {
              ...source?.config,
              enableRunInBackground: false,
              promoteOnTimeout: false,
            }
          : pkg === '@deepseek-ai/dsh-tool-web'
            ? { ...source?.config, search: true, fetch: false }
            : pkg === '@deepseek-ai/dsh-tool-subagent'
              ? { provider: 'spawn', toolName: 'subagent', maxDepth: 1 }
              : source?.config;
      await scope
        .plugin(
          plugin,
          // RC.4 honors the stock preset's interrupt: false. The account
          // role already admits interrupt_agent through its direct-child gate.
          pkg === '@deepseek-ai/dsh-tool-subagent-control'
            ? { ...config, interrupt: true }
            : config,
        )
        .await();
      for (const name of names) {
        const actual = ctx.tools.get(name);
        if (!actual) throw Error(unavailable);
        // DSH registers view alongside its existing management tools. Keep
        // the model on the admitted catalog, with no new read surface.
        if (name === 'schedule_view') continue;
        definitions.set(name, actual);
      }
      scope.effect(() => () => {
        for (const name of names) definitions.delete(name);
      });
    }
    for (const [pkg, names] of nativeTools) {
      if (pkg === '@deepseek-ai/dsh-tool-web' && !input.webSearchEnabled)
        continue;
      if (
        pkg === '@deepseek-ai/dsh-tool-present' &&
        !findManagedPlugin(input.plugins, pkg)
      )
        continue;
      if (pkg === '@deepseek-ai/dsh-tool-schedule') {
        // Its native service follows account-ready publication. Keep rc.2's
        // dynamic service subscription so the dependency cannot deadlock startup.
        ctx.inject(['schedule'], (scope) => mount(scope, pkg, names));
      } else await mount(ctx, pkg, names);
    }
    if (input.subagents)
      for (const [pkg, names] of subagentTools)
        await mount(ctx, pkg, names, subagentDefinitions);
  }
  function admitMemoryTools(tools: readonly ToolDefinition[]) {
    if (
      tools.length !== memoryNames.length ||
      memoryNames.some((name, index) => {
        const definition = tools[index];
        return (
          definition?.name !== name ||
          ctx.tools.get(name) !== definition ||
          admitted.get(name) === definition
        );
      })
    )
      throw Error(unavailable);
    for (const tool of tools) admitted.set(tool.name, tool);
  }
  function admitScienceProxyTool(tool: ToolDefinition) {
    if (
      tool?.name !== 'materials_project_query' ||
      ctx.tools.get('materials_project_query') !== tool ||
      admitted.get('materials_project_query') === tool
    )
      throw Error(unavailable);
    admitted.set(tool.name, tool);
  }
  return {
    admitted,
    subagentDefinitions,
    mountTools,
    admitMemoryTools,
    admitScienceProxyTool,
    hasManagedWebSearch() {
      const definition = admitted.get('web_search');
      return (
        definition !== undefined && ctx.tools.get('web_search') === definition
      );
    },
    hasScienceProxy() {
      const definition = admitted.get('materials_project_query');
      return (
        definition !== undefined &&
        ctx.tools.get('materials_project_query') === definition
      );
    },
  };
}

export function createAccountVocationalTools(
  ctx: Context,
  cliPath: string,
  lifetime: AbortSignal,
  readAllowed: (
    agent: Agent,
    signal: AbortSignal,
    mode?: 'projection',
  ) => Promise<unknown>,
) {
  type Tool = NonNullable<NativeWebModelAdapter['vocationalTools']>[number];
  const catalog = new Map<string, Tool>();
  const scopeDisposals = new Set<Promise<void>>();
  let mountVocational:
    | ((
        agent: Agent,
        tool: Tool,
      ) => {
        definition: ToolDefinition;
        dispose(): void;
      })
    | undefined;
  const vocational = new Map<
    Agent,
    Map<string, ReturnType<NonNullable<typeof mountVocational>>>
  >();
  const reads = new WeakMap<Agent, { issued: number; applied: number }>();
  const disposed = new WeakSet<Agent>();
  function releaseVocational(agent: Agent) {
    const tools = vocational.get(agent);
    vocational.delete(agent);
    for (const tool of tools?.values() ?? []) tool.dispose();
  }
  ctx.on('agent/disposed', ({ agent }) => {
    disposed.add(agent);
    releaseVocational(agent);
  });
  async function refreshVocational(
    agent: Agent,
    signal: AbortSignal,
    prepared?: PreparedVocationalTools,
  ) {
    const mount = mountVocational;
    if (!mount) return { changed: false, names: new Set<string>() };
    if (disposed.has(agent)) throw Error(unavailable);
    let order = reads.get(agent);
    if (!order) {
      order = { issued: 0, applied: 0 };
      reads.set(agent, order);
    }
    const sequence = ++order.issued;
    const ownsMount = () => mountVocational === mount && !disposed.has(agent);
    let allowed: string[];
    try {
      const accessible =
        prepared === undefined || prepared === 'projection'
          ? await readAllowed(agent, signal, prepared)
          : prepared;
      signal.throwIfAborted();
      if (
        !Array.isArray(accessible) ||
        !accessible.every(
          (ref: unknown): ref is string =>
            typeof ref === 'string' && catalog.has(ref),
        )
      )
        throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      allowed = accessible;
    } catch (error) {
      const explicitlyRevoked =
        lifetime.aborted ||
        (error instanceof Error &&
          (error.message === 'D_ENTRY_ACCOUNT_GUEST_REVOKED' ||
            error.message === 'PRINCIPAL_EMPLOYEE_SESSION_DENIED'));
      if (explicitlyRevoked && ownsMount() && sequence >= order.applied) {
        order.applied = sequence;
        releaseVocational(agent);
      }
      throw error;
    }
    lifetime.throwIfAborted();
    if (!ownsMount()) throw Error(unavailable);
    const desired = new Set(allowed.map((ref) => catalog.get(ref)!.name));
    if (sequence < order.applied) return { changed: false, names: desired };
    order.applied = sequence;
    const tools = vocational.get(agent) ?? new Map();
    vocational.set(agent, tools);
    let changed = false;
    for (const [name, tool] of tools) {
      if (desired.has(name)) continue;
      tools.delete(name);
      tool.dispose();
      changed = true;
    }
    for (const ref of allowed) {
      const tool = catalog.get(ref)!;
      if (tools.has(tool.name)) continue;
      tools.set(tool.name, mount(agent, tool));
      changed = true;
    }
    return { changed, names: desired };
  }
  const vocationalRegistration = {
    definition(agent: Agent, name: string) {
      return vocational.get(agent)?.get(name)?.definition;
    },
    definitions(agent: Agent) {
      return [...(vocational.get(agent)?.values() ?? [])].map(
        ({ definition }) => definition,
      );
    },
    async refresh(
      agent: Agent,
      signal: AbortSignal,
      prepared?: PreparedVocationalTools,
    ) {
      return (await refreshVocational(agent, signal, prepared)).changed;
    },
  };
  ctx.on(
    'agent/created',
    async ({ agent, source, signal }) => {
      if (
        mountVocational &&
        catalog.size &&
        !agent.session.header.parentSession &&
        source !== 'startup'
      ) {
        // A fresh Agent is announced before the Worker commits its A1 root.
        // First-prompt preparation mounts its tools after that commit. Restore
        // existing roots here before RC.4 captures their native ToolStep.
        const active = AbortSignal.any([lifetime, ...(signal ? [signal] : [])]);
        await refreshVocationalPolicy(
          vocationalRegistration,
          agent,
          active,
          'projection',
        );
      }
      return undefined;
    },
    { global: true },
  );
  return {
    registration: vocationalRegistration,
    tools: {
      setVocationalTools(
        definitions: readonly Tool[],
        wrap: (definition: ToolDefinition, version: string) => ToolDefinition,
      ) {
        if (mountVocational) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        for (const definition of definitions)
          catalog.set(definition.ref, definition);
        const cli = createRequire(cliPath);
        const initialize = async () => {
          const sdk = createRequire(
            cli.resolve('@deepseek-ai/dsh-sdk-minimal/package.json'),
          );
          const toolPackage = createRequire(
            sdk.resolve('@deepseek-ai/dsh-tools'),
          );
          const scopes: typeof NativeScope = await import(
            pathToFileURL(toolPackage.resolve('@deepseek-ai/dsh-scope')).href
          );
          lifetime.throwIfAborted();
          mountVocational = (agent, tool) => {
            const scope = scopes.createScope(ctx, agent);
            const definition = wrap(
              {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
                output: {
                  schema: { type: 'string' },
                  render: (_ctx, output) => [
                    { type: 'text', text: String(output) },
                  ],
                },
                async execute() {
                  throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
                },
              },
              tool.version,
            );
            const remove = scope.ctx.tools.register(definition);
            return {
              definition,
              dispose() {
                remove();
                const done = scope.dispose();
                scopeDisposals.add(done);
                void done
                  .finally(() => scopeDisposals.delete(done))
                  .catch(() => {});
              },
            };
          };
        };
        return initialize().then(() => async () => {
          mountVocational = undefined;
          for (const agent of vocational.keys()) releaseVocational(agent);
          catalog.clear();
          await Promise.all(scopeDisposals);
        });
      },
      async prepareVocationalModelRequest(
        request: GenerateOptions,
        eligible: boolean | 'team-return',
        active?: AbortSignal,
      ) {
        const names = new Set([...catalog.values()].map(({ name }) => name));
        if (!names.size) return request;
        const scopes = request.sessionId && ctx.agents.get(request.sessionId);
        let announced = accountEmployeeDispatchTools(request).filter(
          ({ name }) =>
            names.has(name) &&
            (eligible !== 'team-return' ||
              isTeamReturnVocationalToolName(name)),
        );
        if (announced.length && !request.purpose && eligible) {
          if (!scopes || !request.signal)
            throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
          const current = await refreshVocational(
            scopes,
            active ?? request.signal,
            eligible === 'team-return' ? 'projection' : undefined,
          );
          if (eligible === 'team-return')
            announced = announced.filter(({ name }) => current.names.has(name));
          if (
            announced.some(({ name, description, parameters }) => {
              const definition = vocationalRegistration.definition(
                scopes,
                name,
              );
              return (
                !current.names.has(name) ||
                !definition ||
                definition.description !== description ||
                !isDeepStrictEqual(definition.parameters, parameters)
              );
            })
          )
            throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        }
        const allowed = request.purpose || !eligible ? [] : announced;
        const keep = ({ name }: { name: string }) => !names.has(name);
        const messages = request.messages.flatMap(
          (message): GenerateOptions['messages'] => {
            if (
              message.role !== 'developer' ||
              message.source.kind !== 'tool-registry'
            )
              return [message];
            const content = message.content.filter(
              (block) =>
                (block.type !== 'tool-addition' &&
                  block.type !== 'tool-removal') ||
                !names.has(block.toolName),
            );
            return content.length ? [{ ...message, content }] : [];
          },
        );
        const history = request.toolHistory;
        return {
          ...request,
          messages,
          ...(request.tools && {
            tools: [...request.tools.filter(keep), ...allowed],
          }),
          ...(history && {
            toolHistory: {
              tools: [...history.tools.filter(keep), ...allowed],
              updates: history.updates
                .filter(({ messageId }) =>
                  messages.some(({ id }) => id === messageId),
                )
                .map((update) => ({
                  ...update,
                  additions: update.additions.filter(keep),
                })),
            },
          }),
        };
      },
    },
  };
}
