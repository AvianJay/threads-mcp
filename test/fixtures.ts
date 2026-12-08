import { readFileSync } from "node:fs";
import type { Transport } from "../src/providers/http.ts";
import { object } from "../src/providers/normalize.ts";
export function fixture(name: string) {
  return JSON.parse(readFileSync(`test/fixtures/${name}.json`, "utf8"));
}

export function webFixture(): Transport {
  const raw = fixture("web-target").data.media;
  const profile = {
    username: "sample",
    pk: "63082166531",
    full_name: "Example Author",
    follower_count: 0,
    text_post_app_is_private: false,
  };
  const page_info = { end_cursor: null, has_next_page: false };
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (init?.method !== "POST")
      return new Response(
        `<script type="application/json">{"define":[["LSD",[],{"token":"sample-context"}]]}</script>`,
      );
    const name = new Headers(init.headers).get("X-FB-Friendly-Name");
    const vars = JSON.parse((init.body as URLSearchParams).get("variables")!);
    if (name === "BarcelonaPostPageTargetQuery")
      return Response.json(fixture("web-target"));
    if (name === "BarcelonaPostPageDownwardQuery")
      return Response.json(fixture("web-replies"));
    if (name === "BarcelonaPostPageUpwardQuery")
      return Response.json({
        data: { media: { text_post_app_info: { is_reply: false } } },
      });
    if (name === "BarcelonaProfilePageFallbackQuery")
      return Response.json({
        data: { user: { ...profile, username: vars.username } },
      });
    const second = {
      ...raw,
      code: "DCoiUQmOHvp",
      permalink: "https://www.threads.com/@sample/post/DCoiUQmOHvp",
    };
    const edges = [raw, second].map((post) => ({
      node: { thread: { thread_items: [{ post }] }, thread_items: [{ post }] },
    }));
    if (name === "BarcelonaSearchResultsQuery")
      return Response.json({ data: { searchResults: { edges, page_info } } });
    if (name === "BarcelonaProfileThreadsTabDirectQuery")
      return Response.json({ data: { mediaData: { edges, page_info } } });
    if (name === "BarcelonaSearchUserResultsQuery")
      return Response.json({
        data: { searchResults: { edges: [{ node: profile }], page_info } },
      });
    throw new Error(`Unexpected mock call: ${object(vars)?.postID ?? name}`);
  };
}
