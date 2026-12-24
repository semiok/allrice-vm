import { z } from 'zod';
import {
  encryptionKey,
  seal,
  unseal,
  type McpServiceScope,
} from '@allrice/database/mcp-services';

export const feishuCredentialsSchema = z.strictObject({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  accessExpiresAt: z.number().int().positive(),
  refreshExpiresAt: z.number().int().positive(),
  scope: z.string(),
});
export type FeishuCredentials = z.infer<typeof feishuCredentialsSchema>;

export function mcpServicesCredentialsKey(value: string | undefined) {
  return encryptionKey(value);
}

export function organizationFeishuSecretAAD(
  organizationId: string,
  appId: string,
  revision: number,
) {
  return Buffer.from(
    JSON.stringify([
      'mcp-services/organization-feishu',
      organizationId,
      appId,
      revision,
    ]),
  );
}

function connectionAAD(
  scope: McpServiceScope,
  generation: number,
  oauthAppId: string,
) {
  return Buffer.from(
    JSON.stringify([
      'mcp-services/credentials',
      scope.organizationId,
      scope.workspaceId,
      scope.personId,
      'feishu',
      generation,
      oauthAppId,
    ]),
  );
}

export function encryptFeishuCredentials(
  value: FeishuCredentials,
  key: Buffer,
  scope: McpServiceScope,
  generation: number,
  appId: string,
) {
  return seal(
    JSON.stringify(value),
    key,
    connectionAAD(scope, generation, appId),
    true,
  );
}

export function decryptFeishuCredentials(
  value: unknown,
  key: Buffer,
  scope: McpServiceScope,
  generation: number,
  appId: string,
) {
  return feishuCredentialsSchema.parse(
    JSON.parse(
      unseal(value, key, connectionAAD(scope, generation, appId), true),
    ),
  );
}

export function verifierAAD(
  scope: McpServiceScope,
  stateHash: string,
  appId: string,
) {
  return Buffer.from(
    JSON.stringify([
      'mcp-services/pkce',
      scope.organizationId,
      scope.workspaceId,
      scope.personId,
      scope.loginSessionId,
      'feishu',
      stateHash,
      appId,
    ]),
  );
}
