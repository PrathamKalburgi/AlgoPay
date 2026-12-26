/**
 * AlgoPay Oracle SDK — Network Configurations & Failover HTTP Clients.
 *
 * Failover order (Spec §3, Dec 2026):
 *   *.4160.nodely.dev -> *.algonode.xyz -> *.algonode.network
 */

import algosdk, {
  type BaseHTTPClient,
  type BaseHTTPClientError,
  type BaseHTTPClientResponse,
} from "algosdk";

type HttpQuery = { format?: string; [key: string]: unknown };
import type { NetworkKind } from "./apc2.js";
import { base64ToBytes } from "./bytes.js";
import { ConfigError } from "./errors.js";

export interface NetworkConfig {
  algodToken: string;
  algodUrls: readonly string[];
  indexerToken: string;
  indexerUrls: readonly string[];
  explorerBase: string;
  genesisHashBase64?: string;
}

export const NETWORKS: Record<NetworkKind, NetworkConfig> = {
  localnet: {
    algodToken: "a".repeat(64),
    algodUrls: ["http://localhost:4001"],
    indexerToken: "a".repeat(64),
    indexerUrls: ["http://localhost:8980"],
    explorerBase: "https://lora.algokit.io/localnet",
  },
  testnet: {
    algodToken: "",
    algodUrls: [
      "https://testnet-api.4160.nodely.dev",
      "https://testnet-api.algonode.xyz",
      "https://testnet-api.algonode.network",
    ],
    indexerToken: "",
    indexerUrls: [
      "https://testnet-idx.4160.nodely.dev",
      "https://testnet-idx.algonode.xyz",
      "https://testnet-idx.algonode.network",
    ],
    explorerBase: "https://lora.algokit.io/testnet",
    genesisHashBase64: "SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=",
  },
  mainnet: {
    algodToken: "",
    algodUrls: [
      "https://mainnet-api.4160.nodely.dev",
      "https://mainnet-api.algonode.xyz",
      "https://mainnet-api.algonode.network",
    ],
    indexerToken: "",
    indexerUrls: [
      "https://mainnet-idx.4160.nodely.dev",
      "https://mainnet-idx.algonode.xyz",
      "https://mainnet-idx.algonode.network",
    ],
    explorerBase: "https://lora.algokit.io/mainnet",
    genesisHashBase64: "wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=",
  },
};

