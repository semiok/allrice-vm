import { z } from 'zod';
import {
  identifier,
  nonempty,
  pageToken,
  providerTool,
  type FeishuRequest,
} from './tools.js';

const pagination = { page_token: pageToken.optional() };
const wikiPath = '/wiki/v2/spaces';
const docxPath = '/docx/v1/documents';
const searchPath = '/suite/docs-api/search/object';
const tables = (app: string) => `/bitable/v1/apps/${app}/tables`;
const records = (app: string, table: string) =>
  `${tables(app)}/${table}/records`;
const tableIdentity = { app_token: identifier, table_id: identifier };
const events = (calendar: string) =>
  `/calendar/v4/calendars/${encodeURIComponent(calendar)}/events`;
const calendarId = nonempty(256)
  .regex(/^[A-Za-z0-9_.@-]+$/)
  .refine((id) => id !== '.' && id !== '..');
const eventTimes = {
  start_time: z.int().nonnegative().max(4_102_444_800),
  end_time: z.int().positive().max(4_102_444_800),
};
const ordered = ({
  start_time,
  end_time,
}: z.output<z.ZodObject<typeof eventTimes>>) => start_time < end_time;
const fields = z.record(nonempty(128), z.json()).refine((value) => {
  const count = Object.keys(value).length;
  return count > 0 && count <= 40 && JSON.stringify(value).length <= 24_000;
});
const filename = nonempty(120)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} _.-]*\.(pdf|docx?|xlsx?|pptx?)$/iu)
  .refine((name) => Buffer.byteLength(name) <= 218);

function feishu<Schema extends z.ZodType>(
  name: string,
  description: string,
  schema: Schema,
  access: 'read' | 'write',
  prepare: (input: z.output<Schema>, operationId: string) => FeishuRequest,
) {
  return providerTool(name, description, schema, access, (input) => ({
    feishu: (operationId) => prepare(input, operationId),
  }));
}

