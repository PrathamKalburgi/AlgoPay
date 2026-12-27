import type { Request, Response } from "express";
import { Counter, Gauge, Histogram, Registry } from "prom-client";

export interface AlgoPayMetrics {
  webhooksTotal: Counter<"provider" | "outcome">;
  settlementsTotal: Counter<"provider" | "scheme" | "status">;
  settlementDurationMs: Histogram<"provider" | "scheme" | "status">;
  dedupeHitsTotal: Counter<"source" | "provider">;
  mbrHeadroomMicroAlgo: Gauge<string>;
  sseClients: Gauge<"stream">;
}

export interface MetricsBundle {
  registry: Registry;
  metrics: AlgoPayMetrics;
  handler: (_req: Request, res: Response) => Promise<void>;
}

export function createMetricsRegistry(): MetricsBundle {
  const registry = new Registry();

  const metrics: AlgoPayMetrics = {
    webhooksTotal: new Counter({
      name: "algopay_webhooks_total",
      help: "Total inbound payment webhooks processed",
      labelNames: ["provider", "outcome"],
      registers: [registry],
    }),
    settlementsTotal: new Counter({
      name: "algopay_settlements_total",
      help: "Total on-chain settlement attempts by outcome",
      labelNames: ["provider", "scheme", "status"],
      registers: [registry],
    }),
    settlementDurationMs: new Histogram({
      name: "algopay_settlement_duration_ms",
      help: "Settlement execution latency in milliseconds",
      labelNames: ["provider", "scheme", "status"],
      buckets: [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000],
      registers: [registry],
    }),
    dedupeHitsTotal: new Counter({
      name: "algopay_dedupe_hits_total",
      help: "Duplicate checkout/webhook submissions coalesced by canonical_id",
      labelNames: ["source", "provider"],
      registers: [registry],
    }),
    mbrHeadroomMicroAlgo: new Gauge({
      name: "algopay_mbr_headroom_microalgo",
      help: "Available contract account MBR headroom in microAlgos",
      registers: [registry],
    }),
    sseClients: new Gauge({
      name: "algopay_sse_clients",
      help: "Active SSE client connections",
      labelNames: ["stream"],
      registers: [registry],
    }),
  };

  const handler = async (_req: Request, res: Response): Promise<void> => {
    res.setHeader("Content-Type", registry.contentType);
    res.end(await registry.metrics());
  };

  return { registry, metrics, handler };
}

export const defaultMetrics = createMetricsRegistry();
export const metricsRegistry = defaultMetrics.registry;
export const metrics = defaultMetrics.metrics;
export const metricsHandler = defaultMetrics.handler;
