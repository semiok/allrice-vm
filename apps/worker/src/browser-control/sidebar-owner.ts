import { randomUUID } from 'node:crypto';
import {
  acknowledgeDEntrySidebarControl,
  requestDEntrySidebarControl,
  sidebarLoginOrigin,
  type createDEntryBrowserRun,
  type getDatabase,
} from '@allrice/database';
import type {
  BrowserObservation,
  SidebarBrowserControl,
  SidebarBrowserInput,
  SidebarBrowserView,
} from '@allrice/contracts';
import type {
  BrowserScreencastFrame,
  LiveBrowserDriver,
} from '@allrice/browser-control';

type Point = { x: number; y: number };
type Viewer = {
  frame(frame: BrowserScreencastFrame): void;
  point(point: Point): void;
  stop(): void;
};

export class SidebarBrowserOwner {
  mode: SidebarBrowserView['mode'] = 'starting';
  fence = 1;
  latest: BrowserObservation | null = null;
  driver?: LiveBrowserDriver;
  private viewer?: Viewer;
  private viewing?: Promise<void>;
  private inputInFlight?: Promise<void>;
  private aiInFlight?: Promise<void>;
  private returned?: (value: BrowserObservation) => void;
  private transition = false;

  constructor(
    readonly opening: Awaited<ReturnType<typeof createDEntryBrowserRun>>,
    private readonly leaseToken: string,
    private readonly db: ReturnType<typeof getDatabase>,
    readonly signal: AbortSignal,
    private readonly abort: (reason: Error) => void,
    readonly check: () => Promise<void>,
  ) {
    signal.addEventListener('abort', () => this.disconnect(), { once: true });
  }

  async assertHuman(fence: number) {
    this.requireHuman(fence);
    await this.check();
    this.requireHuman(fence);
  }

  private requireHuman(fence: number) {
    this.signal.throwIfAborted();
    if (this.mode !== 'human' || this.fence !== fence || this.transition)
      throw Error('BROWSER_HUMAN_REQUIRED');
  }

  beginAgent(fence: number) {
    if (
      this.mode !== 'agent' ||
      this.fence !== fence ||
      this.transition ||
      this.aiInFlight
    )
      throw Error('BROWSER_CONTROL_CHANGED');
    let resolve!: () => void;
    this.aiInFlight = new Promise<void>((done) => {
      resolve = done;
    });
    return () => {
      this.aiInFlight = undefined;
      resolve();
    };
  }

  waitForReturn(signal = this.signal) {
    if (this.mode === 'agent' && this.latest)
      return Promise.resolve(this.latest);
    signal.throwIfAborted();
    return new Promise<BrowserObservation>((resolve, reject) => {
      const fail = () => {
        this.returned = undefined;
        reject(Error('BROWSER_LOGIN_WAIT_ENDED'));
      };
      this.returned = (observation) => {
        signal.removeEventListener('abort', fail);
        resolve(observation);
      };
      signal.addEventListener('abort', fail, { once: true });
    });
  }

  async pauseForLogin() {
    if (this.transition || (this.mode !== 'starting' && this.mode !== 'agent'))
      throw Error('BROWSER_CONTROL_CHANGED');
    this.transition = true;
    try {
      this.disconnect();
      this.fence = await requestDEntrySidebarControl(
        this.opening,
        this.leaseToken,
        {
          effect: 'login',
          fence: this.fence,
          requestId: randomUUID(),
        },
        this.db,
      );
      this.latest = null;
      this.mode = 'login';
    } finally {
      this.transition = false;
    }
  }

  canView(fence: number) {
    return (
      !this.signal.aborted &&
      !this.transition &&
      this.fence === fence &&
      (this.mode === 'agent' || this.mode === 'human' || this.mode === 'login')
    );
  }

  view(): SidebarBrowserView {
    return {
      id: this.opening.workspaceId,
      fence: this.fence,
      mode: this.mode,
      address: this.driver?.address() ?? null,
      occupyingEmployee: null,
    };
  }

  private disconnect() {
    const current = this.viewer;
    this.viewer = undefined;
    current?.stop();
    const driver = this.driver;
    this.viewing = driver?.stopScreencast().catch(() => {
      if (!this.signal.aborted)
        this.abort(Error('BROWSER_SCREENCAST_STOP_FAILED'));
    });
  }

