import { createHash } from "node:crypto";
import { ThreadsError } from "../errors.ts";
import type { Post, Profile } from "../schema.ts";
import { object, webPost, webProfile } from "./normalize.ts";
import type { Page, PageInput } from "./types.ts";

function readEdges(value: unknown) {
  const result = object(object(object(value)?.data)?.searchResults);
  if (!Array.isArray(result?.edges))
    throw new ThreadsError(
      "UPSTREAM_SCHEMA",
      "Threads changed its public search response.",
    );
  return {
    edges: result.edges as unknown[],
    more: object(result.page_info)?.has_next_page === true,
  };
}

export function paginateSnapshot<T>(
  items: T[],
  input: PageInput,
  identity: (item: T) => string,
  omitted = 0,
): Page<T> {
  const unique = new Map(items.map((item) => [identity(item), item]));
  const data = [...unique.values()];
  const version = createHash("sha256")
    .update(JSON.stringify([...unique.keys()]))
    .digest("base64url")
    .slice(0, 16);
  let offset = 0;
  if (input.cursor) {
    const match = /^([0-9]{1,4}):([\w-]{16})$/.exec(input.cursor);
    if (!match || match[2] !== version || Number(match[1]) >= data.length) {
      throw new ThreadsError(
        "INVALID_CURSOR",
        "This public Threads snapshot changed. Start from the first page.",
      );
    }
    offset = Number(match[1]);
  }
  const next = offset + input.limit;
  return {
    items: data.slice(offset, next),
    next: next < data.length ? `${next}:${version}` : undefined,
    coverage: "visible_snapshot",
    omitted,
  };
}

export function searchPostPage(
  value: unknown,
  input: PageInput & {
    since?: string;
    until?: string;
    sort: "relevance" | "latest";
  },
): Page<Post> {
  const { edges, more } = readEdges(value);
  let understood = 0;
  const start = input.since ? Date.parse(input.since) : -Infinity;
  const end = input.until ? Date.parse(input.until) : Infinity;
  let omitted = 0;
  const posts = edges.flatMap((edge) => {
    const node = object(object(edge)?.node);
    const items = object(node?.thread)?.thread_items;
    if (!Array.isArray(items)) return [];
    understood++;
    return items.flatMap((item) => {
      const raw = object(object(item)?.post);
      const post = raw && webPost(raw);
      if (!post) {
        omitted++;
        return [];
      }
      if ((input.since || input.until) && !post.createdAt) {
        omitted++;
        return [];
      }
      const time = post.createdAt ? Date.parse(post.createdAt) : undefined;
      return time !== undefined && (time < start || time > end) ? [] : [post];
    });
  });
  if (edges.length && !understood)
    throw new ThreadsError(
      "UPSTREAM_SCHEMA",
      "Threads did not return recognized post search records.",
    );
  if (input.sort === "latest")
    posts.sort(
      (a, b) =>
        (Date.parse(b.createdAt ?? "") || 0) -
        (Date.parse(a.createdAt ?? "") || 0),
    );
  return {
    ...paginateSnapshot(posts, input, (post) => post.id, omitted),
    upstreamMayHaveMore: more,
  };
}

export function searchProfilePage(
  value: unknown,
  input: PageInput,
): Page<Profile> {
  const { edges, more } = readEdges(value);
  const profiles = edges.flatMap((edge) => {
    const raw = object(object(edge)?.node);
    return raw ? (webProfile(raw) ?? []) : [];
  });
  if (edges.length && !profiles.length)
    throw new ThreadsError(
      "UPSTREAM_SCHEMA",
      "Threads did not return recognized profile search records.",
    );
  return {
    ...paginateSnapshot(
      profiles,
      input,
      (profile) => profile.username,
      edges.length - profiles.length,
    ),
    upstreamMayHaveMore: more,
  };
}

function mediaInfo(value: unknown) {
  return object(object(object(object(value)?.data)?.media)?.text_post_app_info);
}

export function toReference(post: Post) {
  return {
    id: post.id,
    shortcode: post.shortcode,
    upstreamId: post.upstreamId,
    url: post.url,
    author: post.author,
  };
}

function connectionPosts(value: unknown): unknown[] {
  const edges = object(value)?.edges;
  return Array.isArray(edges) ? edges.map((edge) => object(edge)?.node) : [];
}

