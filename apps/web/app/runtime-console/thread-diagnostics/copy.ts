import type { ThreadDiagnosticRow } from '@allrice/contracts/thread-diagnostics';

export const categories = {
  platform: '平台 Bug',
  external: '外部模型与网络',
  latency: '体验卡顿',
  authorization: '授权配置失效',
} as const;
export const statuses = {
  failed: '失败',
  canceled: '已取消',
  unknown: '结果待核对',
  recovered: '已恢复',
} as const;
const sourceLabels: Record<ThreadDiagnosticRow['source'], string> = {
  startup: 'Person VM 启动',
  entry: '会话入口失败',
  model: '模型请求失败',
  mcp: '受管 MCP 调用失败',
  browser: '云端浏览器异常',
  cancel: '用户在首字前取消',
  ws: '原生连接中断',
};
const codeLabels: Record<string, string> = {
  STARTUP_READY: 'Person VM 准备完成',
  STARTUP_WAIT_EXCEEDED: 'Person VM 启动超过等待窗口',
  PROVIDER_TIMEOUT: '模型请求超时',
  TOOL_OUTCOME_UNKNOWN: '受管调用结果待核对',
  SESSION_PROOF_EXPIRED: '会话入口凭证已过期',
  WS_RECONNECTED: '原生连接中断后恢复',
  BROWSER_QUOTA_EXCEEDED: '云端浏览器容量已满',
  BROWSER_QUOTA_WAIT: '云端浏览器等待配额',
  WS_TRANSPORT_CLOSED: '原生传输连接关闭',
};

export const labelDiagnostic = (
  source: ThreadDiagnosticRow['source'],
  code: string | null,
) => (code && codeLabels[code]) || sourceLabels[source];

export const diagnosticTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export const trajectoryTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  fractionalSecondDigits: 3,
  hourCycle: 'h23',
});
