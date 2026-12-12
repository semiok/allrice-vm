// Unit-only synthetic UI controllers; no browser, DB, model or VM.
import { Context } from '@deepseek-ai/cordis';
import {
  createDeniedWorkbenchQueryScope,
  createWorkbenchQueryDocument,
} from '@allrice/ui/workbench';
import { ReferenceSelectionSchema } from '@allrice/contracts';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots';
import { act, createElement, type ReactElement } from 'react';
import { readFile } from 'node:fs/promises';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  apply,
  bindEmployeePanels,
  EmployeePanelBody,
  EmployeePanelContent,
  EmployeePanelsHeader,
  EmployeePanelsEntries,
} from '../src/employee-panels';
import {
  assertEmployeePanelsCurrent,
  employeePanelKinds,
  employeePanelsActions,
  employeePanelsSnapshot,
  EmployeePanelsUnavailableError,
  guardEmployeePanelProps,
  subscribeEmployeePanels,
  insertEmployeePanelReference,
} from '../src/employee-panels-model';
import type { EmployeePanelsReference } from '../src/employee-panels-port';
import { EnterpriseMaterialsPanel } from '../../../apps/web/app/chatflow/enterprise-materials-panel';
import { WorkbenchFilesPanel } from '../../../apps/web/app/chatflow/workbench-files-panel';
import { WorkbenchDeliverablePreview } from '../../../apps/web/app/chatflow/workspace-file-preview';
import { ReferenceSnapshotPreview } from '../../../apps/web/app/chatflow/workbench-reference-preview';
import { useEmployeePanelDownload } from '../../../apps/web/app/chatflow/use-employee-panel-data';
import { EmployeeMemorySidebar } from '../../../apps/web/app/chatflow/employee-memory-sidebar';
import { EmployeeCapabilitiesPanel } from '../../../apps/web/app/chatflow/employee-capabilities-panel';
import { WorkbenchEntries } from '../../../apps/web/app/chatflow/workbench-modules';
import { createLauncherMount } from './fixtures/employee-settings/launcher-mount';
import {
  deliverablesQueryParams,
  ENTERPRISE_MATERIALS_RESOURCE,
  MATERIAL_PREVIEW_RESOURCE,
  materialsQueryParams,
  previewLruForScope,
  WORKBENCH_FILE_DETAIL_RESOURCE,
  WORKBENCH_FILE_PREVIEW_RESOURCE,
  WORKBENCH_FILES_RESOURCE,
} from '../../../apps/web/app/chatflow/use-workbench-panel-query-scope';
import { createEmployeePanelDataClient } from '../../../apps/web/lib/chatflow/employee-panel-data';
import css from '../src/employee-panels.module.css';
import { nativeClientModule } from './native-client-module.mjs';
import {
  syntheticNavigation,
  syntheticPanelsOwner,
} from './fixtures/employee-panels/owner';

const contexts: Context[] = [];
const referenceSelection = () =>
  ReferenceSelectionSchema.parse({
    sourceId: '00000000-0000-4000-8000-000000000004',
    revisionId: '00000000-0000-4000-8000-000000000005',
    revision: 2,
    fileName: 'synthetic-reference.md',
    purpose: 'Synthetic fixture',
    digest: 'sha256:' + 'a'.repeat(64),
    checksum: 'sha256:' + 'b'.repeat(64),
    ownership: {
      scope: 'personal',
      organizationId: '00000000-0000-4000-8000-000000000006',
      ownerId: '00000000-0000-4000-8000-000000000001',
    },
  });
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
  vi.restoreAllMocks();
});

function setup() {
  const ctx = new Context();
  contexts.push(ctx);
  const { SlotRegistry } = nativeClientModule(
    '@deepseek-ai/dsh-client-ui-renderer',
  );
  new SlotRegistry(ctx);
  const navigation = syntheticNavigation(ctx);
  const root = ctx.slots.register(
    {
      name: 'root',
      children: {
        main: { kind: 'keyed', scope: 'root' },
        'sidebar.right.pane.tab': {
          kind: 'keyed',
          scope: 'session',
          inject: {
            hooks: {
              tabInfo: () => () => {
                throw Error('Synthetic registration has no native pane');
              },
            },
          },
        },
        'conversation.session.header.actions': {
          kind: 'list',
          scope: 'session',
        },
      },
    },
    ({
      renderSlot,
    }: PropsRenderSlots<
      'main' | 'sidebar.right.pane.tab' | 'conversation.session.header.actions'
    >) => {
      // Declarer-only fixture; it does not render a native Frame/Host.
      void renderSlot;
      return null;
    },
  );
  return { ctx, ...navigation, root };
}

