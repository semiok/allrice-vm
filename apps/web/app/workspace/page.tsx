import { redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';

export default function WorkspacePage() {
  redirect('/chatflow/4.0');
}
