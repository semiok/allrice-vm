import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { accountDraftStorageLayout } from '../../lib/d-entry/account-draft-handoff';
import { loginLandingSessionParam } from '@allrice/contracts';
import { loginDestination } from '../../lib/portal/login-destination';
import { portalNavigationPatterns } from '../../lib/portal/navigation-query';
import {
  loginFailure,
  loginFallbackCopy,
  loginUnavailable,
} from './login-failure';
import {
  LOGIN_FALLBACK_TIMEOUT_MS,
  buildLoginFallbackScript,
  type LoginFallbackOptions,
} from './login-fallback-script';

const fixtureSessionId = '22897e57-b840-4bcc-b612-1563eb0f5ad0';

function boundDestination(path: string, origin: string) {
  const url = new URL(path, origin);
  url.searchParams.set(loginLandingSessionParam, fixtureSessionId);
  return url.href;
}

interface MockElement {
  attributes: Map<string, string>;
  listeners: Map<string, Array<(ev: unknown) => void>>;
  textContent: string;
  hidden: boolean;
  disabled: boolean;
  type: string;
  setAttribute: (name: string, value: string) => void;
  getAttribute: (name: string) => string | null;
  removeAttribute: (name: string) => void;
  addEventListener: (name: string, fn: (ev: unknown) => void) => void;
  removeEventListener: (name: string, fn: (ev: unknown) => void) => void;
  emit: (name: string, ev: unknown) => void;
}

