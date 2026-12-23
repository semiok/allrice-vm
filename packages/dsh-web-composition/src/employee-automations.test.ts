import type { Context } from '@deepseek-ai/cordis';
import { describe, expect, it, vi } from 'vitest';
import {
  bindEmployeeAutomationNavigation,
  bindScheduleCreateCardScope,
} from './employee-automations';
import styles from './employee-automations.module.css';

describe('bindScheduleCreateCardScope', () => {
  it('attaches and removes the scheduleCardScope class cleanly on dispose', () => {
    const tokens = new Set<string>();
    const root = {
      classList: {
        add(token: string) {
          tokens.add(token);
        },
        remove(token: string) {
          tokens.delete(token);
        },
        contains(token: string) {
          return tokens.has(token);
        },
      },
    } as unknown as HTMLElement;

    const dispose = bindScheduleCreateCardScope(root);
    expect(root.classList.contains(styles.scheduleCardScope!)).toBe(true);

    dispose();
    expect(root.classList.contains(styles.scheduleCardScope!)).toBe(false);
  });
});

describe('bindEmployeeAutomationNavigation', () => {
  it('publishes authorization after binding and releases the grant and pending open on lifetime abort', () => {
    const lifetime = new AbortController();
    let grantAccess!: () => (() => void) | Iterable<() => void>;
    const disposeAccess = vi.fn();
    const offMain = vi.fn();
    const offScope = vi.fn();
    const inject = vi.fn(
      (_services: string[], install: (native: Context) => void) => {
        install({
          remoteAccess: {
            whenAccess(_action: string, effect: typeof grantAccess) {
              grantAccess = effect;
            },
          },
        } as unknown as Context);
        return { dispose: disposeAccess };
      },
    );
    const ctx = {
      inject,
      slots: { entries: () => [], subscribe: () => offMain },
      layout: { beginNavigation: () => new AbortController().signal },
    } as unknown as Context;
    const bindGrant = vi.fn<(grant: AbortSignal) => void>();
    const scope = {
      current: () => ({ workspaceId: 'workspace' }),
      subscribe: () => offScope,
      cancelPendingSessionOpening: vi.fn(),
      bindGrant,
    };
    const navigation = bindEmployeeAutomationNavigation(
      ctx,
      lifetime.signal,
      scope,
    )!;
    bindGrant.mockImplementation(() =>
      expect(navigation.isAuthorized()).toBe(false),
    );

    grantAccess();
    const [authority] = bindGrant.mock.calls[0]!;
    expect(navigation.isAuthorized()).toBe(true);
    navigation.open();
    expect(scope.cancelPendingSessionOpening).toHaveBeenCalledOnce();
    lifetime.abort();

    expect(authority.aborted).toBe(true);
    expect(navigation.isAuthorized()).toBe(false);
    expect(offMain).toHaveBeenCalledOnce();
    expect(offScope).toHaveBeenCalledOnce();
    expect(disposeAccess).toHaveBeenCalledOnce();
    expect(grantAccess()).toEqual([]);
    expect(bindGrant).toHaveBeenCalledOnce();
    expect(
      bindEmployeeAutomationNavigation(ctx, lifetime.signal, scope),
    ).toBeUndefined();
    expect(inject).toHaveBeenCalledOnce();
  });
});
