const hidden = '[已脱敏]';
const secretField =
  /(?:authorization|authheader|cookie|credential|apikey|token|secret|password|passphrase|privatekey|clientkey|ciphertext|encrypted|sessionkey|databaseurl|connectionstring|dsn|systemprompt|systeminstruction|instructions|headers|env|setenv)/i;
const secretNameKey = /^(?:name|key|label|header|field|parameter|type)$/i;
const embeddedName =
  /(?:^|[{\s,;])['"]?(?:name|key|label|header|field|parameter|type)['"]?\s*[:=]\s*['"]?([a-z0-9 _.-]{1,64})/giu;
const isSecretName = (name: string) =>
  secretField.test(name.replace(/[^a-z0-9]/gi, ''));
const labels =
  'authorization|proxy[-_ ]?authorization|set[-_ ]?cookie|cookie|(?:[a-z0-9]+[-_ ])?api[-_ ]?key|(?:access|refresh|oauth|id|session|bearer)[-_ ]?token|token|(?:[a-z0-9]+[-_ ])?secret(?:[-_ ]?key)?|database[-_ ]?url|connection[-_ ]?string|dsn|password|passphrase|private[-_ ]?key|ciphertext|encrypted[-_ ]?credentials?|system[-_ ]?(?:prompt|instructions?)';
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
    .replace(labeledValue, hidden)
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
      /\b(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?|[A-Za-z0-9_-]{28,}={0,2})\b/g,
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
      if (typeof item[0] === 'string' && secretField.test(item[0]))
        return hidden;
      return item.slice(0, 12).map((part) => project(part, depth + 1));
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
