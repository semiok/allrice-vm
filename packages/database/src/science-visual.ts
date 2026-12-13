import { UuidSchema, type ScienceManifestType } from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';

export const SciencePointSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    err: z.number().finite().nonnegative().optional(),
  })
  .strict();
export type SciencePoint = z.infer<typeof SciencePointSchema>;

export const ScienceCurveSeriesSchema = z
  .object({
    id: z.string().min(1).max(80),
    label: z.string().min(1).max(160),
    style: z.enum(['solid', 'dashed']).optional(),
    points: z.array(SciencePointSchema).max(600),
  })
  .strict();
export type ScienceCurveSeries = z.infer<typeof ScienceCurveSeriesSchema>;

export const SciencePlotAxesSchema = z
  .object({
    xLabel: z.string().min(1).max(120),
    yLabel: z.string().min(1).max(120),
    xUnit: z.string().min(1).max(40).optional(),
    yUnit: z.string().min(1).max(40).optional(),
    xMin: z.number().finite(),
    xMax: z.number().finite(),
    yMin: z.number().finite(),
    yMax: z.number().finite(),
  })
  .strict()
  .refine((axes) => axes.xMax > axes.xMin && axes.yMax > axes.yMin);
export type SciencePlotAxes = z.infer<typeof SciencePlotAxesSchema>;

