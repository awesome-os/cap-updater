/**
 * @file src/index.mts
 * @description Awesome-OS atomic A/B OCI-CAS capability updater engine.
 * Adapts CachyOS `cachy-update` and `cachyos-hooks` semantics to
 * SemVer-Triplet capabilities, OCI-CAS blob transactions, and atomic
 * A/B generation pointers.
 */
import { createHash } from 'node:crypto';

export type GenerationSlot = 'A' | 'B';

export type TripletChangeKind = 'abi-breaking' | 'signature-change' | 'impl-only';

export type HookPhase = 'pre' | 'post';

export interface CapabilityTriplet {
  abi: string;
  signature: string;
  impl: string;
}

export interface CapabilityHookSpec {
  id: string;
  phase: HookPhase;
  description: string;
  targetCapability?: string;
  required?: boolean;
}

export interface CapabilityLockEntry {
  id: string;
  version: string;
  triplet?: CapabilityTriplet;
  digest: string;
  tier?: string;
  sizeBytes?: number;
  hooks?: CapabilityHookSpec[];
}

export interface CapabilitiesLock {
  schemaVersion?: number;
  generationId?: string;
  capabilities: Record<string, CapabilityLockEntry>;
}

export interface CapabilityUpdateEntry {
  id: string;
  fromVersion: string;
  toVersion: string;
  fromTriplet: CapabilityTriplet;
  toTriplet: CapabilityTriplet;
  fromDigest: string;
  toDigest: string;
  abiChanged: boolean;
  signatureChanged: boolean;
  implChanged: boolean;
  abiBreaking: boolean;
  implOnly: boolean;
  changeKind: TripletChangeKind;
  entry: CapabilityLockEntry;
}

export interface CapabilitiesLockDiff {
  added: CapabilityLockEntry[];
  updated: CapabilityUpdateEntry[];
  removed: CapabilityLockEntry[];
  unchanged: string[];
  hasChanges: boolean;
  hasAbiBreakingChanges: boolean;
  abiBreakingIds: string[];
  signatureChangedIds: string[];
  implOnlyIds: string[];
  totalUpdates: number;
}

export interface GenerationRecord {
  generationId: string;
  sequence: number;
  slot: GenerationSlot;
  active: boolean;
  createdAt: string;
  lockDigest: string;
  parentGenerationId?: string;
  capabilityCount?: number;
}

export interface OciBlobFetchSpec {
  id: string;
  version: string;
  digest: string;
  sizeBytes?: number;
  tier?: string;
  reason: 'added' | TripletChangeKind;
}

export interface AtomicGenerationPlan {
  generationId: string;
  sequence: number;
  slot: GenerationSlot;
  parentGenerationId: string;
  rollbackTarget: string;
  blobsToFetch: OciBlobFetchSpec[];
  preHooks: CapabilityHookSpec[];
  postHooks: CapabilityHookSpec[];
  abiBreaking: boolean;
  requiresRestart: boolean;
  summary: {
    added: number;
    updated: number;
    removed: number;
    abiBreakingCount: number;
    signatureChangeCount: number;
    implOnlyCount: number;
  };
}

export interface HookExecutionContext {
  generationId: string;
  slot: GenerationSlot;
  rollbackTarget: string;
  dryRun?: boolean;
}

export interface HookExecutionResult {
  id: string;
  phase: HookPhase;
  status: 'ok' | 'failed' | 'skipped';
  durationMs: number;
  output: string;
}

export interface HooksRunReport {
  ok: boolean;
  abortedAtHookId?: string;
  results: HookExecutionResult[];
}

export type HookRunner = (
  hook: CapabilityHookSpec,
  context: HookExecutionContext,
) => Promise<{ ok: boolean; output?: string }> | { ok: boolean; output?: string };

export interface RollbackResult {
  ok: true;
  activeGenerationId: string;
  previousGenerationId: string | null;
  activeSlot: GenerationSlot;
  restoredGeneration: GenerationRecord;
  generations: GenerationRecord[];
}

