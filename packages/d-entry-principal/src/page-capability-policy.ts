import { accountPresentationMutationArgs } from '@allrice/contracts';
import { z } from 'zod';

export type SensitivePageCapability =
  | 'native-identity'
  | 'plugin-management'
  | 'runtime-upgrade'
  | 'platform-settings'
  | 'provider-configuration'
  | 'session-reading';

type Method = Readonly<{
  namespace: string;
  method: string;
  service: string;
}>;

/** The employee command menu keeps the native file/model clients and gates
 * Host commands behind explicit authorization (e.g. Goal). Unapproved Host
 * commands such as /plan and /compact stay closed on both list and execute. */
const employeeCommands = new Set(['file', 'model']);

const commandRows = z.array(z.record(z.string(), z.unknown()));

export function projectEmployeePageCatalog(
  endpoint: string,
  result: unknown,
  goalCommandAvailable = false,
) {
  return endpoint === 'commands/list'
    ? commandRows
        .parse(result)
        .filter(
          ({ name }) =>
            typeof name === 'string' &&
            (employeeCommands.has(name) ||
              (goalCommandAvailable && name === 'goal')),
        )
    : result;
}

type Configuration = Readonly<{
  args: Readonly<Record<string, unknown>>;
  providerSettings: ReadonlySet<string> | undefined;
  pluginSettings?: ReadonlySet<string>;
}>;

type ProfileEntry = { entry: { options: { id: string; name: string } } };

export function pageSettingsNamespaces(
  entries: Iterable<ProfileEntry>,
  providers: readonly { settingsNs: string }[] | undefined,
) {
  const providerSettings =
    providers && new Set(providers.map(({ settingsNs }) => settingsNs));
  const pluginSettings = new Set<string>();
  for (const {
    entry: { options },
  } of entries) {
    if (options.name === '@deepseek-ai/dsh-agent-default-model')
      providerSettings?.add(options.id);
    if (
      options.name === '@deepseek-ai/dsh-plugin-market' ||
      options.name === '@deepseek-ai/dsh-plugin-manager' ||
      options.name === '@deepseek-ai/dsh-permission-presets'
    )
      pluginSettings.add(options.id);
  }
  return { providerSettings, pluginSettings };
}

const authentication = new Set([
  'account',
  'accountController',
  'auth',
  'authentication',
  'pairing',
  'remoteAccess',
  'tokenIssuer',
]);
const pluginManagement = new Set(['pluginManager']);
const pluginInventory = new Set([
  'listBundles',
  'listPlugins',
  'listVersionExemptions',
  'registries',
]);
const pluginMarket = new Set(['pluginMarket']);
const pluginInstallation = new Set([
  'actionCards',
  'pluginRecommendations',
  'pluginRegistryProbe',
]);
const dynamicPlugins = new Set(['dynamicCordisRunner']);
const runtimeUpgrade = new Set(['runtimeUpgrade', 'updater', 'dshUpdater']);
const credentialManagement = new Set(['credentials', 'credentialsController']);
const filePreview = new Set([
  'workspaceFiles',
  'officeToPdf',
  'officeKit',
  'desktopFiles',
]);
const sessionReading = new Set(['sessionStatus']);
const unmanagedHistory = new Set([
  'page',
  'wait',
  'state',
  'observeEvent',
  'observeProjections',
  'observeState',
]);

// Page dispatch can run on an owner Peer. Each admitted method must use the
// page scope, tenant publication checks and the exact generated payload codec.
const pageNativeMethods = new Set([
  'agentPresets/list',
  'agentPresets/read',
  'commands/execute',
  'commands/list',
  'directoryPicker/createDirectory',
  'directoryPicker/list',
  'directoryPicker/pick',
  'dynamicCordisRunner/inventory',
  'fileReferences/list',
  'fileUploads/upload',
  'goals/get',
  'job/kill',
  'job/list',
  'llm/listConfigurableProviders',
  'llm/listProviders',
  'models/catalog',
  'permissionPresets/catalog',
  'pluginInventory/list',
  'pluginManager/listBundles',
  'pluginManager/listPlugins',
  'pluginManager/listVersionExemptions',
  'pluginManager/registries',
  'pluginMarket/listIndexes',
  'pluginMarket/search',
  'remoteAccess/follow',
  'session/attachment',
  'session/cancel',
  'session/control',
  'session/create',
  'session/events',
  'session/follow',
  'session/fork',
  'session/list',
  'session/projections',
  'session/prompt',
  'session/rename',
  'session/search',
  'session/selectModel',
  'session/updateQueue',
  'sessionReferenceResolver/candidates',
  'settings/describe',
  'settings/mutate',
  'settings/replace',
  'settings/update',
  'skills/list',
  'terminal/attach',
  'terminal/close',
  'terminal/create',
  'terminal/environment',
  'terminal/list',
  'terminal/rename',
  'terminal/retain',
  'terminal/shells',
  'userQuestions/answer',
  'userQuestions/attachWait',
  'workspace/follow',
  'workspace/insertSessionBefore',
  'workspace/pinSession',
  'workspace/unpinSession',
]);

export function isPageNativeMethod(endpoint: string) {
  return pageNativeMethods.has(endpoint);
}

const personalSettings = new Set(['appearance', 'general', 'locale']);

function inCategory(endpoint: Method, values: ReadonlySet<string>) {
  return values.has(endpoint.namespace) || values.has(endpoint.service);
}

