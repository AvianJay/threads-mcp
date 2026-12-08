import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { z } from "zod/v4";
import { ThreadsError } from "./errors.ts";

// TTL LRU adapted from quinnjr/threads-mcp. In-flight requests share their result.
export class Cache {
  private values = new Map<string, { value: unknown; expiresAt: number }>();
  private pending = new Map<string, Promise<unknown>>();

  constructor(
    private ttl: number,
    private limit: number,
    private pendingLimit = 128,
    private now = Date.now,
  ) {}

  async get<T>(key: string, load: () => Promise<T>): Promise<T> {
    const entry = this.values.get(key);
    if (entry) {
      this.values.delete(key);
      if (entry.expiresAt > this.now()) {
        this.values.set(key, entry);
        return entry.value as T;
      }
    }
    const pending = this.pending.get(key);
    if (pending) return pending as Promise<T>;
    if (this.pending.size >= this.pendingLimit)
      throw new ThreadsError(
        "BUSY",
        "Too many requests are queued. Retry shortly.",
        1,
      );
    const work = Promise.resolve()
      .then(load)
      .then((value) => {
        if (this.ttl > 0) {
          this.values.set(key, { value, expiresAt: this.now() + this.ttl });
          if (this.values.size > this.limit)
            this.values.delete(this.values.keys().next().value!);
        }
        return value;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }
}

// Token bucket adapted from quinnjr/threads-mcp, with bounded identity state.
export class RateLimit {
  private entries = new Map<string, { tokens: number; time: number }>();
  constructor(
    private burst: number,
    private perMinute: number,
    private maxKeys = 2048,
    private now = Date.now,
  ) {}
  take(key: string): number {
    const time = this.now();
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= this.maxKeys) {
        const oldest = this.entries.keys().next().value!;
        const prior = this.entries.get(oldest)!;
        if (((time - prior.time) * this.perMinute) / 60_000 < this.burst)
          return 60;
        this.entries.delete(oldest);
      }
      entry = { tokens: this.burst, time };
    }
    entry.tokens = Math.min(
      this.burst,
      entry.tokens + (Math.max(0, time - entry.time) * this.perMinute) / 60_000,
    );
    if (entry.tokens < 1)
      return Math.ceil(((1 - entry.tokens) * 60) / this.perMinute);
    this.entries.delete(key);
    this.entries.set(key, { tokens: entry.tokens - 1, time });
    return 0;
  }
}

export class Concurrency {
  private active = 0;
  constructor(private limit: number) {}
  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit)
      throw new ThreadsError(
        "BUSY",
        "Concurrency limit reached. Retry shortly.",
        1,
      );
    this.active++;
    try {
      return await operation();
    } finally {
      this.active--;
    }
  }
}

const CursorPayload = z.object({
  value: z.string().min(1).max(2500),
  expiresAt: z.number(),
});
export class Cursors {
  constructor(
    private key: Buffer,
    private now = Date.now,
  ) {}
  encode(value: string, scope: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(createHash("sha256").update(scope).digest());
    const bytes = Buffer.concat([
      cipher.update(
        JSON.stringify({ value, expiresAt: this.now() + 15 * 60_000 }),
      ),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString(
      "base64url",
    );
  }
  decode(token: string, scope: string): string {
    try {
      if (!/^[\w-]{39,4096}$/.test(token)) throw new Error();
      const bytes = Buffer.from(token, "base64url");
      if (bytes.toString("base64url") !== token) throw new Error();
      const cipher = createDecipheriv(
        "aes-256-gcm",
        this.key,
        bytes.subarray(0, 12),
      );
      cipher.setAAD(createHash("sha256").update(scope).digest());
      cipher.setAuthTag(bytes.subarray(12, 28));
      const data = CursorPayload.parse(
        JSON.parse(
          Buffer.concat([
            cipher.update(bytes.subarray(28)),
            cipher.final(),
          ]).toString(),
        ),
      );
      if (data.expiresAt <= this.now()) throw new Error();
      return data.value;
    } catch {
      throw new ThreadsError(
        "INVALID_CURSOR",
        "The cursor expired or belongs to another user, tool, or query. Start from the first page.",
      );
    }
  }
}
