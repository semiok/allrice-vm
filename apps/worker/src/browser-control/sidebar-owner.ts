import { randomUUID } from 'node:crypto';
import {
  acknowledgeDEntrySidebarControl,
  requestDEntrySidebarControl,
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
  stop(replaced?: boolean): void;
};
export type SidebarViewerConnection = {
  detach(): Promise<void>;
  input(event: SidebarBrowserInput): Promise<void>;
  control(request: SidebarBrowserControl): Promise<void>;
};

export class SidebarBrowserOwner {
  mode: SidebarBrowserView['mode'] = 'starting';
  fence = 1;
  latest: BrowserObservation | null = null;
  driver?: LiveBrowserDriver;
  private viewer?: Viewer;
  private inputViewer?: Viewer;
  private viewing?: Promise<void>;
  private draining?: Promise<void>;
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
    const viewer = this.inputViewer;
    this.requireHuman(fence, viewer);
    await this.check();
    this.requireHuman(fence, viewer);
  }

  private requireHuman(fence: number, viewer?: Viewer) {
    this.signal.throwIfAborted();
    if (
      !viewer ||
      this.viewer !== viewer ||
      this.mode !== 'human' ||
      this.fence !== fence ||
      this.transition
    )
      throw Error('BROWSER_HUMAN_REQUIRED');
  }

  assertModelObservation(fence: number) {
    this.signal.throwIfAborted();
    if (
      this.fence !== fence ||
      (this.mode !== 'resuming' &&
        (this.transition ||
          (this.mode !== 'agent' && this.mode !== 'starting')))
    )
      throw Error('BROWSER_CONTROL_CHANGED');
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

  waitForReturn(caller = this.signal) {
    const signal = AbortSignal.any([this.signal, caller]);
    signal.throwIfAborted();
    if (this.mode === 'agent' && this.latest)
      return Promise.resolve(this.latest);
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

  private disconnect(replaced = false) {
    const current = this.viewer;
    this.viewer = undefined;
    this.inputViewer = undefined;
    const driver = this.driver;
    if (current && driver) {
      this.draining = Promise.all([
        this.draining,
        this.inputInFlight?.catch(() => undefined),
      ])
        .then(() => driver.clearInput())
        .catch(() => {
          if (!this.signal.aborted)
            this.abort(Error('BROWSER_INPUT_STATE_UNKNOWN'));
        });
    }
    this.viewing = driver?.stopScreencast().catch(() => {
      if (!this.signal.aborted)
        this.abort(Error('BROWSER_SCREENCAST_STOP_FAILED'));
    });
    current?.stop(replaced);
  }

  async attach(
    fence: number,
    viewer: Viewer,
    signal = this.signal,
  ): Promise<SidebarViewerConnection> {
    await this.check();
    signal.throwIfAborted();
    const driver = this.driver;
    if (!driver || !this.canView(fence))
      throw Error('BROWSER_VIEW_UNAVAILABLE');
    // The upgrade already matched the exact login, employee and thread. Drop
    // the old viewer synchronously, then join its input and renderer teardown.
    if (this.viewer) this.disconnect(true);
    this.viewer = viewer;
    try {
      await Promise.all([this.viewing, this.draining]);
      if (this.viewer !== viewer || !this.canView(fence))
        throw Error('BROWSER_VIEW_UNAVAILABLE');
      signal.throwIfAborted();
      await driver.startScreencast((frame) => {
        if (this.viewer === viewer && this.canView(fence)) viewer.frame(frame);
      });
      signal.throwIfAborted();
      if (this.viewer !== viewer || !this.canView(fence))
        throw Error('BROWSER_VIEW_UNAVAILABLE');
    } catch {
      if (this.viewer === viewer) this.disconnect();
      await Promise.all([this.viewing, this.draining]);
      throw Error('BROWSER_VIEW_UNAVAILABLE');
    }
    return {
      detach: async () => {
        if (this.viewer === viewer) this.disconnect();
        await Promise.all([this.viewing, this.draining]);
      },
      input: (event) => this.input(fence, viewer, event),
      control: (request) => this.control(viewer, request),
    };
  }

  point(point: Point) {
    if (this.canView(this.fence) && this.mode === 'agent')
      this.viewer?.point(point);
  }

  private async input(
    fence: number,
    viewer: Viewer,
    event: SidebarBrowserInput,
  ) {
    this.requireHuman(fence, viewer);
    const driver = this.driver;
    if (!driver || this.inputInFlight) throw Error('BROWSER_INPUT_BUSY');
    this.inputViewer = viewer;
    const pending = driver.input(event);
    this.inputInFlight = pending;
    try {
      await pending;
    } finally {
      if (this.inputInFlight === pending) this.inputInFlight = undefined;
    }
  }

  private async control(viewer: Viewer, request: SidebarBrowserControl) {
    const driver = this.driver;
    const oldMode = this.mode;
    if (
      !driver ||
      this.viewer !== viewer ||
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
        await driver.prepareForReturn();
      }
      if (this.viewer !== viewer) throw Error('BROWSER_CONTROL_CHANGED');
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
      await Promise.all([this.aiInFlight, this.draining, this.viewing]);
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
        const origin = request.saveLoginOrigin;
        const cookies =
          origin && driver.siteOrigin() === origin
            ? await driver.loginCookies(origin).catch(() => null)
            : null;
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