export const feishuTools = [
  feishu(
    'list_wiki_spaces',
    '分页列出用户可访问的飞书知识库。',
    z.strictObject(pagination),
    'read',
    (input) => ({
      path: wikiPath,
      query: { ...input, page_size: 20 },
    }),
  ),
  feishu(
    'list_wiki_nodes',
    '按知识库和父节点列出目录树的下一级。',
    z.strictObject({
      space_id: identifier,
      parent_node_token: identifier.optional(),
      ...pagination,
    }),
    'read',
    ({ space_id, ...query }) => ({
      path: `${wikiPath}/${space_id}/nodes`,
      query: { ...query, page_size: 20 },
    }),
  ),
  providerTool(
    'read_wiki_document',
    '根据知识库节点读取关联的新版飞书文档正文。',
    z.strictObject({
      node_token: identifier,
    }),
    'read',
    ({ node_token }) => ({
      feishu: () => ({
        path: `${wikiPath}/get_node`,
        query: { token: node_token },
      }),
      wiki: 'document',
    }),
  ),
  feishu(
    'search_documents',
    '按关键词搜索本人可见的飞书文档和云空间文件。',
    z.strictObject({
      query: nonempty(256),
      offset: z.int().min(0).max(179).optional(),
      type: z.enum(['doc', 'docx', 'file']).optional(),
    }),
    'read',
    ({ query, offset, type }) => ({
      path: searchPath,
      method: 'POST',
      body: {
        search_key: query,
        offset: offset ?? 0,
        count: 20,
        docs_types: type ? [type] : ['doc', 'file'],
      },
    }),
  ),
  feishu(
    'read_document',
    '按新版飞书文档 ID 获取纯文本正文。',
    z.strictObject({
      document_id: identifier,
    }),
    'read',
    ({ document_id }) => ({ path: `${docxPath}/${document_id}/raw_content` }),
  ),
  feishu(
    'list_document_blocks',
    '分页读取新版飞书文档的区块和附件标识。',
    z.strictObject({
      document_id: identifier,
      ...pagination,
    }),
    'read',
    ({ document_id, ...query }) => ({
      path: `${docxPath}/${document_id}/blocks`,
      query: { ...query, page_size: 20 },
    }),
  ),
  feishu(
    'create_document',
    '创建一篇新版飞书文档。可指定有写权限的文件夹。',
    z.strictObject({
      title: nonempty(256),
      folder_token: identifier.optional(),
    }),
    'write',
    (body) => ({ path: docxPath, method: 'POST', body }),
  ),
  feishu(
    'append_document_blocks',
    '向新版飞书文档末尾追加一个或多个纯文本段落。',
    z.strictObject({
      document_id: identifier,
      paragraphs: z.array(nonempty(2_000)).min(1).max(12),
    }),
    'write',
    ({ document_id, paragraphs }, operationId) => ({
      path: `${docxPath}/${document_id}/blocks/${document_id}/children`,
      method: 'POST',
      query: { client_token: operationId },
      body: {
        index: -1,
        children: paragraphs.map((content) => ({
          block_type: 2,
          text: { elements: [{ text_run: { content } }] },
        })),
      },
    }),
  ),
  feishu(
    'list_bitable_tables',
    '分页列出指定飞书多维表格中的数据表。',
    z.strictObject({
      app_token: identifier,
      ...pagination,
    }),
    'read',
    ({ app_token, ...query }) => ({
      path: tables(app_token),
      query: { ...query, page_size: 20 },
    }),
  ),
  feishu(
    'list_bitable_records',
    '分页读取数据表或指定视图的记录。',
    z.strictObject({
      ...tableIdentity,
      view_id: identifier.optional(),
      ...pagination,
      match: z
        .strictObject({ field_name: nonempty(128), value: nonempty(256) })
        .optional(),
    }),
    'read',
    ({ app_token, table_id, page_token, view_id, match }) => ({
      path: `${records(app_token, table_id)}/search`,
      method: 'POST',
      query: { page_token, page_size: 20 },
      body: {
        view_id,
        automatic_fields: false,
        ...(match && {
          filter: {
            conjunction: 'and',
            conditions: [
              {
                field_name: match.field_name,
                operator: 'is',
                value: [match.value],
              },
            ],
          },
        }),
      },
    }),
  ),
  feishu(
    'create_bitable_record',
    '按字段名和值新增一条多维表格记录。',
    z.strictObject({
      ...tableIdentity,
      fields,
    }),
    'write',
    ({ app_token, table_id, fields }, operationId) => ({
      path: records(app_token, table_id),
      method: 'POST',
      query: { client_token: operationId },
      body: { fields },
    }),
  ),
  feishu(
    'update_bitable_record',
    '按记录 ID 更新多维表格记录中的指定字段。',
    z.strictObject({
      ...tableIdentity,
      record_id: identifier,
      fields,
    }),
    'write',
    ({ app_token, table_id, record_id, fields }) => ({
      path: `${records(app_token, table_id)}/${record_id}`,
      method: 'PUT',
      body: { fields },
    }),
  ),
  feishu(
    'send_message',
    '以本人连接向指定飞书群或用户发一条纯文本消息。',
    z.strictObject({
      receive_id_type: z.enum(['chat_id', 'open_id']),
      receive_id: identifier,
      text: nonempty(12_000),
    }),
    'write',
    ({ receive_id_type, receive_id, text }, operationId) => ({
      path: '/im/v1/messages',
      method: 'POST',
      query: { receive_id_type },
      body: {
        receive_id,
        msg_type: 'text',
        content: JSON.stringify({ text }),
        uuid: operationId,
      },
    }),
  ),
  feishu(
    'get_primary_calendar',
    '读取当前飞书用户的主日历 ID。',
    z.strictObject({}),
    'read',
    () => ({
      path: '/calendar/v4/calendars/primary',
      method: 'POST',
    }),
  ),
  feishu(
    'list_calendar_events',
    '查询给定时间范围内的飞书日程，时间使用 Unix 秒。',
    z
      .strictObject({
        calendar_id: calendarId,
        ...eventTimes,
        ...pagination,
      })
      .refine(ordered, { path: ['end_time'] }),
    'read',
    ({ calendar_id, ...query }) => ({
      path: events(calendar_id),
      query: { ...query, page_size: 20 },
    }),
  ),
  feishu(
    'create_calendar_event',
    '按 Unix 秒起止时间在指定飞书日历创建日程。',
    z
      .strictObject({
        calendar_id: calendarId,
        ...eventTimes,
        summary: nonempty(256),
        description: nonempty(8_000).optional(),
      })
      .refine(ordered, { path: ['end_time'] }),
    'write',
    (
      { calendar_id, start_time, end_time, summary, description },
      operationId,
    ) => ({
      path: events(calendar_id),
      method: 'POST',
      query: { idempotency_key: operationId },
      body: {
        start_time: { timestamp: String(start_time) },
        end_time: { timestamp: String(end_time) },
        summary,
        description,
      },
    }),
  ),
  providerTool(
    'download_attachment',
    '将飞书云空间或文档中的 PDF 或 Office 附件保存到本员工的受控目录。',
    z.strictObject({
      kind: z.enum(['file', 'media']),
      token: identifier,
      filename,
    }),
    'read',
    ({ kind, token, filename }) => ({
      feishu: () => ({
        path: `/drive/v1/${kind === 'media' ? 'medias' : 'files'}/${token}/download`,
      }),
      filename,
    }),
  ),
  providerTool(
    'download_wiki_attachment',
    '将飞书知识库中的 PDF 或 Office 附件保存到本员工的受控目录。',
    z.strictObject({ node_token: identifier, filename }),
    'read',
    ({ node_token, filename }) => ({
      feishu: () => ({
        path: `${wikiPath}/get_node`,
        query: { token: node_token },
      }),
      wiki: 'file',
      filename,
    }),
  ),
];
