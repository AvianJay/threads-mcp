import assert from "node:assert/strict";
import { test } from "node:test";
import { Cache, Cursors, RateLimit } from "../src/control.ts";
import { ThreadsError } from "../src/errors.ts";
import {
  parsePostRef,
  codeToMediaId,
  mediaIdToCode,
  profileName,
} from "../src/identifiers.ts";
import { UpstreamHttp, postRedirect } from "../src/providers/http.ts";
import type { Transport } from "../src/providers/http.ts";
import { safeLink, webPost, officialPost } from "../src/providers/normalize.ts";
import { OfficialProvider } from "../src/providers/official.ts";
import { PublicWebProvider } from "../src/providers/web.ts";
import { webAncestors, webReplies } from "../src/providers/web-pages.ts";
import { fixture, webFixture } from "./fixtures.ts";

const options = {
  timeoutMs: 700,
  retries: 1,
  concurrency: 4,
  requestsPerMinute: 100,
};
const http = (fetch: Transport) => new UpstreamHttp(options, fetch);
const errorCode = (code: string) => (error: unknown) =>
  error instanceof ThreadsError && error.code === code;

test("validates post URLs, users, protocols and credentials", () => {
  assert.deepEqual(
    parsePostRef("https://threads.net/@EXAMPLE/post/DCkkKl_OGb1?x=1"),
    { username: "example", shortcode: "DCkkKl_OGb1" },
  );
  assert.equal(codeToMediaId("DCkkKl_OGb1"), "3505085467659364085");
  assert.equal(mediaIdToCode("3505085467659364085"), "DCkkKl_OGb1");
  assert.equal(profileName("@Example.A"), "example.a");
  for (const bad of [
    "https://evil.example/@t/post/DCkkKl_OGb1",
    "https://www.threads.com.evil.example/t/DCkkKl_OGb1",
    "https://x@www.threads.com/t/DCkkKl_OGb1",
    "https://www.threads.com:8080/t/DCkkKl_OGb1",
    "https://www.threads.com/t/%2Fabc",
    "http://www.threads.com/t/DCkkKl_OGb1",
    "file:///etc/passwd",
    "https://127.0.0.1/t/DCkkKl_OGb1",
  ]) {
    assert.throws(() => parsePostRef(bad), errorCode("INVALID_INPUT"));
  }
  assert.equal(
    safeLink("https://example.com/x?access_token=sensitive"),
    undefined,
  );
  assert.equal(safeLink("https://user:password@example.com/x"), undefined);
});

test("normalizes web counts, media, text fragments, attachments, poll and spoilers", () => {
  const post = webPost(fixture("web-target").data.media)!;
  assert.equal(post.url, "https://www.threads.com/@sample/post/DCkkKl_OGb1");
  assert.equal(post.id, "threads:DCkkKl_OGb1");
  assert.equal(post.createdAt, "2024-11-19T23:26:10.000Z");
  assert.equal(post.counts?.likes, 0);
  assert.equal(post.counts?.reposts, undefined);
  assert.equal(post.counts?.views, undefined);
  assert.equal(post.poll?.options[0].votes, 0);
  assert.equal(post.poll?.totalVotes, undefined);
  assert.equal(post.author?.verified, false);
  assert.equal(post.spoiler?.text?.[0].start, "Hello 👋 ".length);
  assert.equal(post.media?.[1].spoiler, true);
  assert.equal(post.media?.[0].description, "An image");
  assert.deepEqual(post.textAttachments, ["Longer attached text."]);
  assert.equal(post.quotedPost?.id, "threads:DCoiUQmOHvp");
  assert.deepEqual(post.mentions, ["sample_friend"]);
});

test("normalizes the official page while preserving canonical IDs and hidden counts", () => {
  const raw = fixture("official-page").data[0];
  const post = officialPost(raw)!;
  assert.equal(post.hasReplies, false);
  assert.equal(post.counts, undefined);
  assert.equal(post.poll?.options[0].percentage, 0);
  assert.equal(post.id, "threads:DCkkKl_OGb1");
  assert.equal(officialPost({ ...raw, permalink: undefined }), undefined);
  assert.equal(officialPost({ ...raw, is_private: true }), undefined);
});

