import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model';
import TypertGateway from '@deepseek-ai/dsh-api-gateway';
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access';
import SessionController from '@deepseek-ai/dsh-api-session-controller';
import LocalAttachments from '@deepseek-ai/dsh-attachment-local';
import * as NativeConnection from '@deepseek-ai/dsh-client-connection';
import { FileUploads } from '@deepseek-ai/dsh-client-file-upload';
import Commands from '@deepseek-ai/dsh-commands';
import SqliteSessionQuery from '@deepseek-ai/dsh-session-query-sqlite';
import Storage from '@deepseek-ai/dsh-storage';
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain';
import * as JsonStorage from '@deepseek-ai/dsh-storage-json';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace';

/** Mount the real Cordis-managed controller over a fixture's agent and journal. */
export async function mountFixtureSessionController(
  ctx: Context,
  root: string,
) {
  if (ctx.get('sessionController')) return ctx.sessionController;
  if (!ctx.get('typert')) await ctx.plugin(TypertRegistry).await();
  if (!ctx.get('attachments'))
    await ctx.plugin(LocalAttachments, { dshHome: root }).await();
  if (!ctx.get('connection')) await ctx.plugin(NativeConnection, {}).await();
  if (!ctx.get('commands')) await ctx.plugin(Commands).await();
  if (!ctx.get('fileUploads')) await ctx.plugin(FileUploads).await();
  if (!ctx.get('remoteAccess')) await ctx.plugin(RemoteAccess).await();
  if (!ctx.get('typertGateway')) await ctx.plugin(TypertGateway, {}).await();
  if (!ctx.get('agentDefaultModel'))
    await ctx
      .plugin(AgentDefaultModel, { provider: 'fixture', model: 'test' })
      .await();
  if (!ctx.get('sessionQuery'))
    await ctx
      .plugin(SqliteSessionQuery, { path: ':memory:', openAt: 'never' })
      .await();
  if (!ctx.get('workspaceRegistry')) {
    if (!ctx.get('storage')) await ctx.plugin(Storage).await();
    await ctx.plugin(JsonStorage, { root: join(root, 'registry') }).await();
    await ctx.plugin(StorageDomain, { backend: 'json' }).await();
    await ctx.plugin(WorkspaceRegistry, {}).await();
  }
  await ctx.plugin(SessionController, {}).await();
  return ctx.sessionController;
}
