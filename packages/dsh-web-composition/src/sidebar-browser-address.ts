import { BrowserUrlSchema } from '@allrice/contracts';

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
  if (!explicitHttps) {
    const labels = (
      url.hostname.endsWith('.') ? url.hostname.slice(0, -1) : url.hostname
    ).split('.');
    if (
      labels.length < 2 ||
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
