# Unit tests for the database side of the smoke test's "continue" check (MET-221 PR2b-0):
# the Python embedded in scripts/m1/smoke-test that picks the earlier session and verifies
# the follow-up, run against a stub psql.
#   python3 -m unittest discover -s scripts/m1 -p 'test_*.py'
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(HERE, 'smoke-test')) as f:
    SMOKE_PY = f.read().split("SMOKE_PY=$(cat <<'PY'\n", 1)[1].split('\nPY\n)', 1)[0]
A, B, C = ('aaaaaaaa-0000-4000-8000-00000000000%d' % i for i in (1, 2, 3))
SEAL1, SEAL2 = 'sha256:' + '1' * 64, 'sha256:' + '2' * 64


S = dict(workspaceId=B, employeeInstanceId=C, threadId=A)
BIRTH = {'birthGeneration': 'dsh-0.2.1-rc.2-687f282', 'artifactId': SEAL1}
RECEIPT = (B, 'original-submit', 'succeeded', 'native-message')

def origin(thread=A):
    return dict(S, threadId=thread, organizationId=A, vmId=B, personId=C,
                nativeSessionId=f'ds-native-{thread}', nativeWorkspaceId='native-workspace',
                cwd='/work/employees/' + C, parentNativeSessionId=None,
                preset=dict(agentPreset='test', employeeRevision=1, employeeVersionId=B))

def row(thread=A, birth=BIRTH):
    return (thread, json.dumps(birth), json.dumps(origin(thread)))

def digest(value):
    encoded = json.dumps(value, sort_keys=True, separators=(',', ':')).encode()
    return 'sha256:' + hashlib.sha256(encoded).hexdigest()


