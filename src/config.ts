import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import * as z from "zod/v4";
import type { Grant } from "./providers/official.ts";

const flag = (fallback: "true" | "false") =>
  z
    .enum(["true", "false"])
    .default(fallback)
    .transform((x) => x === "true");
const integer = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);
const secureUrl = z.url({ protocol: /^https$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash && !url.search;
});
const scope = z.string().regex(/^[A-Za-z0-9:._-]{1,80}$/);
const token = z
  .string()
  .min(8)
  .max(8192)
  .regex(/^[\x21-\x7e]+$/);
const GrantSchema = z.strictObject({
  token,
  scopes: z.array(scope).min(1).max(20),
});
const Schema = z.object({
  HOST: z.string().default("127.0.0.1"),
  PORT: integer(1, 65_535, 3000),
  MCP_AUTH_MODE: z.enum(["oauth", "public"]).default("oauth"),
  MCP_PUBLIC_URL: z.string().default("http://127.0.0.1:3000/mcp"),
  MCP_OAUTH_ISSUER: secureUrl.optional(),
  MCP_OAUTH_JWKS_URI: secureUrl.optional(),
  MCP_OAUTH_SCOPE: scope.default("threads:read"),
  MCP_OAUTH_ALGORITHM: z
    .enum(["RS256", "RS384", "RS512", "ES256", "ES384", "PS256", "EdDSA"])
    .default("RS256"),
  MCP_OAUTH_TOKEN_TYP: z.string().max(80).optional(),
  MCP_ALLOWED_ORIGINS: z.string().default(""),
  MCP_ALLOWED_HOSTS: z.string().default(""),
  MCP_CURSOR_KEY: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  MCP_GLOBAL_RPM: integer(10, 50_000, 600),
  MCP_USER_RPM: integer(1, 10_000, 60),
  MCP_MAX_CONCURRENCY: integer(1, 500, 30),
  MCP_TOOL_TIMEOUT_MS: integer(1_000, 90_000, 45_000),
  THREADS_WEB_ENABLED: flag("true"),
  THREADS_WEB_RICH: flag("true"),
  THREADS_ACCESS_TOKEN: token.optional(),
  THREADS_ACCESS_TOKEN_FILE: z.string().min(1).optional(),
  THREADS_SCOPES: z.string().default("threads_basic"),
  THREADS_USER_GRANTS_FILE: z.string().min(1).optional(),
  THREADS_GRAPH_VERSION: z
    .string()
    .regex(/^v\d{1,2}\.\d{1,2}$/)
    .default("v1.0"),
  THREADS_TIMEOUT_MS: integer(250, 30_000, 15000),
  THREADS_RETRIES: integer(0, 2, 1),
  THREADS_WEB_RPM: integer(1, 1000, 60),
  THREADS_OFFICIAL_RPM: integer(1, 1000, 50),
  THREADS_CONCURRENCY: integer(1, 100, 10),
  CACHE_TTL_SECONDS: integer(0, 600, 30),
  CACHE_MAX_ENTRIES: integer(1, 10_000, 500),
});

export type Config = ReturnType<typeof readConfig>;
const split = (input: string) =>
  input
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

export function readConfig(
  env: NodeJS.ProcessEnv = process.env,
  stdio = false,
) {
  const clean = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== ""),
  );
  const parsed = Schema.safeParse(clean);
  if (!parsed.success)
    throw new Error(
      `Invalid configuration fields: ${parsed.error.issues.map((x) => x.path.join(".")).join(", ")}`,
    );
  const cfg = parsed.data;
  let resource: URL;
  try {
    resource = new URL(cfg.MCP_PUBLIC_URL);
  } catch {
    throw new Error("Invalid MCP_PUBLIC_URL.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(resource.hostname);
  if (
    resource.pathname !== "/mcp" ||
    resource.username ||
    resource.password ||
    resource.hash ||
    resource.search ||
    (resource.protocol !== "https:" &&
      !(resource.protocol === "http:" && local))
  ) {
    throw new Error(
      "MCP_PUBLIC_URL must use HTTPS and end in /mcp. HTTP is supported on loopback for local testing.",
    );
  }
  if (
    !stdio &&
    cfg.MCP_AUTH_MODE === "oauth" &&
    (!cfg.MCP_OAUTH_ISSUER || !cfg.MCP_OAUTH_JWKS_URI)
  ) {
    throw new Error(
      "OAuth mode requires MCP_OAUTH_ISSUER and MCP_OAUTH_JWKS_URI.",
    );
  }
  if (cfg.THREADS_ACCESS_TOKEN && cfg.THREADS_ACCESS_TOKEN_FILE)
    throw new Error("Use only one Threads shared token setting.");
  let shared: Grant | undefined;
  const userGrants = new Map<string, Grant>();
  try {
    const secret = cfg.THREADS_ACCESS_TOKEN_FILE
      ? readFileSync(cfg.THREADS_ACCESS_TOKEN_FILE, "utf8").trim()
      : cfg.THREADS_ACCESS_TOKEN;
    if (secret !== undefined)
      shared = GrantSchema.parse({
        token: secret,
        scopes: split(cfg.THREADS_SCOPES),
      });
    if (cfg.THREADS_USER_GRANTS_FILE && !stdio) {
      if (cfg.MCP_AUTH_MODE !== "oauth") throw new Error();
      const grants = z
        .array(GrantSchema.extend({ subject: z.string().min(1).max(255) }))
        .max(1000)
        .parse(JSON.parse(readFileSync(cfg.THREADS_USER_GRANTS_FILE, "utf8")));
      for (const { subject, ...grant } of grants) {
        if (userGrants.has(subject)) throw new Error();
        userGrants.set(subject, grant);
      }
    }
  } catch {
    throw new Error(
      "Could not load Threads credential configuration. Check file access and the documented schema.",
    );
  }
  if (!cfg.THREADS_WEB_ENABLED && !shared && !userGrants.size)
    throw new Error("Enable a Threads provider before starting the server.");
  const origins = new Set([resource.origin, ...split(cfg.MCP_ALLOWED_ORIGINS)]);
  const hosts = new Set([
    resource.host.toLowerCase(),
    ...split(cfg.MCP_ALLOWED_HOSTS).map((x) => x.toLowerCase()),
  ]);
  return {
    ...cfg,
    resource,
    shared,
    userGrants,
    origins,
    hosts,
    cursorKey: cfg.MCP_CURSOR_KEY
      ? Buffer.from(cfg.MCP_CURSOR_KEY, "hex")
      : randomBytes(32),
  };
}
