import type { TLSSocket } from "node:tls";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { AppEnv } from "./config/env.js";
import { verifyAdminSessionToken } from "./middleware/sseAuth.js";
import type { MbrPruneSummary } from "./services/mbrKeeper.js";
import type { ReconciliationSummary } from "./services/reconciler.js";
import {
  createRedactedLogger,
  createRequestContextMiddleware,
  redactSensitive,
} from "./telemetry/logger.js";
import type { MetricsBundle } from "./telemetry/metrics.js";

export interface AdminLogBroadcaster {
  push(entry: Record<string, unknown>): void;
  subscribe(handler: (entry: Record<string, unknown>) => void): () => void;
  getHistory(): Array<Record<string, unknown>>;
}

export function createAdminLogBroadcaster(maxHistory = 300): AdminLogBroadcaster {
  const history: Array<Record<string, unknown>> = [];
  const clients = new Set<(entry: Record<string, unknown>) => void>();
  return {
    push(entry) {
      const safe = redactSensitive(entry) as Record<string, unknown>;
      history.push(safe);
      if (history.length > maxHistory) history.shift();
      for (const cb of clients) cb(safe);
    },
    subscribe(handler) {
      clients.add(handler);
      return () => clients.delete(handler);
    },
    getHistory() {
      return [...history];
    },
  };
}

export interface AdminAppDeps {
  env: AppEnv;
  metricsBundle: MetricsBundle;
  logBroadcaster?: AdminLogBroadcaster;
  getStatus: () => Promise<Record<string, unknown>>;
  triggerPrune: () => Promise<MbrPruneSummary>;
  triggerReconcile: () => Promise<ReconciliationSummary>;
  checkOracle: (keyIdHex: string) => Promise<Record<string, unknown>>;
  checkPolicy: (currency: string, action: string) => Promise<Record<string, unknown>>;
  logger?: ReturnType<typeof createRedactedLogger>;
}

function extractAdminToken(req: Request): string | undefined {
  const hdr = req.headers["x-admin-session"];
  if (typeof hdr === "string" && hdr.length > 0) return hdr;
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  const q = req.query.token;
  if (typeof q === "string" && q.length > 0) return q;
  return undefined;
}

/**
 * Isolated operational admin server (`:5001`, loopback/VPC only).
 * ZERO server-side admin signing keys; NO add/remove/set_policy/pause routes!
 */
export function createAdminApp(deps: AdminAppDeps): Express {
  const { env, metricsBundle } = deps;
  const logBroadcaster = deps.logBroadcaster ?? createAdminLogBroadcaster();
  const logger = deps.logger ?? createRedactedLogger("admin", { level: env.LOG_LEVEL });

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "64kb" }));
  app.use(createRequestContextMiddleware(logger));

  // Protect ALL operational routes via mTLS client cert OR short-lived session token.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const tlsSocket = req.socket as TLSSocket;
    const hasMtls = Boolean(tlsSocket && "authorized" in tlsSocket && tlsSocket.authorized);

    if (env.ADMIN_MTLS_REQUIRED && !hasMtls) {
      res.status(401).json({ error: "mTLS client certificate required" });
      return;
    }

    if (hasMtls) {
      next();
      return;
    }

    const token = extractAdminToken(req);
    const verified = verifyAdminSessionToken(token, env.ADMIN_SESSION_SECRET);
    if (!verified.valid) {
      res.status(401).json({ error: verified.reason ?? "unauthorized" });
      return;
    }
    next();
  });

  app.get("/admin/status", async (_req: Request, res: Response) => {
    try {
      const status = await deps.getStatus();
      res.json(status);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/admin/events", (req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    for (const entry of logBroadcaster.getHistory()) {
      try {
        res.write(`data: ${JSON.stringify(entry)}\n\n`);
      } catch {
        // ignore
      }
    }

    const unsubscribe = logBroadcaster.subscribe((entry) => {
      try {
        res.write(`data: ${JSON.stringify(entry)}\n\n`);
      } catch {
        unsubscribe();
      }
    });

    const heartbeat = setInterval(() => {
      try {
        res.write(": heartbeat\n\n");
      } catch {
        clearInterval(heartbeat);
      }
    }, 15_000);
    heartbeat.unref?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  });

  app.post("/admin/locks/prune", async (_req: Request, res: Response) => {
    try {
      const summary = await deps.triggerPrune();
      res.json({
        candidates: summary.candidates,
        pruned: summary.pruned,
        tx_ids: summary.txIds,
        headroom_microalgo: summary.headroomMicroAlgo?.toString() ?? null,
        low_headroom: summary.lowHeadroom,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/admin/reconcile/trigger", async (_req: Request, res: Response) => {
    try {
      const summary = await deps.triggerReconcile();
      res.json(summary);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/admin/oracle/check", async (req: Request, res: Response) => {
    const keyId = typeof req.query.key_id === "string" ? req.query.key_id.trim() : "";
    if (!keyId) {
      res.status(400).json({ error: "key_id query param required" });
      return;
    }
    try {
      res.json(await deps.checkOracle(keyId));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/admin/policy/check", async (req: Request, res: Response) => {
    const currency = typeof req.query.currency === "string" ? req.query.currency.toUpperCase() : "INR";
    const action = typeof req.query.action === "string" ? req.query.action : "*";
    try {
      res.json(await deps.checkPolicy(currency, action));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/metrics", (req, res) => {
    void metricsBundle.handler(req, res);
  });

  return app;
}
