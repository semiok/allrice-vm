/** Worker-only proof bound to a Response, never to browser request data. */
export const accountResponseGuard = new WeakMap<
  Response,
  (
    | { verify(signal: AbortSignal): Promise<void> }
    | {
        skillFence: string;
        verify(signal: AbortSignal): Promise<void>;
        assertCurrent(): void;
      }
    | {
        publish(
          write: (body?: string) => void,
          signal: AbortSignal,
        ): Promise<void>;
      }
  ) & { release(): void }
>();