export const ScienceFigurePreviewSchema = z
  .object({
    curves: z.array(ScienceCurveSeriesSchema).max(12),
    sourceCsv: z.string().min(1).max(255).optional(),
    sourceCsvSha256: z.string().min(1).max(120).optional(),
    renderScript: z.string().min(1).max(255).optional(),
    dpi: z.number().int().positive().max(2400).optional(),
    numericCheck: z
      .object({
        status: z.enum(['pass', 'fail', 'pending']),
        summary: z.string().min(1).max(300),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ScienceFigurePreview = z.infer<typeof ScienceFigurePreviewSchema>;

export const ScienceComputationPreviewSchema = z
  .object({
    solver: z.string().min(1).max(160),
    envVersion: z.string().min(1).max(160),
    pseudopotential: z.string().min(1).max(255).optional(),
    pseudopotentialSha256: z.string().min(1).max(120).optional(),
    memoryTierMiB: z.number().int().positive().max(65536).optional(),
    runScope: z.string().min(1).max(160).optional(),
    converged: z.boolean(),
    stopReason: z.string().min(1).max(240).optional(),
    deltaSummary: z.string().min(1).max(240).optional(),
    thresholdY: z.number().finite().optional(),
    thresholdLabel: z.string().min(1).max(120).optional(),
    inputScriptName: z.string().min(1).max(160).optional(),
    inputScriptPreview: z.string().max(8000).optional(),
    series: z.array(ScienceCurveSeriesSchema).max(12),
  })
  .strict();
export type ScienceComputationPreview = z.infer<
  typeof ScienceComputationPreviewSchema
>;

export const SciencePeakItemSchema = z
  .object({
    id: z.string().min(1).max(80),
    label: z.string().min(1).max(120),
    position: z.number().finite(),
    intensity: z.number().finite().optional(),
    fwhm: z.number().finite().nonnegative().optional(),
    phase: z.string().min(1).max(120).optional(),
  })
  .strict();
export type SciencePeakItem = z.infer<typeof SciencePeakItemSchema>;

export const ScienceCharacterizationPreviewSchema = z
  .object({
    instrument: z.string().min(1).max(200),
    wavelengthOrSource: z.string().min(1).max(160).optional(),
    calibrationVersion: z.string().min(1).max(120).optional(),
    softwareVersion: z.string().min(1).max(200).optional(),
    rawDataFile: z.string().min(1).max(255).optional(),
    rawDataSha256: z.string().min(1).max(120).optional(),
    rwp: z.number().finite().nonnegative().optional(),
    chi2: z.number().finite().nonnegative().optional(),
    xUnit: z.enum(['2theta_deg', 'eV', 'cm-1']),
    raw: z.array(SciencePointSchema).max(800),
    baseline: z.array(SciencePointSchema).max(800),
    fit: z.array(SciencePointSchema).max(800),
    residual: z.array(SciencePointSchema).max(800),
    peaks: z.array(SciencePeakItemSchema).max(60),
  })
  .strict();
export type ScienceCharacterizationPreview = z.infer<
  typeof ScienceCharacterizationPreviewSchema
>;

export const ScienceBundlePreviewSchema = z
  .object({
    panelId: z.string().min(1).max(120),
    axes: SciencePlotAxesSchema.optional(),
    rasterObjectId: UuidSchema.optional(),
    rasterMediaType: z
      .enum(['image/png', 'image/jpeg', 'image/webp'])
      .optional(),
    figure: ScienceFigurePreviewSchema.optional(),
    computation: ScienceComputationPreviewSchema.optional(),
    characterization: ScienceCharacterizationPreviewSchema.optional(),
  })
  .strict();
export type ScienceBundlePreview = z.infer<typeof ScienceBundlePreviewSchema>;

export function hasScienceCurves(
  type: ScienceManifestType,
  preview: ScienceBundlePreview,
) {
  const { characterization, computation, figure } = preview;
  if (type === 'research-characterization-bundle') {
    return Boolean(
      characterization &&
      [
        characterization.raw,
        characterization.baseline,
        characterization.fit,
        characterization.residual,
      ].some((points) => points.length > 0),
    );
  }
  return (figure?.curves ?? computation?.series ?? []).some(
    ({ points }) => points.length > 0,
  );
}

export function isScienceRaster(format: string, mediaType: string) {
  return (
    (format === 'png' && mediaType === 'image/png') ||
    ((format === 'jpg' || format === 'jpeg') && mediaType === 'image/jpeg') ||
    (format === 'webp' && mediaType === 'image/webp')
  );
}

// d: version, o: storage object, a: artifact, r: matching citation receipt.
// New native deliveries explicitly identify the visual file. Older raster
// deliveries need per-object figure metadata or a recorded board revision
// identifying this exact object as its main file or parent. Legacy receipt
// manifest types apply to the entire batch and do not qualify a raster.
export function scienceVisualCondition(
  sql: Sql | TransactionSql,
  allowArchivedRasterParent = false,
) {
  return sql`
    a.provenance #>> '{scienceBundle,companionManifest}' is distinct from 'true'
    and a.provenance #>> '{scienceBundle,detachedHistory}' is distinct from 'true'
    and coalesce(a.provenance #>> '{scienceBundle,manifestType}', r.manifest_type) in (
      'research-figure-bundle', 'research-computation-bundle',
      'research-characterization-bundle', 'research-report-delivery'
    )
    and (
      (
        ((d.format = 'png' and o.media_type = 'image/png')
        or (d.format in ('jpg', 'jpeg') and o.media_type = 'image/jpeg')
        or (d.format = 'webp' and o.media_type = 'image/webp'))
        and (
          a.provenance #>> '{scienceBundle,visual}' = 'true'
          or (a.provenance #>> '{scienceBundle,visual}' is null and (
            ${allowArchivedRasterParent}
            or nullif(a.provenance #>> '{scienceBundle,preview,panelId}', '') is not null
            or (
              a.provenance #>> '{scienceBundle,parentVersionId}' = d.parent_version_id::text
              and a.provenance #>> '{scienceBundle,manifestObjectId}' is not null
              and jsonb_path_exists(a.provenance, '$.scienceBundle.replacesFeedbackIds[*]')
            )
            or exists (
              select 1 from allrice_deliverable_versions revision
              join allrice_workbench_artifacts evidence on evidence.version_id=revision.id
              where revision.series_id=d.series_id and revision.parent_version_id=d.id
                and revision.organization_id=d.organization_id and revision.workspace_id=d.workspace_id
                and revision.owner_id=d.owner_id and revision.session_id=d.session_id
                and evidence.provenance #>> '{scienceBundle,parentVersionId}'=d.id::text
                and evidence.provenance #>> '{scienceBundle,manifestObjectId}' is not null
                and jsonb_path_exists(evidence.provenance, '$.scienceBundle.replacesFeedbackIds[*]')
            )
          ))
        )
      )
      or (
        d.format = 'json' and o.media_type = 'application/json'
        and a.provenance #>> '{scienceBundle,visual}' = 'true'
        and (
          jsonb_path_exists(a.provenance, '$.scienceBundle.preview.figure.curves[*].points[*]')
          or jsonb_path_exists(a.provenance, '$.scienceBundle.preview.computation.series[*].points[*]')
          or jsonb_path_exists(a.provenance, '$.scienceBundle.preview.characterization.raw[*]')
          or jsonb_path_exists(a.provenance, '$.scienceBundle.preview.characterization.baseline[*]')
          or jsonb_path_exists(a.provenance, '$.scienceBundle.preview.characterization.fit[*]')
          or jsonb_path_exists(a.provenance, '$.scienceBundle.preview.characterization.residual[*]')
        )
      )
    )`;
}

/** Only a live visual version supersedes the current one, including for drafts. */
export function newerScienceVisualVersionExists(
  sql: Sql | TransactionSql,
  parentVersionId: string,
) {
  return sql`exists (
    select 1
    from allrice_deliverable_versions parent
    join allrice_deliverable_versions d on d.series_id=parent.series_id
      and d.organization_id=parent.organization_id and d.workspace_id=parent.workspace_id
      and d.owner_id=parent.owner_id and d.session_id=parent.session_id
      and d.version>parent.version
    join allrice_storage_objects o on o.id=d.object_id
      and o.state='ready' and o.deleted_at is null
      and (o.retention_until is null or o.retention_until>clock_timestamp())
    left join allrice_workbench_artifacts a on a.version_id=d.id
    left join allrice_science_delivery_receipts r on r.deliverable_version_id=d.id
      and r.organization_id=d.organization_id and r.workspace_id=d.workspace_id
      and r.owner_id=d.owner_id and r.thread_id=d.session_id and r.candidate_digest=o.checksum
    where parent.id=${parentVersionId} and ${scienceVisualCondition(sql)}
  )`;
}
