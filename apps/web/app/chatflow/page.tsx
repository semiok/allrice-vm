import { redirect } from 'next/navigation';
import { UuidSchema } from '@allrice/contracts';

export const dynamic = 'force-dynamic';

export default async function ChatFlowPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  const workspaceId =
    typeof query.workspaceId === 'string'
      ? UuidSchema.safeParse(query.workspaceId)
      : undefined;
  redirect(
    workspaceId?.success
      ? '/chatflow/4.0?' + new URLSearchParams({ workspaceId: workspaceId.data })
      : '/chatflow/4.0',
  );
}
