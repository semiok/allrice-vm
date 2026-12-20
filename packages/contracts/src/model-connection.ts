export const modelConnectionInterruptedCopy =
  '模型连接中断。请检查当前输出，再继续对话。';

/** Match a fixed model diagnostic. The result is never a retry signal. */
export function isModelConnectionFailure(code: unknown, message: unknown) {
  if (code === 'CONNECTION_CLOSED' || code === 'DSH_CONNECTION_CLOSED')
    return true;
  if (
    code !== null &&
    code !== undefined &&
    code !== 'UNKNOWN' &&
    code !== 'PI_AI_ERROR' &&
    code !== 'TRANSPORT' &&
    code !== 'DSH_UNKNOWN' &&
    code !== 'DSH_PI_AI_ERROR' &&
    code !== 'DSH_TRANSPORT'
  )
    return false;
  const text = typeof message === 'string' ? message.trim().toLowerCase() : '';
  return (
    text === 'terminated' ||
    text === 'connection_closed' ||
    text === 'terminated: other side closed (und_err_socket)' ||
    text === 'fetch failed: other side closed (und_err_socket)'
  );
}
