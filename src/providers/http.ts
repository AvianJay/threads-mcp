import { setTimeout as delay } from "node:timers/promises";
import { Concurrency, RateLimit } from "../control.ts";
import { ThreadsError } from "../errors.ts";
import { parsePostUrl, webUrl } from "../identifiers.ts";

export type HttpOptions = {
  timeoutMs: number;
  retries: number;
  concurrency: number;
  requestsPerMinute: number;
  maxBytes?: number;
};
export type Transport = typeof globalThis.fetch;
type Result = {
  status: number;
  text: string;
  url: URL;
  retryAfterSeconds?: number;
};

function retryAfter(value: string | null): number {
  const numeric = Number(value);
  const seconds = !value
    ? 60
    : Number.isFinite(numeric)
      ? numeric
      : (Date.parse(value) - Date.now()) / 1000;
  return Math.min(
    86_400,
    Math.max(1, Math.ceil(Number.isFinite(seconds) ? seconds : 60)),
  );
}

export class UpstreamHttp {
  private readonly concurrency: Concurrency;
  private readonly rate: RateLimit;
  private cooldownUntil = 0;
  private restricted = false;

  constructor(
    private options: HttpOptions,
    private fetch: Transport = globalThis.fetch,
  ) {
    this.concurrency = new Concurrency(options.concurrency);
    this.rate = new RateLimit(
      Math.min(options.requestsPerMinute, 10),
      options.requestsPerMinute,
    );
  }

  restrict(): never {
    this.restricted = true;
    throw new ThreadsError(
      "UPSTREAM_RESTRICTED",
      "Threads restricted this provider. Review upstream access before restarting the service.",
    );
  }

  cooldown(seconds: number): never {
    this.cooldownUntil = Date.now() + seconds * 1000;
    throw new ThreadsError(
      "RATE_LIMITED",
      "Threads rate-limited this provider. Retry after the cooldown.",
      seconds,
    );
  }

  async request(
    url: URL,
    init: RequestInit = {},
    redirects?: (url: URL) => boolean,
  ): Promise<Result> {
    return this.concurrency.run(async () => {
      const signal = AbortSignal.timeout(this.options.timeoutMs);
      let lastError: ThreadsError | undefined;
      for (let attempt = 0; attempt <= this.options.retries; attempt++) {
        try {
          return await this.follow(url, init, signal, redirects);
        } catch (error) {
          if (signal.aborted)
            throw new ThreadsError(
              "TIMEOUT",
              "Threads did not respond within the request budget. Retry shortly.",
            );
          if (
            error instanceof ThreadsError &&
            error.code !== "UPSTREAM_FAILURE"
          )
            throw error;
          lastError = new ThreadsError(
            "UPSTREAM_FAILURE",
            "Threads is temporarily unavailable. Retry shortly.",
          );
          if (attempt < this.options.retries) {
            await delay(120 * (attempt + 1), undefined, { signal }).catch(
              () => {},
            );
          }
        }
      }
      throw lastError;
    });
  }

  private async follow(
    url: URL,
    init: RequestInit,
    signal: AbortSignal,
    redirects?: (url: URL) => boolean,
  ): Promise<Result> {
    for (let hop = 0; hop <= 3; hop++) {
      if (this.restricted) this.restrict();
      if (Date.now() < this.cooldownUntil) {
        throw new ThreadsError(
          "RATE_LIMITED",
          "The Threads upstream cooldown is active.",
          Math.ceil((this.cooldownUntil - Date.now()) / 1000),
        );
      }
      const wait = this.rate.take("upstream");
      if (wait)
        throw new ThreadsError(
          "RATE_LIMITED",
          "The local Threads upstream rate limit was reached.",
          wait,
        );

      const response = await this.fetch(url, {
        ...init,
        redirect: "manual",
        signal,
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!redirects || !location || hop === 3) {
          throw new ThreadsError(
            "UPSTREAM_RESTRICTED",
            "Threads returned an unexpected redirect.",
          );
        }
        const next = new URL(location, url);
        if (
          webUrl(next.href) &&
          /^\/(?:login|accounts|challenge|checkpoint)(?:\/|$)/.test(
            next.pathname,
          )
        )
          this.restrict();
        if (!redirects(next))
          throw new ThreadsError(
            "UPSTREAM_RESTRICTED",
            "Threads redirected outside the allowed resource.",
          );
        // Rebuild redirects from an allowlisted identity, without tracking parameters.
        next.search = "";
        next.hash = "";
        url = next;
        continue;
      }
      if (response.status === 429) {
        await response.body?.cancel();
        this.cooldown(retryAfter(response.headers.get("retry-after")));
      }
      if (response.status >= 500) {
        await response.body?.cancel();
        throw new ThreadsError(
          "UPSTREAM_FAILURE",
          "Threads returned a server error.",
        );
      }
      const maxBytes = this.options.maxBytes ?? 3 * 1024 * 1024;
      const reader = response.body?.getReader();
      let text = "";
      if (reader) {
        const decoder = new TextDecoder();
        let total = 0;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
              await reader.cancel();
              throw new ThreadsError(
                "UPSTREAM_SCHEMA",
                "Threads returned a response larger than the configured safety limit.",
              );
            }
            text += decoder.decode(value, { stream: true });
          }
          text += decoder.decode();
        } finally {
          reader.releaseLock();
        }
      }
      return { status: response.status, text, url };
    }
    throw new ThreadsError(
      "UPSTREAM_RESTRICTED",
      "Threads exceeded the redirect limit.",
    );
  }
}

export function postRedirect(code: string): (url: URL) => boolean {
  return (url) => parsePostUrl(url.href)?.shortcode === code;
}

export function readJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\s*for\s*\(;;\);\s*/, ""));
  } catch {
    throw new ThreadsError(
      "UPSTREAM_SCHEMA",
      "Threads returned an unrecognized structured response.",
    );
  }
}
