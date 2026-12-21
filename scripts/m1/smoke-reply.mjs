import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';

// Runs inside the mounted DSH conversation. The native turn coordinate links
// the exact human bubble, final assistant content and delivered file cards.
export function readSmokeReply(transcript, { prompt, marker }) {
  const visible = (elements) =>
    [...elements].filter((element) => element.getClientRects().length > 0);
  const rows = visible(
    transcript.querySelectorAll('[data-chat-flow-kind][data-chat-turn]'),
  );
  const user = rows.findLast(
    (row) =>
      row.dataset.chatFlowKind === 'user' &&
      row.querySelector('[data-message-bubble]')?.innerText.trim() ===
        prompt.trim(),
  );
  const turn = Number(user?.dataset.chatTurn);
  const textOf = (row) =>
    row?.querySelector('[data-text-interaction-source]')?.innerText.trim() ??
    '';
  const replyAt = (number) =>
    rows.findLast(
      (row) =>
        Number(row.dataset.chatTurn) === number &&
        row.dataset.chatFlowKind === 'assistant-step' &&
        !row.hasAttribute('data-turn-process-member') &&
        row.dataset.chatGroupPart !== 'reasoning' &&
        textOf(row),
    );
  const sameTurn = Number.isSafeInteger(turn)
    ? rows.filter((row) => Number(row.dataset.chatTurn) === turn)
    : [];
  const tail = sameTurn.find((row) => row.dataset.chatFlowKind === 'turn-tail');
  return {
    nativeSessionId: transcript.getAttribute('data-conversation-session'),
    turn: sameTurn.length ? turn : null,
    text: textOf(replyAt(turn)),
    completed: sameTurn.some(
      (row) =>
        row.dataset.chatFlowKind === 'turn-process' &&
        row
          .querySelector('[data-turn-process]')
          ?.innerText.trim()
          .startsWith('已完成'),
    ),
    files: visible(
      tail?.querySelectorAll(
        '[data-presented-file] button[aria-label^="侧栏预览 "]',
      ) ?? [],
    ).map((button) =>
      button.getAttribute('aria-label').slice('侧栏预览 '.length),
    ),
    delivered: Boolean(
      marker &&
      rows.some(
        (row) =>
          Number(row.dataset.chatTurn) > turn &&
          row.dataset.chatFlowKind === 'turn-trigger' &&
          row
            .querySelector('[data-turn-trigger] button')
            ?.innerText.includes('自动化任务') &&
          textOf(replyAt(Number(row.dataset.chatTurn))).includes(marker),
      ),
    ),
  };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function smokeCsvProofSql({
  threadId,
  nativeSessionId,
  turn,
  prompt,
  account,
}) {
  if (
    !uuid.test(threadId ?? '') ||
    !nativeSessionId ||
    !prompt ||
    !account ||
    !Number.isSafeInteger(turn) ||
    turn < 0
  )
    throw Error('csv_turn_ids_missing');

  const literal = (value) => `'${value.replaceAll("'", "''")}'`;
  return `with prompt_task as (
    select q.*
    from allrice_d_entry_task_queue q
    join allrice_users u on u.id=q.person_id
    join allrice_d_entry_employee_sessions s on s.thread_id=q.thread_id
      and s.organization_id=q.organization_id and s.workspace_id=q.workspace_id
      and s.person_id=q.person_id and s.employee_instance_id=q.employee_instance_id
      and s.vm_id=q.vm_id and s.native_session_id=q.native_session_id
      and s.parent_native_session_id is null
    where q.thread_id=${literal(threadId)} and q.native_session_id=${literal(nativeSessionId)}
      and q.source='prompt' and u.username=${literal(account)}
      and q.input #> '{request,content}' @> jsonb_build_array(
        jsonb_build_object('type','text','text',${literal(prompt)}::text))
  )
  select jsonb_build_object('threadId',q.thread_id,'nativeSessionId',q.native_session_id,
    'turn',${turn},'taskId',q.id,'requestId',q.request_id,'objects',coalesce((
      select jsonb_agg(jsonb_build_object('id',o.id,'runId',r.id,'mediaType',o.media_type,
        'sizeBytes',o.size_bytes,'checksum',o.checksum,'fileName',v.file_name))
      from allrice_runs r
      join allrice_workbench_artifacts a on a.run_id=r.id and a.organization_id=r.organization_id
        and a.workspace_id=r.workspace_id and a.owner_id=r.owner_id
      join allrice_run_events e on e.id::text=a.provenance->>'stepId' and e.run_id=r.id
        and e.organization_id=r.organization_id and e.workspace_id=r.workspace_id
      join allrice_deliverable_versions v on v.id=a.version_id and v.organization_id=a.organization_id
        and v.workspace_id=a.workspace_id and v.owner_id=a.owner_id
      join allrice_storage_objects o on o.id=v.object_id and o.organization_id=v.organization_id
        and o.workspace_id=v.workspace_id and o.owner_id=v.owner_id
      where r.organization_id=q.organization_id and r.workspace_id=q.workspace_id and r.owner_id=q.person_id
        and r.state='succeeded' and r.visibility='private'
        and r.execution_spec @> jsonb_build_object('generation','4.0','source','dsh-native-prompt',
          'threadId',q.thread_id,'vmId',q.vm_id,'employeeInstanceId',q.employee_instance_id,
          'rootSessionId',q.native_session_id,'nativeRequestId',q.request_id,'loginSessionId',q.login_session_id)
        and e.event_type='step.started'
        and e.payload @> jsonb_build_object('source','dsh-native-attempt','kind','assistant',
          'sessionId',q.native_session_id,'turn',${turn})
        and a.kind='file' and a.request_id ~ '^dsh-delivery:[a-f0-9]{64}:[a-f0-9]{64}$'
        and v.session_id=q.thread_id and v.format='png' and o.media_type='image/png'
        and o.state='ready' and o.deleted_at is null and o.immutable and o.category='exports'
        and (o.retention_until is null or o.retention_until>clock_timestamp())
    ),'[]'::jsonb)) as proof
  from prompt_task q
  where (select count(*) from prompt_task)=1 and q.state='succeeded'
    and q.native_receipt_id is not null and q.native_message_id is not null`;
}

export function readSmokeCsvProof(input) {
  const query = smokeCsvProofSql(input);
  if (!process.env.SMOKE_DATABASE_URL) throw Error('csv_database_unavailable');
  try {
    const output = execFileSync(
      'psql',
      [
        process.env.SMOKE_DATABASE_URL,
        '-XqAt',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `begin read only; set local standard_conforming_strings=on; ${query}; commit;`,
      ],
      {
        timeout: 30_000,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return output.trim() ? JSON.parse(output) : null;
  } catch {
    throw Error('csv_database_proof_unavailable');
  }
}

export function findSmokeCsvDelivery({ observed, proof, threadId }) {
  if (
    !proof ||
    proof.threadId !== threadId ||
    proof.nativeSessionId !== observed.nativeSessionId ||
    proof.turn !== observed.turn
  )
    throw Error('csv_turn_not_confirmed');
  const visible = proof.objects.filter(
    (object) =>
      uuid.test(object.id) &&
      observed.files.filter((name) => name === object.fileName).length === 1,
  );
  if (visible.length !== 1) throw Error('csv_visible_delivery_not_confirmed');
  return visible[0];
}

export function isSmokeDeliveryDownload(response, base, selection, objectId) {
  const url = new URL(response.url());
  return (
    url.origin === new URL(base).origin &&
    url.pathname ===
      `/api/v1/d-entry/panels/${selection.employeeInstanceId}/deliverables/${objectId}/download` &&
    url.searchParams.get('workspaceId') === selection.workspaceId &&
    url.searchParams.get('threadId') === selection.threadId &&
    response.request().method() === 'GET'
  );
}

export async function downloadSmokeDelivery(page, base, selection, delivery) {
  const toolbar = page.locator('header[aria-label="文件操作"]');
  await toolbar.getByText(delivery.fileName, { exact: true }).waitFor();
  return Promise.all([
    page.waitForResponse(
      (response) =>
        isSmokeDeliveryDownload(response, base, selection, delivery.id),
      { timeout: 30_000 },
    ),
    page.waitForEvent('download', { timeout: 30_000 }),
    toolbar.getByRole('button', { name: '下载', exact: true }).click(),
  ]);
}

export function validateSmokeCsvPng(bytes, object, mediaType) {
  if (
    object.mediaType !== 'image/png' ||
    mediaType.split(';')[0].trim().toLowerCase() !== 'image/png' ||
    bytes.length !== object.sizeBytes ||
    bytes.length < 45 ||
    bytes.length > 4_000_000 ||
    !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
    `sha256:${createHash('sha256').update(bytes).digest('hex')}` !==
      object.checksum
  )
    throw Error('csv_png_bytes_or_type_invalid');
  let offset = 8,
    width = 0,
    height = 0,
    data = false,
    ended = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset),
      end = offset + 12 + length;
    if (end > bytes.length) throw Error('csv_png_chunk_invalid');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (
      crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)
    )
      throw Error('csv_png_crc_invalid');
    if (offset === 8) {
      if (type !== 'IHDR' || length !== 13)
        throw Error('csv_png_header_invalid');
      width = bytes.readUInt32BE(offset + 8);
      height = bytes.readUInt32BE(offset + 12);
      if (
        !width ||
        !height ||
        width > 8192 ||
        height > 8192 ||
        width * height > 16_000_000
      )
        throw Error('csv_png_dimensions_invalid');
    } else if (type === 'IHDR') throw Error('csv_png_header_invalid');
    if (type === 'IDAT') data = true;
    offset = end;
    if (type === 'IEND') {
      ended = length === 0;
      break;
    }
  }
  if (!ended || !data || offset !== bytes.length)
    throw Error('csv_png_incomplete');
  return { width, height, checksum: object.checksum, sizeBytes: bytes.length };
}

export async function decodeSmokeCsvPng(bytes) {
  const bitmap = await globalThis.createImageBitmap(
    new globalThis.Blob([new globalThis.Uint8Array(bytes)], {
      type: 'image/png',
    }),
  );
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close();
  return size;
}
