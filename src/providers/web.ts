import { load } from "cheerio";
import { ThreadsError, unsupported } from "../errors.ts";
import {
  WEB_ORIGIN,
  codeToMediaId,
  mediaIdToCode,
  parsePostUrl,
  postURL,
  profileURL,
  webUrl,
} from "../identifiers.ts";
import type { PostRef } from "../identifiers.ts";
import { postId } from "../schema.ts";
import type { Post, Profile, Reference } from "../schema.ts";
import { object, safeLink, webPost, webProfile } from "./normalize.ts";
import type { Raw } from "./normalize.ts";
import { postRedirect, readJson } from "./http.ts";
import type { UpstreamHttp } from "./http.ts";
import { TARGET, targetVariables } from "./web-queries.ts";
import type { Page, PageInput, Provider, Thread } from "./types.ts";

type PageContext = {
  lsd?: string;
  preview?: Post;
  profile?: Profile;
  href: string;
  payloads: unknown[];
};
export type Query = { name: string; id: string; root?: string };

function publicIssue(raw: Raw): ThreadsError | undefined {
  const user = object(raw.user);
  const app = object(raw.text_post_app_info);
  const tombstone = object(app?.post_tombstone_info);
  if (
    user?.text_post_app_is_private === true ||
    raw.is_private === true ||
    app?.private_reply_partner
  ) {
    return new ThreadsError(
      "PRIVATE",
      "Threads marked this post or reply private.",
    );
  }
  if (tombstone?.reason === "DELETED")
    return new ThreadsError("DELETED", "Threads marked this post deleted.");
  if (
    app?.is_post_unavailable === true ||
    tombstone ||
    raw.is_internal_only === true ||
    raw.is_fb_only === true
  ) {
    return new ThreadsError(
      "UNAVAILABLE",
      "Threads marked this post unavailable.",
    );
  }
}

function postRef(post: Post): Reference {
  const { id, shortcode, upstreamId, url, author } = post;
  return { id, shortcode, upstreamId, url, author };
}

function inspectHtml(html: string, href: string): PageContext {
  const $ = load(html);
  const meta = (key: string) => $(`meta[property="${key}"]`).attr("content");
  const canonical =
    meta("og:url") ?? $('link[rel="canonical"]').attr("href") ?? "";
  const post = parsePostUrl(canonical);
  const text = meta("og:description");
  const heading = meta("og:title");
  const payloads: unknown[] = [];
  // Parse only inert JSON. Relay entries are tagged; ignore arbitrary nested authors.
  $('script[type="application/json"]').each((_, node) => {
    try {
      const value: unknown = JSON.parse($(node).text());
      const stack: unknown[] = [value];
      let visited = 0;
      while (stack.length && visited++ < 30_000) {
        const next = stack.pop();
        if (Array.isArray(next)) {
          if (
            next[0] === "RelayPrefetchedStreamCache" &&
            Array.isArray(next[3])
          ) {
            const result = object(object(next[3][1])?.__bbox)?.result;
            if (object(result)?.data) payloads.push(result);
          }
          for (const child of next)
            if (child && typeof child === "object") stack.push(child);
        } else {
          const record = object(next);
          if (record)
            for (const child of Object.values(record))
              if (child && typeof child === "object") stack.push(child);
        }
      }
    } catch {
      /* Individual scripts can have unrelated formats. */
    }
  });
  const preview =
    post?.username &&
    meta("og:type") === "article" &&
    (text !== undefined || heading)
      ? ({
          id: postId(post.shortcode),
          shortcode: post.shortcode,
          url: postURL(post.shortcode, post.username),
          author: {
            username: post.username,
            displayName: heading?.match(
              /^(.*?)\s+\(@[^)]+\) on Threads$/u,
            )?.[1],
          },
          text,
          source: "web",
          completeness: "preview",
        } satisfies Post)
      : undefined;
  const profile = payloads
    .map((data) => {
      const result = object(object(data)?.data);
      const account = object(
        result?.user ??
          result?.xdt_text_app_user ??
          result?.xdt_text_app_user_by_username,
      );
      return account ? webProfile(account) : undefined;
    })
    .find(
      (profile) =>
        profile &&
        new URL(href).pathname.toLowerCase().replace(/\/$/, "") ===
          `/@${profile.username}`,
    );
  return {
    href,
    preview,
    profile,
    payloads,
    lsd: html.match(/"LSD",\[\],\{"token":"([A-Za-z0-9_-]{5,128})"\}/)?.[1],
  };
}

export function directMedia(value: unknown): Raw | undefined {
  return object(object(object(value)?.data)?.media);
}