export function webAncestors(
  value: unknown,
  target: Post,
): { posts: Post[]; missing: boolean } {
  const info = mediaInfo(value);
  if (typeof info?.is_reply !== "boolean")
    throw new ThreadsError(
      "UPSTREAM_SCHEMA",
      "Threads did not identify this post's conversation position.",
    );
  if (!info.is_reply) return { posts: [], missing: false };
  const container = object(info.containing_thread);
  const raw = [
    ...connectionPosts(container?.rootPost),
    ...connectionPosts(container?.posts),
  ];
  const posts = [
    ...new Map(
      raw.flatMap((record) => {
        const data = object(record);
        const post = data && webPost(data);
        return post && post.id !== target.id ? [[post.id, post] as const] : [];
      }),
    ).values(),
  ];
  const depth =
    typeof info.reply_level === "number" ? info.reply_level : undefined;
  if (posts.length && depth !== undefined && depth === posts.length) {
    target.parent = { ...target.parent, ...toReference(posts.at(-1)!) };
    target.root = { ...target.root, ...toReference(posts[0]) };
  }
  return { posts, missing: depth === undefined || posts.length !== depth };
}

export function webReplies(
  value: unknown,
  target: Post,
  input: PageInput,
  nested: boolean,
): Page<Post> {
  const info = mediaInfo(value);
  const direct = object(info?.direct_replies);
  if (!Array.isArray(direct?.edges))
    throw new ThreadsError(
      "UPSTREAM_SCHEMA",
      "Threads did not return a recognized reply list.",
    );
  const pinned = connectionPosts(info?.pinned_replies);
  const groups = [
    object(info?.self_thread),
    ...pinned.map(object),
    ...connectionPosts(direct).map(object),
  ];
  let omitted = 0;
  const replies = groups.flatMap((group) => {
    const entries = connectionPosts(group?.posts);
    return (nested ? entries : entries.slice(0, 1)).flatMap((entry, index) => {
      const data = object(entry);
      const post = data && webPost(data);
      if (!post) {
        omitted++;
        return [];
      }
      if (post.id === target.id) return [];
      if (index === 0) post.parent ??= toReference(target);
      if (!post.root)
        post.root =
          target.root ??
          (target.isReply === false ? toReference(target) : undefined);
      return [post];
    });
  });
  if (
    direct.edges.length &&
    !groups.some((group) => Array.isArray(object(group?.posts)?.edges))
  ) {
    throw new ThreadsError(
      "UPSTREAM_SCHEMA",
      "Threads changed its public reply records.",
    );
  }
  const page = paginateSnapshot(replies, input, (post) => post.id, omitted);
  return {
    ...page,
    upstreamMayHaveMore:
      object(direct.page_info)?.has_next_page === true ||
      info?.has_unavailable_replies === true,
  };
}

export function webTimeline(
  value: unknown,
  username: string,
  input: PageInput,
): { page: Page<Post>; after?: string } {
  const media = object(object(object(value)?.data)?.mediaData);
  if (!Array.isArray(media?.edges))
    throw new ThreadsError(
      "UPSTREAM_SCHEMA",
      "Threads did not return a recognized profile timeline.",
    );
  const posts = connectionPosts(media).flatMap((entry) => {
    const items = object(entry)?.thread_items;
    return Array.isArray(items)
      ? items.flatMap((item) => {
          const raw = object(object(item)?.post);
          const post = raw && webPost(raw);
          return post?.author?.username === username ? [post] : [];
        })
      : [];
  });
  if (
    media.edges.length &&
    !connectionPosts(media).some((entry) =>
      Array.isArray(object(entry)?.thread_items),
    )
  ) {
    throw new ThreadsError(
      "UPSTREAM_SCHEMA",
      "Threads changed its public timeline records.",
    );
  }
  const info = object(media.page_info);
  const more = info?.has_next_page === true;
  const end = info?.end_cursor;
  return {
    page: {
      ...paginateSnapshot(posts, input, (post) => post.id),
      upstreamMayHaveMore: more,
    },
    after:
      more &&
      typeof end === "string" &&
      end.length > 0 &&
      end.length <= 2000 &&
      !end.includes("|")
        ? end
        : undefined,
  };
}
