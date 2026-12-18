#!/usr/bin/env node
/**
 * @file src/capability.mts
 * @description Native Capability entrypoint (`io.github.awesome-os.cap-updater`)
 * providing atomic A/B OCI-CAS capability updates, lifecycle hooks, and rollback.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  diffCapabilitiesLock,
  executeRollback,
  planAtomicGeneration,
  runTransactionHooks,
  type CapabilitiesLock,
  type CapabilitiesLockDiff,
  type CapabilityHookSpec,
  type GenerationRecord,
  type HookExecutionContext,
  type HookRunner,
} from './index.mts';

const here = dirname(fileURLToPath(import.meta.url));
export const capabilityManifest = JSON.parse(
  readFileSync(join(here, '..', 'manifest.json'), 'utf8'),
) as Record<string, unknown>;

export interface UpdaterCapabilityOptions {
  initialGenerations?: GenerationRecord[];
  hookRunner?: HookRunner;
}

export function createUpdaterCapability(options?: UpdaterCapabilityOptions) {
  let generations: GenerationRecord[] = options?.initialGenerations
    ? options.initialGenerations.map((g) => ({ ...g }))
    : [];

  return {
    'updater.diffLock': (currentLock: CapabilitiesLock, targetLock: CapabilitiesLock) =>
      diffCapabilitiesLock(currentLock, targetLock),

    'updater.planGeneration': (currentGen: GenerationRecord, diff: CapabilitiesLockDiff) =>
      planAtomicGeneration(currentGen, diff),

    'updater.runHooks': (
      hooks: CapabilityHookSpec[],
      context: HookExecutionContext,
      runner?: HookRunner,
    ) => runTransactionHooks(hooks, context, runner ?? options?.hookRunner),

    'updater.rollback': (
      targetGenId: string,
      overrideGenerations?: readonly GenerationRecord[],
    ) => {
      const source = overrideGenerations ?? generations;
      const result = executeRollback(source, targetGenId);
      if (!overrideGenerations) {
        generations = result.generations;
      }
      return result;
    },
  };
}

// Standalone smoke demo when executed directly
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const gen1: GenerationRecord = {
    generationId: 'gen-0001-a-00000001',
    sequence: 1,
    slot: 'A',
    active: true,
    createdAt: '2027-01-01T00:00:00.000Z',
    lockDigest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
  };
  const cap = createUpdaterCapability({ initialGenerations: [gen1] });
  const diff = cap['updater.diffLock'](
    {
      capabilities: {
        'io.github.awesome-os.ttfx-bootloader': {
          id: 'io.github.awesome-os.ttfx-bootloader',
          version: '0.0.0-taaaaaaaa.bbbbbbbb.cccccccc.0',
          digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      },
    },
    {
      capabilities: {
        'io.github.awesome-os.ttfx-bootloader': {
          id: 'io.github.awesome-os.ttfx-bootloader',
          version: '0.0.0-taaaaaaaa.bbbbbbbb.dddddddd.0',
          digest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
      },
    },
  );
  const plan = cap['updater.planGeneration'](gen1, diff);
  console.log(
    JSON.stringify(
      {
        capability: capabilityManifest.id,
        version: capabilityManifest.version,
        generationId: plan.generationId,
        slot: plan.slot,
        abiBreaking: plan.abiBreaking,
        blobsToFetch: plan.blobsToFetch.length,
        preHooks: plan.preHooks.length,
        postHooks: plan.postHooks.length,
      },
      null,
      2,
    ),
  );
}
