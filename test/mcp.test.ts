import assert from "node:assert/strict";
import { test } from "node:test";
import { get as httpGet } from "node:http";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { generateKeyPair, SignJWT } from "jose";
import { McpOAuth } from "../src/auth/mcp.ts";
import { readConfig } from "../src/config.ts";
import { createHttpServer } from "../src/server.ts";
import { buildService } from "../src/service.ts";
import { webFixture } from "./fixtures.ts";

async function start(oauth?: McpOAuth) {
  const httpsResource = "https://threads-mcp.example.com/mcp";
  const cfg = readConfig({
    MCP_GLOBAL_RPM: "500",
    MCP_USER_RPM: "500",
    THREADS_WEB_RPM: "1000",
    MCP_AUTH_MODE: oauth ? "oauth" : "public",
    ...(oauth
      ? {
          MCP_PUBLIC_URL: httpsResource,
          MCP_OAUTH_ISSUER: "https://issuer.example.com",
          MCP_OAUTH_JWKS_URI: "https://issuer.example.com/keys",
        }
      : {}),
  });
  const runtime = createHttpServer(cfg, buildService(cfg, webFixture()), oauth);
  await new Promise<void>((resolve) =>
    runtime.server.listen(0, "127.0.0.1", resolve),
  );
  const address = runtime.server.address();
  assert.ok(address && typeof address === "object");
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  cfg.hosts.add(url.host);
  return { url, close: runtime.close };
}

test("default HTTP config fails closed without OAuth settings", () => {
  assert.throws(() => readConfig({}), /OAuth mode requires/);
  assert.throws(
    () =>
      readConfig({
        MCP_AUTH_MODE: "public",
        MCP_PUBLIC_URL: "http://example.com/mcp",
      }),
    /must use HTTPS/,
  );
  assert.doesNotThrow(() => readConfig({}, true));
});

for (const era of ["legacy", "modern"] as const) {
  test(`MCP ${era} discovery, annotated schemas and structured citation round trip`, async (t) => {
    const server = await start();
    t.after(server.close);
    const client = new Client(
      { name: "threads-test", version: "0.1.0" },
      {
        versionNegotiation: {
          mode: era === "modern" ? { pin: "2026-07-28" } : "legacy",
        },
      },
    );
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(server.url));
    assert.equal(client.getServerVersion()?.name, "threads-mcp");
    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === "get_thread"));
    assert.equal(
      tools.some((tool) => tool.name === "publish"),
      false,
    );
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.equal(tool.annotations?.destructiveHint, false);
      assert.equal(tool.annotations?.idempotentHint, true);
      assert.equal(tool.annotations?.openWorldHint, true);
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(tool.outputSchema?.type, "object");
    }
    const search = await client.callTool({
      name: "search",
      arguments: { query: "sample" },
    });
    const structured = search.structuredContent as {
      results: { id: string; title: string; url: string }[];
    };
    assert.equal(structured.results.length, 2);
    const citation = structured.results[0];
    const fetch = await client.callTool({
      name: "fetch",
      arguments: { id: citation.id },
    });
    assert.deepEqual(fetch.structuredContent, {
      ...citation,
      text: "Hello 👋 spoiler @sample_friend\n\nLonger attached text.",
      metadata: {
        source: "Threads",
        createdAt: "2024-11-19T23:26:10.000Z",
        username: "sample",
      },
    });
    const content = fetch.content as { type: string; text: string }[];
    assert.deepEqual(JSON.parse(content[0].text), fetch.structuredContent);
    const invalid = await client.callTool({
      name: "get_post",
      arguments: { post: "https://evil.example/file" },
    });
    assert.equal(invalid.isError, true);
  });
}

