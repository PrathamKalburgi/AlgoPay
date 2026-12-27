import { EventEmitter } from "node:events";
import type { APC2Credential } from "@algopayoracle/oracle-sdk";
import type { Redis } from "ioredis";

export const ORDER_EVENTS_CHANNEL = "algopay:order-events";
export const CASE_WAKEUP_CHANNEL = "algopay:case-events";

export interface CaseWakeupPing {
  case_id: string;
  sequence: number;
}

/**
 * Wake-up-only Pub/Sub bus for cursor-based case SSE replay.
 * Events are ALWAYS replayed authoritatively from Postgres/repo `evidence_events`.
 */
export interface CaseWakeupBus {
  ping(caseId: string, sequence: number): Promise<void>;
  subscribe(caseId: string, handler: (ping: CaseWakeupPing) => void): () => void;
  close(): Promise<void>;
}

export class InMemoryCaseWakeupBus implements CaseWakeupBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(500);
  }

  async ping(caseId: string, sequence: number): Promise<void> {
    this.emitter.emit(caseId, { case_id: caseId, sequence });
  }

  subscribe(caseId: string, handler: (ping: CaseWakeupPing) => void): () => void {
    this.emitter.on(caseId, handler);
    return () => {
      this.emitter.off(caseId, handler);
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

export class RedisCaseWakeupBus implements CaseWakeupBus {
  private readonly emitter = new EventEmitter();
  private readonly sub: Redis;
  private readonly pub: Redis;
  private readonly ready: Promise<void>;

  constructor(publisher: Redis, subscriber: Redis) {
    this.pub = publisher;
    this.sub = subscriber;
    this.emitter.setMaxListeners(1000);

    this.sub.on("message", (channel, message) => {
      if (channel !== CASE_WAKEUP_CHANNEL) return;
      try {
        const parsed = JSON.parse(message) as CaseWakeupPing;
        if (parsed && typeof parsed.case_id === "string" && typeof parsed.sequence === "number") {
          this.emitter.emit(parsed.case_id, parsed);
        }
      } catch {
        // ignore malformed ping
      }
    });

    this.ready = this.sub.subscribe(CASE_WAKEUP_CHANNEL).then(() => undefined);
  }

  async ping(caseId: string, sequence: number): Promise<void> {
    await this.pub.publish(CASE_WAKEUP_CHANNEL, JSON.stringify({ case_id: caseId, sequence }));
  }

  subscribe(caseId: string, handler: (ping: CaseWakeupPing) => void): () => void {
    void this.ready;
    this.emitter.on(caseId, handler);
    return () => {
      this.emitter.off(caseId, handler);
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
    try {
      await this.sub.unsubscribe(CASE_WAKEUP_CHANNEL);
    } catch {
      // ignore during shutdown
    }
  }
}

export type OrderEventStep =
  | "queued"
  | "signing"
  | "simulated"
  | "submitting"
  | "confirmed"
  | "failed";

/**
 * Sanitized per-order SSE event payload matching the locked Backend <-> Frontend contract.
 */
export interface OrderPipelineEvent {
  order_id: string;
  canonical_id?: string;
  step: OrderEventStep;
  status: OrderEventStep;
  txId?: string;
  apc2?: APC2Credential;
  explorerUrl?: string;
  error?: string;
  ts: string;
}

export interface OrderEventBus {
  publish(event: OrderPipelineEvent): Promise<void>;
  subscribeOrder(orderId: string, handler: (event: OrderPipelineEvent) => void): () => void;
  close(): Promise<void>;
}

export function sanitizeOrderEvent(event: OrderPipelineEvent): OrderPipelineEvent {
  const out: OrderPipelineEvent = {
    order_id: event.order_id,
    step: event.step,
    status: event.status,
    ts: event.ts || new Date().toISOString(),
  };
  if (event.canonical_id !== undefined) out.canonical_id = event.canonical_id;
  if (event.txId !== undefined) out.txId = event.txId;
  if (event.apc2 !== undefined) out.apc2 = event.apc2;
  if (event.explorerUrl !== undefined) out.explorerUrl = event.explorerUrl;
  if (event.error !== undefined) out.error = event.error;
  return out;
}

/**
 * Dev/test in-memory event bus.
 */
export class InMemoryOrderEventBus implements OrderEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(500);
  }

  async publish(event: OrderPipelineEvent): Promise<void> {
    const safe = sanitizeOrderEvent(event);
    this.emitter.emit(safe.order_id, safe);
  }

  subscribeOrder(orderId: string, handler: (event: OrderPipelineEvent) => void): () => void {
    this.emitter.on(orderId, handler);
    return () => {
      this.emitter.off(orderId, handler);
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

/**
 * Redis Pub/Sub event bus bridging standalone BullMQ worker and Express API processes.
 */
export class RedisOrderEventBus implements OrderEventBus {
  private readonly emitter = new EventEmitter();
  private readonly sub: Redis;
  private readonly pub: Redis;
  private ready: Promise<void>;

  constructor(publisher: Redis, subscriber: Redis) {
    this.pub = publisher;
    this.sub = subscriber;
    this.emitter.setMaxListeners(1000);

    this.sub.on("message", (channel, message) => {
      if (channel !== ORDER_EVENTS_CHANNEL) return;
      try {
        const parsed = JSON.parse(message) as OrderPipelineEvent;
        if (parsed && typeof parsed.order_id === "string") {
          this.emitter.emit(parsed.order_id, sanitizeOrderEvent(parsed));
        }
      } catch {
        // ignore malformed pub/sub message
      }
    });

    this.ready = this.sub.subscribe(ORDER_EVENTS_CHANNEL).then(() => undefined);
  }

  async publish(event: OrderPipelineEvent): Promise<void> {
    const safe = sanitizeOrderEvent(event);
    await this.pub.publish(ORDER_EVENTS_CHANNEL, JSON.stringify(safe));
  }

  subscribeOrder(orderId: string, handler: (event: OrderPipelineEvent) => void): () => void {
    void this.ready;
    this.emitter.on(orderId, handler);
    return () => {
      this.emitter.off(orderId, handler);
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
    try {
      await this.sub.unsubscribe(ORDER_EVENTS_CHANNEL);
    } catch {
      // ignore during shutdown
    }
  }
}