test("public reply snapshots only expose public records and retain nested links", () => {
  const target = webPost(fixture("web-target").data.media)!;
  const result = webReplies(fixture("web-replies"), target, { limit: 1 }, true);
  assert.equal(result.items[0].parent?.id, target.id);
  assert.equal(result.omitted, 1);
  assert.equal(result.upstreamMayHaveMore, true);
  const next = webReplies(
    fixture("web-replies"),
    target,
    { limit: 1, cursor: result.next },
    true,
  );
  assert.equal(next.items[0].parent?.upstreamId, "3506203235699948521");
  assert.equal(next.next, undefined);
  assert.equal(
    webReplies(fixture("web-replies"), target, { limit: 20 }, false).items
      .length,
    1,
  );
  const child = result.items[0];
  const context = {
    data: {
      media: {
        text_post_app_info: {
          is_reply: true,
          reply_level: 1,
          containing_thread: {
            posts: { edges: [{ node: fixture("web-target").data.media }] },
          },
        },
      },
    },
  };
  assert.equal(webAncestors(context, child).posts[0].id, target.id);
});

test("public provider reports private, deleted, ambiguous, and invalid upstream records separately", async () => {
  const reply = fixture("web-target");
  const fetcher: Transport = async (url, init) => {
    if (init?.method === "POST") return Response.json(reply);
    return webFixture()(url, init);
  };
  const provider = new PublicWebProvider(http(fetcher), true);
  const ref = parsePostRef("DCkkKl_OGb1");
  reply.data.media.user.text_post_app_is_private = true;
  await assert.rejects(provider.getPost(ref), errorCode("PRIVATE"));
  reply.data.media.user.text_post_app_is_private = false;
  reply.data.media.text_post_app_info.post_tombstone_info = {
    reason: "DELETED",
  };
  await assert.rejects(provider.getPost(ref), errorCode("DELETED"));
  const missing = new PublicWebProvider(
    http(async () => new Response(null, { status: 404 })),
    true,
  );
  await assert.rejects(missing.getPost(ref), errorCode("UNAVAILABLE"));
});

test("rejects cross-host redirects and locks the provider after a challenge", async () => {
  let count = 0;
  const upstream = http(async () => {
    count++;
    return new Response(null, {
      status: 302,
      headers: { location: "https://127.0.0.1/t/DCkkKl_OGb1" },
    });
  });
  const url = new URL("https://www.threads.com/t/DCkkKl_OGb1");
  await assert.rejects(
    upstream.request(url, {}, postRedirect("DCkkKl_OGb1")),
    errorCode("UPSTREAM_RESTRICTED"),
  );
  assert.equal(count, 1);
  const authUpstream = http(async () => {
    count++;
    return new Response(null, {
      status: 302,
      headers: { location: "/accounts/login/" },
    });
  });
  await assert.rejects(
    authUpstream.request(url, {}, postRedirect("DCkkKl_OGb1")),
    errorCode("UPSTREAM_RESTRICTED"),
  );
  await assert.rejects(
    authUpstream.request(url, {}, postRedirect("DCkkKl_OGb1")),
    errorCode("UPSTREAM_RESTRICTED"),
  );
  assert.equal(count, 2);
});

test("retries transient upstream failures and honors Retry-After without replay", async () => {
  let count = 0;
  const url = new URL("https://www.threads.com/");
  const upstream = http(
    async () => new Response(null, { status: ++count === 1 ? 502 : 200 }),
  );
  assert.equal((await upstream.request(url)).status, 200);
  assert.equal(count, 2);
  const limited = http(async () => {
    count++;
    return new Response(null, {
      status: 429,
      headers: { "retry-after": "23" },
    });
  });
  await assert.rejects(
    limited.request(url),
    (error: unknown) =>
      error instanceof ThreadsError && error.retryAfterSeconds === 23,
  );
  await assert.rejects(limited.request(url), errorCode("RATE_LIMITED"));
  assert.equal(count, 3);
});

test("limits upstream body size, elapsed time and concurrency", async () => {
  const url = new URL("https://www.threads.com/");
  const tooBig = new UpstreamHttp(
    { ...options, maxBytes: 3 },
    async () => new Response("1234"),
  );
  await assert.rejects(tooBig.request(url), errorCode("UPSTREAM_SCHEMA"));
  const tooSlow = new UpstreamHttp(
    { ...options, timeoutMs: 25, concurrency: 1 },
    async (_, init) =>
      new Promise<Response>((_, reject) =>
        init!.signal!.addEventListener("abort", () => reject(new Error()), {
          once: true,
        }),
      ),
  );
  const request = tooSlow.request(url);
  await assert.rejects(tooSlow.request(url), errorCode("BUSY"));
  const keepAlive = setTimeout(() => {}, 200);
  try {
    await assert.rejects(request, errorCode("TIMEOUT"));
  } finally {
    clearTimeout(keepAlive);
  }
});

