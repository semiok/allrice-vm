import { constants, open } from 'node:fs/promises';
import { ACCOUNT_OPENAI_SOL_HIGH } from '@allrice/contracts';
import { ModelGatewayError } from '@allrice/model-gateway';
import { z } from 'zod';

const model = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.trim() === value);
const identifier = z.string().min(1).max(256);
const routesSchema = z
  .object({
    routes: z
      .array(
        z.discriminatedUnion('provider', [
          z
            .object({
              id: identifier,
              provider: z.literal('openai-codex'),
              model,
            })
            .strict(),
          z
            .object({
              id: identifier,
              provider: z.literal('openai'),
              model,
              protocol: z.literal('responses'),
              search: z.boolean().optional(),
            })
            .strict(),
          z
            .object({
              id: identifier,
              provider: z.literal('deepseek'),
              model,
              protocol: z.enum(['chat', 'responses']),
              search: z.boolean().optional(),
            })
            .strict(),
        ]),
      )
      .max(16),
    rules: z
      .array(
        z
          .object({
            organizationId: z.string().uuid(),
            personId: z.string().uuid(),
            route: identifier,
            sessionId: identifier.optional(),
            parentSessionId: identifier.optional(),
            scope: z.enum(['root', 'subagent']).optional(),
            attempt: z
              .enum(['assistant', 'compaction', 'session-title'])
              .optional(),
          })
          .strict(),
      )
      .max(512),
    // Deprecated rolling-upgrade field: accepted (bounded UUID pairs, including
    // an empty array) so existing Worker plists still boot before cleanup, then
    // discarded and never used to filter organizations or people.
    openAiSolHigh: z
      .array(
        z.strictObject({
          organizationId: z.string().uuid(),
          personId: z.string().uuid(),
        }),
      )
      .max(512)
      .optional(),
  })
  .strict();

export function rejectCredentialText(value: string) {
  const hostKeys = [
    process.env.ALLRICE_OPENAI_API_KEY,
    process.env.ALLRICE_DEEPSEEK_API_KEY,
    process.env.DEEPSEEK_API_KEY,
  ];
  if (
    hostKeys.some((raw) => {
      const key = raw?.trim();
      // Match an exact accidental paste even for short local placeholders.
      // Only match embedded values when the key is long enough to distinguish it.
      return (
        key && (value === key || (key.length >= 16 && value.includes(key)))
      );
    })
  )
    throw new ModelGatewayError('BINDING_INVALID');
}

export function readConfig() {
  const source = process.env.ALLRICE_DSH_MODEL_ROUTES;
  if (source === undefined) return;
  if (source.length <= 256 * 1024) {
    try {
      const config = routesSchema.parse(JSON.parse(source));
      const official = config.routes.find(
        (route) =>
          route.provider === ACCOUNT_OPENAI_SOL_HIGH.provider &&
          route.model === ACCOUNT_OPENAI_SOL_HIGH.model &&
          route.search === true,
      );
      for (const route of config.routes) rejectCredentialText(route.model);
      for (const rule of config.rules) {
        if (rule.sessionId) rejectCredentialText(rule.sessionId);
        if (rule.parentSessionId) rejectCredentialText(rule.parentSessionId);
      }
      if (
        new Set(config.routes.map(({ id }) => id)).size !==
          config.routes.length ||
        config.routes.some(({ id }) => id === 'default') ||
        config.rules.some(
          (rule) =>
            rule.route === official?.id ||
            !config.routes.some(({ id }) => id === rule.route) ||
            (rule.attempt !== undefined &&
              rule.attempt !== 'assistant' &&
              (rule.sessionId !== undefined ||
                rule.parentSessionId !== undefined ||
                rule.scope !== undefined)) ||
            (rule.scope === 'root' && rule.parentSessionId !== undefined) ||
            !(
              rule.sessionId ||
              rule.parentSessionId ||
              rule.scope ||
              rule.attempt
            ),
        )
      )
        throw new Error();
      const { routes, rules } = config;
      return { routes, rules, officialRouteId: official?.id };
    } catch {
      // The original input might contain mistakenly pasted secrets.
    }
  }
  throw new ModelGatewayError('BINDING_INVALID');
}

const revocationsSchema = z.array(identifier).max(17);

export async function readRevocations(path: string) {
  const fd = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid?.())
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
    const data = Buffer.alloc(8193);
    const { bytesRead } = await fd.read(data, 0, data.length);
    if (bytesRead === data.length)
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
    return revocationsSchema.parse(
      JSON.parse(data.subarray(0, bytesRead).toString('utf8')),
    );
  } finally {
    await fd.close();
  }
}