const SEMVER_TRIPLET_RE = /^0\.0\.0-t([0-9a-f]{8})\.([0-9a-f]{8})\.([0-9a-f]{8})\.\d+$/i;

/**
 * Parses a SemVer-Triplet string (`0.0.0-t<abi>.<sig>.<impl>.0`) into its
 * three 8-hex-char components.
 */
export function parseTriplet(version: string, fallback?: CapabilityTriplet): CapabilityTriplet {
  const match = SEMVER_TRIPLET_RE.exec(version.trim());
  if (match) {
    return {
      abi: match[1]!.toLowerCase(),
      signature: match[2]!.toLowerCase(),
      impl: match[3]!.toLowerCase(),
    };
  }
  if (fallback) {
    return {
      abi: fallback.abi.toLowerCase(),
      signature: fallback.signature.toLowerCase(),
      impl: fallback.impl.toLowerCase(),
    };
  }
  throw new Error(`Invalid SemVer-Triplet version: "${version}"`);
}

function resolveEntryTriplet(entry: CapabilityLockEntry): CapabilityTriplet {
  return parseTriplet(entry.version, entry.triplet);
}

/**
 * Computes a deterministic diff between `currentLock` and `targetLock`.
 * Detects added, updated (with ABI / signature / impl triplet breakdown),
 * and removed capabilities, flagging ABI-breaking vs impl-only updates.
 */
export function diffCapabilitiesLock(
  currentLock: CapabilitiesLock,
  targetLock: CapabilitiesLock,
): CapabilitiesLockDiff {
  const currentCaps = currentLock.capabilities ?? {};
  const targetCaps = targetLock.capabilities ?? {};

  const currentIds = Object.keys(currentCaps).sort();
  const targetIds = Object.keys(targetCaps).sort();

  const added: CapabilityLockEntry[] = [];
  const updated: CapabilityUpdateEntry[] = [];
  const removed: CapabilityLockEntry[] = [];
  const unchanged: string[] = [];

  for (const id of targetIds) {
    const nextEntry = targetCaps[id]!;
    const prevEntry = currentCaps[id];
    if (!prevEntry) {
      added.push(nextEntry);
      continue;
    }

    const fromTriplet = resolveEntryTriplet(prevEntry);
    const toTriplet = resolveEntryTriplet(nextEntry);

    const abiChanged = fromTriplet.abi !== toTriplet.abi;
    const signatureChanged = fromTriplet.signature !== toTriplet.signature;
    const implChanged = fromTriplet.impl !== toTriplet.impl;
    const digestChanged = prevEntry.digest !== nextEntry.digest;

    if (!abiChanged && !signatureChanged && !implChanged && !digestChanged) {
      unchanged.push(id);
      continue;
    }

    const abiBreaking = abiChanged;
    const implOnly = !abiChanged && !signatureChanged;
    const changeKind: TripletChangeKind = abiChanged
      ? 'abi-breaking'
      : signatureChanged
        ? 'signature-change'
        : 'impl-only';

    updated.push({
      id,
      fromVersion: prevEntry.version,
      toVersion: nextEntry.version,
      fromTriplet,
      toTriplet,
      fromDigest: prevEntry.digest,
      toDigest: nextEntry.digest,
      abiChanged,
      signatureChanged,
      implChanged: implChanged || digestChanged,
      abiBreaking,
      implOnly,
      changeKind,
      entry: nextEntry,
    });
  }

  for (const id of currentIds) {
    if (!targetCaps[id]) {
      removed.push(currentCaps[id]!);
    }
  }

  const abiBreakingIds = updated.filter((u) => u.abiBreaking).map((u) => u.id);
  const signatureChangedIds = updated
    .filter((u) => !u.abiBreaking && u.signatureChanged)
    .map((u) => u.id);
  const implOnlyIds = updated.filter((u) => u.implOnly).map((u) => u.id);

  return {
    added,
    updated,
    removed,
    unchanged,
    hasChanges: added.length > 0 || updated.length > 0 || removed.length > 0,
    hasAbiBreakingChanges: abiBreakingIds.length > 0,
    abiBreakingIds,
    signatureChangedIds,
    implOnlyIds,
    totalUpdates: updated.length,
  };
}

