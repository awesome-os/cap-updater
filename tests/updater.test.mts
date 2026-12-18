/**
 * @file tests/updater.test.mts
 * @description Verifies SemVer-Triplet lockfile diffing (ABI vs signature vs impl),
 * atomic A/B generation planning, lifecycle hook execution, atomic rollback,
 * capability wiring, and SemVer-Triplet `prebuilt/manifest` consistency.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  diffCapabilitiesLock,
  executeRollback,
  parseTriplet,
  planAtomicGeneration,
  runTransactionHooks,
  type CapabilitiesLock,
  type GenerationRecord,
} from '../src/index.mts';
import { capabilityManifest, createUpdaterCapability } from '../src/capability.mts';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_TRIPLET_RE = /^0\.0\.0-t[0-9a-f]{8}\.[0-9a-f]{8}\.[0-9a-f]{8}\.0$/;

describe('SemVer-Triplet lockfile diffing (diffCapabilitiesLock)', () => {
  it('parses SemVer-Triplet version strings accurately', () => {
    const t = parseTriplet('0.0.0-t11223344.55667788.99aabbcc.0');
    assert.deepEqual(t, {
      abi: '11223344',
      signature: '55667788',
      impl: '99aabbcc',
    });
    assert.throws(() => parseTriplet('1.2.3'), /Invalid SemVer-Triplet/);
  });

  it('detects added, removed, unchanged, ABI-breaking, signature-change, and impl-only updates', () => {
    const currentLock: CapabilitiesLock = {
      schemaVersion: 1,
      generationId: 'gen-0001-a-00000001',
      capabilities: {
        'io.github.awesome-os.kernel-linux': {
          id: 'io.github.awesome-os.kernel-linux',
          version: '0.0.0-t11111111.22222222.33333333.0',
          digest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
          tier: 'awesome-core-v3',
          sizeBytes: 12_000_000,
        },
        'io.github.awesome-os.capability-registry': {
          id: 'io.github.awesome-os.capability-registry',
          version: '0.0.0-taaaaaaaa.bbbbbbbb.cccccccc.0',
          digest: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
          tier: 'awesome-core-v3',
          sizeBytes: 250_000,
        },
        'io.github.awesome-os.ttfx-bootloader': {
          id: 'io.github.awesome-os.ttfx-bootloader',
          version: '0.0.0-tdeadbeef.cafebabe.00000001.0',
          digest: 'sha256:3333333333333333333333333333333333333333333333333333333333333333',
          tier: 'awesome-core-v3',
          sizeBytes: 180_000,
        },
        'io.github.awesome-os.buildchain': {
          id: 'io.github.awesome-os.buildchain',
          version: '0.0.0-t44444444.55555555.66666666.0',
          digest: 'sha256:4444444444444444444444444444444444444444444444444444444444444444',
        },
        'io.github.awesome-os.legacy-tool': {
          id: 'io.github.awesome-os.legacy-tool',
          version: '0.0.0-t77777777.88888888.99999999.0',
          digest: 'sha256:5555555555555555555555555555555555555555555555555555555555555555',
        },
      },
    };

    const targetLock: CapabilitiesLock = {
      schemaVersion: 1,
      capabilities: {
        // ABI-breaking update (abi hash changed)
        'io.github.awesome-os.kernel-linux': {
          id: 'io.github.awesome-os.kernel-linux',
          version: '0.0.0-t99999999.22222222.44444444.0',
          digest: 'sha256:aaaa111111111111111111111111111111111111111111111111111111111111',
          tier: 'awesome-core-v3',
          sizeBytes: 12_500_000,
        },
        // Signature change (abi same, signature changed)
        'io.github.awesome-os.capability-registry': {
          id: 'io.github.awesome-os.capability-registry',
          version: '0.0.0-taaaaaaaa.eeeeeeee.dddddddd.0',
          digest: 'sha256:bbbb222222222222222222222222222222222222222222222222222222222222',
          tier: 'awesome-core-v3',
          sizeBytes: 260_000,
        },
        // Impl-only update (abi & signature identical, only impl changed)
        'io.github.awesome-os.ttfx-bootloader': {
          id: 'io.github.awesome-os.ttfx-bootloader',
          version: '0.0.0-tdeadbeef.cafebabe.00000002.0',
          digest: 'sha256:cccc333333333333333333333333333333333333333333333333333333333333',
          tier: 'awesome-core-v3',
          sizeBytes: 182_000,
        },
        // Unchanged
        'io.github.awesome-os.buildchain': {
          id: 'io.github.awesome-os.buildchain',
          version: '0.0.0-t44444444.55555555.66666666.0',
          digest: 'sha256:4444444444444444444444444444444444444444444444444444444444444444',
        },
        // Newly added capability
        'io.github.awesome-os.cap-updater': {
          id: 'io.github.awesome-os.cap-updater',
          version: '0.0.0-tabcdef01.23456789.fedcba98.0',
          digest: 'sha256:dddd444444444444444444444444444444444444444444444444444444444444',
          tier: 'awesome-core-v3',
          sizeBytes: 64_000,
          hooks: [
            {
              id: 'hook.post.updater-self-check',
              phase: 'post',
              description: 'Verify updater capability health after staging',
            },
          ],
        },
      },
    };

    const diff = diffCapabilitiesLock(currentLock, targetLock);

    assert.equal(diff.hasChanges, true);
    assert.equal(diff.hasAbiBreakingChanges, true);
    assert.deepEqual(
      diff.added.map((c) => c.id),
      ['io.github.awesome-os.cap-updater'],
    );
    assert.deepEqual(
      diff.removed.map((c) => c.id),
      ['io.github.awesome-os.legacy-tool'],
    );
    assert.deepEqual(diff.unchanged, ['io.github.awesome-os.buildchain']);
    assert.equal(diff.totalUpdates, 3);

    assert.deepEqual(diff.abiBreakingIds, ['io.github.awesome-os.kernel-linux']);
    assert.deepEqual(diff.signatureChangedIds, ['io.github.awesome-os.capability-registry']);
    assert.deepEqual(diff.implOnlyIds, ['io.github.awesome-os.ttfx-bootloader']);

    const kernelUpd = diff.updated.find((u) => u.id === 'io.github.awesome-os.kernel-linux');
    assert.equal(kernelUpd?.abiChanged, true);
    assert.equal(kernelUpd?.abiBreaking, true);
    assert.equal(kernelUpd?.implOnly, false);
    assert.equal(kernelUpd?.changeKind, 'abi-breaking');

    const regUpd = diff.updated.find((u) => u.id === 'io.github.awesome-os.capability-registry');
    assert.equal(regUpd?.abiChanged, false);
    assert.equal(regUpd?.signatureChanged, true);
    assert.equal(regUpd?.abiBreaking, false);
    assert.equal(regUpd?.implOnly, false);
    assert.equal(regUpd?.changeKind, 'signature-change');

    const bootUpd = diff.updated.find((u) => u.id === 'io.github.awesome-os.ttfx-bootloader');
    assert.equal(bootUpd?.abiChanged, false);
    assert.equal(bootUpd?.signatureChanged, false);
    assert.equal(bootUpd?.implChanged, true);
    assert.equal(bootUpd?.abiBreaking, false);
    assert.equal(bootUpd?.implOnly, true);
    assert.equal(bootUpd?.changeKind, 'impl-only');
  });
});

describe('Atomic A/B generation planning & lifecycle hooks', () => {
  const gen1: GenerationRecord = {
    generationId: 'gen-0001-a-12345678',
    sequence: 1,
    slot: 'A',
    active: true,
    createdAt: '2027-01-01T00:00:00.000Z',
    lockDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000001',
  };

  it('plans an A/B slot-toggled transaction with blobs, pre/post hooks, and rollback target', () => {
    const diff = diffCapabilitiesLock(
      {
        capabilities: {
          'io.github.awesome-os.kernel-linux': {
            id: 'io.github.awesome-os.kernel-linux',
            version: '0.0.0-t11111111.22222222.33333333.0',
            digest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
          },
        },
      },
      {
        capabilities: {
          'io.github.awesome-os.kernel-linux': {
            id: 'io.github.awesome-os.kernel-linux',
            version: '0.0.0-t99999999.22222222.44444444.0',
            digest: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
          },
          'io.github.awesome-os.cap-updater': {
            id: 'io.github.awesome-os.cap-updater',
            version: '0.0.0-taaaaaaaa.bbbbbbbb.cccccccc.0',
            digest: 'sha256:3333333333333333333333333333333333333333333333333333333333333333',
            hooks: [
              {
                id: 'hook.pre.custom-check',
                phase: 'pre',
                description: 'Custom pre-transaction check',
              },
              {
                id: 'hook.post.custom-notify',
                phase: 'post',
                description: 'Notify bar widget of staged generation',
              },
            ],
          },
        },
      },
    );

    const plan = planAtomicGeneration(gen1, diff);
    assert.match(plan.generationId, /^gen-0002-b-[0-9a-f]{8}$/);
    assert.equal(plan.sequence, 2);
    assert.equal(plan.slot, 'B');
    assert.equal(plan.parentGenerationId, gen1.generationId);
    assert.equal(plan.rollbackTarget, gen1.generationId);
    assert.equal(plan.abiBreaking, true);
    assert.equal(plan.requiresRestart, true);
    assert.equal(plan.blobsToFetch.length, 2);

    const preIds = plan.preHooks.map((h) => h.id);
    assert.ok(preIds.includes('hook.pre.snapshot-generation'));
    assert.ok(preIds.includes('hook.pre.verify-oci-cas'));
    assert.ok(preIds.includes('hook.pre.abi-boundary-guard'));
    assert.ok(preIds.includes('hook.pre.custom-check'));

    const postIds = plan.postHooks.map((h) => h.id);
    assert.ok(postIds.includes('hook.post.custom-notify'));
    assert.ok(postIds.includes('hook.post.boot-continuity-refresh'));
    assert.ok(postIds.includes('hook.post.capability-index-rebuild'));
    assert.equal(postIds[postIds.length - 1], 'hook.post.atomic-pointer-flip');
  });

  it('executes hooks sequentially and aborts when a required hook fails', async () => {
    const hooks = [
      { id: 'hook.1', phase: 'pre' as const, description: 'First hook', required: true },
      { id: 'hook.2', phase: 'pre' as const, description: 'Failing hook', required: true },
      { id: 'hook.3', phase: 'pre' as const, description: 'Never reached', required: true },
    ];
    const report = await runTransactionHooks(
      hooks,
      { generationId: 'gen-0002-b-deadbeef', slot: 'B', rollbackTarget: gen1.generationId },
      (hook) =>
        hook.id === 'hook.2'
          ? { ok: false, output: 'OCI-CAS digest mismatch' }
          : { ok: true, output: 'passed' },
    );

    assert.equal(report.ok, false);
    assert.equal(report.abortedAtHookId, 'hook.2');
    assert.equal(report.results.length, 2);
    assert.equal(report.results[0]?.status, 'ok');
    assert.equal(report.results[1]?.status, 'failed');
  });
});

describe('Atomic generation rollback & capability entrypoint', () => {
  const generations: GenerationRecord[] = [
    {
      generationId: 'gen-0001-a-11111111',
      sequence: 1,
      slot: 'A',
      active: false,
      createdAt: '2027-01-01T00:00:00.000Z',
      lockDigest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
    },
    {
      generationId: 'gen-0002-b-22222222',
      sequence: 2,
      slot: 'B',
      active: true,
      createdAt: '2027-01-02T00:00:00.000Z',
      lockDigest: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
      parentGenerationId: 'gen-0001-a-11111111',
    },
  ];

  it('restores previous generation pointer cleanly without mutating input array', () => {
    const res = executeRollback(generations, 'gen-0001-a-11111111');
    assert.equal(res.ok, true);
    assert.equal(res.activeGenerationId, 'gen-0001-a-11111111');
    assert.equal(res.previousGenerationId, 'gen-0002-b-22222222');
    assert.equal(res.activeSlot, 'A');
    assert.equal(res.restoredGeneration.active, true);

    const activeCount = res.generations.filter((g) => g.active).length;
    assert.equal(activeCount, 1);
    // Input array must remain untouched
    assert.equal(generations[0]?.active, false);
    assert.equal(generations[1]?.active, true);

    assert.throws(
      () => executeRollback(generations, 'gen-9999-a-ffffffff'),
      /Rollback target generation not found/,
    );
  });

  it('wires all four declared capability methods through createUpdaterCapability()', async () => {
    const cap = createUpdaterCapability({ initialGenerations: generations });
    const diff = cap['updater.diffLock']({ capabilities: {} }, { capabilities: {} });
    assert.equal(diff.hasChanges, false);

    const plan = cap['updater.planGeneration'](generations[1]!, diff);
    assert.equal(plan.slot, 'A');
    assert.equal(plan.rollbackTarget, 'gen-0002-b-22222222');

    const hookReport = await cap['updater.runHooks'](plan.preHooks, {
      generationId: plan.generationId,
      slot: plan.slot,
      rollbackTarget: plan.rollbackTarget,
      dryRun: true,
    });
    assert.equal(hookReport.ok, true);
    assert.equal(hookReport.results.length, plan.preHooks.length);

    const rb = cap['updater.rollback']('gen-0001-a-11111111');
    assert.equal(rb.activeGenerationId, 'gen-0001-a-11111111');
    assert.equal(rb.activeSlot, 'A');
  });
});

describe('SemVer-Triplet manifest & prebuilt/manifest', () => {
  it('validates manifest.json and prebuilt/manifest consistency', () => {
    const manifest = JSON.parse(readFileSync(join(rootDir, 'manifest.json'), 'utf8')) as {
      id: string;
      license: string;
      version: string;
      kinds: string[];
      isolation: string;
      osCaps: string[];
      provides: string[];
      prebuilt: string;
      triplet: { abi: string; signature: string; impl: string };
    };

    assert.equal(capabilityManifest.id, 'io.github.awesome-os.cap-updater');
    assert.equal(manifest.id, 'io.github.awesome-os.cap-updater');
    assert.equal(manifest.license, 'Apache-2.0');
    assert.deepEqual(manifest.kinds, ['bar-widget', 'service']);
    assert.equal(manifest.isolation, 'section');
    assert.deepEqual(manifest.osCaps, ['PROACTOR_NATIVE_IO', 'PROCESS_JOB_TREE']);
    assert.deepEqual(manifest.provides, [
      'updater.diffLock',
      'updater.planGeneration',
      'updater.runHooks',
      'updater.rollback',
    ]);
    assert.equal(manifest.prebuilt, 'prebuilt/manifest');
    assert.match(manifest.version, SEMVER_TRIPLET_RE);

    const prebuiltPath = join(rootDir, 'prebuilt', 'manifest');
    assert.ok(existsSync(prebuiltPath), 'prebuilt/manifest must exist');
    const prebuiltRaw = readFileSync(prebuiltPath, 'utf8');
    const entries = Object.fromEntries(
      prebuiltRaw
        .split(/\r?\n/)
        .filter((line) => line && !line.startsWith('#') && line.includes('='))
        .map((line) => {
          const idx = line.indexOf('=');
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );

    assert.equal(entries.version, manifest.version);
    assert.equal(entries.abi, manifest.triplet.abi);
    assert.equal(entries.signature, manifest.triplet.signature);
    assert.equal(entries.impl, manifest.triplet.impl);
    assert.match(entries.linux_x86_64 ?? '', /^[0-9a-f]{64}$/);
    assert.match(entries.win32_x86_64 ?? '', /^[0-9a-f]{64}$/);
  });
});