export function legacyThread(
  value: unknown,
  code: string,
  input: PageInput,
): Thread | undefined {
  const data = object(object(value)?.data);
  const connection = object(data?.data);
  if (!Array.isArray(connection?.edges)) return;
  const groups = connection.edges.map((edge) => {
    const thread = object(object(edge)?.node);
    if (!Array.isArray(thread?.thread_items))
      throw new ThreadsError(
        "UPSTREAM_SCHEMA",
        "Threads changed its conversation format.",
      );
    return thread.thread_items.map((item) => object(object(item)?.post));
  });
  const groupIndex = groups.findIndex((group) =>
    group.some((raw) => raw?.code === code),
  );
  if (groupIndex < 0) return;
  const group = groups[groupIndex];
  const postIndex = group.findIndex((raw) => raw?.code === code);
  const target = group[postIndex]!;
  const issue = publicIssue(target);
  if (issue) throw issue;
  const post = webPost(target);
  if (!post) return;
  const ancestors = group
    .slice(0, postIndex)
    .flatMap((raw) => (raw ? (webPost(raw) ?? []) : []));
  if (!post.parent && ancestors.length)
    post.parent = postRef(ancestors.at(-1)!);
  if (!post.root && ancestors.length) post.root = postRef(ancestors[0]);
  const candidates = [
    ...group.slice(postIndex + 1),
    ...groups.slice(groupIndex + 1).flat(),
  ];
  const seen = new Set([post.id, ...ancestors.map((item) => item.id)]);
  const replies = candidates.flatMap((raw) => {
    const item = raw ? webPost(raw) : undefined;
    if (!item || seen.has(item.id)) return [];
    seen.add(item.id);
    return [item];
  });
  const snapshot = replies.slice(0, input.limit);
  return {
    post,
    ancestors,
    replies: {
      items: snapshot,
      coverage: "visible_snapshot",
      omitted: candidates.length - snapshot.length,
    },
    warnings: [
      "The public web surface returned a conversation snapshot. Additional or restricted replies may exist.",
    ],
  };
}

export class PublicWebProvider implements Provider {
  readonly name = "web";
  constructor(
    private http: UpstreamHttp,
    private rich: boolean,
  ) {}

  async getPost(ref: PostRef): Promise<Post> {
    const { code, context } = await this.postContext(ref);
    const preloaded = context.payloads
      .map(directMedia)
      .find((raw) => raw?.code === code);
    const raw =
      preloaded ??
      (this.rich && context.lsd
        ? directMedia(
            await this.query(
              context,
              TARGET,
              targetVariables(codeToMediaId(code)),
            ),
          )
        : undefined);
    if (raw) {
      const issue = publicIssue(raw);
      if (issue) throw issue;
      const post = webPost(raw);
      if (post?.shortcode === code) return post;
      if (raw.code === code)
        throw new ThreadsError(
          "UPSTREAM_SCHEMA",
          "The post was identified but Threads changed its rich data format.",
        );
    }
    if (context.preview?.shortcode === code) return context.preview;
    throw new ThreadsError(
      "UNAVAILABLE",
      "Threads did not expose this post. It may be missing, deleted, private, or region-restricted.",
    );
  }

  async getThread(ref: PostRef, input: PageInput): Promise<Thread> {
    if (input.cursor)
      throw new ThreadsError(
        "INVALID_CURSOR",
        "This web conversation has no continuation cursor.",
      );
    const { code, context } = await this.postContext(ref);
    for (const value of context.payloads) {
      const snapshot = legacyThread(value, code, input);
      if (snapshot) return snapshot;
    }
    const post = await this.getPostFromContext(ref, code, context);
    if (post.hasReplies === false && !post.parent && !post.root) {
      return {
        post,
        replies: { items: [], coverage: "visible_snapshot" },
        warnings: [
          "Threads reports zero direct replies. Ancestry is unavailable.",
        ],
      };
    }
    return {
      post,
      warnings: [
        "The public web response did not include a reply list or verified ancestry.",
      ],
    };
  }

  private async getPostFromContext(
    ref: PostRef,
    code: string,
    context: PageContext,
  ): Promise<Post> {
    if (this.rich && context.lsd) {
      const media = directMedia(
        await this.query(context, TARGET, targetVariables(codeToMediaId(code))),
      );
      if (media) {
        const issue = publicIssue(media);
        if (issue) throw issue;
        const post = webPost(media);
        if (post?.shortcode === code) return post;
        throw new ThreadsError(
          "UPSTREAM_SCHEMA",
          "Threads returned a mismatched media object.",
        );
      }
    }
    if (context.preview?.shortcode === code) return context.preview;
    return this.getPost(ref);
  }

  async getReplies(ref: PostRef, input: PageInput): Promise<Page<Post>> {
    const result = await this.getThread(ref, input);
    return (
      result.replies ??
      unsupported(
        "Threads' public web response did not expose a reply list for this post.",
      )
    );
  }

