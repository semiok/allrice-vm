import { z } from 'zod';
import {
  identifier,
  nonempty,
  pageToken,
  providerTool,
  type HostedApp,
  type ProviderTool,
} from './tools.js';

// Versions from Composio's published toolkit catalog. The API's default
// v3 version is the legacy schema, so every request carries its pin.
const versions = {
  notion: '20261211_00',
  github: '20261208_00',
  linear: '20261211_01',
  gmail: '20261216_01',
} satisfies Record<HostedApp, string>;

function action<Schema extends z.ZodType>(
  app: HostedApp,
  name: string,
  description: string,
  schema: Schema,
  slug: string,
  access: ProviderTool['access'],
  args: (input: z.output<Schema>) => object,
) {
  return providerTool(name, description, schema, access, (input) => ({
    hosted: { slug, version: versions[app], arguments: args(input) },
  }));
}

const repository = {
  owner: identifier,
  repo: nonempty(100)
    .regex(/^[A-Za-z0-9_.-]+$/u)
    .refine((name) => name !== '.' && name !== '..'),
};
const page = z.int().positive().max(100);
const email = z.email().max(254);
const issueNumber = z.int().positive().max(2_147_483_647);

export const hostedTools = {
  notion: [
    action(
      'notion',
      'search_pages',
      '搜索 Notion 已共享给连接的页面和数据库。',
      z.strictObject({
        query: nonempty(256),
        cursor: pageToken.optional(),
      }),
      'NOTION_SEARCH_NOTION_PAGE',
      'read',
      ({ query, cursor }) => ({
        query,
        page_size: 20,
        start_cursor: cursor,
      }),
    ),
    action(
      'notion',
      'read_page_blocks',
      '分页读取 Notion 页面或区块的下一级内容。',
      z.strictObject({
        block_id: z.uuid(),
        cursor: pageToken.optional(),
      }),
      'NOTION_FETCH_BLOCK_CONTENTS',
      'read',
      ({ block_id, cursor }) => ({
        block_id,
        page_size: 30,
        start_cursor: cursor,
      }),
    ),
    action(
      'notion',
      'create_page',
      '在给定 Notion 页面下新建子页面。',
      z.strictObject({
        parent_id: z.uuid(),
        title: nonempty(256),
        markdown: nonempty(12_000).optional(),
      }),
      'NOTION_CREATE_NOTION_PAGE',
      'write',
      (input) => input,
    ),
  ],
  github: [
    action(
      'github',
      'list_issues',
      '分页列出指定 GitHub 仓库的 Issue。',
      z.strictObject({
        ...repository,
        state: z.enum(['open', 'closed', 'all']).optional(),
        page: page.optional(),
      }),
      'GITHUB_LIST_REPOSITORY_ISSUES',
      'read',
      (input) => ({
        ...input,
        per_page: 20,
      }),
    ),
    action(
      'github',
      'get_issue',
      '读取指定 GitHub 仓库的一个 Issue。',
      z.strictObject({
        ...repository,
        issue_number: issueNumber,
      }),
      'GITHUB_GET_AN_ISSUE',
      'read',
      (input) => input,
    ),
    action(
      'github',
      'list_pull_requests',
      '分页列出指定 GitHub 仓库的 Pull Request。',
      z.strictObject({
        ...repository,
        state: z.enum(['open', 'closed', 'all']).optional(),
        page: page.optional(),
      }),
      'GITHUB_LIST_PULL_REQUESTS',
      'read',
      (input) => ({
        ...input,
        per_page: 20,
      }),
    ),
    action(
      'github',
      'create_issue',
      '在给定 GitHub 仓库创建 Issue。',
      z.strictObject({
        ...repository,
        title: nonempty(256),
        body: nonempty(12_000).optional(),
      }),
      'GITHUB_CREATE_AN_ISSUE',
      'write',
      (input) => input,
    ),
    action(
      'github',
      'comment_on_issue',
      '在给定 GitHub Issue 或 Pull Request 发表评论。',
      z.strictObject({
        ...repository,
        issue_number: issueNumber,
        body: nonempty(12_000),
      }),
      'GITHUB_CREATE_AN_ISSUE_COMMENT',
      'write',
      (input) => input,
    ),
  ],
  linear: [
    action(
      'linear',
      'search_issues',
      '按关键词搜索当前 Linear 工作区的 Issue。',
      z.strictObject({
        query: nonempty(256),
      }),
      'LINEAR_SEARCH_ISSUES',
      'read',
      (input) => ({ ...input, first: 20 }),
    ),
    action(
      'linear',
      'get_issue',
      '读取一个 Linear Issue。支持 Issue 标识或 UUID。',
      z.strictObject({
        issue_id: identifier,
      }),
      'LINEAR_GET_LINEAR_ISSUE',
      'read',
      (input) => input,
    ),
    action(
      'linear',
      'create_issue',
      '在指定 Linear Team 创建 Issue。',
      z.strictObject({
        team_id: z.uuid(),
        title: nonempty(256),
        description: nonempty(12_000).optional(),
      }),
      'LINEAR_CREATE_LINEAR_ISSUE',
      'write',
      (input) => input,
    ),
    action(
      'linear',
      'comment_on_issue',
      '在指定 Linear Issue 发表 Markdown 评论。',
      z.strictObject({
        issue_id: z.uuid(),
        body: nonempty(12_000),
      }),
      'LINEAR_CREATE_LINEAR_COMMENT',
      'write',
      (input) => input,
    ),
  ],
  gmail: [
    action(
      'gmail',
      'search_messages',
      '按 Gmail 搜索语法分页查询邮件摘要。',
      z.strictObject({
        query: nonempty(512),
        page_token: pageToken.optional(),
      }),
      'GMAIL_FETCH_EMAILS',
      'read',
      (input) => ({
        ...input,
        user_id: 'me',
        max_results: 20,
        include_payload: false,
        verbose: false,
      }),
    ),
    action(
      'gmail',
      'get_message',
      '读取当前 Gmail 邮箱的一封邮件。',
      z.strictObject({
        message_id: identifier,
      }),
      'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID',
      'read',
      (input) => ({
        ...input,
        user_id: 'me',
        format: 'full',
      }),
    ),
    action(
      'gmail',
      'get_thread',
      '读取当前 Gmail 邮箱的一个邮件会话。',
      z.strictObject({
        thread_id: identifier,
      }),
      'GMAIL_FETCH_MESSAGE_BY_THREAD_ID',
      'read',
      (input) => ({
        ...input,
        user_id: 'me',
        format: 'full',
      }),
    ),
    action(
      'gmail',
      'send_email',
      '以当前 Gmail 账号发送纯文本邮件给指定收件人。',
      z.strictObject({
        to: email,
        subject: nonempty(256),
        body: nonempty(24_000),
      }),
      'GMAIL_SEND_EMAIL',
      'write',
      ({ to, ...input }) => ({
        ...input,
        recipient_email: to,
        user_id: 'me',
        is_html: false,
      }),
    ),
  ],
} satisfies Record<HostedApp, readonly ProviderTool[]>;
