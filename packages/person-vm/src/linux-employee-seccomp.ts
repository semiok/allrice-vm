import { denyLinuxEmployee } from './linux-employee-layout.ts';

// Audit ABI and syscall numbers from Linux UAPI headers for supported guests.
const abis = {
  arm64: { audit: 0xc00000b7, blocked: [33, 37, 198, 200, 203, 425] },
  x64: { audit: 0xc000003e, blocked: [41, 42, 49, 86, 133, 259, 265, 425] },
} as const;

const readWord = 0x20;
const jumpEqual = 0x15;
const jumpSet = 0x45;
const result = 0x06;
const killProcess = 0x80000000;
const permissionDenied = 0x00050001;
const allow = 0x7fff0000;

/** Linux classic BPF disallows sockets, hardlinks, special files and new io_uring instances. The
 * workspace persists across requests, so a mount/PID/net namespace alone
 * cannot isolate Unix socket endpoints placed in the shared workspace. */
export function linuxEmployeeSeccomp(arch: string) {
  if (arch !== 'arm64' && arch !== 'x64')
    denyLinuxEmployee('unsupported seccomp architecture');
  const { audit, blocked } = abis[arch];
  const instructions = [
    [readWord, 0, 0, 4], // seccomp_data.arch
    [jumpEqual, 1, 0, audit],
    [result, 0, 0, killProcess],
    [readWord, 0, 0, 0], // seccomp_data.nr
    // The x32 compatibility ABI shares the x64 audit architecture.
    [jumpSet, 0, 1, 0x40000000],
    [result, 0, 0, killProcess],
    ...blocked.flatMap((number) => [
      [jumpEqual, 0, 1, number],
      [result, 0, 0, permissionDenied],
    ]),
    [result, 0, 0, allow],
  ] as const;
  const bytes = Buffer.alloc(instructions.length * 8);
  instructions.forEach(([code, whenTrue, whenFalse, value], i) => {
    const offset = i * 8;
    bytes.writeUInt16LE(code!, offset);
    bytes.writeUInt8(whenTrue!, offset + 2);
    bytes.writeUInt8(whenFalse!, offset + 3);
    bytes.writeUInt32LE(value!, offset + 4);
  });
  return bytes;
}