function nextSlot(slot: GenerationSlot): GenerationSlot {
  return slot === 'A' ? 'B' : 'A';
}

function computePlanHash(currentGen: GenerationRecord, diff: CapabilitiesLockDiff): string {
  const hash = createHash('sha256');
  hash.update(currentGen.generationId);
  hash.update('|');
  for (const a of diff.added) {
    hash.update(`+${a.id}@${a.digest};`);
  }
  for (const u of diff.updated) {
    hash.update(`~${u.id}@${u.toDigest};`);
  }
  for (const r of diff.removed) {
    hash.update(`-${r.id}@${r.digest};`);
  }
  return hash.digest('hex').slice(0, 8);
}

/**
 * Plans an atomic A/B OCI-CAS generation transaction from the current
 * generation record and a computed `CapabilitiesLockDiff`.
 */
export function planAtomicGeneration(
  currentGen: GenerationRecord,
  diff: CapabilitiesLockDiff,
): AtomicGenerationPlan {
  const targetSlot = nextSlot(currentGen.slot);
  const nextSequence = currentGen.sequence + 1;
  const planHash = computePlanHash(currentGen, diff);
  const generationId = `gen-${String(nextSequence).padStart(4, '0')}-${targetSlot.toLowerCase()}-${planHash}`;

  const blobsMap = new Map<string, OciBlobFetchSpec>();
  for (const cap of diff.added) {
    blobsMap.set(cap.digest, {
      id: cap.id,
      version: cap.version,
      digest: cap.digest,
      sizeBytes: cap.sizeBytes,
      tier: cap.tier,
      reason: 'added',
    });
  }
  for (const upd of diff.updated) {
    blobsMap.set(upd.toDigest, {
      id: upd.id,
      version: upd.toVersion,
      digest: upd.toDigest,
      sizeBytes: upd.entry.sizeBytes,
      tier: upd.entry.tier,
      reason: upd.changeKind,
    });
  }

  const preHooks: CapabilityHookSpec[] = [
    {
      id: 'hook.pre.snapshot-generation',
      phase: 'pre',
      description: `Pin rollback pointer to ${currentGen.generationId} (slot ${currentGen.slot})`,
      required: true,
    },
    {
      id: 'hook.pre.verify-oci-cas',
      phase: 'pre',
      description: `Verify ${blobsMap.size} OCI-CAS capability blob digest(s) before staging slot ${targetSlot}`,
      required: true,
    },
  ];

  if (diff.hasAbiBreakingChanges) {
    preHooks.push({
      id: 'hook.pre.abi-boundary-guard',
      phase: 'pre',
      description: `Validate ABI-breaking transition for: ${diff.abiBreakingIds.join(', ')}`,
      required: true,
    });
  }

  const postHooks: CapabilityHookSpec[] = [];

  const changedCapabilities: CapabilityLockEntry[] = [
    ...diff.added,
    ...diff.updated.map((u) => u.entry),
  ];

  for (const cap of changedCapabilities) {
    for (const hook of cap.hooks ?? []) {
      const normalized: CapabilityHookSpec = {
        ...hook,
        targetCapability: hook.targetCapability ?? cap.id,
        required: hook.required ?? true,
      };
      if (normalized.phase === 'pre') {
        preHooks.push(normalized);
      } else {
        postHooks.push(normalized);
      }
    }
  }

  const touchesKernelOrBoot = changedCapabilities.some(
    (c) => c.id.includes('kernel') || c.id.includes('bootloader'),
  );
  if (touchesKernelOrBoot) {
    postHooks.push({
      id: 'hook.post.boot-continuity-refresh',
      phase: 'post',
      description: 'Refresh bootloader continuity entry and kernel OCI-CAS boot pointer',
      required: true,
    });
  }

  postHooks.push(
    {
      id: 'hook.post.capability-index-rebuild',
      phase: 'post',
      description: `Rebuild staged capability index for slot ${targetSlot}`,
      required: true,
    },
    {
      id: 'hook.post.atomic-pointer-flip',
      phase: 'post',
      description: `Atomically flip active generation pointer from ${currentGen.generationId} to ${generationId}`,
      required: true,
    },
  );

  return {
    generationId,
    sequence: nextSequence,
    slot: targetSlot,
    parentGenerationId: currentGen.generationId,
    rollbackTarget: currentGen.generationId,
    blobsToFetch: Array.from(blobsMap.values()),
    preHooks,
    postHooks,
    abiBreaking: diff.hasAbiBreakingChanges,
    requiresRestart: diff.hasAbiBreakingChanges || touchesKernelOrBoot,
    summary: {
      added: diff.added.length,
      updated: diff.updated.length,
      removed: diff.removed.length,
      abiBreakingCount: diff.abiBreakingIds.length,
      signatureChangeCount: diff.signatureChangedIds.length,
      implOnlyCount: diff.implOnlyIds.length,
    },
  };
}

