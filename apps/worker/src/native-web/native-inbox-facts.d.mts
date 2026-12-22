export function accountNativePromptRequestId(
  source: unknown,
): string | undefined;

export function isNativeScheduleChangeNotice(message: {
  source?: unknown;
  content?: unknown;
}): boolean;
