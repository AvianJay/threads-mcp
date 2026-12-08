import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Concurrency, RateLimit } from "./control.ts";
import type { Config } from "./config.ts";
import { McpOAuth } from "./auth/mcp.ts";
import type { Principal } from "./auth/mcp.ts";
import { makeMcp } from "./mcp.ts";
import type { ThreadsService } from "./service.ts";

export function log(level: "info" | "error", event: string, status?: number) {
  // Only operator-defined event names and HTTP status codes are logged.
  process.stderr.write(
    JSON.stringify({ time: new Date().toISOString(), level, event, status }) +
      "\n",
  );
}

function send(res: ServerResponse, status: number, result: object) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(result));
}

function limited(res: ServerResponse, seconds: number) {
  res.setHeader("Retry-After", seconds);
  send(res, 429, { error: "rate_limited" });
}

export function createHttpServer(
  config: Config,
  service: ThreadsService,
  oauthOverride?: McpOAuth,
) {
  const oauth =
    config.MCP_AUTH_MODE === "oauth"
      ? (oauthOverride ??
        new McpOAuth({
          resource: config.resource,
          issuer: config.MCP_OAUTH_ISSUER!,
          jwks: config.MCP_OAUTH_JWKS_URI!,
          scope: config.MCP_OAUTH_SCOPE,
          algorithm: config.MCP_OAUTH_ALGORITHM,
          typ: config.MCP_OAUTH_TOKEN_TYP,
        }))
      : undefined;
  const global = new RateLimit(
    Math.min(config.MCP_GLOBAL_RPM, 100),
    config.MCP_GLOBAL_RPM,
  );
  const users = new RateLimit(
    Math.min(config.MCP_USER_RPM, 16),
    config.MCP_USER_RPM,
  );
  const capacity = new Concurrency(config.MCP_MAX_CONCURRENCY);
  let ready = true;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = req.url?.split("?")[0];
    if ((path === "/healthz" || path === "/readyz") && req.method === "GET") {
      const available = path === "/healthz" || ready;
      send(res, available ? 200 : 503, {
        status: available ? "ok" : "draining",
      });
      return;
    }
    if (
      !req.headers.host ||
      !config.hosts.has(req.headers.host.toLowerCase())
    ) {
      send(res, 403, { error: "invalid_host" });
      return;
    }
    const origin = req.headers.origin;
    if (origin && !config.origins.has(origin)) {
      send(res, 403, { error: "invalid_origin" });
      return;
    }
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader(
        "Access-Control-Expose-Headers",
        "WWW-Authenticate, MCP-Protocol-Version, MCP-Session-Id",
      );
      res.setHeader("Vary", "Origin");
    }
    if (
      path === "/.well-known/oauth-protected-resource/mcp" ||
      path === "/.well-known/oauth-protected-resource"
    ) {
      if (oauth && req.method === "GET") send(res, 200, oauth.metadata);
      else
        send(res, oauth ? 405 : 404, {
          error: oauth ? "method_not_allowed" : "not_found",
        });
      return;
    }
    if (path !== "/mcp") {
      send(res, 404, { error: "not_found" });
      return;
    }
    if (req.method === "OPTIONS" && origin) {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "Authorization, Content-Type, MCP-Protocol-Version, MCP-Method, MCP-Name, MCP-Session-Id",
        "Access-Control-Max-Age": "600",
      });
      res.end();
      return;
    }
    if (!ready) {
      send(res, 503, { error: "draining" });
      return;
    }
    const globalWait = global.take("all");
    if (globalWait) return limited(res, globalWait);

    let principal: Principal = {
      key: `public:${req.socket.remoteAddress ?? "unknown"}`,
    };
    if (oauth) {
      const result = await oauth.authorize(req.headers.authorization);
      if ("status" in result) {
        res.setHeader("WWW-Authenticate", result.challenge);
        send(res, result.status, {
          error: result.status === 403 ? "insufficient_scope" : "unauthorized",
        });
        return;
      }
      principal = result.principal;
    }
    const userWait = users.take(principal.key);
    if (userWait) return limited(res, userWait);

    try {
      await capacity.run(async () => {
        const cancel = new AbortController();
        const abort = () => cancel.abort();
        res.once("close", abort);
        const handler = createMcpHandler(
          () => makeMcp(service.for(principal), config.MCP_TOOL_TIMEOUT_MS),
          {
            legacy: "stateless",
            responseMode: "auto",
            maxRequestBodySize: 64 * 1024,
            maxSubscriptions: 1,
            onerror: () => log("error", "mcp_protocol_error"),
          },
        );
        try {
          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            if (
              key !== "authorization" &&
              key !== "cookie" &&
              value !== undefined
            )
              headers.set(key, Array.isArray(value) ? value.join(", ") : value);
          }
          const method = req.method ?? "GET";
          const hasBody = method !== "GET" && method !== "HEAD";
          const request = new Request(config.resource, {
            method,
            headers,
            signal: cancel.signal,
            ...(hasBody
              ? {
                  body: Readable.toWeb(req) as ReadableStream<Uint8Array>,
                  duplex: "half",
                }
              : {}),
          } as RequestInit);
          const response = await handler.fetch(request);
          for (const [name, value] of response.headers)
            res.setHeader(name, value);
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.statusCode = response.status;
          if (response.body)
            await pipeline(
              Readable.fromWeb(
                response.body as Parameters<typeof Readable.fromWeb>[0],
              ),
              res,
            );
          else res.end();
        } finally {
          res.off("close", abort);
          await handler.close();
        }
      });
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (error instanceof Error && "code" in error && error.code === "BUSY")
        return limited(res, 1);
      log("error", "http_request_failure", 500);
      send(res, 500, { error: "internal_error" });
    }
  }

  const server = createServer(
    { requestTimeout: 20_000, headersTimeout: 10_000, keepAliveTimeout: 5000 },
    (req, res) =>
      void handle(req, res).catch(() => {
        if (res.headersSent) return res.destroy();
        log("error", "http_handler_failure", 500);
        send(res, 500, { error: "internal_error" });
      }),
  );
  server.maxRequestsPerSocket = 100;
  server.maxConnections = 512;
  return {
    server,
    async close() {
      ready = false;
      const timeout = setTimeout(
        () => server.closeAllConnections(),
        15_000,
      ).unref();
      try {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