export interface FailoverOptions {
  algodUrls?: readonly string[];
  indexerUrls?: readonly string[];
  algodToken?: string;
  indexerToken?: string;
  tokenHeader?: string;
  explorerBase?: string;
  maxRetriesPerEndpoint?: number;
  baseBackoffMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function buildUrl(baseUrl: string, relativePath: string, query?: HttpQuery): string {
  const base = baseUrl.replace(/\/+$/, "");
  const path = relativePath.startsWith("/") ? relativePath : `/${relativePath}`;
  const url = new URL(`${base}${path}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          url.searchParams.append(key, String(item));
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

class FailoverHTTPClient implements BaseHTTPClient {
  private readonly urls: readonly string[];
  private readonly token: string;
  private readonly tokenHeader: string;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: {
    urls: readonly string[];
    token: string;
    tokenHeader: string;
    maxRetriesPerEndpoint: number;
    baseBackoffMs: number;
    timeoutMs: number;
    fetchImpl: typeof fetch;
  }) {
    if (opts.urls.length === 0) {
      throw new ConfigError("FailoverHTTPClient requires at least one endpoint URL");
    }
    this.urls = opts.urls;
    this.token = opts.token;
    this.tokenHeader = opts.tokenHeader;
    this.maxRetries = opts.maxRetriesPerEndpoint;
    this.baseBackoffMs = opts.baseBackoffMs;
    this.timeoutMs = opts.timeoutMs;
    this.fetchImpl = opts.fetchImpl;
  }

  private async request(
    method: "GET" | "POST" | "DELETE",
    relativePath: string,
    body?: Uint8Array,
    query?: HttpQuery,
    requestHeaders?: Record<string, string>,
  ): Promise<BaseHTTPClientResponse> {
    let lastError: unknown;

    for (const baseUrl of this.urls) {
      const url = buildUrl(baseUrl, relativePath, query);
      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        const headers: Record<string, string> = { ...(requestHeaders ?? {}) };
        if (this.token) {
          headers[this.tokenHeader] = this.token;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);

        try {
          const init: RequestInit = {
            method,
            headers,
            signal: controller.signal,
          };
          if (body !== undefined) {
            init.body = body as BodyInit;
          }
          const res = await this.fetchImpl(url, init);
          const buf = new Uint8Array(await res.arrayBuffer());
          const resHeaders: Record<string, string> = {};
          res.headers.forEach((v, k) => {
            resHeaders[k.toLowerCase()] = v;
          });

          const clientResponse: BaseHTTPClientResponse = {
            body: buf,
            status: res.status,
            headers: resHeaders,
          };

          if (res.ok) {
            return clientResponse;
          }

          const httpErr: BaseHTTPClientError & Error = Object.assign(
            new Error(`HTTP ${res.status} from ${baseUrl}${relativePath}`),
            { response: clientResponse },
          );

          if (!isRetryableStatus(res.status)) {
            throw httpErr;
          }

          lastError = httpErr;
        } catch (err) {
          // Non-retryable HTTP error thrown above must abort immediately.
          if (
            err &&
            typeof err === "object" &&
            "response" in err &&
            !isRetryableStatus((err as BaseHTTPClientError).response.status)
          ) {
            throw err;
          }
          lastError = err;
        } finally {
          clearTimeout(timer);
        }

        if (attempt < this.maxRetries) {
          await sleep(this.baseBackoffMs * 2 ** attempt);
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error("All Algorand endpoints failed");
  }

  async get(
    relativePath: string,
    query?: HttpQuery,
    requestHeaders?: Record<string, string>,
  ): Promise<BaseHTTPClientResponse> {
    return this.request("GET", relativePath, undefined, query, requestHeaders);
  }

  async post(
    relativePath: string,
    data: Uint8Array,
    query?: HttpQuery,
    requestHeaders?: Record<string, string>,
  ): Promise<BaseHTTPClientResponse> {
    return this.request("POST", relativePath, data, query, requestHeaders);
  }

  async delete(
    relativePath: string,
    data?: Uint8Array,
    query?: HttpQuery,
    requestHeaders?: Record<string, string>,
  ): Promise<BaseHTTPClientResponse> {
    return this.request("DELETE", relativePath, data, query, requestHeaders);
  }
}

export interface AlgoClients {
  algod: algosdk.Algodv2;
  indexer: algosdk.Indexer;
  config: NetworkConfig;
}

/**
 * Create Algod + Indexer clients with automatic multi-CDN failover and retry/backoff on 429/5xx.
 */
export function createFailoverClients(
  network: NetworkKind,
  opts: FailoverOptions = {},
): AlgoClients {
  const baseCfg = NETWORKS[network];
  if (!baseCfg) {
    throw new ConfigError(`Unknown network: "${String(network)}". Use localnet, testnet, or mainnet.`);
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new ConfigError("Global fetch is unavailable; pass fetchImpl explicitly");
  }

  const algodUrls = opts.algodUrls ?? baseCfg.algodUrls;
  const indexerUrls = opts.indexerUrls ?? baseCfg.indexerUrls;
  const algodToken = opts.algodToken ?? baseCfg.algodToken;
  const indexerToken = opts.indexerToken ?? baseCfg.indexerToken;
  const maxRetriesPerEndpoint = opts.maxRetriesPerEndpoint ?? 2;
  const baseBackoffMs = opts.baseBackoffMs ?? 150;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  const algodHttp = new FailoverHTTPClient({
    urls: algodUrls,
    token: algodToken,
    tokenHeader: opts.tokenHeader ?? "X-Algo-API-Token",
    maxRetriesPerEndpoint,
    baseBackoffMs,
    timeoutMs,
    fetchImpl,
  });

  const indexerHttp = new FailoverHTTPClient({
    urls: indexerUrls,
    token: indexerToken,
    tokenHeader: opts.tokenHeader ?? "X-Indexer-API-Token",
    maxRetriesPerEndpoint,
    baseBackoffMs,
    timeoutMs,
    fetchImpl,
  });

  return {
    algod: new algosdk.Algodv2(algodHttp, ""),
    indexer: new algosdk.Indexer(indexerHttp, ""),
    config: {
      ...baseCfg,
      algodUrls,
      indexerUrls,
      algodToken,
      indexerToken,
      explorerBase: opts.explorerBase ?? baseCfg.explorerBase,
    },
  };
}

/**
 * Convenience alias for `createFailoverClients`.
 */
export function createClients(network: NetworkKind, opts?: FailoverOptions): AlgoClients {
  return createFailoverClients(network, opts);
}

/**
 * Create clients from explicit single custom algod/indexer URLs.
 */
export function createCustomClients(opts: {
  algodUrl: string;
  algodToken?: string;
  indexerUrl: string;
  indexerToken?: string;
  explorerBase?: string;
}): AlgoClients {
  const algodUri = new URL(opts.algodUrl);
  const indexerUri = new URL(opts.indexerUrl);
  const algodToken = opts.algodToken ?? "";
  const indexerToken = opts.indexerToken ?? "";

  return {
    algod: new algosdk.Algodv2(
      algodToken,
      algodUri.origin,
      algodUri.port ? Number(algodUri.port) : algodUri.protocol === "https:" ? 443 : 80,
    ),
    indexer: new algosdk.Indexer(
      indexerToken,
      indexerUri.origin,
      indexerUri.port ? Number(indexerUri.port) : indexerUri.protocol === "https:" ? 443 : 80,
    ),
    config: {
      algodToken,
      algodUrls: [opts.algodUrl],
      indexerToken,
      indexerUrls: [opts.indexerUrl],
      explorerBase: opts.explorerBase ?? "",
    },
  };
}

/**
 * Resolve raw 32-byte genesis hash for a named network (or throw for localnet without algod).
 */
export function getKnownGenesisHashBytes(network: NetworkKind): Uint8Array | null {
  const b64 = NETWORKS[network]?.genesisHashBase64;
  return b64 ? base64ToBytes(b64) : null;
}