class SmokeContinue(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix='smoke-test-'))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        stub = os.path.join(self.tmp, 'bin/psql')
        os.makedirs(os.path.dirname(stub))
        with open(stub, 'w') as file:
            file.write("""#!/bin/sh
[ -z "$PSQL_FAIL" ] || exit 2
for arg; do query=$arg; done
case "$query" in
  *allrice_d_entry_task_queue*request*content*) cat "$TASKS" ;;
  *birth_artifact*allrice_d_entry_employee_sessions*) cat "$SESSIONS" ;;
  *) exit 9 ;;
esac
""")
        os.chmod(stub, 0o755)
        self.creds = os.path.join(self.tmp, 'creds.json')
        with open(self.creds, 'w') as file:
            json.dump({'username': 'smoke'}, file)

    def run_py(self, args, sessions=(), tasks=(), **extra):
        env = dict(os.environ, PATH=os.path.join(self.tmp, 'bin') + ':/usr/bin:/bin',
                   SMOKE_DATABASE_URL='postgres://stub', **extra)
        for name, rows in (('SESSIONS', sessions), ('TASKS', tasks)):
            env[name] = os.path.join(self.tmp, name.lower())
            with open(env[name], 'w') as file:
                file.writelines('\t'.join(r) + '\n' for r in rows)
        return subprocess.run([sys.executable, '-c', SMOKE_PY] + list(args),
                              env=env, capture_output=True, text=True, timeout=60)

    @unittest.skipUnless(shutil.which('node'), 'node is not installed')
    def test_office_proof_query_and_authenticated_loopback_download(self):
        stub = os.path.join(self.tmp, 'bin/psql')
        with open(stub, 'w') as file:
            file.write("""#!/bin/sh
for arg; do query=$arg; done
case "$query" in
  *"a.kind in ('document','file')"*"workspace.export.create"*"d-entry-data:"*)
    echo '{"objects":[{"id":"exported-document"}]}' ;;
  *"a.kind='file'"*"v.format='png'"*) echo '{"objects":[]}' ;;
  *) exit 9 ;;
esac
""")
        result = subprocess.run(
            ['node', '--input-type=module', '-e', """
              const {readSmokeOfficeProof, readSmokeCsvProof} = await import(process.argv[1]);
              const input = {threadId: process.argv[2], nativeSessionId: 'native',
                             turn: 1, prompt: 'deliver the document', account: 'smoke'};
              console.log(JSON.stringify([readSmokeOfficeProof(input), readSmokeCsvProof(input)]));
            """, os.path.join(HERE, 'smoke-reply.mjs'), A],
            env=dict(os.environ, SMOKE_DATABASE_URL='postgres://stub',
                     PATH=os.path.join(self.tmp, 'bin') + ':' + os.environ['PATH']),
            capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), [
            {'objects': [{'id': 'exported-document'}]}, {'objects': []},
        ])

        with self.subTest('Secure session on HTTP loopback'):
            self.check_office_loopback()

    def check_office_loopback(self):
        document = os.path.join(self.tmp, 'delivery.docx')
        with zipfile.ZipFile(document, 'w') as archive:
            for name in ('[Content_Types].xml', '_rels/.rels', 'word/document.xml'):
                archive.writestr(name, '<fixture/>')
        result = subprocess.run(
            ['node', '--input-type=module', '-e', """
              import assert from 'node:assert/strict';
              import { createHash } from 'node:crypto';
              import { readFileSync } from 'node:fs';
              const { downloadSmokeDocx } = await import(process.argv[1]);
              const bytes = readFileSync(process.argv[2]);
              const origin = 'http://127.0.0.1:3311';
              const publicOrigin = 'https://allricevm.bplabs.xyz';
              const objectId = 'aaaaaaaa-0000-4000-8000-000000000001';
              const selection = {employeeInstanceId: 'employee', threadId: 'thread'};
              const download = `/api/v1/files/${objectId}/download`;
              const catalog = '/api/v1/d-entry/panels/employee/deliverables';
              const file = {objectId, origin: 'business-deliverable', sizeBytes: bytes.length,
                checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
                sources: [{sessionId: selection.threadId, employeeInstanceId: selection.employeeInstanceId}]};
              const observed = {turn: 1, nativeSessionId: 'native', files: [],
                fileLinks: [{href: publicOrigin + download + '?name=delivery.docx', text: 'Word'}]};
              const proof = {threadId: selection.threadId, nativeSessionId: 'native', turn: 1,
                taskId: 'task', requestId: 'request', objects: [{...file, id: objectId, runId: 'run'}]};
              const secureCookie = 'allrice_session=fixture; Secure; HttpOnly';
              const requests = [];
              globalThis.location = {origin};
              globalThis.FileReader = class {
                async readAsDataURL(blob) {
                  const buffer = Buffer.from(await blob.arrayBuffer());
                  this.result = 'data:application/octet-stream;base64,' + buffer.toString('base64');
                  this.onload();
                }
              };
              let redirectedPath;
              let sessionActive = true;
              globalThis.fetch = async (href, options) => {
                const {origin: target, hostname, pathname} = new URL(href);
                requests.push(pathname);
                assert.equal(target, origin);
                assert.equal(options.redirect, 'manual');
                const cookie = sessionActive && options.credentials === 'same-origin' && hostname === '127.0.0.1'
                  ? secureCookie.split(';')[0] : '';
                if (cookie !== 'allrice_session=fixture') return new Response('', {status: 401});
                if (pathname === redirectedPath) return {status: 0};
                if (pathname === catalog) return Response.json({files: [file]});
                assert.equal(pathname, download);
                return new Response(bytes, {headers: {'content-disposition': "attachment; filename*=UTF-8''delivery.docx"}});
              };
              const page = {
                request: {get: async () => { throw Error('Node transport drops the Secure cookie'); }},
                evaluate: async (fn, input) => input.document ? true : await fn(input),
              };
              const run = () => downloadSmokeDocx(page, null, origin, selection, observed, {publicOrigin, proof});
              assert.deepEqual(await run(), {source: 'reply-link', fileName: 'delivery.docx', runId: 'run', sizeBytes: bytes.length});
              assert.deepEqual(requests, [catalog, download]);
              redirectedPath = catalog;
              await assert.rejects(run, /office_docx_catalog_http_0/);
              redirectedPath = download;
              await assert.rejects(run, /office_docx_download_http_0/);
              globalThis.location = {origin: publicOrigin};
              await assert.rejects(run, /office_docx_origin_mismatch/);
              globalThis.location = {origin};
              sessionActive = false;
              await assert.rejects(run, /office_docx_catalog_http_401/);
              assert.deepEqual(requests, [catalog, download, catalog, catalog, download, catalog]);
            """, os.path.join(HERE, 'smoke-reply.mjs'), document],
            capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def write_result(self, name, entries, stamp='2026-12-21T00:00:00Z', account='smoke', **extra):
        directory = os.path.join(self.tmp, 'smoke', name)
        os.makedirs(directory, exist_ok=True)
        with open(os.path.join(directory, 'result.json'), 'w') as file:
            json.dump(dict(account=account, at=stamp, results=entries, **extra), file)
        return directory

    def seed(self, thread=A):
        return {
            'check': 'chat', 'threadId': thread, 'pass': True, 'birthArtifact': BIRTH, 'originDigest': digest(origin(thread)),
            'sessionSeal': SEAL1,
        }

    def verify(self, continued=True, sessions=None, tasks=(RECEIPT,), **env):
        previous = self.write_result('before', [self.seed()])
        out = self.write_result('now', [{
            'check': 'continue' if continued else 'chat', 'pass': True, 'threadId': A,
            'continued': continued, 'prompt': "冒烟测试：it's a follow-up",
        }])
        process = self.run_py(
            ['verify', out, SEAL2, os.path.join(previous, 'result.json'),
             str(time.time() - 60), '0'],
            sessions=[row()] if sessions is None else sessions, tasks=tasks, **env,
        )
        with open(os.path.join(out, 'result.json')) as file:
            return process, json.load(file)['results'][0]

    def test_new_thread_records_the_birth_and_authoritative_task(self):
        process, result = self.verify(continued=False)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(result['originDigest'], digest(origin()))
        self.assertEqual(result['birthArtifact'], BIRTH)
        self.assertEqual(result['database']['nativeMessageId'], 'native-message')

    def test_continues_the_same_thread_from_a_previous_release(self):
        process, result = self.verify()
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertTrue(result['database']['acrossArtifacts'])
        self.assertEqual(result['sessionSeal'], SEAL1)
        self.assertEqual(result['birthArtifact'], BIRTH)

    def test_resolves_a_pre_0290_birth_from_the_approved_capture(self):
        path = os.path.join(self.tmp, 'retention-manifest.json')
        data = json.dumps({'schemaVersion': 1, 'vms': [{
            'vmId': B, 'personId': C, 'organizationId': A,
            'recoveredBirths': [dict(BIRTH, originDigest=digest(origin()))],
        }]}).encode()
        with open(path, 'wb') as file:
            file.write(data)
        digest_env = 'sha256:' + hashlib.sha256(data).hexdigest()
        process, result = self.verify(sessions=[row(birth=None)],
            SMOKE_BIRTH_MANIFEST=path, SMOKE_BIRTH_SHA256=digest_env)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(result['birthArtifact'], BIRTH)
        process, result = self.verify(sessions=[row(birth=None)],
            SMOKE_BIRTH_MANIFEST=path, SMOKE_BIRTH_SHA256=SEAL1)
        self.assertEqual(process.returncode, 1)
        self.assertIn('manifest digest mismatch', result['detail'])

    def test_refuses_missing_wrong_or_ambiguous_evidence(self):
        for sessions, tasks, reason in [
            ([], [RECEIPT], 'root not found'),
            ([row(birth=None)], [RECEIPT], 'no artifact evidence'),
            ([row(birth=dict(BIRTH, artifactId=SEAL2))], [RECEIPT], 'immutable thread birth changed'),
            ([row()], [(B, 'original-submit', 'failed', 'native-message')], 'failed'),
            ([row()], [RECEIPT, RECEIPT], 'found 2'),
            ([row()], [], 'found 0'),
        ]:
            with self.subTest(reason=reason):
                process, result = self.verify(sessions=sessions, tasks=tasks)
                self.assertEqual(process.returncode, 1, process.stderr)
                self.assertFalse(result['pass'])
                self.assertIn(reason, result['detail'])

    def test_unreadable_database_has_a_failed_receipt(self):
        process, result = self.verify(PSQL_FAIL='1')
        self.assertEqual(process.returncode, 1)
        self.assertEqual(result['detail'], 'database query failed')

    def test_stale_result_keeps_the_node_exit_code(self):
        out = self.write_result('old', [self.seed()])
        process = self.run_py(['verify', out, SEAL1, '', str(time.time() + 60), '2'])
        self.assertEqual(process.returncode, 2)
        self.assertIn('wrote no result.json', process.stderr)

    def test_pick_skips_archived_and_foreign_seeds_and_uses_exact_route(self):
        self.write_result('before', [self.seed(B)], stamp='1')
        self.write_result('candidate', [self.seed()], stamp='2')
        self.write_result('foreign', [self.seed(C)], stamp='3', account='foreign')
        self.write_result('unstable', [self.seed(C)], stamp='4', versionStart={}, versionEnd={'web': 'y'})
        base = os.path.join(self.tmp, 'smoke')
        process = self.run_py(['pick', base, os.path.join(base, 'now'), self.creds],
                              sessions=[row(B), row(C)])
        self.assertEqual(process.returncode, 0, process.stderr)
        selection, native_session_id, path = process.stdout.splitlines()
        self.assertEqual(json.loads(selection), dict(S, threadId=B))
        self.assertEqual(native_session_id, origin(B)['nativeSessionId'])
        self.assertEqual(path, os.path.join(base, 'before', 'result.json'))
        self.assertIn('gone or archived', process.stderr)


if __name__ == '__main__':
    unittest.main()