  async getProfile(username: string): Promise<Profile> {
    const href = profileURL(username);
    const context = await this.page(
      href,
      (url) =>
        webUrl(url.href) !== undefined &&
        url.pathname.toLowerCase().replace(/\/$/, "") === `/@${username}`,
    );
    if (context.profile?.username === username) return context.profile;
    if (this.rich && context.lsd) {
      const name = "BarcelonaProfilePageFallbackQuery";
      const result = await this.query(
        context,
        { name, id: "28575850328713053", root: "user" },
        {
          username,
          __relay_internal__pv__BarcelonaIsLoggedInrelayprovider: false,
          __relay_internal__pv__BarcelonaMessagesHasLiveChatMessagingrelayprovider: false,
          __relay_internal__pv__BarcelonaHasEventBadgerelayprovider: false,
          __relay_internal__pv__BarcelonaShouldShowFediverseM1Featuresrelayprovider: false,
        },
      );
      const data = object(object(result)?.data);
      const raw = object(data?.user ?? data?.xdt_text_app_user_by_username);
      const profile = raw && webProfile(raw);
      if (profile?.username === username) return profile;
    }
    throw new ThreadsError(
      "UNAVAILABLE",
      "Threads did not return a confirmed public profile for that username.",
    );
  }

  private async postContext(ref: PostRef) {
    const code = "id" in ref ? mediaIdToCode(ref.id) : ref.shortcode;
    const href = postURL(code, "username" in ref ? ref.username : undefined);
    const context = await this.page(href, postRedirect(code));
    return { code, context };
  }

  private async page(
    href: string,
    redirects: (url: URL) => boolean,
  ): Promise<PageContext> {
    const result = await this.http.request(
      new URL(href),
      {
        headers: { Accept: "text/html", "Accept-Language": "en-US,en;q=0.9" },
      },
      redirects,
    );
    if (result.status === 401 || result.status === 403) this.http.restrict();
    if (result.status === 410)
      throw new ThreadsError(
        "DELETED",
        "Threads reports that this resource is gone.",
      );
    if (result.status === 404)
      throw new ThreadsError(
        "UNAVAILABLE",
        "Threads did not expose this resource. Its page does not distinguish missing, deleted and private content.",
      );
    if (result.status !== 200)
      throw new ThreadsError(
        "UPSTREAM_FAILURE",
        "Threads returned an unexpected web response.",
      );
    return inspectHtml(result.text, result.url.href);
  }

  async query(
    context: PageContext,
    query: Query,
    variables: Raw,
  ): Promise<unknown> {
    const lsd = context.lsd;
    if (!lsd)
      throw new ThreadsError(
        "UPSTREAM_SCHEMA",
        "Threads did not provide the public query context.",
      );
    const body = new URLSearchParams({
      __a: "1",
      __user: "0",
      __comet_req: "122",
      lsd,
      jazoest: `2${[...lsd].reduce((sum, char) => sum + char.charCodeAt(0), 0)}`,
      doc_id: query.id,
      fb_api_caller_class: "RelayModern",
      fb_api_req_friendly_name: query.name,
      variables: JSON.stringify(variables),
    });
    const result = await this.http.request(
      new URL("/api/graphql", WEB_ORIGIN),
      {
        method: "POST",
        body,
        headers: {
          Accept: "*/*",
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: WEB_ORIGIN,
          Referer: context.href,
          "X-FB-LSD": lsd,
          "X-FB-Friendly-Name": query.name,
          "X-IG-App-ID": "238260118697367",
          ...(query.root ? { "X-Root-Field-Name": query.root } : {}),
        },
      },
    );
    if ([401, 403].includes(result.status)) this.http.restrict();
    if (result.status !== 200)
      throw new ThreadsError(
        "UPSTREAM_FAILURE",
        "Threads rejected its anonymous web query.",
      );
    const value = readJson(result.text);
    const errors = object(value)?.errors;
    if (Array.isArray(errors) && errors.length) {
      const categories = errors.map((error) => object(error));
      if (
        categories.some((error) =>
          /(?:challenge|checkpoint|login required|access restricted)/i.test(
            `${error?.summary ?? ""} ${error?.message ?? ""}`,
          ),
        )
      )
        this.http.restrict();
      if (
        categories.some((error) =>
          /(?:rate limit|too many requests)/i.test(
            `${error?.summary ?? ""} ${error?.message ?? ""}`,
          ),
        )
      )
        this.http.cooldown(60);
      throw new ThreadsError(
        "UPSTREAM_SCHEMA",
        "Threads rejected or changed its anonymous web query.",
      );
    }
    if (!object(object(value)?.data))
      throw new ThreadsError(
        "UPSTREAM_SCHEMA",
        "Threads did not return a structured data object.",
      );
    return value;
  }
}

export { inspectHtml };