/**
 * Executes a list of pre- or post-transaction capability hooks sequentially.
 * Aborts immediately if a required hook fails.
 */
export async function runTransactionHooks(
  hooks: CapabilityHookSpec[],
  context: HookExecutionContext,
  runner?: HookRunner,
): Promise<HooksRunReport> {
  const results: HookExecutionResult[] = [];
  const exec: HookRunner =
    runner ??
    ((hook, ctx) => ({
      ok: true,
      output: `${ctx.dryRun ? '[dry-run] ' : ''}${hook.id}: ${hook.description}`,
    }));

  for (const hook of hooks) {
    const start = Date.now();
    try {
      const res = await exec(hook, context);
      const durationMs = Math.max(0, Date.now() - start);
      if (res.ok) {
        results.push({
          id: hook.id,
          phase: hook.phase,
          status: 'ok',
          durationMs,
          output: res.output ?? 'ok',
        });
      } else {
        results.push({
          id: hook.id,
          phase: hook.phase,
          status: 'failed',
          durationMs,
          output: res.output ?? 'hook returned non-zero status',
        });
        if (hook.required !== false) {
          return {
            ok: false,
            abortedAtHookId: hook.id,
            results,
          };
        }
      }
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - start);
      results.push({
        id: hook.id,
        phase: hook.phase,
        status: 'failed',
        durationMs,
        output: err instanceof Error ? err.message : String(err),
      });
      if (hook.required !== false) {
        return {
          ok: false,
          abortedAtHookId: hook.id,
          results,
        };
      }
    }
  }

  return {
    ok: true,
    results,
  };
}

/**
 * Atomically restores the active generation pointer to `targetGenId` without
 * mutating the caller's input array.
 */
export function executeRollback(
  generations: readonly GenerationRecord[],
  targetGenId: string,
): RollbackResult {
  const target = generations.find((g) => g.generationId === targetGenId);
  if (!target) {
    throw new Error(`Rollback target generation not found: "${targetGenId}"`);
  }

  const previousActive = generations.find((g) => g.active) ?? null;

  const updatedGenerations: GenerationRecord[] = generations.map((gen) => ({
    ...gen,
    active: gen.generationId === targetGenId,
  }));

  const restoredGeneration = updatedGenerations.find((g) => g.generationId === targetGenId)!;

  return {
    ok: true,
    activeGenerationId: restoredGeneration.generationId,
    previousGenerationId: previousActive ? previousActive.generationId : null,
    activeSlot: restoredGeneration.slot,
    restoredGeneration,
    generations: updatedGenerations,
  };
}
