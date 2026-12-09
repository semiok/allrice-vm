import type { Context } from '@deepseek-ai/cordis';

/** Shortcut IDs whose backing endpoints are intentionally closed in the A1
 * account workbench. Keeping them out of the shortcut registry aligns the
 * Shortcut Reference dialog and keybindings with the backend allowlist. */
export const accountDisabledShortcuts = new Set<string>(['session.fork']);

type ShortcutCommandLike = { readonly id: string };

type ShortcutRegistryLike = {
  readonly commands?: Map<string, ShortcutCommandLike>;
  refreshLabels?: () => void;
};

type ShortcutsServiceLike = {
  register(command: ShortcutCommandLike): () => void;
  readonly registry?: ShortcutRegistryLike;
  syncDefinitions?: () => void;
};

function isShortcutsService(value: unknown): value is ShortcutsServiceLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'register' in value &&
    typeof value.register === 'function'
  );
}

/** Withdraw and block unopened shortcuts for the active account workbench
 * lifetime without patching DSH packages or affecting session.archive. */
export function bindEmployeeAccountShortcuts(
  ctx: Context,
  active: AbortSignal,
  blocked: ReadonlySet<string> = accountDisabledShortcuts,
) {
  if (active.aborted || blocked.size === 0) return;
  ctx.inject(['shortcuts' as never], (scope) => {
    if (active.aborted) return;
    const raw: unknown = scope.get('shortcuts' as never);
    if (!isShortcutsService(raw)) return;
    const shortcuts = raw;
    const originalRegister = shortcuts.register;
    const suppressed = new Map<string, ShortcutCommandLike>();
    let released = false;

    const withdrawRegistered = () => {
      const registry = shortcuts.registry;
      const commands = registry?.commands;
      if (!(commands instanceof Map)) return;
      let changed = false;
      for (const id of blocked) {
        const existing = commands.get(id);
        if (!existing) continue;
        suppressed.set(id, existing);
        commands.delete(id);
        changed = true;
      }
      if (changed) {
        registry?.refreshLabels?.();
        shortcuts.syncDefinitions?.();
      }
    };

    shortcuts.register = function register(command: ShortcutCommandLike) {
      if (blocked.has(command.id)) {
        suppressed.set(command.id, command);
        return () => {
          if (suppressed.get(command.id) === command)
            suppressed.delete(command.id);
        };
      }
      return originalRegister.call(this, command);
    };

    withdrawRegistered();

    const restore = () => {
      if (released) return;
      released = true;
      active.removeEventListener('abort', restore);
      if (shortcuts.register !== originalRegister) {
        shortcuts.register = originalRegister;
      }
      const registry = shortcuts.registry;
      const commands = registry?.commands;
      if (commands instanceof Map && suppressed.size > 0) {
        let restored = false;
        for (const [id, command] of suppressed) {
          if (!commands.has(id)) {
            commands.set(id, command);
            restored = true;
          }
        }
        suppressed.clear();
        if (restored) {
          registry?.refreshLabels?.();
          shortcuts.syncDefinitions?.();
        }
      } else {
        suppressed.clear();
      }
    };

    active.addEventListener('abort', restore, { once: true });
    scope.effect(() => restore, 'AllRice account shortcut policy');
  });
}