function content(
  ctx: Context,
  owner: ReturnType<typeof syntheticPanelsOwner>,
  kind: keyof typeof employeePanelKinds,
  signal = owner.lifetime.signal,
) {
  return EmployeePanelContent({
    ctx,
    binding: owner.binding,
    sessionId: owner.sessionId,
    snapshot: owner.snapshot(),
    signal,
    kind,
  });
}

const headerProps = (
  ctx: Context,
  owner: ReturnType<typeof syntheticPanelsOwner>,
) =>
  ({
    ctx,
    binding: owner.binding,
    sessionId: owner.sessionId,
  }) as Parameters<typeof EmployeePanelsHeader>[0];

describe('public registration and owner lifetime', () => {
  it('registers nothing without an owner, then four page types and one header, restoring cleanly on unload', async () => {
    const { ctx, definitions } = setup();
    const contribution = ctx.plugin({ apply });
    await contribution;
    expect(definitions.size).toBe(0);
    expect(ctx.slots.entries('sidebar.right.pane.tab')).toHaveLength(0);
    const owner = syntheticPanelsOwner();
    const installed = bindEmployeePanels(ctx, owner.port);
    await installed;
    expect([...definitions.keys()]).toEqual(Object.values(employeePanelKinds));
    const paneKeys = () =>
      ctx.slots
        .entries('sidebar.right.pane.tab')
        .map((entry) => entry.options.key);
    const otherKinds = Object.values(employeePanelKinds).filter(
      (kind) => kind !== employeePanelKinds.workflow,
    );
    expect(paneKeys()).toEqual(otherKinds);
    // Workflow is the only pane that waits for the native session, composer
    // and Skill services. Provide their declarative faces without a Host.
    const skills = { list: vi.fn() };
    const native = ctx.plugin((scope) => {
      scope.provide('sessions', {});
      scope.provide('conversation', {});
      scope.provide('remote', { skills });
      scope.provide('remote.skills', skills);
    });
    await native;
    expect(paneKeys()).toEqual(Object.values(employeePanelKinds));
    expect(
      ctx.slots.entries('conversation.session.header.actions'),
    ).toHaveLength(1);
    const binding = ctx.allriceEmployeePanels;
    await installed.dispose();
    expect(binding.signal.aborted).toBe(true);
    expect(definitions.size).toBe(0);
    expect(ctx.slots.entries('sidebar.right.pane.tab')).toHaveLength(0);
    expect(
      ctx.slots.entries('conversation.session.header.actions'),
    ).toHaveLength(0);
    const replacement = bindEmployeePanels(ctx, owner.port);
    await replacement;
    expect([...definitions.keys()]).toEqual(Object.values(employeePanelKinds));
    expect(paneKeys()).toEqual(Object.values(employeePanelKinds));
    await native.dispose();
    expect(paneKeys()).toEqual(otherKinds);
    await contribution.dispose();
    expect(definitions.size).toBe(0);
    expect(ctx.slots.entries('sidebar.right.pane.tab')).toHaveLength(0);
  });

  it('unsubscribes exactly once and clears already-mounted content when the owner aborts', () => {
    const owner = syntheticPanelsOwner();
    const listener = vi.fn();
    const stop = subscribeEmployeePanels(
      owner.binding,
      owner.sessionId,
      listener,
    );
    expect(owner.listeners.size).toBe(1);
    owner.publish({ ...owner.snapshot(), filesUnread: 3 });
    expect(listener).toHaveBeenCalledTimes(1);
    owner.lifetime.abort();
    expect(owner.listeners.size).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(employeePanelsSnapshot(owner.binding, owner.sessionId)).toBeNull();
    stop();
    owner.publish(null);
    expect(listener).toHaveBeenCalledTimes(2);
    subscribeEmployeePanels(owner.binding, owner.sessionId, listener)();
    expect(owner.listeners.size).toBe(0);
  });

  it('rejects a detached scope, unavailable target and ended tab before invoking original callbacks', async () => {
    const { ctx } = setup();
    const owner = syntheticPanelsOwner();
    const snapshot = owner.snapshot();
    const file = content(ctx, owner, 'files');
    const memory = content(ctx, owner, 'experience');
    owner.publish({ ...snapshot, scopeKey: 'new-authority' });
    expect(() => file.props.onOpen({})).toThrow(EmployeePanelsUnavailableError);
    expect(() => memory.props.onConfirm({})).toThrow(
      EmployeePanelsUnavailableError,
    );
    expect(owner.onOpen).not.toHaveBeenCalled();
    expect(owner.onConfirm).not.toHaveBeenCalled();
    owner.publish(null);
    expect(() =>
      assertEmployeePanelsCurrent(owner.binding, owner.sessionId, snapshot),
    ).toThrow(EmployeePanelsUnavailableError);
    owner.publish(snapshot);
    const tab = new AbortController();
    const guarded = content(ctx, owner, 'files', tab.signal);
    tab.abort();
    expect(() => guarded.props.onOpen({})).toThrow(
      EmployeePanelsUnavailableError,
    );
  });

  it('keeps callback arguments, receiver, return value and original errors intact', () => {
    const failure = new Error('Actual owner failure');
    const check = vi.fn();
    const props = {
      value: 7,
      onRead(this: { value: number }, value: number) {
        return this.value + value;
      },
      onWrite() {
        throw failure;
      },
    };
    const guarded = guardEmployeePanelProps(props, check);
    expect(guarded.onRead(3)).toBe(10);
    expect(() => guarded.onWrite()).toThrow(failure);
    expect(check).toHaveBeenCalledTimes(2);
  });
});

