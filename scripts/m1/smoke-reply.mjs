import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    fileLinks: visible(
      sameTurn.flatMap((row) =>
        row.dataset.chatFlowKind === 'assistant-step' &&
        !row.hasAttribute('data-turn-process-member') &&
        row.dataset.chatGroupPart !== 'reasoning'
          ? [...row.querySelectorAll('[data-text-interaction-source] a[href]')]
          : [],
      ),
    ).map((link) => ({
      href: link.getAttribute('href'),
      text: link.innerText.trim(),
    })),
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
function smokeArtifactProofSql(
  { threadId, nativeSessionId, turn, prompt, account },
  office = false,
) {
  if (
    !uuid.test(threadId ?? '') ||
    !nativeSessionId ||
    !prompt ||
    !account ||
    !Number.isSafeInteger(turn) ||
    turn < 0
  )
    throw Error(office ? 'office_turn_ids_missing' : 'csv_turn_ids_missing');

  const literal = (value) => `'${value.replaceAll("'", "''")}'`;
  const presented = `(
    a.kind='file'
    and a.request_id ~ '^dsh-delivery:[a-f0-9]{64}:[a-f0-9]{64}$'
    and exists (select 1 from allrice_run_events e
      where e.id::text=a.provenance->>'stepId' and e.run_id=r.id
        and e.organization_id=r.organization_id and e.workspace_id=r.workspace_id
        and e.event_type='step.started'
        and e.payload @> jsonb_build_object('source','dsh-native-attempt','kind','assistant',
          'sessionId',q.native_session_id,'turn',${turn}))
  )`;
  const delivery = office
    ? `(
    ${presented}
    or (a.kind in ('document','file') and r.id=q.id and exists (
      select 1 from allrice_run_events w
      join allrice_run_events d using (run_id,organization_id,workspace_id)
      join allrice_run_events x using (run_id,organization_id,workspace_id)
      where w.run_id=r.id and w.organization_id=r.organization_id and w.workspace_id=r.workspace_id
        and w.event_type='harness.native' and d.event_type='harness.native'
        and x.event_type='harness.native' and d.sequence<w.sequence and w.sequence<x.sequence
        and w.payload @> jsonb_build_object('source','dsh-native-tool-operation-v1','kind','witness',
          'tool','workspace.export.create','nativeSessionId',q.native_session_id,'turn',${turn})
        and d.payload @> jsonb_build_object('source','dsh-native-execution-evidence-v1','kind','request',
          'b',r.id::text,'turn',${turn})
        and (d.payload->'contributingRequestIds') ? q.request_id
        and d.payload->>'executionId'=w.payload->>'executionId'
        and d.payload->>'nativeAttemptId'=w.payload->>'attemptId'
        and d.payload->'nativeCursor'=w.payload->'cursor'
        and d.payload->'managedTools'->'workspace.export.create'=jsonb_build_object(
          'version',w.payload->>'toolVersion','schemaDigest',w.payload->>'toolSchemaDigest')
        and x.payload @> jsonb_build_object('source','dsh-native-workspace-export-v1','state','pending',
          'nativeSessionId',q.native_session_id,'runId',r.id::text,'witnessId',w.id::text)
        and x.payload->>'attemptId'=w.payload->>'attemptId'
        and x.payload->>'argumentsDigest'=w.payload->>'argumentsDigest'
        and a.request_id in ('d-entry-data:' || (x.payload->>'callKey'),
          'd-entry-data:' || (x.payload->>'callKey') || ':delegated-sources')
    ))
  )`
    : presented;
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
      join allrice_deliverable_versions v on v.id=a.version_id and v.organization_id=a.organization_id
        and v.workspace_id=a.workspace_id and v.owner_id=a.owner_id
      join allrice_storage_objects o on o.id=v.object_id and o.organization_id=v.organization_id
        and o.workspace_id=v.workspace_id and o.owner_id=v.owner_id
      where r.organization_id=q.organization_id and r.workspace_id=q.workspace_id and r.owner_id=q.person_id
        and r.state='succeeded' and r.visibility='private'
        and r.execution_spec @> jsonb_build_object('generation','4.0','source','dsh-native-prompt',
          'threadId',q.thread_id,'vmId',q.vm_id,'employeeInstanceId',q.employee_instance_id,
          'rootSessionId',q.native_session_id,'nativeRequestId',q.request_id,'loginSessionId',q.login_session_id)
        and ${delivery}
        and v.session_id=q.thread_id and v.format=${literal(office ? 'docx' : 'png')}
        and o.media_type=${literal(office ? docxMediaType : 'image/png')}
        and o.state='ready' and o.deleted_at is null and o.immutable and o.category='exports'
        and (o.retention_until is null or o.retention_until>clock_timestamp())
    ),'[]'::jsonb)) as proof
  from prompt_task q
  where (select count(*) from prompt_task)=1 and q.state='succeeded'
    and q.native_receipt_id is not null and q.native_message_id is not null`;
}

export const smokeCsvProofSql = (input) => smokeArtifactProofSql(input);
export const smokeOfficeProofSql = (input) =>
  smokeArtifactProofSql(input, true);

function readSmokeArtifactProof(input, kind) {
  const query =
    kind === 'office' ? smokeOfficeProofSql(input) : smokeCsvProofSql(input);
  if (!process.env.SMOKE_DATABASE_URL)
    throw Error(kind + '_database_unavailable');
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
    throw Error(kind + '_database_proof_unavailable');
  }
}

export const readSmokeCsvProof = (input) =>
  readSmokeArtifactProof(input, 'csv');
export const readSmokeOfficeProof = (input) =>
  readSmokeArtifactProof(input, 'office');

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
  const prefix = `/api/v1/d-entry/panels/${selection.employeeInstanceId}/deliverables/`;
  const file = url.pathname.slice(prefix.length, -'/download'.length);
  return (
    url.origin === new URL(base).origin &&
    url.pathname === `${prefix}${file}/download` &&
    (objectId ? file === objectId : uuid.test(file)) &&
    url.searchParams.get('workspaceId') === selection.workspaceId &&
    url.searchParams.get('threadId') === selection.threadId &&
    response.request().method() === 'GET'
  );
}

const docxMediaType =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const maxDocxBytes = 32 * 1024 * 1024;

export async function verifySmokeDocx(page, bytes) {
  if (
    bytes.length > maxDocxBytes ||
    !bytes.subarray(0, 4).equals(Buffer.from('504b0304', 'hex'))
  )
    throw Error('office_docx_not_zip');
  const directory = await mkdtemp(join(tmpdir(), 'allrice-smoke-office-'));
  try {
    const file = join(directory, 'delivery.docx');
    await writeFile(file, bytes, { mode: 0o600 });
    const unzip = (...args) =>
      execFileSync('unzip', args, {
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const entries = unzip('-Z1', file).trim().split('\n');
    for (const name of [
      '[Content_Types].xml',
      '_rels/.rels',
      'word/document.xml',
    ])
      if (entries.filter((entry) => entry === name).length !== 1)
        throw Error('office_docx_parts_missing');
    unzip('-tqq', file);
    const types = unzip('-p', file, '\\[Content_Types\\].xml');
    const relationships = unzip('-p', file, '_rels/.rels');
    const document = unzip('-p', file, 'word/document.xml');
    const valid = await page.evaluate(
      ({ types, relationships, document, contentType }) => {
        const parser = new globalThis.DOMParser();
        const [packageTypes, packageLinks, word] = [
          types,
          relationships,
          document,
        ].map((part) => parser.parseFromString(part, 'application/xml'));
        if (
          [packageTypes, packageLinks, word].some((part) =>
            part.querySelector('parsererror'),
          )
        )
          return false;
        const declaresWord = [
          ...packageTypes.getElementsByTagNameNS(
            'http://schemas.openxmlformats.org/package/2006/content-types',
            'Override',
          ),
        ].some(
          (entry) =>
            entry.getAttribute('PartName') === '/word/document.xml' &&
            entry.getAttribute('ContentType') === contentType,
        );
        const linksWord = [
          ...packageLinks.getElementsByTagNameNS(
            'http://schemas.openxmlformats.org/package/2006/relationships',
            'Relationship',
          ),
        ].some(
          (entry) =>
            [
              'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
              'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument',
            ].includes(entry.getAttribute('Type')) &&
            entry.getAttribute('TargetMode') !== 'External' &&
            ['word/document.xml', '/word/document.xml'].includes(
              entry.getAttribute('Target'),
            ),
        );
        const namespace = word.documentElement.namespaceURI;
        if (
          !declaresWord ||
          !linksWord ||
          word.documentElement.localName !== 'document' ||
          ![
            'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
            'http://purl.oclc.org/ooxml/wordprocessingml/main',
          ].includes(namespace)
        )
          return false;
        const body = word.documentElement.getElementsByTagNameNS(
          namespace,
          'body',
        )[0];
        return (
          body &&
          [...body.getElementsByTagNameNS(namespace, 't')].some((entry) =>
            entry.textContent?.trim(),
          )
        );
      },
      {
        types,
        relationships,
        document,
        contentType: docxMediaType.replace(/\.document$/, '.document.main+xml'),
      },
    );
    if (!valid) throw Error('office_docx_invalid_ooxml');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  return { sizeBytes: bytes.length };
}

// Chromium sends the Secure session cookie on its HTTP loopback exception.
// Use the current page's origin and cookie policy for both Office requests.
async function fetchOfficeResponse(page, url, origin, format) {
  if (url.origin !== origin) throw Error('office_docx_origin_mismatch');
  return page.evaluate(
    async ({ href, origin, format, maxDocxBytes }) => {
      if (globalThis.location.origin !== origin)
        throw Error('office_docx_origin_mismatch');
      const response = await fetch(href, {
        credentials: 'same-origin',
        redirect: 'manual',
        signal: globalThis.AbortSignal.timeout(30_000),
      });
      const status = response.status;
      if (status !== 200) return { status };
      if (format === 'json') return { status, body: await response.json() };
      const blob = await response.blob();
      if (blob.size > maxDocxBytes) throw Error('office_docx_not_zip');
      const encoded = await new Promise((resolve, reject) => {
        const reader = new globalThis.FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve(reader.result);
        reader.readAsDataURL(blob);
      });
      return {
        status,
        disposition: response.headers.get('content-disposition'),
        mediaType: response.headers.get('content-type'),
        base64: encoded.slice(encoded.indexOf(',') + 1),
      };
    },
    { href: url.href, origin, format, maxDocxBytes },
  );
}

async function findOfficeDelivery(page, origin, selection, objectId) {
  const url = new URL(
    `/api/v1/d-entry/panels/${selection.employeeInstanceId}/deliverables`,
    origin,
  );
  for (const [key, value] of Object.entries(selection))
    url.searchParams.set(key, value);
  url.searchParams.set('objectId', objectId);
  const { status, body } = await fetchOfficeResponse(page, url, origin, 'json');
  if (status !== 200) throw Error(`office_docx_catalog_http_${status}`);
  return body.files?.find(
    (file) =>
      file.objectId === objectId &&
      file.origin === 'business-deliverable' &&
      file.sources?.some(
        (source) =>
          source.sessionId === selection.threadId &&
          source.employeeInstanceId === selection.employeeInstanceId,
      ),
  );
}

async function verifyOfficeDelivery(page, file, bytes) {
  if (
    !file ||
    file.sizeBytes !== bytes.length ||
    file.checksum !==
      `sha256:${createHash('sha256').update(bytes).digest('hex')}`
  )
    throw Error('office_docx_delivery_unconfirmed');
  return verifySmokeDocx(page, bytes);
}

export async function downloadSmokeDocx(
  page,
  transcript,
  base,
  selection,
  observed,
  { publicOrigin, proof },
) {
  if (!selection || !Number.isSafeInteger(observed.turn))
    throw Error('office_docx_delivery_missing');
  if (
    !proof ||
    proof.threadId !== selection.threadId ||
    proof.nativeSessionId !== observed.nativeSessionId ||
    proof.turn !== observed.turn ||
    !proof.taskId ||
    !proof.requestId
  )
    throw Error('office_docx_turn_unconfirmed');
  const origin = new URL(base).origin;
  function producedObject(objectId) {
    return proof.objects.find(
      (object) => object.id === objectId && object.runId,
    );
  }
  async function findProducedDelivery(objectId) {
    const produced = producedObject(objectId);
    if (!produced) return;
    const file = await findOfficeDelivery(page, origin, selection, objectId);
    if (
      file &&
      (produced.checksum !== file.checksum ||
        produced.sizeBytes !== file.sizeBytes)
    )
      throw Error('office_docx_delivery_unconfirmed');
    return file && { file, runId: produced.runId };
  }
  for (const { href, text } of observed.fileLinks) {
    const url = URL.parse(href, origin);
    if (
      !url ||
      (url.origin !== origin && url.origin !== publicOrigin) ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.size > 1 ||
      [...url.searchParams.keys()].some((key) => key !== 'name')
    )
      continue;
    const match = /^\/api\/v1\/files\/([^/]+)\/download$/.exec(url.pathname);
    if (!match || !uuid.test(match[1])) continue;
    const hintedName = url.searchParams.get('name') ?? text;
    if (/\.\w{1,8}$/u.test(hintedName) && !/\.docx$/iu.test(hintedName))
      continue;
    const delivery = await findProducedDelivery(match[1]);
    if (!delivery) continue;
    const local = new URL('/api/v1/files/' + match[1] + '/download', origin);
    const nameHint = url.searchParams.get('name');
    if (nameHint !== null)
      local.search = '?name=' + encodeURIComponent(nameHint);
    const download = await fetchOfficeResponse(page, local, origin, 'bytes');
    if (download.status !== 200)
      throw Error(`office_docx_download_http_${download.status}`);
    const name = /filename\*=UTF-8''([^;]+)/iu.exec(download.disposition ?? '');
    const fileName = name ? decodeURIComponent(name[1]) : hintedName;
    if (
      !/\.docx$/iu.test(fileName) &&
      download.mediaType?.split(';')[0] !== docxMediaType
    )
      continue;
    return {
      source: 'reply-link',
      fileName,
      runId: delivery.runId,
      ...(await verifyOfficeDelivery(
        page,
        delivery.file,
        Buffer.from(download.base64, 'base64'),
      )),
    };
  }
  const fileName = observed.files.find((name) => /\.docx$/iu.test(name));
  if (!fileName) throw Error('office_docx_delivery_missing');
  const candidates = proof.objects.filter(
    (object) => object.fileName === fileName && object.runId,
  );
  if (candidates.length !== 1) throw Error('office_docx_turn_unconfirmed');
  await transcript
    .locator(`[data-turn-tail="${observed.turn}"]`)
    .getByRole('button', { name: '侧栏预览 ' + fileName, exact: true })
    .click();
  const [response, download] = await downloadSmokeDelivery(
    page,
    base,
    selection,
    { fileName, id: candidates[0].id },
  );
  if (response.status() !== 200)
    throw Error(`office_docx_download_http_${response.status()}`);
  if (download.suggestedFilename() !== fileName || (await download.failure()))
    throw Error('office_docx_download_failed');
  const objectId = new URL(response.url()).pathname.split('/').at(-2);
  const delivery = await findProducedDelivery(objectId);
  if (!delivery) throw Error('office_docx_delivery_unconfirmed');
  return {
    source: 'presented-file',
    fileName,
    runId: delivery.runId,
    ...(await verifyOfficeDelivery(
      page,
      delivery.file,
      await readFile(await download.path()),
    )),
  };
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