test("MCP public-only operations, page continuation, and full conversation", async (t) => {
  const server = await start();
  t.after(server.close);
  const client = new Client({ name: "threads-test", version: "0.1.0" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(server.url));
  const search = await client.callTool({
    name: "search_posts",
    arguments: { query: "sample", limit: 1 },
  });
  const first = search.structuredContent as {
    items: { id: string }[];
    nextCursor: string;
  };
  const second = await client.callTool({
    name: "search_posts",
    arguments: { query: "sample", limit: 1, cursor: first.nextCursor },
  });
  assert.notEqual(
    (second.structuredContent as typeof first).items[0].id,
    first.items[0].id,
  );
  const altered = await client.callTool({
    name: "search_posts",
    arguments: { query: "another", limit: 1, cursor: first.nextCursor },
  });
  assert.equal(altered.isError, true);
  const thread = await client.callTool({
    name: "get_thread",
    arguments: { post: "DCkkKl_OGb1", limit: 2 },
  });
  assert.equal(thread.isError, undefined);
  assert.equal(
    (thread.structuredContent as { replies: { items: unknown[] } }).replies
      .items.length,
    2,
  );
  const replies = await client.callTool({
    name: "get_user_replies",
    arguments: { username: "@sample" },
  });
  assert.equal(replies.isError, true);
});

test("HTTP enforces Host, Origin, OAuth discovery, signature, audience, expiry and scope", async (t) => {
  const issuer = "https://issuer.example.com";
  const resource = new URL("https://threads-mcp.example.com/mcp");
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  const oauth = new McpOAuth(
    {
      resource,
      issuer,
      jwks: `${issuer}/keys`,
      scope: "threads:read",
      algorithm: "RS256",
    },
    async () => publicKey,
  );
  const runtime = await start(oauth);
  t.after(runtime.close);
  const base = new URL(runtime.url);
  const ready = await fetch(new URL("/readyz", base));
  assert.equal(ready.status, 200);
  assert.equal(
    (await fetch(base, { headers: { Origin: "https://untrusted.example" } }))
      .status,
    403,
  );
  const hostStatus = await new Promise<number | undefined>(
    (resolve, reject) => {
      httpGet(base, { headers: { Host: "untrusted.example" } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject);
    },
  );
  assert.equal(hostStatus, 403);
  const missing = await fetch(base);
  assert.equal(missing.status, 401);
  assert.match(
    missing.headers.get("www-authenticate")!,
    /oauth-protected-resource\/mcp/,
  );
  const metadata = await (
    await fetch(new URL("/.well-known/oauth-protected-resource/mcp", base))
  ).json();
  assert.deepEqual(metadata, {
    resource: resource.href,
    authorization_servers: [issuer],
    scopes_supported: ["threads:read"],
    bearer_methods_supported: ["header"],
  });

  const token = (
    options: {
      aud?: string;
      scope?: string;
      expiry?: string;
      subject?: string;
      wrongKey?: boolean;
    } = {},
  ) =>
    new SignJWT({ scope: options.scope ?? "threads:read" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(issuer)
      .setAudience(options.aud ?? resource.href)
      .setIssuedAt()
      .setSubject(options.subject ?? "owner")
      .setExpirationTime(options.expiry ?? "5m")
      .sign(options.wrongKey ? other.privateKey : privateKey);
  const auth = async (jwt: Promise<string>) => ({
    Authorization: `Bearer ${await jwt}`,
  });
  assert.equal(
    (
      await fetch(base, {
        headers: await auth(token({ aud: "https://wrong.example" })),
      })
    ).status,
    401,
  );
  assert.equal(
    (await fetch(base, { headers: await auth(token({ wrongKey: true })) }))
      .status,
    401,
  );
  assert.equal(
    (await fetch(base, { headers: await auth(token({ expiry: "-1m" })) }))
      .status,
    401,
  );
  assert.equal(
    (await fetch(base, { headers: await auth(token({ scope: "different" })) }))
      .status,
    403,
  );

  const browse = async (jwt: Promise<string>) => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(base, {
        requestInit: { headers: await auth(jwt) },
      }),
    );
    t.after(() => client.close());
    return client;
  };
  const one = await browse(token({ subject: "first" }));
  const two = await browse(token({ subject: "second" }));
  const hit = await one.callTool({
    name: "search_posts",
    arguments: { query: "sample", limit: 1 },
  });
  const cursor = (hit.structuredContent as { nextCursor: string }).nextCursor;
  assert.ok(cursor);
  const isolated = await two.callTool({
    name: "search_posts",
    arguments: { query: "sample", limit: 1, cursor },
  });
  assert.equal(isolated.isError, true);
  assert.match(JSON.stringify(isolated.content), /INVALID_CURSOR/);
});
