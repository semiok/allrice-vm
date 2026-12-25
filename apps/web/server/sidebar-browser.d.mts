import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

export function createSidebarBrowserGateway(options: {
  port: number;
  browserSession(request: IncomingMessage): string | undefined;
}): {
  matches(request: IncomingMessage): boolean;
  upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void>;
  close(): Promise<void>;
};
