import { bytesToHex } from "@algopayoracle/oracle-sdk";
import type { SettlementRepo } from "../db/settlementRepo.js";
import type { SettlementQueueClient } from "../queue/settlementQueue.js";

export interface ReconciledPayment {
  provider: "razorpay" | "stripe";
  payment_id: string;
  order_id?: string | null;
  amount_minor: number;
  currency: string;
  action: string;
  metadata_hash?: Uint8Array;
}

export interface ReconcilerDeps {
  repo: SettlementRepo;
  queue: SettlementQueueClient;
  fetchRecentRazorpay?: () => Promise<ReconciledPayment[]>;
  fetchRecentStripe?: () => Promise<ReconciledPayment[]>;
  logger?: {
    info(obj: unknown, msg?: string): void;
    warn(obj: unknown, msg?: string): void;
    error(obj: unknown, msg?: string): void;
  };
}

export interface ReconciliationSummary {
  scanned: number;
  enqueued: number;
  alreadyKnown: number;
  errors: number;
}

/**
 * Poll configured payment providers (Razorpay/Stripe) for recently captured payments
 * that may have missed webhook delivery, inserting idempotently and enqueueing settlements.
 */
export async function runReconciliationOnce(
  deps: ReconcilerDeps,
): Promise<ReconciliationSummary> {
  const summary: ReconciliationSummary = {
    scanned: 0,
    enqueued: 0,
    alreadyKnown: 0,
    errors: 0,
  };

  const sources: Array<() => Promise<ReconciledPayment[]>> = [];
  if (deps.fetchRecentRazorpay) sources.push(deps.fetchRecentRazorpay);
  if (deps.fetchRecentStripe) sources.push(deps.fetchRecentStripe);

  for (const fetcher of sources) {
    let payments: ReconciledPayment[];
    try {
      payments = await fetcher();
    } catch (err) {
      summary.errors += 1;
      deps.logger?.error({ err }, "reconciler provider fetch failed");
      continue;
    }

    for (const p of payments) {
      summary.scanned += 1;
      const canonicalId = `${p.provider}:${p.payment_id}`;
      try {
        const res = await deps.repo.insertIdempotent({
          canonical_id: canonicalId,
          provider: p.provider,
          payment_id: p.payment_id,
          order_id: p.order_id ?? null,
          amount_minor: p.amount_minor,
          currency: p.currency,
          action: p.action,
          metadata_hash: p.metadata_hash ?? new Uint8Array(32),
        });
        if (res.inserted) {
          await deps.queue.enqueue(res.row);
          summary.enqueued += 1;
          deps.logger?.info(
            { canonical_id: canonicalId, amount_minor: p.amount_minor, currency: p.currency },
            "reconciler recovered missed webhook payment",
          );
        } else {
          summary.alreadyKnown += 1;
        }
      } catch (err) {
        summary.errors += 1;
        deps.logger?.error({ canonical_id: canonicalId, err }, "reconciler enqueue failed");
      }
    }
  }

  return summary;
}

/**
 * Default Razorpay REST API fetcher for captured payments in the last 30 minutes.
 */
export function makeRazorpayFetcher(opts: {
  keyId: string;
  keySecret: string;
  defaultAction?: string;
  lookbackSecs?: number;
}): () => Promise<ReconciledPayment[]> {
  return async () => {
    const from = Math.floor(Date.now() / 1000) - (opts.lookbackSecs ?? 1800);
    const auth = Buffer.from(`${opts.keyId}:${opts.keySecret}`).toString("base64");
    const res = await fetch(`https://api.razorpay.com/v1/payments?from=${from}&count=50`, {
      headers: { Authorization: `Basic ${auth}` },
    });
    if (!res.ok) throw new Error(`Razorpay payments poll failed: HTTP ${res.status}`);
    const data = (await res.json()) as { items?: Array<Record<string, unknown>> };
    const items = data.items ?? [];
    const out: ReconciledPayment[] = [];
    for (const item of items) {
      if (item.status !== "captured" || typeof item.id !== "string" || typeof item.amount !== "number") {
        continue;
      }
      const notes = (item.notes ?? {}) as Record<string, unknown>;
      const action =
        typeof notes.action === "string" && notes.action.length > 0
          ? notes.action
          : opts.defaultAction ?? "unlock";
      const metaHex =
        typeof notes.metadata_hash === "string" && /^[0-9a-f]{64}$/i.test(notes.metadata_hash)
          ? Buffer.from(notes.metadata_hash, "hex")
          : Buffer.alloc(32);
      out.push({
        provider: "razorpay",
        payment_id: item.id,
        order_id: typeof item.order_id === "string" ? item.order_id : null,
        amount_minor: item.amount,
        currency: typeof item.currency === "string" ? item.currency.toUpperCase() : "INR",
        action,
        metadata_hash: metaHex,
      });
    }
    void bytesToHex;
    return out;
  };
}