test("official pagination reconstructs requests without following next URLs", async () => {
  const calls: URL[] = [];
  const provider = new OfficialProvider(
    http(async (input, init) => {
      const url = new URL(String(input));
      calls.push(url);
      assert.equal(
        new Headers(init?.headers).get("Authorization"),
        "Bearer test-meta-token",
      );
      const data = fixture("official-page");
      data.paging.next = "https://example.com/?access_token=test-meta-token";
      if (url.searchParams.has("after")) data.data = [];
      return Response.json(data);
    }),
    "v1.0",
    {
      token: "test-meta-token",
      scopes: ["threads_basic", "threads_keyword_search"],
    },
  );
  const first = await provider.searchPosts({
    query: "Example",
    sort: "latest",
    limit: 3,
    since: "2025-01-01",
  });
  assert.equal(first.next, "opaque-next");
  const second = await provider.searchPosts({
    query: "Example",
    sort: "latest",
    limit: 3,
    cursor: first.next,
  });
  assert.equal(second.items.length, 0);
  assert.equal(second.next, undefined);
  assert.equal(calls[0].origin, "https://graph.threads.com");
  assert.equal(calls[0].searchParams.get("search_type"), "RECENT");
  assert.equal(calls[0].searchParams.has("access_token"), false);
  assert.equal(calls[1].searchParams.get("after"), "opaque-next");
});

test("official permission failures are actionable and upstream response secrets stay internal", async () => {
  const credential = {
    token: "test-meta-token",
    scopes: ["threads_basic", "threads_keyword_search"],
  };
  const provider = new OfficialProvider(
    http(async () =>
      Response.json({ error: { code: 190, message: "test-meta-token" } }),
    ),
    "v1.0",
    credential,
  );
  await assert.rejects(
    provider.searchPosts({ query: "Example", sort: "latest", limit: 1 }),
    (error: unknown) =>
      error instanceof ThreadsError &&
      error.code === "UPSTREAM_AUTH" &&
      !error.message.includes("test-meta-token"),
  );
  await assert.rejects(
    provider.getUserPosts("sample", { limit: 1 }),
    errorCode("UPSTREAM_PERMISSION"),
  );
  const broken = new OfficialProvider(
    http(async () => Response.json({ data: "invalid" })),
    "v1.0",
    credential,
  );
  await assert.rejects(
    broken.searchPosts({ query: "Example", sort: "latest", limit: 1 }),
    errorCode("UPSTREAM_SCHEMA"),
  );
});

test("cache coalesces requests, expires results, evicts and does not cache errors", async () => {
  let time = 0,
    calls = 0;
  const cache = new Cache(100, 1, 10, () => time);
  const work = async () => ++calls;
  assert.deepEqual(
    await Promise.all([cache.get("a", work), cache.get("a", work)]),
    [1, 1],
  );
  time = 101;
  assert.equal(await cache.get("a", work), 2);
  await cache.get("b", work);
  assert.equal(await cache.get("a", work), 4);
  await assert.rejects(
    cache.get("failure", async () => {
      throw new Error("bad");
    }),
  );
  assert.equal(await cache.get("failure", work), 5);
});

test("encrypted cursors authenticate query, user and expiration; bucket refills", () => {
  let time = 100;
  const cursors = new Cursors(Buffer.alloc(32, 11), () => time);
  const signed = cursors.encode("internal-opaque", "user1:q");
  assert.equal(cursors.decode(signed, "user1:q"), "internal-opaque");
  assert.equal(signed.includes("internal-opaque"), false);
  assert.throws(
    () => cursors.decode(signed, "user2:q"),
    errorCode("INVALID_CURSOR"),
  );
  assert.throws(
    () => cursors.decode(signed + "!", "user1:q"),
    errorCode("INVALID_CURSOR"),
  );
  time += 900_000;
  assert.throws(
    () => cursors.decode(signed, "user1:q"),
    errorCode("INVALID_CURSOR"),
  );
  const limit = new RateLimit(2, 120, 2, () => time);
  assert.equal(limit.take("one"), 0);
  assert.equal(limit.take("one"), 0);
  assert.equal(limit.take("one"), 1);
  time += 500;
  assert.equal(limit.take("one"), 0);
});

