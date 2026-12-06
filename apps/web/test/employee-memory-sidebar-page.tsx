// Synthetic component fixture only. No production route or memory HTTP adapter.
import { createRoot } from 'react-dom/client';
import { useCallback, useRef, useState } from 'react';
import {
  createEmployeeMemoryDrafts,
  EmployeeMemorySidebar,
  type MemorySidebarDetail,
  type MemorySidebarInput,
  type MemorySidebarRow,
} from '../app/chatflow/employee-memory-sidebar';
import { EmployeeMemoryManager } from '../app/chatflow/employee-memory-manager';
import {
  MemoryAccessLost,
  type MemorySourceRead,
  type MemoryWriteStore,
} from '../lib/memory/employee-memory-client';
import { setAppearance } from '../lib/theme/appearance';
import '../app/dsh-upstream/design-platform.css';
import '../app/dsh-upstream/base.css';
import '@allrice/ui/tokens.css';
import '../app/styles/base.css';
import '@allrice/ui/styles.css';

const query = new URLSearchParams(location.search);
setAppearance(query.get('theme') === 'dark' ? 'dark' : 'light');
const at = new Date().toISOString();
const before = new Date(Date.now() - 86_400_000 * 3).toISOString();
const sample = (
  id: string,
  state: 'active' | 'pending',
  details: string | null,
): MemorySidebarDetail => ({
  id,
  state,
  summary:
    id === 'p1'
      ? '周报统一用表格，先写结论再写数据'
      : id === 'a1'
        ? '报价规则：含税、PDF、文件名带客户和日期'
        : '回复先给结论，300 字以内',
  details,
  hasDetails: details !== null,
  revision: 1,
  pairDigest: `sha256:${'a'.repeat(64)}`,
  capturedAt: before,
  updatedAt: before,
});
const initial = [
  sample('p1', 'pending', '先给结论。详细表格保留原始数据。'),
  sample('a1', 'active', '金额超过 5 万先发给我看，再发客户。'),
  sample('a2', 'active', null),
];
function Fixture() {
  const [target, setTarget] = useState('rice');
  const [rows, setRows] = useState<MemorySidebarDetail[]>(
    query.has('empty')
      ? []
      : query.has('full')
        ? [
            initial[0]!,
            ...Array.from({ length: 100 }, (_, i) => ({
              ...initial[1]!,
              id: 'active-' + i,
              summary: '测试记忆 ' + i,
            })),
          ]
        : initial,
  );
  const [operations, setOperations] = useState<unknown[]>([]);
  const release = useRef<(() => void) | null>(null);
  const sourceAttempts = useRef(0);
  const readSource = useCallback<MemorySourceRead>(async (row, signal) => {
    sourceAttempts.current += 1;
    const attempt = sourceAttempts.current;
    setOperations((value) => [...value, { action: 'source', payload: row.id }]);
    const aborted = () =>
      setOperations((value) => [
        ...value,
        { action: 'source-aborted', payload: row.id },
      ]);
    signal.addEventListener('abort', aborted, { once: true });
    try {
      if (query.get('hold') === 'source')
        await new Promise<void>((resolve) => {
          release.current = resolve;
        });
      if (query.get('reject') === 'source' && attempt === 1)
        throw Error('Synthetic source read rejection');
      return {
        sourceType: 'message',
        sourceLabel: '模型提取候选',
        capturedAt: before,
      };
    } finally {
      signal.removeEventListener('abort', aborted);
    }
  }, []);
  async function record(action: string, payload: unknown) {
    setOperations((value) => [...value, { action, payload }]);
    if (query.get('hold') === action)
      await new Promise<void>((resolve) => {
        release.current = resolve;
      });
    if (query.get('reject') === action)
      throw Error('Synthetic adapter rejection');
  }
  async function read(row: MemorySidebarRow) {
    await record('read', row.id);
    return rows.find((item) => item.id === row.id)!;
  }
  async function confirm(row: MemorySidebarRow) {
    await record('confirm', row.id);
    setRows((value) =>
      value.map((item) =>
        item.id === row.id
          ? {
              ...item,
              state: 'active',
              revision: item.revision + 1,
              updatedAt: at,
            }
          : item,
      ),
    );
  }
  async function remove(row: MemorySidebarRow) {
    await record('delete', row.id);
    setRows((value) => value.filter((item) => item.id !== row.id));
  }
  async function save(input: MemorySidebarInput, row: MemorySidebarRow | null) {
    await record('save', {
      input,
      id: row?.id ?? null,
      revision: row?.revision,
      pairDigest: row?.pairDigest,
    });
    setRows((value) => [
      ...value.filter((item) => item.id !== row?.id),
      {
        ...input,
        id: row?.id ?? 'new-memory',
        state: 'active',
        hasDetails: input.details !== null,
        revision: (row?.revision ?? 0) + 1,
        pairDigest: `sha256:${'b'.repeat(64)}`,
        capturedAt: row?.capturedAt ?? at,
        updatedAt: at,
      },
    ]);
  }
  return (
    <>
      <div style={{ padding: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <span>独立组件测试夹具 · 未接产品 API</span>
        <button type="button" id="release" onClick={() => release.current?.()}>
          释放测试回执
        </button>
        <button
          type="button"
          id="refresh-memory"
          onClick={() =>
            setRows((value) =>
              value.map((row) =>
                row.id === 'a1'
                  ? {
                      ...row,
                      summary: '后台更新的一句话',
                      details: '后台更新的详情',
                      revision: row.revision + 1,
                      pairDigest: `sha256:${'c'.repeat(64)}`,
                    }
                  : row,
              ),
            )
          }
        >
          后台刷新（测试控件）
        </button>
        <button
          type="button"
          id="switch-target"
          onClick={() => {
            setTarget('flow');
            setRows([
              { ...initial[2]!, id: 'flow-memory', summary: '另一员工的记忆' },
            ]);
          }}
        >
          切换测试员工
        </button>
      </div>
      <div
        style={{
          width: 'min(440px,100%)',
          height: 'calc(100dvh - 100px)',
          marginLeft: 'auto',
          borderLeft: '1px solid var(--ar-border)',
        }}
      >
        <EmployeeMemorySidebar
          targetKey={target}
          employeeName={target === 'rice' ? 'Rice' : 'Flow'}
          rows={rows}
          onReload={() =>
            setOperations((value) => [...value, { action: 'reload' }])
          }
          onReadDetail={read}
          onReadSource={query.has('unbound-source') ? undefined : readSource}
          onConfirm={confirm}
          onDelete={remove}
          onSave={save}
        />
      </div>
      <output aria-label="操作记录" style={{ display: 'none' }}>
        {JSON.stringify(operations)}
      </output>
    </>
  );
}

/** Synthetic host reader tests only. This does not supply production module
 * qualification or establish a personal source HTTP route. */
function ManagerSourceFixture() {
  return (
    <EmployeeMemoryManager
      scopeId="synthetic-owner"
      workspaceId="00000000-0000-4000-8000-000000000001"
      instanceId="00000000-0000-4000-8000-000000000002"
      headers={{}}
      employeeName="Rice"
      readSource={async () => {
        throw new MemoryAccessLost();
      }}
    />
  );
}
if (query.has('manager-source-denied')) {
  const memory = { ...initial[1]!, id: '00000000-0000-4000-8000-000000000003' };
  window.fetch = async (input) =>
    Response.json(
      String(input).includes('/manage?')
        ? {
            schemaVersion: 2,
            workspaceId: '00000000-0000-4000-8000-000000000001',
            instanceId: '00000000-0000-4000-8000-000000000002',
            active: [{ ...memory, details: undefined }],
            pending: [],
            counts: { active: 1, pending: 0, maxActive: 100 },
          }
        : { schemaVersion: 2, memory },
    );
}
function ManagerReceiptFixture() {
  const [drafts] = useState(createEmployeeMemoryDrafts);
  const [writes] = useState<MemoryWriteStore>(() => new Map());
  const [owner] = useState(() => new AbortController());
  const [view, setView] = useState(() => ({
    key: 0,
    controller: new AbortController(),
  }));
  const [count, setCount] = useState(0);
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const instanceId = '00000000-0000-4000-8000-000000000002';
  const [http] = useState(() => {
    const first = {
      ...initial[1]!,
      id: '00000000-0000-4000-8000-000000000003',
    };
    const second = {
      ...first,
      id: '00000000-0000-4000-8000-000000000005',
      summary: '即将被另一页面删除的记忆',
    };
    const outcome = query.get('manager-late');
    const active = outcome === 'missing' ? [first, second] : [first];
    let release = () => {};
    let denied = false;
    window.fetch = async (input, init) => {
      if (init?.method === 'PATCH') {
        setCount((value) => value + 1);
        await new Promise<void>((done) => (release = done));
        if (outcome === 'removed') active.splice(0, 1);
        return new Response(null, {
          status: outcome === 'source-403' ? 403 : 404,
        });
      }
      if (init?.method === 'POST') {
        setCount((value) => value + 1);
        await new Promise<void>((done) => (release = done));
        if (outcome === 'deny') {
          denied = true;
          return new Response(null, { status: 403 });
        }
        if (outcome === 'unknown') return new Response(null, { status: 503 });
        const pair = JSON.parse(String(init.body)) as MemorySidebarInput;
        const memory = {
          ...first,
          id: '00000000-0000-4000-8000-000000000004',
          summary: pair.summary,
          details: pair.details,
          hasDetails: pair.details !== null,
        };
        active.push(memory);
        return Response.json(
          {
            schemaVersion: 2,
            memory,
            counts: { active: active.length, pending: 0, maxActive: 100 },
          },
          { status: 201 },
        );
      }
      if (denied) return new Response(null, { status: 403 });
      if (!String(input).includes('/manage?')) {
        const memory = active.find((row) => String(input).includes(row.id));
        return memory
          ? Response.json({ schemaVersion: 2, memory })
          : new Response(null, { status: 404 });
      }
      return Response.json({
        schemaVersion: 2,
        workspaceId,
        instanceId,
        active: active.map((row) => ({ ...row, details: undefined })),
        pending: [],
        counts: { active: active.length, pending: 0, maxActive: 100 },
      });
    };
    return {
      release: () => release(),
      deleteOther: () => {
        if (active[1] === second) active.splice(1, 1);
      },
    };
  });
  return (
    <>
      <button
        id="switch-memory-session"
        onClick={() => {
          view.controller.abort();
          setView({ key: view.key + 1, controller: new AbortController() });
        }}
      >
        切换会话
      </button>
      <button id="release-memory-write" onClick={http.release}>
        释放回执
      </button>
      {query.get('manager-late') === 'missing' && (
        <button id="delete-other-memory" onClick={http.deleteOther}>
          另一页面删除记忆
        </button>
      )}
      <output aria-label="写请求次数">{count}</output>
      <EmployeeMemoryManager
        key={view.key}
        scopeId="synthetic-owner"
        workspaceId={workspaceId}
        instanceId={instanceId}
        headers={{}}
        drafts={drafts}
        writes={writes}
        ownerSignal={owner.signal}
        lifetimeSignal={view.controller.signal}
        employeeName="Rice"
      />
    </>
  );
}
createRoot(document.getElementById('root')!).render(
  query.has('manager-source-denied') ? (
    <ManagerSourceFixture />
  ) : query.has('manager-late') ? (
    <ManagerReceiptFixture />
  ) : (
    <Fixture />
  ),
);