  async attach(fence: number, viewer: Viewer) {
    await this.check();
    const driver = this.driver;
    if (!driver || !this.canView(fence) || this.viewer)
      throw Error('BROWSER_VIEW_UNAVAILABLE');
    this.viewer = viewer;
    try {
      await this.viewing;
      if (this.viewer !== viewer || !this.canView(fence))
        throw Error('BROWSER_VIEW_UNAVAILABLE');
      await driver.startScreencast((frame) => {
        if (this.viewer === viewer && this.canView(fence)) viewer.frame(frame);
      });
      if (this.viewer !== viewer || !this.canView(fence))
        throw Error('BROWSER_VIEW_UNAVAILABLE');
    } catch {
      if (this.viewer === viewer) this.disconnect();
      throw Error('BROWSER_VIEW_UNAVAILABLE');
    }
    return () => {
      if (this.viewer !== viewer) return;
      this.disconnect();
      const clear = () =>
        driver.clearInput().catch(() => {
          if (!this.signal.aborted)
            this.abort(Error('BROWSER_INPUT_STATE_UNKNOWN'));
        });
      this.inputInFlight = Promise.resolve(this.inputInFlight).then(clear);
      const pending = this.inputInFlight;
      void pending.finally(() => {
        if (this.inputInFlight === pending) this.inputInFlight = undefined;
      });
    };
  }

  point(point: Point) {
    if (this.canView(this.fence) && this.mode === 'agent')
      this.viewer?.point(point);
  }

  async input(fence: number, event: SidebarBrowserInput) {
    this.requireHuman(fence);
    const driver = this.driver;
    if (!driver || this.inputInFlight) throw Error('BROWSER_INPUT_BUSY');
    const pending = driver.input(event);
    this.inputInFlight = pending;
    try {
      await pending;
    } finally {
      if (this.inputInFlight === pending) this.inputInFlight = undefined;
    }
  }

  async control(request: SidebarBrowserControl) {
    const driver = this.driver;
    const oldMode = this.mode;
    if (
      !driver ||
      !this.canView(request.fence) ||
      (request.action === 'return'
        ? oldMode !== 'human'
        : request.action === 'takeover' &&
          oldMode !== 'agent' &&
          oldMode !== 'login')
    )
      throw Error('BROWSER_CONTROL_CHANGED');
    this.transition = true;
    let accepted = false;
    try {
      if (request.action === 'return') {
        await this.inputInFlight;
        await driver.clearInput();
        if (await driver.needsLogin()) throw Error('BROWSER_LOGIN_REQUIRED');
      }
      this.fence = await requestDEntrySidebarControl(
        this.opening,
        this.leaseToken,
        {
          effect: request.action,
          fence: request.fence,
          requestId: request.requestId,
        },
        this.db,
      );
      accepted = true;
      this.latest = null;
      this.mode =
        request.action === 'takeover'
          ? 'taking_over'
          : request.action === 'return'
            ? 'resuming'
            : 'closed';
      this.disconnect();
      if (request.action === 'close') {
        this.abort(Error('BROWSER_CLOSE_REQUESTED'));
        return;
      }
      await Promise.all([this.aiInFlight, this.inputInFlight, this.viewing]);
      this.signal.throwIfAborted();
      if (request.action === 'takeover') {
        await acknowledgeDEntrySidebarControl(
          this.opening,
          this.leaseToken,
          this.fence,
          null,
          this.db,
        );
        this.mode = 'human';
      } else {
        const observation = await driver.observeText(this.fence);
        const origin = request.saveLogin
          ? sidebarLoginOrigin(driver.address())
          : null;
        const cookies = origin ? await driver.loginCookies(origin) : null;
        this.latest = await acknowledgeDEntrySidebarControl(
          this.opening,
          this.leaseToken,
          this.fence,
          observation,
          this.db,
          origin && cookies ? { origin, cookies } : undefined,
        );
        this.mode = 'agent';
        if (this.latest) this.returned?.(this.latest);
        this.returned = undefined;
      }
    } catch (error) {
      if (accepted) this.abort(Error('BROWSER_CONTROL_UNCONFIRMED'));
      throw error;
    } finally {
      this.transition = false;
    }
  }
}
