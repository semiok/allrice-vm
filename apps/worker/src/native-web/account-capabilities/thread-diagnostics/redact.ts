const hidden = '[已脱敏]';
const secretField =
  /(?:authorization|authheader|cookie|credential|token|secret|password|passphrase|smtppass|(?:api|private|client|session|signing|encryption|access|auth|master)key|ciphertext|encrypted|databaseurl|connectionstring|dsn|systemprompt|systeminstruction|instructions|headers|env)/i;
const secretNameKey = /^(?:name|key|label|header|field|parameter|type)$/i;
const embeddedName =
  /(?:^|[{\s,;])['"]?(?:name|key|label|header|field|parameter|type)['"]?\s*[:=]\s*['"]?([a-z0-9 _.-]{1,64})/giu;
const isSecretName = (name: string) => {
  const normalized = name.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return normalized === 'pass' || secretField.test(normalized);
};
const labels =
  'authorization|proxy[-_ ]?authorization|auth[-_ ]?header|set[-_ ]?cookie|cookie|(?:access|refresh|oauth|id|session|bearer)[-_ ]?token|secret[-_ ]?key|(?:secret|token|password)(?:[-_][a-z0-9]+)*|database[-_ ]?url|connection[-_ ]?string|dsn|pass|passphrase|smtp[-_ ]?pass|(?:api|private|client|session|signing|encryption|access|auth|master)[-_ ]?key|ciphertext|encrypted[-_ ]?credentials?|(?<![a-z0-9_])(?:[a-z0-9_]+[-_ ])?credentials?|system[-_ ]?(?:prompt|instructions?)';
const opaqueLabel =
  /(?:^|[^\p{L}\p{N}_-])["']?(?:(?:[a-z0-9_-]+[-_ ])?credentials?|headers|env|environment)["']?[ \t]*[:=]\s*/giu;
const maskedJsonValue = JSON.stringify(hidden);
const credentialOption = /^(?:-[ub]|--(?:user|cookie))$/u;
const environmentAssignment =
  /(?<![A-Za-z0-9_-])(?:export[ \t]+)?[A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD|PASS|CREDENTIAL|AUTH|COOKIE|DSN|DATABASE_URL|CONNECTION_STRING|PRIVATE|CERT)[A-Z0-9_]*[ \t]*=[ \t]*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\r\n]*)/g;
const labeledValue = new RegExp(
  `["']?(?:${labels})["']?[ \\t]*[:=][ \\t]*(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\r\\n,}]+)`,
  'giu',
);

export function redactTrajectoryText(
  text: string,
  privateText: readonly string[],
) {
  // Scan before truncation, including multivalue HTTP headers and quoted values.
  // An oversized field is represented without exposing a potentially cut secret.
  if (text.length > 64_000) return hidden;
  text = text
    .normalize('NFKC')
    .replace(/[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '')
    .replace(/\\[uU]([0-9a-fA-F]{4})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
  for (const match of text.replace(/\\+(?=["'])/g, '').matchAll(embeddedName))
    if (isSecretName(match[1]!)) return hidden;
  for (const match of text.matchAll(opaqueLabel)) {
    const start = match.index + match[0].length;
    // Preserve adjacent safe fields when rechecking an already projected JSON summary.
    if (
      !text.startsWith(maskedJsonValue, start) ||
      !/^\s*[,}]/u.test(text.slice(start + maskedJsonValue.length))
    )
      return hidden;
  }
  for (const exact of privateText)
    if (exact && text.includes(exact)) text = text.replaceAll(exact, hidden);
  if (privateText.length) {
    const normalized = text.replace(/\s+/gu, ' ').trim();
    if (privateText.some((part) => part && normalized.includes(part)))
      return hidden;
  }
  return text
    .replace(
      /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g,
      hidden,
    )
    .replace(
      /(?:^|[\r\n])(?:[ \t]*)(?:authorization|proxy-authorization|cookie|set-cookie)[ \t]*:[^\r\n]*(?:\r?\n[ \t]+[^\r\n]+)*/gi,
      '\n' + hidden,
    )
    .replace(environmentAssignment, hidden)
    .replace(labeledValue, hidden)
    .replace(
      /(?:^|(?<=[\s;]))(?:-[ub][ \t]*|--(?:user|cookie)(?:[ \t]+|=))(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;|&]+)/g,
      hidden,
    )
    .replace(
      /("(?:-[ub]|--(?:user|cookie))"\s*,\s*)"(?:[^"\\]|\\.)*"/g,
      '$1' + maskedJsonValue,
    )
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'<>]+/gi, hidden)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi, (value) => {
      try {
        const url = new URL(value);
        if (!(url.username || url.password || url.search || url.hash))
          return value;
        return url.origin === 'null' ? hidden : url.origin + '/' + hidden;
      } catch {
        return hidden;
      }
    })
    .replace(
      /\b(?:sk[-_]|rk[-_]|pk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ya29\.|1\/\/)[A-Za-z0-9_-]+\b/g,
      hidden,
    )
    .replace(
      /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?\b|(?<![A-Za-z0-9_+/-])[A-Za-z0-9_+/-]{28,}={0,2}(?![A-Za-z0-9_+/-])/g,
      hidden,
    )
    .replace(/\bdata:[^\s]+/gi, hidden)
    .slice(0, 2_000);
}

export function redactTrajectoryValue(
  value: unknown,
  privateText: readonly string[],
): string {
  if (typeof value === 'string' && value.length <= 64_000) {
    try {
      value = JSON.parse(value);
    } catch {
      return redactTrajectoryText(value as string, privateText);
    }
  }
  let remaining = 60;
  function project(item: unknown, depth = 0): unknown {
    if (--remaining < 0 || depth > 5) return '…';
    if (typeof item === 'string') {
      if (item.length <= 64_000 && /^\s*[{[]/u.test(item)) {
        try {
          return project(JSON.parse(item), depth + 1);
        } catch {
          return redactTrajectoryText(item, privateText);
        }
      }
      return redactTrajectoryText(item, privateText);
    }
    if (item === null || typeof item === 'boolean' || typeof item === 'number')
      return item;
    if (Array.isArray(item)) {
      if (typeof item[0] === 'string' && isSecretName(item[0])) return hidden;
      return item.slice(0, 12).map((part, index) => {
        const previous = item[index - 1];
        return typeof previous === 'string' && credentialOption.test(previous)
          ? hidden
          : project(part, depth + 1);
      });
    }
    if (item && typeof item === 'object') {
      const entries = Object.entries(item);
      if (
        entries.some(
          ([key, named]) =>
            secretNameKey.test(key) &&
            typeof named === 'string' &&
            isSecretName(named),
        )
      )
        return hidden;
      return Object.fromEntries(
        entries.slice(0, 16).map(([key, nested]) => {
          const name = redactTrajectoryText(key, privateText).slice(0, 64);
          return [
            name,
            isSecretName(key) ? hidden : project(nested, depth + 1),
          ];
        }),
      );
    }
    return null;
  }
  return JSON.stringify(project(value)).slice(0, 2_000);
}
