/**
 * WARNING (DEFERRED — DO NOT ENABLE IN PRODUCTION):
 * BLS12-381 threshold quorum signing (`scheme_id = 3`) is deferred and excluded
 * from active policy masks on TestNet #782200127. This mTLS node currently signs
 * arbitrary 32-byte `digest_hex` payloads without APC-2 framing, domain, or policy
 * validation (blind-digest limitation). Before production activation, enforce
 * APC-2 preimage verification, scheme checks, and domain separation here.
 */
import fs from "node:fs";
import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import { BlsPartialSigner, bytesToHex, hexToBytes } from "./blsSigner.js";

const DIGEST_HEX_RE = /^[0-9a-f]{64}$/i;
const DEFAULT_MAX_BODY_BYTES = 4096;

export interface MtlsServerConfig {
  signer: BlsPartialSigner;
  tlsKey: string | Buffer;
  tlsCert: string | Buffer;
  clientCaCert: string | Buffer;
  maxBodyBytes?: number;
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body too large");
  }
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;

    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        aborted = true;
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (aborted) return;
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(JSON.parse(text));
      } catch {
        reject(new SyntaxError("Invalid JSON body"));
      }
    });
    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

/**
 * Create an mTLS-authenticated HTTPS server exposing partial BLS12-381 G1 signing.
 */
export function createOracleNodeServer(config: MtlsServerConfig): https.Server {
  const { signer } = config;
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const pubkeyG2Hex = bytesToHex(signer.publicKeyG2);

  return https.createServer(
    {
      key: config.tlsKey,
      cert: config.tlsCert,
      ca: config.clientCaCert,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    },
    (req: IncomingMessage, res: ServerResponse) => {
      const socket = req.socket;
      if (!(socket instanceof tls.TLSSocket) || !socket.authorized) {
        sendJson(res, 401, { error: "Valid mTLS client certificate required" });
        return;
      }

      const url = (req.url ?? "").split("?")[0];
      if (req.method === "GET" && url === "/health") {
        sendJson(res, 200, {
          ok: true,
          bls_index: signer.blsIndex,
          pubkey_g2_hex: pubkeyG2Hex,
        });
        return;
      }

      if (req.method === "POST" && url === "/sign") {
        void (async () => {
          let body: unknown;
          try {
            body = await readJsonBody(req, maxBodyBytes);
          } catch (err) {
            if (err instanceof BodyTooLargeError) {
              sendJson(res, 413, { error: "Request body too large" });
              req.resume();
              return;
            }
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }

          const digestHex =
            body && typeof body === "object" && !Array.isArray(body)
              ? (body as Record<string, unknown>).digest_hex
              : undefined;
          if (typeof digestHex !== "string" || !DIGEST_HEX_RE.test(digestHex)) {
            sendJson(res, 400, { error: "digest_hex must be a 64-character hex string" });
            return;
          }

          try {
            const sigG1 = signer.signDigestG1(hexToBytes(digestHex));
            sendJson(res, 200, {
              bls_index: signer.blsIndex,
              pubkey_g2_hex: pubkeyG2Hex,
              sig_g1_hex: bytesToHex(sigG1),
            });
          } catch (err) {
            sendJson(res, 503, {
              error: err instanceof Error ? err.message : "signing unavailable",
            });
          }
        })();
        return;
      }

      sendJson(res, 404, { error: "not found" });
    },
  );
}

function loadRequiredEnv(name: string): string {
  const val = process.env[name];
  if (!val) throw new Error(`Missing required env var: ${name}`);
  return val;
}

function startFromEnv(): void {
  const skHex = loadRequiredEnv("ORACLE_BLS_PRIVATE_KEY_HEX");
  const blsIndex = Number(loadRequiredEnv("ORACLE_BLS_INDEX"));
  const tlsKey = fs.readFileSync(loadRequiredEnv("TLS_KEY_PATH"));
  const tlsCert = fs.readFileSync(loadRequiredEnv("TLS_CERT_PATH"));
  const clientCaCert = fs.readFileSync(loadRequiredEnv("CLIENT_CA_CERT_PATH"));
  const port = Number(process.env.PORT ?? "8443");
  const host = process.env.BIND_HOST ?? "127.0.0.1";

  const skBytes = hexToBytes(skHex);
  let signer: BlsPartialSigner;
  try {
    signer = new BlsPartialSigner({ privateKey: skBytes, blsIndex });
  } finally {
    skBytes.fill(0);
  }

  const server = createOracleNodeServer({ signer, tlsKey, tlsCert, clientCaCert });
  server.listen(port, host, () => {
    console.log(
      JSON.stringify({ msg: "oracle-node mTLS signer listening", host, port, bls_index: blsIndex }),
    );
  });

  const shutdown = () => {
    server.close();
    signer.zeroize();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  startFromEnv();
}
