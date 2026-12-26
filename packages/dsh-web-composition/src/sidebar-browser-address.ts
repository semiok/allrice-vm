import { BrowserUrlSchema } from '@allrice/contracts';

const privateSuffixes = new Set([
  'local',
  'localhost',
  'internal',
  'test',
  'invalid',
  'onion',
]);

function publicIpv6Host(host: string) {
  // URL has already parsed and canonicalized the literal. Apply the same
  // global range and exclusions as the server's syntax preflight.
  const [first, second] = host.slice(1, -1).split(':');
  const prefix = Number.parseInt(first ?? '0', 16);
  const next = Number.parseInt(second || '0', 16);
  return (
    prefix >= 0x2000 &&
    prefix <= 0x3fff &&
    !(prefix === 0x2001 && (next <= 0x01ff || next === 0x0db8)) &&
    prefix !== 0x2002 &&
    !(prefix === 0x3fff && next <= 0x0fff)
  );
}

export function sidebarBrowserAddress(input: string) {
  const address = input.trim();
  if (!address) return null;
  // 拒绝 URL 构造器会静默忽略的空白和反斜杠。
  if (/[\s\\]/u.test(address)) return null;
  const explicitHttps = address.toLowerCase().startsWith('https://');
  const candidate = explicitHttps ? address : 'https://' + address;
  const parsed = BrowserUrlSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const url = new URL(parsed.data);
  const host = url.hostname.endsWith('.')
    ? url.hostname.slice(0, -1)
    : url.hostname;
  if (host.startsWith('['))
    return explicitHttps && publicIpv6Host(host) ? url.href : null;
  const labels = host.split('.');
  const last = labels.at(-1)!;
  if (
    labels.length < 2 ||
    privateSuffixes.has(last) ||
    // URL normalizes noncanonical IPv4 spellings to dotted decimal.
    [...last].every((digit) => digit >= '0' && digit <= '9')
  )
    return null;
  if (!explicitHttps) {
    if (
      labels.some(
        (label) =>
          // 裸域名各标签遵循 DNS 格式。
          !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label),
      )
    )
      return null;
  }
  return url.href;
}
