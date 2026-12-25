import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';
import type {
  publishDEntryAccountOutput,
  publishDEntryScopedLoginOutput,
} from '@allrice/database';

export function createDEntryNativeGateway(options: {
  port: number;
  probe?: (url: string, init: RequestInit) => Promise<Response>;
  connect?: (
    url: URL,
    options: { headers: { authorization: string }; followRedirects: false },
  ) => WebSocket;
  publishAccount?: typeof publishDEntryAccountOutput;
  sendLoginFrame?: (
    login: Parameters<typeof publishDEntryScopedLoginOutput>[0],
    signal: AbortSignal,
    send: () => Promise<void>,
  ) => Promise<void>;
}): {
  matches(request: IncomingMessage): boolean;
  upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void>;
  close(): Promise<void>;
};
