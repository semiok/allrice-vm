/* global document, window, performance */
window.__ModuleLoader__.load({
  id: '@allrice/composition-test-fixture',
  factory: (require) => ({
    inject: [
      'slots',
      'layout',
      'theme',
      'allriceEmployeeSidebar',
      'sessions',
      'workspaces',
      'sidebarRight',
      'connection',
      'conversation',
      'remote',
      'remote.models',
      'remote.session',
    ],
    apply(ctx) {
      const React = require('react');
      const sidebar = ctx.allriceEmployeeSidebar;
      const id = 'a6-verified-main-slot';
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id, label: 'A6 主区验收' },
          () => null,
        ),
      );
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: id }, () =>
          React.createElement(
            'button',
            { onClick: () => ctx.layout.selectPanel(null) },
            '返回原生对话',
          ),
        ),
      );
      ctx.effect(() => {
        const selections = [];
        let replacementNavigation;
        let stopPanelWitness;
        let stopRetainWitness;
        let earlyRetainObserved = false;
        const visibleInput = () => {
          const mounted = ctx.sidebarRight.mounted.getSnapshot();
          const binding = mounted && ctx.sessions.binding(mounted);
          if (!binding) throw Error('Could not resolve the visible composer');
          return ctx.conversation.input.for(binding.ctx);
        };
        const off = sidebar.subscribe(() => {
          const activeId = sidebar.getSnapshot()?.tree.activeId;
          if (activeId && activeId !== selections.at(-1)?.threadId)
            selections.push({ threadId: activeId, at: performance.now() });
        });
        const settingsTeardown = [];
        const offSettings = ctx.on('slots/changed', (name) => {
          if (name === 'sidebar.settings' && !ctx.slots.entries(name).length)
            settingsTeardown.push(
              document.querySelectorAll('[data-shortcut-modal="settings"]')
                .length,
            );
        });
        window.__a6Observed = {
          selections,
          async draftEvidence() {
            const { draft, occurrences, attachmentIds } =
              visibleInput().state.getSnapshot();
            return {
              draft,
              references: occurrences.map(({ label }) => label),
              files: await Promise.all(
                ctx.conversation
                  .resolveDraftAttachments(attachmentIds)
                  .map(async ({ file }) => [file.name, await file.text()]),
              ),
            };
          },
          observeDraftSubmission(nativeId) {
            const binding = ctx.sessions.binding(nativeId);
            if (!binding) throw Error('Visible native session is missing');
            const input = ctx.conversation.input.for(binding.ctx);
            const updates = [];
            const record = () => {
              const session = binding.session.getSnapshot();
              const { phase, attachmentIds } = input.state.getSnapshot();
              updates.push({
                phase,
                attachments: attachmentIds.length,
                running: session.running,
                promptError: session.promptError && {
                  code: session.promptError.error.code,
                  message: session.promptError.error.message,
                },
                pending: session.pendingSubmissions.length,
                notice: input.notices?.getSnapshot()?.text,
              });
            };
            const offInput = input.state.subscribe(record);
            const offSession = binding.session.subscribe(record);
            const offNotices = input.notices?.subscribe(record);
            record();
            return {
              read: () => updates.slice(-16),
              stop() {
                offInput();
                offSession();
                offNotices?.();
              },
            };
          },
          createNativeBlank: (workspaceId) =>
            ctx.sessions.create({ workspaceId }),
          failNextDraftHistory(nativeId) {
            const sessions = ctx.sessions;
            const retain = sessions.retain;
            let failed = false;
            sessions.retain = function (id, options) {
              const reference = retain.call(this, id, options);
              if (
                id !== nativeId ||
                options?.source !== 'allriceAccountOpening'
              )
                return reference;
              sessions.retain = retain;
              failed = true;
              void reference.ready.catch(() => {});
              return {
                ready: Promise.reject(new Error('Fixture history read failed')),
                release: () => reference.release(),
              };
            };
            return () => failed;
          },
          toggleSidebar: () => ctx.layout.toggleSidebar(),
          settingsSlots: () => ({
            shells: ctx.slots.entries('sidebar.settings').length,
            launchers: ctx.slots.entries('settings.launcher').length,
            teardown: [...settingsTeardown],
          }),
          inspect: () => ({
            workspaces: ctx.workspaces.list.getSnapshot().items,
            sessions: ctx.sessions.list
              .getSnapshot()
              .ids.map((id) => [id, ctx.sessions.retainInfo(id).getSnapshot()]),
            active: ctx.sidebarRight.mounted.getSnapshot(),
            account: ctx.get('allriceEmployeeAccountSelection')?.getSnapshot()
              ?.root.target.threadId,
            panels: !!ctx.get('allriceEmployeePanels'),
          }),
          pendingSidebarEmployee: () =>
            sidebar.getSnapshot()?.tree.pendingEmployeeAssignmentId,
          inspectSidebar(threadId, nativeId) {
            const { ids, byId } = ctx.sessions.list.getSnapshot();
            const item = byId[nativeId];
            const row = sidebar
              .getSnapshot()
              ?.tree.sessions.find(({ id }) => id === threadId);
            const binding = ctx.sessions.binding(nativeId);
            const input =
              binding &&
              ctx.conversation.input.for(binding.ctx).state.getSnapshot();
            const schedule = ctx.slots
              .entriesOfSlot('sidebar.session.row.leading')
              .find(({ options }) => options.id === 'schedule-mark')
              ?.inject?.()
              ?.hooks?.catalog?.getSnapshot();
            return {
              listed: ids.includes(nativeId),
              openState: binding?.session.getSnapshot().openState,
              native: item && {
                blank: item.blank,
                running: item.running,
                projectedBlank:
                  item.projectionValues?.sessionListMetadata?.blank,
                turnOutline: item.projectionValues?.turnOutline?.length,
              },
              row: row && {
                blank: row.blank,
                running: row.running,
                pendingInteraction: row.pendingInteraction,
                awaitingFirstPrompt: row.awaitingFirstPrompt,
                nativeTask: row.nativeTask?.state,
                activeRuns: row.activeRunIds?.length,
              },
              draft: input && {
                phase: input.phase,
                draftLength: input.draft.length,
                occurrences: input.occurrences.length,
                attachments: input.attachmentIds.length,
                queued: input.queue.length,
              },
              schedule: schedule && {
                status: schedule.status,
                settled: schedule.settled,
              },
              authorizedCatalog: !!Reflect.get(
                document,
                Symbol.for('allrice.d-entry.schedule-directory'),
              )?.catalog,
            };
          },
          generation: () => ctx.connection.generation.getSnapshot()?.id ?? null,
          catalogsReady: () =>
            ctx.workspaces.list.getSnapshot().phase === 'ready' &&
            ctx.sessions.list.getSnapshot().phase === 'ready',
          detailPluginState(workspaceId, employeeId, ...key) {
            return ctx
              .get('allriceWorkbenchQueries')
              ?.peekEmployeeScope(workspaceId, employeeId, 'employee')
              ?.getData('employee-detail-plugins', ...key);
          },
          watchScheduleRebind() {
            const slots = Object.getPrototypeOf(ctx.slots);
            const layout = Object.getPrototypeOf(ctx.layout);
            const register = slots.register;
            const selectPanel = layout.selectPanel;
            let binding;
            let paused = true;
            let openings = 0;
            // Delay only the native registration. Its real disposer and the
            // AllRice decorator still drive the regular slot notifications.
            slots.register = function (options, component) {
              if (
                options.name !== 'main' ||
                options.key !== 'schedules' ||
                options.priority === -100
              )
                return register.call(this, options, component);
              let dispose;
              const entry = {
                show: () => {
                  dispose ??= register.call(this, options, component);
                },
                hide: () => {
                  const previous = dispose;
                  dispose = undefined;
                  previous?.();
                },
              };
              binding = entry;
              if (!paused) entry.show();
              return () => {
                entry.hide();
                if (binding === entry) binding = undefined;
              };
            };
            layout.selectPanel = function (panel) {
              if (panel === 'schedules') openings++;
              return selectPanel.call(this, panel);
            };
            return {
              hide() {
                paused = true;
                binding?.hide();
              },
              show() {
                paused = false;
                binding?.show();
              },
              snapshot: () => ({
                granted: !!binding,
                registered: ctx.slots
                  .entries('main')
                  .some(({ options }) => options.key === 'schedules'),
                openings,
              }),
              dispose() {
                slots.register = register;
                layout.selectPanel = selectPanel;
                binding?.show();
              },
            };
          },
          refreshSessions: () => ctx.sessions.refresh(),
          setTheme: (mode) => ctx.theme.setTheme(mode),
          setTextFontSize: (size) => ctx.theme.setFontSize('text', size),
          clearDraft: () => visibleInput().setDraft(''),
          notifyComposer: (text) => visibleInput().notify('info', text),
          seedDraftReference(label) {
            const input = visibleInput();
            const { draft, draftRev } = input.state.getSnapshot();
            const end = draft.length;
            return input.insertReference(
              {
                source: 'account-fixture',
                ref: 'guide-existing-reference',
                appearance: 'session',
                label,
                clipboardText: '@' + label,
              },
              { start: end, end, draftRev },
            );
          },
          openMain: () => ctx.layout.selectPanel(id),
          openVocational: () =>
            ctx.layout.selectPanel('allrice.vocational-skills'),
          closeForegroundTabs() {
            const active = ctx.sidebarRight.mounted.getSnapshot();
            for (const {
              sessionId,
              tabId,
            } of ctx.sidebarRight.openTabs.getSnapshot())
              if (active === sessionId) ctx.sidebarRight.close(tabId);
          },
          openFiles() {
            const target = ctx.sidebarRight.commandTarget(
              document.activeElement,
            );
            if (!target) throw Error('Could not resolve visible Session');
            ctx.sidebarRight.openTabFromTarget('files', target);
          },
          openTerminal() {
            const target = ctx.sidebarRight.commandTarget(
              document.activeElement,
            );
            if (!target) throw Error('Could not resolve visible Session');
            ctx.sidebarRight.openTabFromTarget('terminal', target);
          },
          cancelNavigation: () => {
            ctx.layout.beginNavigation();
          },
          async readModelCatalog() {
            const reply = await ctx.remote.models.catalog();
            return reply.ok;
          },
          get replacementNavigationAborted() {
            return replacementNavigation?.aborted;
          },
          get earlyRetainObserved() {
            return earlyRetainObserved;
          },
          replaceNavigationOnPanelReveal(earlySession, openBrand) {
            stopRetainWitness?.();
            earlyRetainObserved = false;
            if (earlySession) {
              const retention = ctx.sessions.retainInfo(earlySession);
              stopRetainWitness = retention.subscribe(() => {
                if (!retention.getSnapshot().retainedBy.mainView) return;
                earlyRetainObserved = true;
                stopRetainWitness?.();
                stopRetainWitness = undefined;
                ctx.layout.beginNavigation();
              });
            }
            stopPanelWitness?.();
            stopPanelWitness = ctx.layout.panelInfo.subscribe(() => {
              if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null)
                return;
              stopPanelWitness?.();
              stopPanelWitness = undefined;
              if (openBrand)
                window.__a6ReplacementBrand = ctx
                  .get('allriceEmployeePluginCarrier')
                  .open('allrice.brand-media')
                  .then(
                    () => true,
                    () => false,
                  );
              else replacementNavigation = ctx.layout.beginNavigation();
            });
          },
          nextSelectionRpc(probeRpc = true, replaceNativeNavigation = false) {
            const selection = ctx.get('allriceEmployeeAccountSelection');
            const port = window.__ALLRICE_ACCOUNT_WORKBENCH__;
            if (!selection || !port?.readTeamAccess)
              throw Error('Account selection fixture is missing');
            const previous = selection.getSnapshot()?.root.target.threadId;
            return new Promise((resolve) => {
              const off = selection.subscribe(() => {
                const current = selection.getSnapshot();
                if (!current || current.root.target.threadId === previous)
                  return;
                off();
                if (replaceNativeNavigation)
                  replacementNavigation = ctx.layout.beginNavigation();
                const { target } = current.root;
                const result = {
                  threadId: target.threadId,
                  nativeSessionId: target.nativeSessionId,
                  urlThreadId: new window.URL(
                    window.location.href,
                  ).searchParams.get('threadId'),
                };
                if (!probeRpc) {
                  resolve({ ...result, outcome: 'committed' });
                  return;
                }
                // Start the production RPC inside the notification itself.
                port.readTeamAccess(target, current.signal).then(
                  () => resolve({ ...result, outcome: 'ok' }),
                  (error) => resolve({ ...result, outcome: String(error) }),
                );
              });
            });
          },
        };
        window.dispatchEvent(new window.Event('allrice-account-fixture-ready'));
        return () => {
          offSettings();
          off();
          stopPanelWitness?.();
          stopRetainWitness?.();
          delete window.__a6Observed;
        };
      });
    },
  }),
});
