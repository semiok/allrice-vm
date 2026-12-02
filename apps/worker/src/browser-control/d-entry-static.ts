import { createHash } from 'node:crypto';
import {
  BrowserVerificationOutcomeSchema,
  runtimeContractEqual,
  staticBrowserImageV1,
  type StoragePort,
} from '@allrice/contracts';
import {
  dEntryDataObjectId,
  readArtifactBytes,
  stageDEntryNativeData,
  type RenderedDEntryData,
  publishDEntryNativeData,
  runtimePolicyDigest,
  staticBrowserReportText,
  type createDEntryBrowserRun,
  type getDatabase,
} from '@allrice/database';
import { CloudRunnerBackend } from '../cloud-runner/backend.js';
import { runDEntryBrowserPhysicalOperation } from './d-entry-run.js';

type Operation = Awaited<ReturnType<typeof createDEntryBrowserRun>>;

export async function verifyDEntryStaticBrowser(
  op: Operation,
  storage: StoragePort,
  signal: AbortSignal,
  db: ReturnType<typeof getDatabase>,
  backend = new CloudRunnerBackend(),
) {
  const { binding } = op.snapshot;
  const { operationId, attemptId } = binding.attempt;
  const args = op.intent;
  if (args.kind !== 'd-entry-a5-static-browser')
    throw Error('STATIC_BROWSER_TARGET_REQUIRED');
  const { target, plan } = args.input;
  let containerId: string | undefined;
  let artifacts:
    | {
        reportId: string;
        screenshotId: string;
        verification: ReturnType<typeof BrowserVerificationOutcomeSchema.parse>;
      }
    | undefined;

  const authority = {
    runId: binding.task.runId,
    claim: op.claim,
    arguments: op.arguments,
    signal,
    requestId: op.ctx.requestId,
  };
  const files = (
    outcome: ReturnType<typeof BrowserVerificationOutcomeSchema.parse>,
    screenshot: Buffer,
  ) => {
    const image: RenderedDEntryData = {
      bytes: screenshot,
      fileName: 'browser-verification.png',
      format: 'png',
      mediaType: 'image/png',
    };
    const screenshotObjectId = dEntryDataObjectId(
      authority,
      'browser.workspace',
      'screenshot',
    );
    const result = { ...outcome, screenshotObjectId };
    const report: RenderedDEntryData = {
      bytes: Buffer.from(
        staticBrowserReportText(result, screenshotObjectId, image.fileName),
      ),
      fileName: 'browser-verification.md',
      format: 'text',
      mediaType: 'text/markdown',
    };
    return { image, report, result };
  };
  const result = await runDEntryBrowserPhysicalOperation(op, signal, db, {
    async run({
      capacity,
      signal,
      leaseToken,
      onStarting,
      onClosed,
      assertCurrent,
    }) {
      const bytes = await readArtifactBytes(storage, args.object, 100_000);
      await assertCurrent();
      signal.throwIfAborted();
      onStarting();
      const verification = await backend
        .executeStaticBrowser(
          { target, contentBase64: bytes.toString('base64') },
          plan,
          {
            attemptId,
            deadlineAt: capacity.deadlineAt,
            signal,
            maintainLease: async () => {
              try {
                await assertCurrent();
                return !signal.aborted;
              } catch {
                return false;
              }
            },
            onCreated: async (id) => {
              if (!/^[a-f0-9]{64}$/.test(id))
                throw Error('STATIC_BROWSER_CONTAINER_INVALID');
              const [saved] =
                await db`update allrice_static_browser_verifications v
              set container_id=${id}
              from allrice_browser_operation_inputs i
              where v.id=${operationId} and v.a5_call_id=${binding.policy.snapshotId}
                and v.worker_id=${op.workerId} and v.attempt_id=${attemptId}
                and v.state='running' and (v.container_id is null or v.container_id=${id})
                and i.operation_id=v.id and i.lease_token=${leaseToken}
              returning v.id`;
              if (!saved) throw Error('STATIC_BROWSER_CONTAINER_CHANGED');
              containerId = id;
            },
          },
        )
        .catch(async (error: unknown) => {
          if (
            containerId &&
            (await backend.stop(attemptId).catch(() => false))
          ) {
            await backend.cleanup(attemptId);
            onClosed();
          }
          throw error;
        });
      if (
        !verification.stopped ||
        !containerId ||
        verification.containerId !== containerId
      )
        throw Error('STATIC_BROWSER_STOP_UNCONFIRMED');
      await backend.cleanup(attemptId);
      onClosed();
      if (
        verification.reason !== 'completed' ||
        verification.exitCode !== 0 ||
        verification.imageDigest !== staticBrowserImageV1 ||
        !verification.staticVerification
      )
        throw Error('STATIC_BROWSER_VERIFICATION_UNCONFIRMED');
      const value = verification.staticVerification;
      const screenshot = Buffer.from(value.screenshotBase64, 'base64');
      if (
        !runtimeContractEqual(value.report.target, target) ||
        value.report.planDigest !== runtimePolicyDigest(plan) ||
        screenshot.toString('base64') !== value.screenshotBase64
      )
        throw Error('STATIC_BROWSER_RESULT_CHANGED');
      return {
        outcome: BrowserVerificationOutcomeSchema.parse({
          version: 1,
          verificationId: operationId,
          report: value.report,
          plan,
          location: 'cloud',
          executionReason: 'bound_execution',
          targetId: binding.execution.targetId,
          deviceId: null,
          attemptId,
          containerId,
          imageDigest: verification.imageDigest,
          browserVersion: value.browserVersion,
          physicalStopConfirmed: true,
          screenshotChecksum:
            'sha256:' + createHash('sha256').update(screenshot).digest('hex'),
          screenshotObjectId: null,
          screenshotObservationId: value.screenshotObservationId,
        }),
        screenshot,
      };
    },
    async preparePublication({ outcome, screenshot }, active) {
      const { image, report } = files(outcome, screenshot);
      await stageDEntryNativeData(
        { ...authority, signal: active },
        'browser.workspace',
        storage,
        [
          { part: 'screenshot', content: image },
          { part: 'report', content: report },
        ],
        db,
      );
    },
    async publish({ outcome, screenshot }, tx) {
      const { image, report, result } = files(outcome, screenshot);
      const publishedImage = await publishDEntryNativeData(
        tx,
        authority,
        'browser.workspace',
        storage,
        async () => image,
        undefined,
        'screenshot',
        true,
      );
      const publishedReport = await publishDEntryNativeData(
        tx,
        authority,
        'browser.workspace',
        storage,
        async () => report,
        undefined,
        'report',
        true,
      );
      artifacts = {
        reportId: publishedReport.id,
        screenshotId: publishedImage.id,
        verification: result,
      };
      return {
        outcome: result,
        reportId: publishedReport.id,
        screenshotId: publishedImage.id,
      };
    },
  });
  if (
    result.status !== 'succeeded' ||
    !('result' in result) ||
    !result.result ||
    !artifacts
  )
    throw Error('STATIC_BROWSER_VERIFICATION_UNCONFIRMED');
  return artifacts;
}
