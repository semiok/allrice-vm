/**
 * Static descriptions of the DSH calls projected by the workbench. The
 * package and method identify the generated input and result codecs. Host
 * lease, account, resource and publication checks live at their own boundaries.
 */
type Profile = 'workbench' | 'employee-page' | 'scoped-principal';
type Handler =
  | 'session'
  | 'team'
  | 'catalog'
  | 'model'
  | 'schedule'
  | 'terminal'
  | 'presentation';
type Descriptor = Readonly<{
  package: string | null;
  direction: 'request' | 'events';
  mode: 'unary' | 'stream';
  profiles: readonly Profile[];
  handler: Handler;
  browserRead: boolean;
}>;

const workbench = ['workbench', 'employee-page'] as const;
const scoped = ['workbench', 'employee-page', 'scoped-principal'] as const;
const employeePage = ['employee-page'] as const;
const session = '@deepseek-ai/dsh-api-session-controller';
const settings = '@deepseek-ai/dsh-api-settings-controller';

function unary(
  codec: string | null,
  handler: Handler,
  profiles: readonly Profile[],
  browserRead: boolean,
): Descriptor {
  return Object.freeze({
    package: codec,
    direction: 'request',
    mode: 'unary',
    profiles,
    handler,
    browserRead,
  });
}

function stream(
  codec: string | null,
  handler: Handler,
  profiles: readonly Profile[],
  direction: Descriptor['direction'] = 'request',
): Descriptor {
  return Object.freeze({
    package: codec,
    direction,
    mode: 'stream',
    profiles,
    handler,
    browserRead: false,
  });
}

export const dEntryTeamAccessEndpoint = 'allrice-delegation/access';
export const dEntryDraftCatalogEndpoint = 'allrice-draft/model-catalog';

export const dEntryEndpointMetadata = Object.freeze({
  'session/attachment': unary(session, 'session', scoped, true),
  'session/events': unary(session, 'session', scoped, true),
  'session/follow': stream(session, 'session', scoped),
  'session/projections': unary(session, 'session', scoped, true),
  'skills/list': unary(session, 'session', scoped, true),
  'session/prompt': unary(session, 'session', scoped, false),
  'session/updateQueue': unary(session, 'session', scoped, false),
  'session/cancel': unary(session, 'team', scoped, false),
  'session/rename': unary(session, 'session', scoped, false),
  'session/selectModel': unary(session, 'model', scoped, false),
  'session/list': unary(session, 'catalog', scoped, true),
  'models/catalog': unary(settings, 'model', workbench, true),
  'session/control': stream(session, 'catalog', scoped),
  'workspace/follow': stream(
    '@deepseek-ai/dsh-api-workspace-controller',
    'catalog',
    workbench,
  ),
  'remoteAccess/follow': stream(
    '@deepseek-ai/dsh-api-remote-access',
    'catalog',
    scoped,
  ),
  $events: stream(null, 'catalog', scoped, 'events'),
  'settings/describe': unary(settings, 'presentation', workbench, true),
  'settings/read': unary(null, 'presentation', workbench, false),
  'dynamicCordisRunner/inventory': unary(
    '@deepseek-ai/dsh-cordis-host-runner',
    'presentation',
    employeePage,
    true,
  ),
  'commands/list': unary(
    '@deepseek-ai/dsh-commands',
    'presentation',
    workbench,
    true,
  ),
  'agentPresets/list': unary(
    '@deepseek-ai/dsh-agent-preset-registry',
    'catalog',
    workbench,
    true,
  ),
  'permissionPresets/catalog': unary(
    '@deepseek-ai/dsh-permission-presets',
    'presentation',
    employeePage,
    true,
  ),
  'schedule/catalog': unary(
    '@deepseek-ai/dsh-schedule',
    'schedule',
    workbench,
    true,
  ),
  'schedule/history': unary(
    '@deepseek-ai/dsh-schedule',
    'schedule',
    workbench,
    true,
  ),
  'terminal/list': unary(
    '@deepseek-ai/dsh-api-terminal-controller',
    'terminal',
    workbench,
    true,
  ),
  [dEntryTeamAccessEndpoint]: unary(null, 'team', ['workbench'], false),
  [dEntryDraftCatalogEndpoint]: unary(null, 'model', ['workbench'], false),
} satisfies Record<string, Descriptor>);

export type DEntryDescribedEndpoint = keyof typeof dEntryEndpointMetadata;

/** Wire decoding for the typed scoped invocation. The principal still checks
 * access mode and current native resource independently for every call. */
export const dEntryScopedUnaryEndpoints = [
  'session/list',
  'session/attachment',
  'session/events',
  'session/projections',
  'skills/list',
  'session/prompt',
  'session/updateQueue',
  'session/cancel',
  'session/rename',
  'session/selectModel',
] as const satisfies readonly DEntryDescribedEndpoint[];

export function dEntryEndpointDescription(
  endpoint: string,
): Descriptor | undefined {
  return Object.hasOwn(dEntryEndpointMetadata, endpoint)
    ? dEntryEndpointMetadata[endpoint as DEntryDescribedEndpoint]
    : undefined;
}

/** RC.4 reminders describe the entire native Peer. Managed account pages
 * keep their existing authorized activity projections. */
export function isDEntryHostReadingEndpoint(endpoint: unknown): boolean {
  return typeof endpoint === 'string' && endpoint.startsWith('sessionStatus/');
}

/** Browser write-fence classification. Unknown calls take the write path. */
export function isDEntryBrowserRead(endpoint: string): boolean {
  return dEntryEndpointDescription(endpoint)?.browserRead === true;
}
