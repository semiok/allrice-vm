import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { NativeTaskQueueStatus } from '../app/chatflow/4.0/native-task-queue-status';
import { useNativeTaskQueue } from '../lib/d-entry/use-native-task-queue';
import '../app/dsh-upstream/design-platform.css';
import '../app/dsh-upstream/base.css';
import '@allrice/ui/tokens.css';

const params = new URLSearchParams(location.search);
if (params.get('theme') === 'dark')
  document.body.setAttribute('data-ds-dark-theme', '');
const threadId = params.get('thread')!;

function QueueFixture() {
  const [viewer, setViewer] = useState(params.get('viewer')!);
  const queue = useNativeTaskQueue(
    {
      organizationId: params.get('organization')!,
      workspaceId: null,
      viewerId: viewer,
      loginSessionId: params.get('login')!,
    },
    threadId,
  );
  return (
    <main>
      <NativeTaskQueueStatus queue={queue} threadId={threadId} />
      <button type="button" onClick={() => setViewer(params.get('other')!)}>
        切换测试账号
      </button>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<QueueFixture />);
