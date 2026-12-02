import { randomBytes } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { DEntryAccountHostKey } from '@allrice/contracts';
import type { DEntryAccountHostStore } from '@allrice/database';
import type {
  PersonVmNativeWebGuestAddress,
  PersonVmStore,
} from '@allrice/person-vm';
import { vi } from 'vitest';
import { z } from 'zod';
import * as profile from '../src/d-entry/released-profile.js';
import { createProductionStageAAccountControl } from '../src/native-web/production-account-control.js';

/** Substitute physical launch only. The real launch planner emits the relay
 * configuration and the Worker uses its production authenticated resolver. */
export async function openBrandMediaControlFixture(
  host: DEntryAccountHostKey,
  store: DEntryAccountHostStore,
  vmStore: Pick<PersonVmStore, 'read'>,
  jobId: string,
) {
  const lifetime = new AbortController();
  const access = {
    origin: 'http://127.0.0.1:31234',
    capability: randomBytes(32).toString('base64url'),
  };
  const runtimeDigest = '1'.repeat(64);
  let secret: string | undefined;
  const control = createProductionStageAAccountControl({
    lifetime: lifetime.signal,
    store,
    vmStore,
    native: {
      async openAccountWebGuest() {
        return {
          receipt: {
            binding: host,
            rosterDigest: '2'.repeat(64),
            endpoints: [],
            slots: [{ hostPort: 31235, guestPort: 31235 }],
          },
          async readNativeWebGuestAddress() {
            return '172.16.0.2' as PersonVmNativeWebGuestAddress;
          },
          async readNativeWebAuth(_request, signal) {
            // This scenario owns only the reverse service. Join the inactive
            // editor attachment when the fixture stops.
            await new Promise<void>((resolve) => {
              if (!signal || signal.aborted) resolve();
              else
                signal.addEventListener('abort', () => resolve(), {
                  once: true,
                });
            });
            throw (
              signal?.reason ?? Error('No editor attachment in this fixture')
            );
          },
          async readRetainedControl() {
            throw Error('No retained guest in this fixture');
          },
          async stage(files) {
            const patch = files.find(({ path }) =>
              path.endsWith('/owner.patch.json'),
            );
            if (!patch) throw Error('Missing staged account profile');
            const entries = z
              .array(z.object({ insert: z.array(z.unknown()).optional() }))
              .parse(JSON.parse(patch.contents));
            const account = entries
              .flatMap(({ insert }) => insert ?? [])
              .map((entry) =>
                z
                  .object({
                    id: z.literal('allrice-account-guest-control'),
                    config: z.object({
                      secret: z.string().length(64),
                      reverseOrigin: z.literal(access.origin),
                      egressCapability: z.literal(access.capability),
                      brandMedia: z.object({
                        readTool: z.object({
                          name: z.literal('workspace_brand_media_read'),
                        }),
                      }),
                    }),
                  })
                  .safeParse(entry),
              )
              .find(({ success }) => success);
            if (!account?.success)
              throw Error('Missing BrandMedia relay in staged profile');
            secret = account.data.config.secret;
          },
        };
      },
    },
    async readEgress() {
      return access;
    },
    async prepareGuestModelAdapter() {
      return {
        ...access,
        provider: 'openai-codex',
        model: 'fixture-codex',
        modelInfo: {
          provider: 'openai-codex',
          id: 'fixture-codex',
          name: 'Fixture',
        },
      };
    },
    configuration: {
      publicOrigin: 'https://example.test',
      cliPath:
        '/opt/allrice/dsh/' +
        runtimeDigest +
        '/node_modules/@deepseek-ai/dsh/lib/bin.js',
      startupTimeoutMs: 5000,
      cleanupTimeoutMs: 5000,
      terminalEnabled: false,
      nativeMemoryEnabled: false,
    },
  });
  const seal = vi
    .spyOn(profile, 'readWorkerEmployeeWebSeal')
    .mockResolvedValueOnce({
      directory: '/fixture/profile',
      manifestSha256: '3'.repeat(64),
    });
  const material = vi
    .spyOn(profile, 'readReleasedGuestProfile')
    .mockResolvedValueOnce([{ path: 'package.json', contents: '{}' }]);
  try {
    await control.control.command(host, lifetime.signal, {
      scope: {
        binding: host,
        signal: lifetime.signal,
        async assertCurrent() {},
      },
      attachedMount: '/fixture/mount',
      seal: { runtimeDigest, bwrapSha256: '4'.repeat(64) } as NonNullable<
        Parameters<typeof control.control.command>[2]
      >['seal'],
    });
    if (!secret) throw Error('Missing staged reverse secret');
    const exit = { exitCode: 0, timedOut: false };
    control.control.adopt?.(
      host,
      {
        binding: host,
        jobId,
        async wait(signal) {
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else
              signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return exit;
        },
        async cancelAndWait() {
          return exit;
        },
      },
      lifetime.signal,
    );
  } catch (error) {
    lifetime.abort();
    await control.close();
    throw error;
  } finally {
    material.mockRestore();
    seal.mockRestore();
  }
  const controlSecret = secret;
  if (!controlSecret) throw Error('Missing staged account control secret');
  return {
    capability: access.capability,
    secret: controlSecret,
    async handle(request: IncomingMessage, response: ServerResponse) {
      if (request.headers.authorization !== 'Bearer ' + access.capability)
        throw Error('Incorrect account egress capability');
      const disconnected = new AbortController();
      response.once('close', () => disconnected.abort());
      const active = AbortSignal.any([lifetime.signal, disconnected.signal]);
      const resolved = await control.service.resolve(request, host, active);
      try {
        await resolved.dispatch(response, active);
      } finally {
        await resolved.close?.();
      }
    },
    async request(
      command: 'read-brand-media-grant' | 'brand-media',
      args: object,
    ) {
      const body = Buffer.from(
        JSON.stringify({ generation: host.generation, command, args }),
      );
      const request = new IncomingMessage(new Socket());
      request.headers['x-allrice-account-control'] = controlSecret;
      request.method = 'POST';
      request.url = '/v1/account-control';
      request.push(body);
      request.push(null);
      const response = new ServerResponse(request);
      const end = vi.spyOn(response, 'end');
      const resolved = await control.service.resolve(
        request,
        host,
        lifetime.signal,
      );
      await resolved.dispatch(response, lifetime.signal);
      return {
        status: response.statusCode,
        body: JSON.parse(String(end.mock.calls[0]?.[0])) as unknown,
      };
    },
    async close() {
      lifetime.abort();
      await control.close();
    },
  };
}
