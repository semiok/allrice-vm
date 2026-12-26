import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { LiveBrowserDriver } from '@allrice/browser-control';
import { SidebarBrowserOwner } from './sidebar-owner.js';

function createOwner(signal: AbortSignal, abort = vi.fn()) {
  return new SidebarBrowserOwner(
    {} as ConstructorParameters<typeof SidebarBrowserOwner>[0],
    'lease',
    {} as ConstructorParameters<typeof SidebarBrowserOwner>[2],
    signal,
    abort,
    async () => {},
  );
}
const viewer = () => ({ frame: vi.fn(), point: vi.fn(), stop: vi.fn() });

describe('sidebar browser viewer lifetime', () => {
  it('drains a failed input and clears its IME before admitting the replacement', async () => {
    let rejectInput!: (error: Error) => void;
    const input = new Promise<void>((_resolve, reject) => {
      rejectInput = reject;
    });
    let finishClear!: () => void;
    const clear = new Promise<void>((resolve) => {
      finishClear = resolve;
    });
    const failure = vi.fn();
    const owner = createOwner(new AbortController().signal, failure);
    owner.mode = 'human';
    const driver = {
      input: vi.fn().mockReturnValueOnce(input).mockResolvedValue(undefined),
      clearInput: vi
        .fn()
        .mockReturnValueOnce(clear)
        .mockResolvedValue(undefined),
      startScreencast: vi.fn(async () => {}),
      stopScreencast: vi.fn(async () => {}),
    };
    owner.driver = driver as unknown as LiveBrowserDriver;
    const first = viewer();
    const connection = await owner.attach(1, first);
    const pending = expect(
      connection.input({ type: 'composition', text: 'ni' }, 1),
    ).rejects.toThrow('input ended');
    const finished = vi.fn();
    const replacement = owner.attach(1, viewer());
    await expect.poll(() => first.stop.mock.calls).toEqual([[true]]);
    const retiring = connection.detach().then(finished);
    expect(driver.startScreencast).toHaveBeenCalledOnce();
    expect(driver.clearInput).not.toHaveBeenCalled();

    rejectInput(Error('input ended'));
    await pending;
    await expect.poll(() => driver.clearInput.mock.calls.length).toBe(1);
    expect(driver.startScreencast).toHaveBeenCalledOnce();
    expect(finished).not.toHaveBeenCalled();
    finishClear();
    await retiring;
    expect(finished).toHaveBeenCalledOnce();
    const current = await replacement;
    expect(driver.startScreencast).toHaveBeenCalledTimes(2);
    await expect(
      connection.input({ type: 'text', text: 'late' }, 1),
    ).rejects.toThrow('BROWSER_HUMAN_REQUIRED');
    await current.input({ type: 'text', text: 'fresh' }, 1);
    expect(driver.input).toHaveBeenCalledTimes(2);
    expect(failure).not.toHaveBeenCalled();
    await current.detach();
  });

  it('retires the viewer when a failed click leaves composition active', async () => {
    const abort = vi.fn();
    const owner = createOwner(new AbortController().signal, abort);
    owner.mode = 'human';
    const click = { type: 'click', x: 0.5, y: 0.5 } as const;
    const failure = 'BROWSER_LOGIN_INSPECTION_FAILED';
    const initial = { width: 1280, height: 720 };
    const portrait = { width: 390, height: 780 };
    const driver = {
      input: vi
        .fn()
        .mockRejectedValueOnce(Error(failure))
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Error(failure)),
      clearInput: vi.fn(async () => {}),
      startScreencast: vi.fn(async () => {}),
      stopScreencast: vi.fn(async () => {}),
      viewportSize: vi.fn(() => initial),
      viewportZoom: vi.fn(async () => 1),
      resizeViewport: vi.fn(async () => {
        driver.viewportSize.mockReturnValue(portrait);
      }),
    };
    owner.driver = driver as unknown as LiveBrowserDriver;
    const first = viewer();
    const connection = await owner.attach(1, first);
    await expect(connection.input(click, 1)).rejects.toThrow(failure);
    expect(first.stop).not.toHaveBeenCalled();
    await connection.input({ type: 'composition', text: 'ni' }, 1);
    await expect(connection.resize(portrait)).rejects.toThrow(
      'BROWSER_VIEWPORT_BUSY',
    );

    await expect(connection.input(click, 1)).rejects.toThrow(failure);
    expect(first.stop).toHaveBeenCalledOnce();
    const replacement = await owner.attach(1, viewer());
    expect(driver.clearInput).toHaveBeenCalledOnce();
    await expect(replacement.resize(portrait)).resolves.toEqual({
      ...portrait,
      viewportRevision: 2,
      zoom: 1,
    });
    expect(abort).not.toHaveBeenCalled();
    await replacement.detach();
  });

  it.each(['browser', 'caller'] as const)(
    'ends login waiting when the %s authority ends',
    async (ending) => {
      const browser = new AbortController();
      const caller = new AbortController();
      const owner = createOwner(browser.signal);
      owner.mode = 'login';
      const result = expect(owner.waitForReturn(caller.signal)).rejects.toThrow(
        'BROWSER_LOGIN_WAIT_ENDED',
      );
      (ending === 'browser' ? browser : caller).abort();
      await result;
      expect((ending === 'browser' ? caller : browser).signal.aborted).toBe(
        false,
      );
    },
  );

  it('preserves the same human fence after an unsafe return', async () => {
    const abort = vi.fn();
    const owner = createOwner(new AbortController().signal, abort);
    owner.mode = 'human';
    const current = viewer();
    const driver = {
      prepareForReturn: vi.fn(async () => {
        throw Error('BROWSER_PRIVATE_INPUT_LIMIT');
      }),
      input: vi.fn(async () => {}),
      clearInput: vi.fn(async () => {}),
      startScreencast: vi.fn(async () => {}),
      stopScreencast: vi.fn(async () => {}),
    };
    owner.driver = driver as unknown as LiveBrowserDriver;
    const connection = await owner.attach(1, current);
    await expect(
      connection.control({
        action: 'return',
        fence: 1,
        requestId: randomUUID(),
        saveLoginOrigin: null,
      }),
    ).rejects.toThrow('BROWSER_PRIVATE_INPUT_LIMIT');
    expect(owner.mode).toBe('human');
    expect(owner.fence).toBe(1);
    expect(current.stop).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    await connection.input({ type: 'text', text: 'continued' }, 1);
    expect(driver.input).toHaveBeenCalledOnce();
    await connection.detach();
  });
});
