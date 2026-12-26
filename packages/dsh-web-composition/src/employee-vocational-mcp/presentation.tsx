import type { McpServiceDirectoryResponse } from '@allrice/contracts/mcp-services';

export type McpService = McpServiceDirectoryResponse['services'][number];

export function mcpServiceIcon({
  appKey,
  name,
  description,
  category,
}: McpService) {
  return { kind: 'mcp' as const, appKey, title: name, description, category };
}

export function mcpServiceCardMeta(service: McpService) {
  if (service.status === 'active') {
    const label = service.externalAccountLabel?.trim();
    return label ? `已绑定 · ${label}` : '已绑定账号';
  }
  if (service.appKey === 'feishu' && service.status === 'expired')
    return '需要重新授权';
  return service.appKey === 'gmail'
    ? 'Google 邮箱授权'
    : service.authorizationLabel;
}

export function mcpServiceSubtitle(service: McpService) {
  if (service.status === 'not_connected' || service.status === 'revoked')
    return '未连接';
  const status =
    service.status === 'active'
      ? '已连接'
      : service.appKey === 'feishu'
        ? '需要重新授权'
        : '授权已过期';
  const label = service.externalAccountLabel?.trim();
  return label ? `${status} · ${label}` : status;
}
