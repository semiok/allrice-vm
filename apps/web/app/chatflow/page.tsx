import { redirect } from 'next/navigation';
import { UuidSchema, encodeReferenceShortId } from '@allrice/contracts';

export const dynamic = 'force-dynamic';

function singleUuid(value: string | string[] | undefined) {
  if (typeof value !== 'string') return undefined;
  const parsed = UuidSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export default async function ChatFlowPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  const organizationId = singleUuid(query.organizationId);
  const workspaceId = singleUuid(query.workspaceId);
  const referenceSource = singleUuid(query.referenceSource);
  const referenceRevision = singleUuid(query.referenceRevision);
  if (
    referenceSource &&
    referenceRevision &&
    workspaceId &&
    (query.organizationId === undefined || organizationId !== undefined)
  ) {
    redirect(`/r/${encodeReferenceShortId(referenceRevision)}?download=1`);
  }
  const destination = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    for (const item of Array.isArray(value)
      ? value
      : value === undefined
        ? []
        : [value])
      destination.append(key, item);
  }
  redirect(destination.size ? '/?' + destination : '/');
}