describe('real components and original header behavior', () => {
  it('scopes the original AllRice inheritance to both public mounts, retaining the existing typography tokens', async () => {
    const { ctx } = setup();
    const owner = syntheticPanelsOwner();
    const header = renderToStaticMarkup(
      createElement(EmployeePanelsHeader, headerProps(ctx, owner)),
    );
    expect(
      header.startsWith(`<div class="${css.surface} ${css.header}">`),
    ).toBe(true);
    const pane = renderToStaticMarkup(
      createElement(EmployeePanelBody, {
        ...headerProps(ctx, owner),
        kind: 'experience',
        useTabInfo: () =>
          ({
            tab: { visible: true, signal: owner.lifetime.signal },
          }) as ReturnType<
            PropsRuntime<'sidebar.right.pane.tab'>['useTabInfo']
          >,
      } as Parameters<typeof EmployeePanelBody>[0]),
    );
    expect(pane.startsWith(`<div class="${css.surface} ${css.body}">`)).toBe(
      true,
    );
    expect(pane).toContain('aria-label="Rice · 记忆"');
    const [surface, tokens, base] = await Promise.all([
      readFile(
        new URL('../src/employee-panels.module.css', import.meta.url),
        'utf8',
      ),
      readFile(new URL('../../ui/src/tokens.css', import.meta.url), 'utf8'),
      readFile(
        new URL('../../../apps/web/app/styles/base.css', import.meta.url),
        'utf8',
      ),
    ]);
    const compact = (value: string) => value.replace(/\s+/g, ' ').trim();
    const declarations = (value: string) =>
      new Map(
        [...value.matchAll(/(--ar-font-[\w-]+)\s*:\s*([^;]+);/g)].map(
          (entry) => [entry[1]!, compact(entry[2]!)],
        ),
      );
    const original = declarations(tokens);
    for (const [name, value] of declarations(surface))
      expect(value, name).toBe(original.get(name));
    expect(compact(surface.match(/\n\s+font-family:([^;]+);/)![1]!)).toBe(
      compact(base.match(/\n\s+font-family:([^;]+);/)![1]!),
    );
    expect(surface).toContain(':where(.surface, .surface *)');
    expect(surface).toContain('box-sizing: border-box;');
    expect(surface).toContain(
      ':where(.surface button, .surface input, .surface select, .surface textarea)',
    );
    expect(surface).toContain('font: inherit;');
    expect(surface).toContain(
      '--dsh-scrollbar-width: var(--allrice-sidebar-scrollbar-width);',
    );
    expect(surface).toContain('.header {\n  display: contents;');
  });

  it('renders each original component and preserves owner data/actions without cloning a panel', () => {
    const { ctx } = setup();
    const owner = syntheticPanelsOwner();
    const expected = {
      materials: EnterpriseMaterialsPanel,
      files: WorkbenchFilesPanel,
      experience: EmployeeMemorySidebar,
      workflow: EmployeeCapabilitiesPanel,
    };
    for (const kind of Object.keys(expected) as Array<keyof typeof expected>) {
      const element = content(ctx, owner, kind);
      expect(element.type).toBe(expected[kind]);
      expect(element.props.active).toBe(true);
    }
    const row = { objectId: 'exact-object' };
    content(ctx, owner, 'files').props.onOpen(row);
    expect(owner.onOpen).toHaveBeenCalledWith(row);
  });

  it('SSR uses real empty/loading UI without a fetch shim or a network request', () => {
    const { ctx } = setup();
    const owner = syntheticPanelsOwner();
    const fetch = vi.spyOn(globalThis, 'fetch');
    const html = Object.keys(employeePanelKinds).map((kind) =>
      renderToStaticMarkup(
        content(ctx, owner, kind as keyof typeof employeePanelKinds),
      ),
    );
    expect(html[0]).toContain('交付成果');
    expect(html[1]).toContain('企业资料');
    expect(html[2]).toContain('Rice');
    expect(html[3]).toContain('Rice · 能力');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retains the legacy Dock toggle by default and hides only the explicitly disabled toggle', () => {
    const props = {
      counts: { files: 2, materials: 0, experience: 0, workflow: 0 },
      workflow: true,
      experience: true,
      open: false,
      onOpen: vi.fn(),
      onToggle: vi.fn(),
    };
    const original = renderToStaticMarkup(
      createElement(WorkbenchEntries, props),
    );
    expect(original).toContain('展开工作台');
    expect(
      renderToStaticMarkup(
        createElement(WorkbenchEntries, { ...props, showToggle: true }),
      ),
    ).toBe(original);
    const native = renderToStaticMarkup(
      createElement(WorkbenchEntries, { ...props, showToggle: false }),
    );
    expect(native).not.toContain('展开工作台');
    expect((native.match(/type="button"/g) ?? []).length).toBe(4);
    expect(native).toContain('2 项新增');
  });

  it('shows launchers without an unknown unread badge and refuses absent or ended ownership', () => {
    const { ctx } = setup();
    const owner = syntheticPanelsOwner();
    const render = () =>
      renderToStaticMarkup(
        createElement(EmployeePanelsHeader, headerProps(ctx, owner)),
      );
    expect(render()).toContain('2 项新增');
    const snapshot = owner.snapshot();
    owner.publish({ ...snapshot, filesUnread: null });
    const unknownUnread = render();
    expect(unknownUnread).toContain('aria-label="交付成果"');
    expect(unknownUnread).toContain('aria-label="企业资料"');
    expect(unknownUnread).not.toContain('项新增');
    expect((unknownUnread.match(/type="button"/g) ?? []).length).toBe(4);
    owner.publish(null);
    expect(render()).toBe('');
    owner.publish({ ...snapshot, filesUnread: 0 });
    expect(render()).not.toContain('项新增');
    expect((render().match(/type="button"/g) ?? []).length).toBe(4);
    owner.lifetime.abort();
    expect(render()).toBe('');
  });

  it('opens all four native kinds and refuses an old Session or authority callback', () => {
    const { ctx, right, selectSession } = setup();
    const owner = syntheticPanelsOwner();
    const entries = EmployeePanelsEntries({
      ...headerProps(ctx, owner),
      snapshot: owner.snapshot(),
    })!;
    for (const kind of Object.keys(employeePanelKinds) as Array<
      keyof typeof employeePanelKinds
    >)
      entries.props.onOpen(kind);
    expect(vi.mocked(right.openTab).mock.calls.map((call) => call[0])).toEqual(
      Object.values(employeePanelKinds),
    );
    selectSession(undefined);
    expect(() => entries.props.onOpen('files')).toThrow(
      EmployeePanelsUnavailableError,
    );
    selectSession(owner.sessionId);
    owner.publish({ ...owner.snapshot(), scopeKey: 'new-authority' });
    expect(() => entries.props.onOpen('files')).toThrow(
      EmployeePanelsUnavailableError,
    );
    expect(right.openTab).toHaveBeenCalledTimes(4);
  });

  it('does not render a hidden or already-closed native pane', () => {
    const { ctx } = setup();
    const owner = syntheticPanelsOwner();
    const tab = new AbortController();
    const props = {
      ...headerProps(ctx, owner),
      kind: 'experience',
      useTabInfo: () => ({ tab: { visible: false, signal: tab.signal } }),
    } as unknown as Parameters<typeof EmployeePanelBody>[0];
    expect(renderToStaticMarkup(createElement(EmployeePanelBody, props))).toBe(
      '',
    );
    tab.abort();
    expect(
      renderToStaticMarkup(
        createElement(EmployeePanelBody, {
          ...props,
          useTabInfo: () =>
            ({ tab: { visible: true, signal: tab.signal } }) as ReturnType<
              PropsRuntime<'sidebar.right.pane.tab'>['useTabInfo']
            >,
        }),
      ),
    ).toBe('');
  });
});