test("Threads share URLs resolve using only allowlisted public redirects", async () => {
  const links: string[] = [];
  const provider = new PublicWebProvider(
    http(async (input, init) => {
      const url = new URL(String(input));
      links.push(url.href);
      if (url.pathname.startsWith("/share/")) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://threads.net/@sample/post/DCkkKl_OGb1?x=tracking",
          },
        });
      }
      return webFixture()(input, init);
    }),
    true,
  );
  const ref = parsePostRef("https://www.threads.com/share/Abc123q/");
  const post = await provider.getPost(ref);
  assert.equal(post.id, "threads:DCkkKl_OGb1");
  assert.ok(links.includes("https://threads.net/@sample/post/DCkkKl_OGb1"));
  assert.equal(
    links.some((link) => link.includes("tracking")),
    false,
  );
  const crossHost = new PublicWebProvider(
    http(
      async () =>
        new Response(null, {
          status: 302,
          headers: {
            Location: "https://evil.example/@sample/post/DCkkKl_OGb1",
          },
        }),
    ),
    true,
  );
  await assert.rejects(
    crossHost.getPost(ref),
    errorCode("UPSTREAM_RESTRICTED"),
  );
});

test("public timelines move from local result offsets to Meta's native cursor", async () => {
  const requests: string[] = [];
  const base = webFixture();
  const transport: Transport = async (input, init) => {
    const name = new Headers(init?.headers).get("X-FB-Friendly-Name");
    if (
      name === "BarcelonaProfileThreadsTabDirectQuery" ||
      name === "BarcelonaProfileThreadsTabRefetchableDirectQuery"
    ) {
      const vars = JSON.parse(
        (init?.body as URLSearchParams).get("variables")!,
      );
      requests.push(vars.after ?? "initial");
      const raw = fixture("web-target").data.media;
      const second = {
        ...raw,
        permalink: "https://www.threads.com/@sample/post/DCoiUQmOHvp",
        code: "DCoiUQmOHvp",
      };
      const third = {
        ...raw,
        permalink: "https://www.threads.com/@sample/post/DCmPQqaRPWa",
        code: "DCmPQqaRPWa",
      };
      const posts = vars.after ? [third] : [raw, second];
      return Response.json({
        data: {
          mediaData: {
            edges: posts.map((post) => ({
              node: { thread_items: [{ post }] },
            })),
            page_info: {
              has_next_page: !vars.after,
              end_cursor: vars.after ? null : "meta-native-cursor",
            },
          },
        },
      });
    }
    return base(input, init);
  };
  const provider = new PublicWebProvider(http(transport), true);
  const timeline = provider.getUserPosts!;
  const first = await timeline("sample", { limit: 1 });
  const second = await timeline("sample", { limit: 1, cursor: first.next });
  const third = await timeline("sample", { limit: 1, cursor: second.next });
  assert.deepEqual(
    [first, second, third].map((page) => page.items[0].shortcode),
    ["DCkkKl_OGb1", "DCoiUQmOHvp", "DCmPQqaRPWa"],
  );
  assert.deepEqual(requests, ["initial", "initial", "meta-native-cursor"]);
  assert.equal(third.next, undefined);
});

test("Graph IDs resolve through logged-out evidence without returning shared-token content", async () => {
  const raw = fixture("official-page").data[0];
  const provider = new OfficialProvider(
    http(async (input) => {
      assert.match(String(input), new RegExp(`/v1.0/${raw.id}\\?`));
      return Response.json({
        ...raw,
        text: "Available only through the Graph response",
      });
    }),
    "v1.0",
    { token: "test-meta-token", scopes: ["threads_basic"] },
    async (ref) => {
      assert.deepEqual(ref, { shortcode: "DCkkKl_OGb1", username: "sample" });
      return webPost(fixture("web-target").data.media)!;
    },
  );
  const post = await provider.getPost({ id: raw.id });
  assert.equal(post.source, "web");
  assert.equal(post.text, "Hello 👋 spoiler @sample_friend");
  const noWitness = new OfficialProvider(
    http(async () => Response.json(raw)),
    "v1.0",
    { token: "test-meta-token", scopes: ["threads_basic"] },
    async () => {
      throw new ThreadsError("PRIVATE", "Private");
    },
  );
  await assert.rejects(noWitness.getPost({ id: raw.id }), errorCode("PRIVATE"));
});
