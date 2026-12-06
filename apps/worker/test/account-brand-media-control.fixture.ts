import { accountTurnClockHeader } from '../src/native-web/account-capabilities/turn-context-wire.js';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DEntryAccountHostKey } from '@allrice/contracts';
import {
  createDedicatedDatabase,
  type DEntryAccountHostStore,
  type getDatabase,
} from '@allrice/database';
import {
  createEgressGateway,
  type GuestEgressAccess,
} from '@allrice/egress-gateway';
import {
  PersonVmService,
  PostgresPersonVmStore,
  type PersonVmEgressReceipt,
  type PersonVmNativeWebGuestAddress,
} from '@allrice/person-vm';
import { vi } from 'vitest';
import { z } from 'zod';
import { harness } from '../../../packages/person-vm/src/test-support.ts';
import * as profile from '../src/d-entry/released-profile.js';
import { createProductionStageAAccountControl } from '../src/native-web/production-account-control.js';
import { createProductionPersonVmAuthority } from '../src/person-vm/production-authority.js';
import { createProductionEgressAuthority } from '../src/person-vm/production-egress-authority.js';
import { bindProductionAccountControl } from '../src/person-vm/production-sources.js';

/** Substitute the physical launch. The loopback gateway, VM admission,
 * service registration and Worker authorization are the production paths. */
export async function openBrandMediaControlFixture(
  host: DEntryAccountHostKey,
  store: DEntryAccountHostStore,
  db: ReturnType<typeof getDatabase>,
  jobId: string,
  options?: { reusePhysicalReads: true },
) {
  const lifetime = new AbortController();
  let access: GuestEgressAccess | undefined;
  function installedAccess() {
    if (!access) throw Error('Missing installed account egress access');
    return access;
  }
  const openSql = () => createDedicatedDatabase(db);
  const vmStore = new PostgresPersonVmStore(openSql);
  if (options?.reusePhysicalReads) {
    const physicalRead = db.shortRead;
    if (!physicalRead) throw Error('Missing isolated account proof reader');
    const read = vmStore.read.bind(vmStore);
    // Keep current VM SQL and transaction pins. Stand-alone proofs in the
    // end-to-end scenario borrow its own cancelable short-read pool.
    vmStore.read = (personId, signal, transaction) => {
      if (transaction) return read(personId, signal, transaction);
      const caller =
        signal ?? PostgresPersonVmStore.proofReadSignalFor(personId);
      return physicalRead(
        caller ? AbortSignal.any([caller, lifetime.signal]) : lifetime.signal,
        (tx, active) => read(personId, active, tx),
      );
    };
  }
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
            const access = installedAccess();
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
      return installedAccess();
    },
    async prepareGuestModelAdapter() {
      return {
        ...installedAccess(),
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
  const current = createProductionPersonVmAuthority(lifetime.signal);
  const egress = createProductionEgressAuthority({
    startup: {
      catalog() {
        throw Error('Unexpected employee catalog access');
      },
    },
    modelAuthority: {
      async assertCall() {
        throw Error('Unexpected outbound model call');
      },
    },
    modelRoute: () => false,
    accountHost: true,
    lifetime: lifetime.signal,
  });
  const vm = new PersonVmService({
    ...harness(vmStore).options,
    authority: current.authority,
    egress: {
      prepare: (...args) => gateway.prepare(...args),
      assertActive: (...args) => gateway.assertActive(...args),
      revoke: (...args) => gateway.revoke(...args),
    },
  });
  const gateway = createEgressGateway({
    vm,
    admission: vm.createAdmissionHost({ openSql }),
    authority: egress.authority,
    policy: { routes: [] },
    services: [bindProductionAccountControl(control.service, current, egress)],
    lifetime: lifetime.signal,
    transport: {
      async read() {
        throw Error('Unexpected upstream HTTP read');
      },
    },
    async revokeModel() {},
    provisioner: {
      async endpoint() {
        return {
          host: '127.0.0.1',
          port: 0,
          guestOrigin: 'http://127.0.0.1:0',
        };
      },
      async install(_binding, _mount, value) {
        access = value;
      },
      async remove() {},
    },
  });
  let receipt: PersonVmEgressReceipt | undefined;
  async function close(reason?: unknown) {
    lifetime.abort(reason);
    try {
      if (receipt)
        await gateway.revoke(receipt, 'stop', AbortSignal.timeout(5_000));
    } finally {
      await control.close();
    }
  }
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
    receipt = await gateway.prepare(
      host,
      { gatewayPorts: [], mount: '/fixture/mount' },
      lifetime.signal,
    );
    const [saved] = await db`update person_virtual_machines
      set egress_receipt=${db.json({ ...receipt, gatewayPorts: [...receipt.gatewayPorts] })}
      where person_id=${host.personId} and vm_id=${host.vmId}
        and instance_id=${host.instanceId} and lease_epoch=${host.leaseEpoch}
      returning person_id`;
    if (!saved) throw Error('Missing exact account VM for egress receipt');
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
    await close();
    throw error;
  } finally {
    material.mockRestore();
    seal.mockRestore();
  }
  const controlSecret = secret;
  if (!controlSecret) throw Error('Missing staged account control secret');
  return {
    vm,
    capability: installedAccess().capability,
    secret: controlSecret,
    async handle(request: IncomingMessage, response: ServerResponse) {
      const disconnected = new AbortController();
      response.once('close', () => disconnected.abort());
      const active = AbortSignal.any([lifetime.signal, disconnected.signal]);
      // Share the Guest's model and control origin on macOS. Relay the unchanged
      // request bytes and headers into the actual authenticated egress listener.
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const upstream = await fetch(
        new URL(control.service.path, installedAccess().origin),
        {
          method: request.method,
          headers: {
            authorization: String(request.headers.authorization ?? ''),
            'x-allrice-account-control': String(
              request.headers['x-allrice-account-control'] ?? '',
            ),
            'content-type': String(request.headers['content-type'] ?? ''),
          },
          body: Buffer.concat(chunks),
          signal: active,
        },
      );
      const transportHeaders = Object.fromEntries(
        [accountTurnClockHeader, 'x-allrice-account-retry'].flatMap((name) => {
          const value = upstream.headers.get(name);
          return value === null ? [] : [[name, value]];
        }),
      );
      response.writeHead(upstream.status, {
        ...transportHeaders,
        'content-type':
          upstream.headers.get('content-type') ?? 'application/json',
      });
      response.flushHeaders();
      if (!upstream.body) {
        response.end();
        return;
      }
      await pipeline(
        Readable.fromWeb(
          upstream.body as Parameters<typeof Readable.fromWeb>[0],
        ),
        response,
        { signal: active },
      );
    },
    async request(
      command:
        | 'read-session'
        | 'read-brand-media-grant'
        | 'brand-media'
        | 'brand-media-ai',
      args: object,
      caller?: AbortSignal,
    ) {
      const active = caller
        ? AbortSignal.any([caller, lifetime.signal])
        : lifetime.signal;
      active.throwIfAborted();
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
      const resolved = await control.service.resolve(request, host, active);
      await resolved.dispatch(response, active);
      return {
        status: response.statusCode,
        body: JSON.parse(String(end.mock.calls[0]?.[0])) as unknown,
      };
    },
    close,
  };
}