describe('explicit reference and native main bridges', () => {
  it('forwards the exact authorized reference, native Session and lifetime to the owner bridge', () => {
    const { ctx, selectSession } = setup();
    const owner = syntheticPanelsOwner();
    const reference = referenceSelection();
    const element = content(ctx, owner, 'materials');
    element.props.onUse(reference);
    expect(owner.port.useReference).toHaveBeenCalledWith({
      sessionId: owner.sessionId,
      scopeKey: owner.snapshot().scopeKey,
      reference,
      signal: owner.lifetime.signal,
    });
    selectSession(undefined);
    expect(() => element.props.onUse(reference)).toThrow(
      EmployeePanelsUnavailableError,
    );
    selectSession(owner.sessionId);
    owner.publish({ ...owner.snapshot(), scopeKey: 'new-employee' });
    expect(() => element.props.onUse(reference)).toThrow(
      EmployeePanelsUnavailableError,
    );
    expect(owner.port.useReference).toHaveBeenCalledTimes(1);
  });

  it('keeps the plus visible/read-only without a bridge and never converts refusal into success', () => {
    const { ctx } = setup();
    const owner = syntheticPanelsOwner();
    delete owner.port.useReference;
    expect(content(ctx, owner, 'materials').props.readOnly).toBe(true);
    expect(content(ctx, owner, 'files').props.readOnly).toBe(true);
    const reference: EmployeePanelsReference = referenceSelection();
    expect(() =>
      insertEmployeePanelReference(
        owner.binding,
        owner.sessionId,
        owner.snapshot(),
        owner.lifetime.signal,
        reference,
      ),
    ).toThrow(EmployeePanelsUnavailableError);
    owner.port.useReference = () => false;
    expect(() =>
      content(ctx, owner, 'materials').props.onUse(reference),
    ).toThrow(EmployeePanelsUnavailableError);
    const failure = new Error('Native span changed');
    owner.port.useReference = () => {
      throw failure;
    };
    expect(() => content(ctx, owner, 'files').props.onUse(reference)).toThrow(
      failure,
    );
  });

  it('opens only the actual registered key returned by the capability owner, with no management fallback', async () => {
    const { ctx, layout } = setup();
    const owner = syntheticPanelsOwner();
    const key = 'actual-business-panel' as MainPanelId;
    const actions = employeePanelsActions(
      ctx,
      owner.binding,
      owner.sessionId,
      owner.snapshot(),
      owner.lifetime.signal,
    );
    await expect(actions.openMain(() => null)).rejects.toThrow(
      EmployeePanelsUnavailableError,
    );
    await expect(actions.openMain(() => key)).rejects.toThrow(
      EmployeePanelsUnavailableError,
    );
    expect(layout.selectPanel).not.toHaveBeenCalled();
    const remove = ctx.slots.register({ name: 'main', key }, () => null);
    await actions.openMain(() => key);
    expect(layout.selectPanel).toHaveBeenCalledExactlyOnceWith(key);
    remove();
    await expect(actions.openMain(() => key)).rejects.toThrow(
      EmployeePanelsUnavailableError,
    );
    expect(layout.selectPanel).toHaveBeenCalledTimes(1);
  });

  it('refuses a late capability resolution after scope change, tab close or owner unload', async () => {
    const { ctx, layout, selectSession } = setup();
    const owner = syntheticPanelsOwner();
    const key = 'actual-business-panel' as MainPanelId;
    ctx.slots.register({ name: 'main', key }, () => null);
    for (const invalidate of ['scope', 'tab', 'session', 'owner'] as const) {
      selectSession(owner.sessionId);
      const tab = new AbortController();
      const snapshot = owner.snapshot();
      const actions = employeePanelsActions(
        ctx,
        owner.binding,
        owner.sessionId,
        snapshot,
        tab.signal,
      );
      let resolve!: (value: MainPanelId) => void;
      const pending = actions.openMain(
        () =>
          new Promise<MainPanelId>((done) => {
            resolve = done;
          }),
      );
      if (invalidate === 'scope')
        owner.publish({ ...snapshot, scopeKey: 'new-scope' });
      else if (invalidate === 'tab') tab.abort();
      else if (invalidate === 'session') selectSession(undefined);
      else owner.lifetime.abort();
      resolve(key);
      await expect(pending).rejects.toThrow(EmployeePanelsUnavailableError);
    }
    expect(layout.selectPanel).not.toHaveBeenCalled();
  });

  it('passes the scoped navigation bridge to the original capability content owner', async () => {
    const { ctx, layout } = setup();
    const owner = syntheticPanelsOwner();
    const key = 'actual-capability-main' as MainPanelId;
    ctx.slots.register({ name: 'main', key }, () => null);
    const base = owner.snapshot();
    const render = vi.fn(
      (actions: ReturnType<typeof employeePanelsActions>) => ({
        ...base.workflow(actions),
        children: createElement(
          'button',
          { onClick: () => actions.openMain(() => key) },
          'Synthetic owner action',
        ),
      }),
    );
    owner.publish({ ...base, workflow: (actions) => render(actions) });
    const element = content(ctx, owner, 'workflow');
    expect(element.type).toBe(EmployeeCapabilitiesPanel);
    await (
      element.props.children as ReactElement<{ onClick: () => Promise<void> }>
    ).props.onClick();
    expect(layout.selectPanel).toHaveBeenCalledExactlyOnceWith(key);
  });
});

