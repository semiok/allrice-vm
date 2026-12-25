import { feishuTools } from './feishu-tools.js';

// The Worker calls a fixed action list within these provider grants. They
// are requested when a person connects or reconnects their own Feishu account.
export const feishuRuntimeScopes = [
  'offline_access',
  'wiki:wiki:readonly',
  'docx:document',
  'drive:drive:readonly',
  'bitable:app',
  'im:message',
  'im:message.send_as_user',
  'calendar:calendar',
] as const;

export function feishuAllowsTool(name: string, scope: string) {
  const grants = new Set(scope.split(/\s+/u));
  const has = (...candidates: string[]) =>
    candidates.some((grant) => grants.has(grant));
  switch (name) {
    case 'list_wiki_spaces':
      return has('wiki:wiki:readonly', 'wiki:wiki', 'wiki:space:retrieve');
    case 'list_wiki_nodes':
      return has('wiki:wiki:readonly', 'wiki:wiki', 'wiki:node:list');
    case 'read_wiki_document':
      return (
        has('wiki:wiki:readonly', 'wiki:wiki', 'wiki:node:read') &&
        has('docx:document', 'docx:document:readonly')
      );
    case 'search_documents':
      return has('drive:drive:readonly', 'drive:drive', 'search:docs:read');
    case 'download_attachment':
      return has('drive:drive:readonly', 'drive:drive');
    case 'download_wiki_attachment':
      return (
        has('drive:drive:readonly', 'drive:drive') &&
        has('wiki:wiki:readonly', 'wiki:wiki', 'wiki:node:read')
      );
    case 'read_document':
    case 'list_document_blocks':
      return has('docx:document', 'docx:document:readonly');
    case 'create_document':
    case 'append_document_blocks':
      return has('docx:document');
    case 'list_bitable_tables':
    case 'list_bitable_records':
      return has('bitable:app', 'bitable:app:readonly');
    case 'create_bitable_record':
    case 'update_bitable_record':
      return has('bitable:app');
    case 'send_message':
      return grants.has('im:message') && grants.has('im:message.send_as_user');
    case 'get_primary_calendar':
    case 'list_calendar_events':
      return has('calendar:calendar', 'calendar:calendar:readonly');
    case 'create_calendar_event':
      return has('calendar:calendar', 'calendar:calendar.event:create');
    default:
      return false;
  }
}

export function feishuToolGrants(scope: string) {
  return feishuTools
    .filter(({ name }) => feishuAllowsTool(name, scope))
    .map(({ name }) => name);
}
