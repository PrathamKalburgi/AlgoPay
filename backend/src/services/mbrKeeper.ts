import type { SettlementRepo } from "../db/settlementRepo.js";
import type { AlgoPayMetrics } from "../telemetry/metrics.js";

export const LOW_MBR_HEADROOM_THRESHOLD_MICROALGO = 500_000n; // 0.5 ALGO

export interface MbrPruneDeps {
  repo: SettlementRepo;
  pruneOnChain(lockHashes: Uint8Array[]): Promise<{
    txId: string | null;
    deletedHashes: Buffer[];
  }>;
  getHeadroomMicroAlgo?: () => Promise<bigint>;
  nowSecs?: number;
  maxCandidates?: number;
  chunkSize?: number;
  metrics?: AlgoPayMetrics;
  logger?: {
    info(obj: unknown, msg?: string): void;
    warn(obj: unknown, msg?: string): void;
    error(obj: unknown, msg?: string): void;
  };
}

export interface MbrPruneSummary {
  candidates: number;
  pruned: number;
  txIds: string[];
  headroomMicroAlgo: bigint | null;
  lowHeadroom: boolean;
}

/**
 * Hourly permissionless MBR keeper:
 * 1. Queries expired, unpruned replay locks (`prunable_after < nowSecs`).
 * 2. Calls permissionless `pruneExpiredLocks()` in chunks.
 * 3. Marks DB `pruned_at` ONLY for hashes confirmed deleted on-chain.
 * 4. Updates `algopay_mbr_headroom_microalgo` gauge and warns if headroom < 0.5 ALGO.
 */
export async function runMbrPruneOnce(deps: MbrPruneDeps): Promise<MbrPruneSummary> {
  const nowSecs = deps.nowSecs ?? Math.floor(Date.now() / 1000);
  const chunkSize = Math.min(Math.max(deps.chunkSize ?? 8, 1), 32);
  const maxCandidates = Math.min(Math.max(deps.maxCandidates ?? 160, 1), 500);

  const candidates = await deps.repo.findPrunableLocks(nowSecs, maxCandidates);
  const txIds: string[] = [];
  let pruned = 0;

  for (let i = 0; i < candidates.length; i += chunkSize) {
    const chunk = candidates.slice(i, i + chunkSize);
    const lockHashes = chunk.map((row) => new Uint8Array(row.lock_hash));
    try {
      const result = await deps.pruneOnChain(lockHashes);
      if (result.txId) txIds.push(result.txId);
      if (result.deletedHashes.length > 0) {
        pruned += await deps.repo.markPruned(result.deletedHashes);
      }
    } catch (err) {
      deps.logger?.error(
        { chunkSize: chunk.length, err },
        "MBR prune chunk failed",
      );
    }
  }

  let headroomMicroAlgo: bigint | null = null;
  let lowHeadroom = false;
  if (deps.getHeadroomMicroAlgo) {
    try {
      headroomMicroAlgo = await deps.getHeadroomMicroAlgo();
      deps.metrics?.mbrHeadroomMicroAlgo.set(Number(headroomMicroAlgo));
      if (headroomMicroAlgo < LOW_MBR_HEADROOM_THRESHOLD_MICROALGO) {
        lowHeadroom = true;
        deps.logger?.warn(
          {
            headroomMicroAlgo: headroomMicroAlgo.toString(),
            thresholdMicroAlgo: LOW_MBR_HEADROOM_THRESHOLD_MICROALGO.toString(),
          },
          "contract MBR headroom below 0.5 ALGO threshold",
        );
      }
    } catch (err) {
      deps.logger?.error({ err }, "failed to query contract MBR headroom");
    }
  }

  deps.logger?.info(
    { candidates: candidates.length, pruned, txCount: txIds.length },
    "MBR prune cycle complete",
  );

  return {
    candidates: candidates.length,
    pruned,
    txIds,
    headroomMicroAlgo,
    lowHeadroom,
  };
}