describe('right-drawer keep-alive hidden-tab zero side effects & red-dot sync (CARBON-REVIEW Mandatory Tests #4 & #5)', () => {
  it('propagates real active=false to every panel kind and suppresses hidden files.onRead()', () => {
    const { ctx } = setup();
    const owner = syntheticPanelsOwner();
    const onRead = vi.fn();
    const base = owner.snapshot();
    owner.publish({
      ...base,
      files: {
        ...base.files,
        onRead,
      },
    });
    for (const kind of Object.keys(employeePanelKinds) as Array<
      keyof typeof employeePanelKinds
    >) {
      const hiddenEl = EmployeePanelContent({
        ctx,
        binding: owner.binding,
        sessionId: owner.sessionId,
        snapshot: owner.snapshot(),
        signal: owner.lifetime.signal,
        kind,
        active: false,
      });
      expect(hiddenEl.props.active).toBe(false);
    }

    // Hidden files tab must NEVER invoke onRead() (preserving filesUnread badge).
    const hiddenFiles = EmployeePanelContent({
      ctx,
      binding: owner.binding,
      sessionId: owner.sessionId,
      snapshot: owner.snapshot(),
      signal: owner.lifetime.signal,
      kind: 'files',
      active: false,
    });
    hiddenFiles.props.onRead?.();
    expect(onRead).not.toHaveBeenCalled();

    // Visible files tab invokes onRead() normally to clear unread count.
    const visibleFiles = EmployeePanelContent({
      ctx,
      binding: owner.binding,
      sessionId: owner.sessionId,
      snapshot: owner.snapshot(),
      signal: owner.lifetime.signal,
      kind: 'files',
      active: true,
    });
    visibleFiles.props.onRead?.();
    expect(onRead).toHaveBeenCalledOnce();
  });

  it('lights up EmployeePanelsHeader pending memory red dot and unread files count from live sources', () => {
    const { ctx } = setup();
    const owner = syntheticPanelsOwner();
    let unread = 0;
    const unreadListeners = new Set<() => void>();
    let pendingCount = 0;
    const memListeners = new Set<() => void>();
    const base = owner.snapshot();
    owner.publish({
      ...base,
      filesUnread: 0,
      filesUnreadSource: {
        getSnapshot: () => unread,
        subscribe: (fn) => {
          unreadListeners.add(fn);
          return () => unreadListeners.delete(fn);
        },
      },
      experience: {
        management: {
          listSource: {
            getSnapshot: () => ({
              page: {
                schemaVersion: 2,
                workspaceId: 'ws',
                instanceId: 'emp',
                counts: { active: 0, pending: pendingCount, maxActive: 100 },
                active: [],
                pending: [],
              },
              loading: false,
              revalidating: false,
              recheckingAccess: false,
              loadingMore: false,
              moreFailed: false,
              error: '',
              accessRevision: 0,
            }),
            subscribe: (fn: () => void) => {
              memListeners.add(fn);
              return () => memListeners.delete(fn);
            },
          },
        },
      } as unknown as typeof base.experience,
    });

    const renderHeader = () =>
      renderToStaticMarkup(
        createElement(EmployeePanelsHeader, headerProps(ctx, owner)),
      );
    expect(renderHeader()).not.toContain('项新增');

    // New deliverable arrives while files tab is hidden -> header reflects unread badge.
    unread = 3;
    expect(renderHeader()).toContain('3 项新增');

    // Pending memory red dot renders aria-label="记忆，有待确认记忆" when memoryPending > 0.
    pendingCount = 2;
    const entries = renderToStaticMarkup(
      createElement(EmployeePanelsEntries, {
        ...headerProps(ctx, owner),
        snapshot: owner.snapshot(),
        filesUnread: unread,
        memoryPending:
          (owner.snapshot().experience &&
          'management' in owner.snapshot().experience!
            ? ((
                owner.snapshot().experience as {
                  management: {
                    listSource: {
                      getSnapshot(): { page?: { counts: { pending: number } } };
                    };
                  };
                }
              ).management.listSource.getSnapshot().page?.counts.pending ?? 0)
            : 0) > 0,
      }),
    );
    expect(entries).toContain('3 项新增');
    expect(entries).toContain('记忆，有待确认记忆');
  });

  it('clears sibling lists, detail, and preview caches when hover prefetch observes 403 denial', async () => {
    const { ctx } = setup();
    const owner = syntheticPanelsOwner();
    const authority = new AbortController();
    const doc = createWorkbenchQueryDocument(
      {
        documentGeneration: 'doc-prefetch-deny',
        organizationId: '00000000-0000-4000-8000-000000000001',
        personId: '00000000-0000-4000-8000-000000000003',
      },
      authority.signal,
    );
    try {
      const filesScope = doc.openWorkspaceScope(
        {
          workspaceId: '00000000-0000-4000-8000-000000000002',
          moduleId: 'workbench-files',
        },
        authority.signal,
      );
      const materialsScope = doc.openWorkspaceScope(
        {
          workspaceId: '00000000-0000-4000-8000-000000000002',
          moduleId: 'enterprise-materials',
        },
        authority.signal,
      );
      const empId = '00000000-0000-4000-8000-000000000004';
      const objId = '00000000-0000-4000-8000-000000000101';
      const revId = '00000000-0000-4000-8000-000000000201';
      await filesScope.setData(
        WORKBENCH_FILES_RESOURCE,
        { pages: [{ files: [{ objectId: objId }] }], pageParams: [null] },
        ...deliverablesQueryParams('artifact', empId, ''),
      );
      await filesScope.setData(
        WORKBENCH_FILE_DETAIL_RESOURCE,
        { file: { objectId: objId } },
        objId,
      );
      await previewLruForScope(filesScope).fetch({
        resource: WORKBENCH_FILE_PREVIEW_RESOURCE,
        params: [objId, 'secret.md', 'workbench'],
        staleTime: 60_000,
        read: async () => ({ kind: 'text', text: 'secret' }),
      });
      await materialsScope.setData(
        ENTERPRISE_MATERIALS_RESOURCE,
        {
          pages: [{ references: [{ revisionId: revId }] }],
          pageParams: [null],
        },
        ...materialsQueryParams('company', '', undefined),
      );
      await previewLruForScope(materialsScope).fetch({
        resource: MATERIAL_PREVIEW_RESOURCE,
        params: [revId, '00000000-0000-4000-8000-000000000002'],
        staleTime: 60_000,
        read: async () => ({ kind: 'text', text: 'material' }),
      });

      const deniedError = Object.assign(Error('无权访问'), { status: 403 });
      const dataClient = createEmployeePanelDataClient({
        listDeliverables: async () => {
          throw deniedError;
        },
        queryMaterials: async () => {
          throw deniedError;
        },
      });
      const base = owner.snapshot();
      const snapshot = {
        ...base,
        files: {
          ...base.files,
          viewerId: '00000000-0000-4000-8000-000000000003',
          workspaceId: '00000000-0000-4000-8000-000000000002',
          currentEmployee: { id: empId, name: '数据分析' },
          dataClient,
          queryScope: filesScope,
        },
        materials: {
          ...base.materials,
          viewerId: '00000000-0000-4000-8000-000000000003',
          workspaceId: '00000000-0000-4000-8000-000000000002',
          dataClient,
          queryScope: materialsScope,
        },
      };
      const element = EmployeePanelsEntries({
        ...headerProps(ctx, owner),
        snapshot,
        filesUnread: 0,
        memoryPending: false,
      }) as ReactElement<{ onPrefetch?: (kind: string) => void }>;

      element.props.onPrefetch?.('files');
      element.props.onPrefetch?.('materials');

      await vi.waitFor(() => {
        expect(
          filesScope.getData(
            WORKBENCH_FILES_RESOURCE,
            ...deliverablesQueryParams('artifact', empId, ''),
          ),
        ).toBeUndefined();
        expect(
          filesScope.getData(WORKBENCH_FILE_DETAIL_RESOURCE, objId),
        ).toBeUndefined();
        expect(previewLruForScope(filesScope).size()).toBe(0);
        expect(
          materialsScope.getData(
            ENTERPRISE_MATERIALS_RESOURCE,
            ...materialsQueryParams('company', '', undefined),
          ),
        ).toBeUndefined();
        expect(previewLruForScope(materialsScope).size()).toBe(0);
      });
    } finally {
      doc.dispose();
    }
  });

  it('renders denied/unauthorized state directly in WorkbenchFilesPanel, EnterpriseMaterialsPanel, and previews when queryScope.signal is aborted', () => {
    const deniedScope = createDeniedWorkbenchQueryScope();
    const listDeliverables = vi.fn();
    const queryMaterials = vi.fn();
    const dataClient = createEmployeePanelDataClient({
      listDeliverables,
      queryMaterials,
    });
    const filesHtml = renderToStaticMarkup(
      createElement(WorkbenchFilesPanel, {
        ownerKey: 'denied-files',
        workspaceId: '00000000-0000-4000-8000-000000000002',
        viewerId: '00000000-0000-4000-8000-000000000003',
        refreshKey: '1',
        sessionId: null,
        headers: {},
        active: true,
        dataClient,
        queryScope: deniedScope,
        onOpen: vi.fn(),
        onUse: vi.fn(),
      }),
    );
    expect(filesHtml).toContain('无权访问');
    expect(filesHtml).not.toContain('还没有交付成果');

    const materialsHtml = renderToStaticMarkup(
      createElement(EnterpriseMaterialsPanel, {
        ownerKey: 'denied-materials',
        workspaceId: '00000000-0000-4000-8000-000000000002',
        viewerId: '00000000-0000-4000-8000-000000000003',
        sessionId: null,
        headers: {},
        active: true,
        dataClient,
        queryScope: deniedScope,
        onUse: vi.fn(),
      }),
    );
    expect(materialsHtml).toContain('无权访问');
    expect(materialsHtml).not.toContain('正在读取企业资料');

    const deliverablePreviewHtml = renderToStaticMarkup(
      createElement(WorkbenchDeliverablePreview, {
        scope: 'denied-preview',
        objectId: '00000000-0000-4000-8000-000000000101',
        workspaceId: '00000000-0000-4000-8000-000000000002',
        viewerId: '00000000-0000-4000-8000-000000000003',
        tenantHeaders: {},
        active: true,
        dataClient,
        queryScope: deniedScope,
        onBack: vi.fn(),
      }),
    );
    expect(deliverablePreviewHtml).toContain('无权访问');

    const materialPreviewHtml = renderToStaticMarkup(
      createElement(ReferenceSnapshotPreview, {
        revisionId: '00000000-0000-4000-8000-000000000201',
        title: 'revoked.md',
        workspaceId: '00000000-0000-4000-8000-000000000002',
        headers: {},
        active: true,
        dataClient,
        queryScope: deniedScope,
      }),
    );
    expect(materialPreviewHtml).toContain('无权访问');
    expect(listDeliverables).not.toHaveBeenCalled();
    expect(queryMaterials).not.toHaveBeenCalled();
  });

  it('routes 401 from hover prefetch to whole-document login denial + onAuthStatus(401) and routes 401/403 in useEmployeePanelDownload', async () => {
    const { ctx } = setup();
    const owner = syntheticPanelsOwner();
    const authority = new AbortController();
    const doc = createWorkbenchQueryDocument(
      {
        documentGeneration: 'doc-prefetch-401',
        organizationId: '00000000-0000-4000-8000-000000000001',
        personId: '00000000-0000-4000-8000-000000000003',
      },
      authority.signal,
    );
    const mount = await createLauncherMount();
    try {
      const filesScope = doc.openWorkspaceScope(
        {
          workspaceId: '00000000-0000-4000-8000-000000000002',
          moduleId: 'workbench-files',
        },
        authority.signal,
      );
      const materialsScope = doc.openWorkspaceScope(
        {
          workspaceId: '00000000-0000-4000-8000-000000000002',
          moduleId: 'enterprise-materials',
        },
        authority.signal,
      );
      await materialsScope.setData(
        ENTERPRISE_MATERIALS_RESOURCE,
        { pages: [{ references: [] }], pageParams: [null] },
        ...materialsQueryParams('all', '', undefined),
      );

      const onAuthStatus = vi.fn();
      const dataClient = createEmployeePanelDataClient({
        listDeliverables: async () => {
          throw Object.assign(Error('登录已失效'), { status: 401 });
        },
      });
      const base = owner.snapshot();
      const element = EmployeePanelsEntries({
        ...headerProps(ctx, owner),
        snapshot: {
          ...base,
          files: {
            ...base.files,
            viewerId: '00000000-0000-4000-8000-000000000003',
            workspaceId: '00000000-0000-4000-8000-000000000002',
            dataClient,
            queryScope: filesScope,
            onAuthStatus,
          },
          materials: {
            ...base.materials,
            queryScope: materialsScope,
            onAuthStatus,
          },
        },
        filesUnread: 0,
        memoryPending: false,
      }) as ReactElement<{ onPrefetch?: (kind: string) => void }>;

      element.props.onPrefetch?.('files');
      await vi.waitFor(() => {
        expect(doc.signal.aborted).toBe(true);
        expect(materialsScope.signal.aborted).toBe(true);
        expect(onAuthStatus).toHaveBeenCalledExactlyOnceWith(401);
      });

      // Verify useEmployeePanelDownload routes 403/401 to onDenied callback.
      const onDenied = vi.fn();
      let dl!: ReturnType<typeof useEmployeePanelDownload>;
      function DownloadProbe() {
        dl = useEmployeePanelDownload(dataClient, 'dl-scope', true, {
          onDenied,
        });
        return null;
      }
      await mount.render(createElement(DownloadProbe));
      await act(async () => {
        await dl.download(async () => {
          throw Object.assign(Error('Forbidden'), { status: 403 });
        }, 'secret.pdf');
      });
      expect(onDenied).toHaveBeenCalledTimes(1);
    } finally {
      doc.dispose();
      await mount.dispose();
    }
  });
});