/** The sealed file preview controllers remain unavailable on the page. */
export function isRetainedPageRestriction(endpoint: Method) {
  return inCategory(endpoint, filePreview);
}

/** A category rule for generated DSH methods. */
export function sensitivePageCapability(
  endpoint: Method,
  configuration?: Configuration,
): SensitivePageCapability | undefined {
  const { namespace, service, method } = endpoint;
  // The rc.2 gateway explicitly admits each non-owner peer's own access
  // snapshot. It neither pairs a client nor creates credentials.
  if (
    namespace === 'remoteAccess' &&
    service === 'remoteAccess' &&
    method === 'follow'
  ) {
    return;
  }
  if (inCategory(endpoint, authentication)) return 'native-identity';
  if (
    inCategory(endpoint, sessionReading) ||
    (namespace === 'session' && unmanagedHistory.has(method))
  )
    return 'session-reading';
  if (
    (namespace === 'workspace' && method === 'archiveAllSessions') ||
    (namespace === 'schedule' &&
      ['create', 'run', 'deleteInactive', 'view', 'deliveryLimits'].includes(
        method,
      )) ||
    (namespace === 'permissionPresets' && method === 'set') ||
    (namespace === 'agentTeams' && method === 'setEnabled') ||
    (namespace === 'models' && method === 'initializeDefaultModel') ||
    (namespace === 'terminal' && ['watch', 'handBack'].includes(method)) ||
    (namespace === 'subagents' &&
      ['interruptByUser', 'selectModelByUser'].includes(method))
  )
    return 'platform-settings';
  if (
    inCategory(endpoint, pluginInstallation) ||
    (inCategory(endpoint, pluginManagement) && !pluginInventory.has(method)) ||
    (inCategory(endpoint, pluginMarket) &&
      /^(?:set|update|replace|mutate)/u.test(method)) ||
    (inCategory(endpoint, dynamicPlugins) &&
      (method === 'stopFromPanel' ||
        method === 'undefineFromPanel' ||
        /^(?:activate|approve|runHost|resolveRequestRun|settleUserRun)/u.test(
          method,
        )))
  ) {
    return 'plugin-management';
  }
  if (inCategory(endpoint, runtimeUpgrade)) return 'runtime-upgrade';
  if (
    inCategory(endpoint, credentialManagement) ||
    (namespace === 'llm' &&
      /^(?:configure|discover|mutate|register|remove|replace|set|update)/u.test(
        method,
      ))
  ) {
    return 'provider-configuration';
  }

  if (namespace === 'commands' && method === 'execute') {
    const line = configuration?.args.line;
    if (typeof line === 'string' && line.startsWith('/')) {
      // The native protocol sends a slash command here, separate from
      // session/prompt and ordinary text.
      const [name] = line.slice(1).split(/[\t\n\r ]/u, 1);
      if (name && !employeeCommands.has(name)) return 'platform-settings';
    }
  }
  if (namespace === 'session' && method === 'create') {
    const payload = configuration?.args.request;
    if (
      payload &&
      typeof payload === 'object' &&
      'agentPreset' in payload &&
      payload.agentPreset !== undefined &&
      payload.agentPreset !== 'standard'
    )
      return 'platform-settings';
  }

  if (namespace === 'agentPresets' && method === 'select')
    return 'platform-settings';

  // Goal writes need an A4 slot and the A3 owner before any native mutation.
  // The generic page path never issues either.
  if ((namespace === 'goals' || service === 'goals') && method !== 'get')
    return 'platform-settings';

  if (namespace === 'settings' && method === 'openSettingsDocument') {
    return 'platform-settings';
  }

  // Native settings controllers multiplex several independent Config owners.
  // Provider settings are named by the DSH configurable-provider directory.
  if (namespace === 'settings' && /^(?:mutate|replace|update)/u.test(method)) {
    if (!configuration) return 'provider-configuration';
    const ns = configuration.args.ns;
    if (
      ns === 'agent-preset-registry' ||
      (typeof ns === 'string' && configuration.pluginSettings?.has(ns))
    ) {
      return 'platform-settings';
    }
    if (
      !configuration.providerSettings ||
      typeof ns !== 'string' ||
      configuration.providerSettings.has(ns)
    ) {
      return 'provider-configuration';
    }
    if (
      !personalSettings.has(ns) &&
      (method !== 'mutate' ||
        !accountPresentationMutationArgs.safeParse(configuration.args).success)
    ) {
      return 'provider-configuration';
    }
  }
}

export const sensitivePageUpgradeCapability = sensitivePageCapability;

/** Notifications may refresh authorized reads. Platform lifecycle requests,
 * installation output and credential notifications remain managed. */
export function isManagedPageEvent(event: string) {
  const [domain, action] = event.split('/');
  if (!domain || !action) return true;
  if (domain === 'plugin-manager' && action === 'changed') return false;
  if (domain === 'cordis' && /^request-run(?:-|$)/u.test(action)) return true;
  const camel = (value: string) =>
    value.replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase());
  const namespace =
    domain === 'deepseek-account'
      ? 'account'
      : domain === 'cordis'
        ? 'dynamicCordisRunner'
        : camel(domain);
  const method = { namespace, service: namespace, method: camel(action) };
  return isRetainedPageRestriction(method) || !!sensitivePageCapability(method);
}