function createMockElement(): MockElement {
  const attributes = new Map<string, string>();
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  return {
    attributes,
    listeners,
    textContent: '',
    hidden: false,
    disabled: false,
    type: 'password',
    setAttribute(name, value) {
      attributes.set(name, value);
    },
    getAttribute(name) {
      return attributes.get(name) ?? null;
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    addEventListener(name, fn) {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    },
    removeEventListener(name, fn) {
      const list = listeners.get(name);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    emit(name, ev) {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(ev);
    },
  };
}

async function runFallbackSubmit(params: {
  options?: LoginFallbackOptions;
  pageUrl: string;
  username: string;
  password: string;
  fetchImpl: (url: string, init?: RequestInit) => Promise<unknown>;
  assignThrows?: boolean;
  failDraftCleanup?: boolean;
}) {
  const submitBtn = createMockElement();
  submitBtn.disabled = true;
  const label = createMockElement();
  const arrow = createMockElement();
  const pwdInput = createMockElement();
  const pwdToggle = createMockElement();
  const pwdSlash = createMockElement();
  const errEl = createMockElement();
  errEl.hidden = true;
  const statusEl = createMockElement();
  statusEl.hidden = true;
  const msgEl = createMockElement();
  const reloadBtn = createMockElement();

  const selectors: Record<string, MockElement> = {
    'button[type="submit"]': submitBtn,
    '[data-lf=label]': label,
    '[data-lf=arrow]': arrow,
    'input[name="password"]': pwdInput,
    '.auth-password-toggle': pwdToggle,
    '[data-lf=slash]': pwdSlash,
    '[data-lf=err]': errEl,
    '[data-lf=status]': statusEl,
    '[data-lf=msg]': msgEl,
    '[data-lf=reload]': reloadBtn,
  };

  const form = Object.assign(createMockElement(), {
    querySelector(sel: string) {
      return selectors[sel] ?? null;
    },
  });
  form.setAttribute(
    'data-lf-copy',
    loginFallbackCopy(
      params.options?.entry ?? {
        employeeHost: 'allrice.bplabs.xyz',
        adminHost: 'allrice-admin.bplabs.xyz',
      },
    ),
  );
  form.setAttribute('data-lf-nav', portalNavigationPatterns);
  form.setAttribute('data-lf-storage', accountDraftStorageLayout);

  const parsedUrl = new URL(params.pageUrl);
  const assigned: string[] = [];
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();
  const timers: Array<() => void> = [];

  class MockFormData {
    get(name: string) {
      if (name === 'username') return params.username;
      if (name === 'password') return params.password;
      return null;
    }
  }

  const sandboxWindow = {
    localStorage: new Map<string, string>(),
    ...(params.failDraftCleanup && {
      indexedDB: {
        open() {
          throw Error('Attachment cleanup is blocked');
        },
      },
    }),
    addEventListener(name: string, fn: (ev: unknown) => void) {
      const list = winListeners.get(name) ?? [];
      list.push(fn);
      winListeners.set(name, list);
    },
    removeEventListener(name: string, fn: (ev: unknown) => void) {
      const list = winListeners.get(name);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    setTimeout(fn: () => void) {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout() {
      timers.length = 0;
    },
  };
  Object.assign(sandboxWindow.localStorage, {
    setItem: (key: string, value: string) =>
      sandboxWindow.localStorage.set(key, value),
  });

  const script = buildLoginFallbackScript(params.options);
  vm.runInNewContext(script, {
    window: sandboxWindow,
    document: {
      scripts: [],
      querySelector(sel: string) {
        if (sel === 'form[data-allrice-login-form]') return form;
        return null;
      },
    },
    location: {
      href: parsedUrl.href,
      origin: parsedUrl.origin,
      pathname: parsedUrl.pathname,
      search: parsedUrl.search,
      assign(url: string) {
        if (params.assignThrows) throw new Error('navigation blocked');
        assigned.push(url);
      },
      reload() {},
    },
    URL,
    URLSearchParams,
    AbortController,
    FormData: MockFormData,
    async fetch(url: string, init?: RequestInit) {
      const response = (await params.fetchImpl(url, init)) as Response;
      return {
        ok: response.ok,
        status: response.status,
        async json() {
          const value = await response.json();
          return response.ok
            ? { ...value, sessionId: fixtureSessionId }
            : value;
        },
      };
    },
    clearTimeout: sandboxWindow.clearTimeout,
    performance: { getEntriesByType: () => [] },
  });

  // Trigger the 2.5s timeout fallback activation and submit once.
  timers.shift()?.();
  form.emit('submit', { preventDefault() {} });
  // Drain microtask queue for fetch().then().catch() chain.
  await new Promise<void>((resolve) => setImmediate(resolve));

  return {
    assigned,
    errEl,
    submitBtn,
    label,
    statusEl,
    msgEl,
    storage: sandboxWindow.localStorage,
  };
}

describe('buildLoginFallbackScript', () => {
  it('retains the login-scoped cleanup marker when cleanup fails', async () => {
    const revoked = '8ef6c754-7ecf-4002-86ea-0621c081b695';
    const { assigned, storage } = await runFallbackSubmit({
      pageUrl: 'https://example.test/login',
      username: 'test-user',
      password: 'fixture-password',
      failDraftCleanup: true,
      fetchImpl: async () => Response.json({ homePath: '/', revoked }),
    });
    expect(assigned).toEqual([]);
    expect(
      JSON.parse(storage.get('allrice:auth-authority:' + revoked)!),
    ).toMatchObject({ kind: 'login', revoked });
    expect(storage.get('allrice:auth-authority:epoch')).toBe(
      storage.get('allrice:auth-authority:' + revoked),
    );
  });

  it('emits valid zero-dependency browser JS within the lightweight inline budget', () => {
    const script = buildLoginFallbackScript();
    expect(() => new Function(script)).not.toThrow();
    expect(script).not.toContain('__name');
    expect(script).toContain('"h":"/"');
    expect(script).toContain(`"t":${LOGIN_FALLBACK_TIMEOUT_MS}`);
    expect(gzipSync(script).length).toBeLessThanOrEqual(2800);
  });

  it('escapes script-breaking characters in serialized configuration', () => {
    const script = buildLoginFallbackScript({
      bootstrap: {
        username: 'admin',
        homePath: '/runtime-console',
      },
      entry: {
        employee: false,
        employeeHost: 'emp</script><img src=x>.example',
        adminHost: 'adm\u2028\u2029.example',
      },
    });
    expect(() => new Function(script)).not.toThrow();
    expect(script).not.toContain('</script>');
    expect(script).not.toContain('\u2028');
    expect(script).not.toContain('\u2029');
    expect(script).toContain('"b":true');
    expect(script).toContain('"e":false');
    expect(script).toContain('"h":"/runtime-console"');
  });

  it('matches loginDestination and safeNavigationQuery 1:1 across redirect and credential-stripping cases', async () => {
    const origin = 'https://allrice.bplabs.xyz';
    const nextCases = [
      null,
      'https://evil.test/chatflow',
      '//evil.test/chatflow',
      '/\\evil.test/chatflow',
      'javascript:alert(1)',
      '/api/v1/auth/logout',
      '/runtime-console?view=activity',
      '/workspace/mcp?connectionId=kept&password=p1&token=t1&allrice_session=s1&api_key=k1&secret=x1',
      '/?next=%2Fworkspace%2Fmcp%3Fpassword%3Dleak%26tab%3D1',
      '/?next=https%3A%2F%2Fevil.test%2Fchatflow',
      '/r/EAAAABAASACAAAAAAAAAAw',
    ];

    for (const employee of [true, false]) {
      for (const next of nextCases) {
        const pageUrl = next
          ? `${origin}/login?next=${encodeURIComponent(next)}`
          : `${origin}/login`;
        const homePath = employee ? '/' : '/runtime-console';
        const expected = loginDestination(next, homePath, origin, employee);
        const result = await runFallbackSubmit({
          options: {
            entry: {
              employee,
              employeeHost: 'allrice.bplabs.xyz',
              adminHost: 'allrice-admin.bplabs.xyz',
            },
          },
          pageUrl,
          username: 'alice',
          password: 'synthetic-password',
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({ homePath }),
          }),
        });
        expect(result.assigned, `employee=${employee} next=${next}`).toEqual([
          boundDestination(expected, origin),
        ]);
      }
    }

    const deepLink = '/?workspaceId=W&employeeInstanceId=E&threadId=T';
    for (const [homePath, destination] of [
      ['/', deepLink],
      ['/runtime-console', '/runtime-console'],
    ] as const) {
      const result = await runFallbackSubmit({
        options: {
          entry: {
            employee: false,
            employeeHost: 'localhost',
            adminHost: 'localhost',
          },
        },
        pageUrl: 'http://localhost/login?next=' + encodeURIComponent(deepLink),
        username: 'alice',
        password: 'synthetic-password',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ homePath }),
        }),
      });
      expect(result.assigned).toEqual([
        boundDestination(destination, 'http://localhost'),
      ]);
    }

    // Defense-in-depth: tampered server homePath cannot redirect off-origin.
    const tampered = await runFallbackSubmit({
      pageUrl: `${origin}/login`,
      username: 'alice',
      password: 'synthetic-password',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ homePath: 'https://evil.test/phish' }),
      }),
    });
    expect(tampered.assigned).toEqual([boundDestination('/', origin)]);
  });

  it('matches loginFailure 1:1, preserves bootstrap username payload, and unlocks if navigation throws', async () => {
    const entry = {
      employee: true,
      employeeHost: 'allrice.bplabs.xyz',
      adminHost: 'allrice-admin.bplabs.xyz',
    };
    const failureCases: Array<[number, string | undefined]> = [
      [403, 'AUTHORIZATION_DENIED'],
      [401, 'AUTHENTICATION_REQUIRED'],
      [400, 'VALIDATION_FAILED'],
      [429, undefined],
      [502, undefined],
    ];
    for (const [status, code] of failureCases) {
      const result = await runFallbackSubmit({
        options: { entry },
        pageUrl: 'https://allrice.bplabs.xyz/login',
        username: 'alice',
        password: 'synthetic-password',
        fetchImpl: async () => ({
          ok: false,
          status,
          json: async () => (code ? { error: { code } } : null),
        }),
      });
      expect(result.errEl.hidden).toBe(false);
      expect(result.errEl.textContent).toBe(loginFailure(status, code, entry));
      expect(result.submitBtn.disabled).toBe(false);
      expect(result.label.textContent).toBe('登录');
    }

    // Bootstrap admin entry always sends `{ username }` even if account contains `@`.
    let sentBody = '';
    const bootstrapResult = await runFallbackSubmit({
      options: {
        bootstrap: {
          username: 'admin@corp.test',
          homePath: '/runtime-console',
        },
        entry: { ...entry, employee: false },
      },
      pageUrl: 'https://allrice-admin.bplabs.xyz/login',
      username: 'admin@corp.test',
      password: 'synthetic-password',
      fetchImpl: async (_url, init) => {
        sentBody = String(init?.body ?? '');
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
        };
      },
    });
    expect(JSON.parse(sentBody)).toEqual({
      username: 'admin@corp.test',
      password: 'synthetic-password',
    });
    expect(bootstrapResult.assigned).toEqual([
      boundDestination('/runtime-console', 'https://allrice-admin.bplabs.xyz'),
    ]);

    // If location.assign throws after 200 JSON, fallback catches and unlocks submit cleanly.
    const throwResult = await runFallbackSubmit({
      pageUrl: 'https://allrice.bplabs.xyz/login',
      username: 'alice',
      password: 'synthetic-password',
      assignThrows: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ homePath: '/' }),
      }),
    });
    expect(throwResult.errEl.textContent).toBe(loginUnavailable);
    expect(throwResult.submitBtn.disabled).toBe(false);
    expect(throwResult.label.textContent).toBe('登录');
  });
});
