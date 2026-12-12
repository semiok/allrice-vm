import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS,
  PersonVmArtifactDigestSchema,
  PersonVmIndustryArtifactIdSchema,
} from './platform-person-vm-configuration.ts';
import {
  AdminUpdateIndustryPackInputSchema,
  MATERIALS_SCIENCE_PACK_ID,
  MATERIALS_SCIENCE_PACK_RELEASE_DIGEST,
  ScienceAnnotationAnchorSchema,
  ScienceGateOverrideInputSchema,
  SciencePackCatalogSchema,
  SciencePackVolumeBindingSchema,
  UpdateIndustryPackEmployeesInputSchema,
  decodeScienceMention,
  encodeScienceMention,
  materialsSciencePackCanonicalDescriptor,
  materialsSciencePackModuleRelease,
  materialsSciencePackRelease,
} from './science-pack.ts';

describe('science-pack contracts', () => {
  it('locks releaseDigest to the exact SHA-256 of the canonical descriptor', () => {
    const computed =
      'sha256:' +
      createHash('sha256')
        .update(JSON.stringify(materialsSciencePackCanonicalDescriptor))
        .digest('hex');
    expect(MATERIALS_SCIENCE_PACK_RELEASE_DIGEST).toBe(computed);
    expect(materialsSciencePackRelease.releaseDigest).toBe(computed);
    expect(materialsSciencePackModuleRelease).toEqual({
      moduleId: MATERIALS_SCIENCE_PACK_ID,
      contractVersion: 1,
      contentVersion: '1.1.0',
      digest: computed,
    });
  });

  it('aligns every volume binding with #186 role mount roots, artifact ids, digests, and mount flags', () => {
    expect(materialsSciencePackRelease.volumes).toHaveLength(17);
    expect(materialsSciencePackRelease.volumes.at(-1)).toMatchObject({
      artifactId: 'materials-fonts',
      role: 'data',
      guestMount: '/opt/refdata/materials-fonts',
      bytes: 25_165_824,
      digest:
        '828f78a63649287077ad0f7b522000c596af94662ae2ed96fe9cba3806f997b3',
    });
    const font = materialsSciencePackRelease.volumes.at(-1)!;
    for (const change of [
      { role: 'env' },
      { digest: 'sha256:' + font.digest },
      { mountFlags: 'ro,nosuid,nodev' },
    ]) {
      expect(
        SciencePackVolumeBindingSchema.safeParse({ ...font, ...change })
          .success,
      ).toBe(false);
    }
    const seen = new Set<string>();
    for (const volume of materialsSciencePackRelease.volumes) {
      expect(SciencePackVolumeBindingSchema.parse(volume)).toEqual(volume);
      expect(PersonVmIndustryArtifactIdSchema.parse(volume.artifactId)).toBe(
        volume.artifactId,
      );
      expect(PersonVmArtifactDigestSchema.parse(volume.digest)).toBe(
        volume.digest,
      );
      expect(volume.guestMount).toBe(
        `${PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS[volume.role]}/${volume.artifactId}`,
      );
      expect(volume.mountFlags).toBe(
        volume.role === 'env' ? 'ro,nosuid,nodev' : 'ro,noexec,nosuid,nodev',
      );
      expect(seen.has(volume.artifactId)).toBe(false);
      seen.add(volume.artifactId);
    }
  });

  it('aligns all 10 catalog skills and sealed volume bindings with skills/industry/materials-phase1/pack-manifest.json', () => {
    SciencePackCatalogSchema.parse(materialsSciencePackRelease.catalog);
    const manifestPath = new URL(
      '../../../skills/industry/materials-phase1/pack-manifest.json',
      import.meta.url,
    );
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      version: string;
      releaseDigest: string;
      vm: {
        readOnlyVolumes: Array<{
          artifactId: string;
          role: 'env' | 'data';
          guestMount: string;
          mode: string;
          status: 'sealed' | 'pending';
          bytes?: number;
          digest?: string;
          imageName?: string;
        }>;
      };
      skills: Array<{
        id: string;
        name: string;
        requirements: { envArtifactId: string };
      }>;
    };
    const sealedVolumes = manifest.vm.readOnlyVolumes.filter(
      (v) => v.status === 'sealed',
    );
    const pendingVolumes = manifest.vm.readOnlyVolumes.filter(
      (v) => v.status === 'pending',
    );
    const pendingArtifactIds = new Set(pendingVolumes.map((v) => v.artifactId));

    // Sealed volumes in pack-manifest.json must match the frozen contract volumes 1:1.
    expect(manifest.version).toBe(materialsSciencePackRelease.contentVersion);
    expect(manifest.releaseDigest).toBe(MATERIALS_SCIENCE_PACK_RELEASE_DIGEST);
    expect(sealedVolumes).toEqual(
      materialsSciencePackRelease.volumes.map(({ mountFlags, ...volume }) => ({
        ...volume,
        mode: mountFlags,
        status: 'sealed',
      })),
    );
    // Pending-transfer placeholders are tracked explicitly until sealed and rolled into a new releaseDigest.
    expect([...pendingArtifactIds].sort()).toEqual([
      'chem-eam',
      'chem-lammps',
      'chem-mlip-cpu',
      'chem-qe',
    ]);

    const manifestMap = new Map(
      manifest.skills.map((skill) => [skill.name, skill]),
    );
    expect(materialsSciencePackRelease.catalog.skills).toHaveLength(
      manifest.skills.length,
    );
    for (const skill of materialsSciencePackRelease.catalog.skills) {
      const entry = manifestMap.get(skill.name);
      expect(entry?.id).toBe(skill.skillUuid);
      expect(entry?.requirements.envArtifactId).toBe(skill.envArtifactId);
    }
    const { software, skills, examples } = materialsSciencePackRelease.catalog;
    for (const item of [...software, ...skills, ...examples]) {
      if (pendingArtifactIds.has(item.envArtifactId))
        expect(item.summary).toContain('待挂载');
    }
    for (const example of examples) {
      expect(example.envArtifactId).toBe(
        manifestMap.get(example.skillId)?.requirements.envArtifactId,
      );
    }
    const { datasets, models } = materialsSciencePackRelease.catalog;
    expect(datasets.find((item) => item.id === 'sssp-ref')).toMatchObject({
      volumeArtifactId: 'materials-reference',
      mountSubpath: 'sssp',
    });
    expect(datasets.find((item) => item.id === 'cod-snapshot')).toMatchObject({
      volumeArtifactId: 'materials-cod',
      mountSubpath: 'cod_full.parquet',
    });
    expect(
      datasets.find((item) => item.id === 'oqmd-alexandria'),
    ).toMatchObject({
      volumeArtifactId: 'materials-oqmd',
      mountSubpath: 'formation-energy.sqlite',
    });
    expect(
      datasets.find((item) => item.id === 'materials-tdb'),
    ).not.toHaveProperty('mountSubpath');
    for (const id of ['mace-mp0-small', 'chgnet']) {
      expect(models.find((item) => item.id === id)?.summary).toContain(
        'chem-mlip-cpu 待挂载',
      );
    }
    for (const [id, artifact] of [
      ['qe', 'chem-qe'],
      ['lammps', 'chem-lammps'],
    ]) {
      expect(software.find((item) => item.id === id)?.envArtifactId).toBe(
        artifact,
      );
    }
  });

  it('round-trips structured science mentions without embedding host paths or secrets', () => {
    const encoded = encodeScienceMention({
      packId: MATERIALS_SCIENCE_PACK_ID,
      packVersion: materialsSciencePackRelease.contentVersion,
      releaseDigest: materialsSciencePackRelease.releaseDigest,
      itemKind: 'software',
      itemId: 'lammps',
      label: '材料科研:LAMMPS@stable_22Jul2025',
    });
    expect(encoded.startsWith('[allrice-science:v1:')).toBe(true);
    expect(encoded).not.toContain('/Volumes/');
    expect(encoded).not.toContain('/Users/');
    expect(decodeScienceMention(encoded)).toEqual({
      packId: MATERIALS_SCIENCE_PACK_ID,
      packVersion: '1.1.0',
      releaseDigest: materialsSciencePackRelease.releaseDigest,
      itemKind: 'software',
      itemId: 'lammps',
      label: '材料科研:LAMMPS@stable_22Jul2025',
    });
    expect(decodeScienceMention('plain text')).toBeUndefined();
    expect(() =>
      decodeScienceMention('[allrice-science:v1:malformed'),
    ).toThrow();
  });

  it('validates write input schemas and pre-reserved PR-2 extension schemas strictly', () => {
    expect(
      AdminUpdateIndustryPackInputSchema.parse({
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        memoryTierMiB: 8192,
        expectedRevision: 0,
        reason: '为材料科研租户开通行业包',
      }),
    ).toMatchObject({ enabled: true, memoryTierMiB: 8192 });
    expect(() =>
      AdminUpdateIndustryPackInputSchema.parse({
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        expectedRevision: 0,
        reason: '短',
      }),
    ).toThrow();

    expect(
      UpdateIndustryPackEmployeesInputSchema.parse({
        workspaceId: '11111111-1111-4111-8111-111111111111',
        employeeIds: ['22222222-2222-4222-8222-222222222222'],
        enabled: false,
      }).employeeIds,
    ).toEqual(['22222222-2222-4222-8222-222222222222']);

    expect(
      ScienceAnnotationAnchorSchema.parse({
        kind: 'rect',
        panelId: 'main',
        x0: 0.1,
        y0: 0.2,
        x1: 0.5,
        y1: 0.8,
      }).kind,
    ).toBe('rect');
    expect(() =>
      ScienceAnnotationAnchorSchema.parse({
        kind: 'rect',
        panelId: 'main',
        x0: 0.6,
        y0: 0.2,
        x1: 0.5,
        y1: 0.8,
      }),
    ).toThrow();

    expect(
      ScienceGateOverrideInputSchema.parse({
        workspaceId: '11111111-1111-4111-8111-111111111111',
        candidateDigest: materialsSciencePackRelease.releaseDigest,
        warningIds: ['warn-429-1'],
        reason: '人工复核 CrossRef 原文确认有效',
      }).warningIds,
    ).toEqual(['warn-429-1']);
  });
});
