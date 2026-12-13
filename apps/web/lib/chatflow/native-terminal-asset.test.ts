import { expect, it } from 'vitest';
import { GET as gateway } from '../../app/api/dsh-ui/terminal-gateway/route';
import { GET as model } from '../../app/api/dsh-ui/terminal-model/route';
import { GET as screen } from '../../app/api/dsh-ui/terminal-screen/route';
import { nativeTerminalVersion } from './native-terminal-asset';

it.each([
  ['gateway', gateway],
  ['model', model],
  ['screen', screen],
] as const)(
  'serves the verified native terminal %s package',
  async (kind, get) => {
    const url = `http://localhost/api/dsh-ui/terminal-${kind}`;
    const response = await get(
      new Request(`${url}?version=${nativeTerminalVersion}`),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('X-DSH-Version')).toBe(nativeTerminalVersion);
    expect(response.headers.get('X-DSH-Source-SHA256')).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    const mismatched = await get(new Request(`${url}?version=unmatched`));
    expect(mismatched.status).toBe(409);
    expect(mismatched.headers.get('Cache-Control')).toBe('no-store');
  },
);
