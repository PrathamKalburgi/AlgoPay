import type { NextFunction, Request, Response } from "express";

export const DEFAULT_MAX_WEBHOOK_BYTES = 512 * 1024; // 512 KB

/**
 * Raw-body capture middleware applied ONLY to `/webhook/*` routes.
 * Sends HTTP 413 cleanly BEFORE destroying the request stream on oversized payloads.
 */
export function createRawBodyMiddleware(maxBytes = DEFAULT_MAX_WEBHOOK_BYTES) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const contentLength = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      res.setHeader("Connection", "close");
      req.resume();
      res.status(413).json({ error: "body too large" });
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let exceeded = false;

    req.on("data", (chunk: Buffer) => {
      if (exceeded) return;
      total += chunk.length;
      if (total > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        if (!res.headersSent) {
          res.setHeader("Connection", "close");
          res.status(413).json({ error: "body too large" });
        }
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (exceeded) return;
      req.rawBody = Buffer.concat(chunks);
      next();
    });

    req.on("error", () => {
      if (!exceeded && !res.headersSent) {
        res.status(400).json({ error: "invalid request stream" });
      }
    });
  };
}
