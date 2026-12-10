import { describe, expect, it } from 'vitest';
import { promptAcceptanceRpcResult } from './account-task-runtime.js';

describe('promptAcceptanceRpcResult', () => {
  it('returns accepted success once native acceptance is recorded', () => {
    expect(
      promptAcceptanceRpcResult({ nativeAccepted: true, state: 'running' }),
    ).toEqual({
      ok: true,
      value: { accepted: true },
    });
    expect(
      promptAcceptanceRpcResult({ nativeAccepted: true, state: 'cancelled' }),
    ).toEqual({
      ok: true,
      value: { accepted: true },
    });
  });

  it('distinguishes user-cancelled queued tasks from uncertain and failed states', () => {
    expect(
      promptAcceptanceRpcResult({ nativeAccepted: false, state: 'cancelled' }),
    ).toEqual({
      ok: false,
      error: {
        code: 'gateway/cancelled',
        message: 'ENTRY_TASK_CANCELLED',
        details: {},
      },
    });
  });

  it.each(['uncertain', 'failed'] as const)(
    'preserves gateway/unavailable failure semantics for %s tasks',
    (state) => {
      expect(
        promptAcceptanceRpcResult({ nativeAccepted: false, state }),
      ).toEqual({
        ok: false,
        error: {
          code: 'gateway/unavailable',
          message: 'ENTRY_ACTION_UNAVAILABLE',
          details: {},
        },
      });
    },
  );

  it('keeps waiting while a task is still queued or running without native acceptance', () => {
    expect(
      promptAcceptanceRpcResult({ nativeAccepted: false, state: 'queued' }),
    ).toBeUndefined();
    expect(
      promptAcceptanceRpcResult({ nativeAccepted: false, state: 'running' }),
    ).toBeUndefined();
  });
});
