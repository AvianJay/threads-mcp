import * as z from "zod/v4";
import { ThreadsError, unsupported } from "../errors.ts";
import { codeToMediaId } from "../identifiers.ts";
import type { PostRef } from "../identifiers.ts";
import type { Post, Profile } from "../schema.ts";
import { object, officialPost, officialProfile } from "./normalize.ts";
import type { Raw } from "./normalize.ts";
import { readJson } from "./http.ts";
import type { UpstreamHttp } from "./http.ts";
import type {
  Page,
  PageInput,
  Provider,
  SearchInput,
  Thread,
} from "./types.ts";

export type Grant = { token: string; scopes: string[] };
const CORE =
  "id,media_type,media_url,permalink,username,text,timestamp,shortcode,thumbnail_url,children,is_quote_post,quoted_post,has_replies";
const RICH =
  CORE.replace(
    "children,",
    "children{id,media_type,media_url,thumbnail_url,alt_text},",
  ) +
  ",owner,gif_url,reposted_post,alt_text,link_attachment_url,topic_tag,is_verified,profile_picture_url,is_spoiler_media,text_entities,text_attachment,poll_attachment{option_a,option_b,option_c,option_d,option_a_votes_percentage,option_b_votes_percentage,option_c_votes_percentage,option_d_votes_percentage,expiration_timestamp}";
const RELATION = ",root_post,replied_to,is_reply";
const PageResponse = z.object({
  data: z.array(z.unknown()),
  paging: z
    .object({
      next: z.string().optional(),
      cursors: z.object({ after: z.string().max(2000).optional() }).optional(),
    })
    .optional(),
});

export class OfficialProvider implements Provider {
  readonly name = "official";
  private begin = "https://graph.threads.com";

  constructor(
    private http: UpstreamHttp,
    private version: string,
    private grant: Grant,
    private verifyPublic?: (ref: PostRef) => Promise<Post>,
  ) {}

  has(scope: string): boolean {
    return (
      this.grant.scopes.includes("threads_basic") &&
      this.grant.scopes.includes(scope)
    );
  }

  async searchPosts(input: SearchInput): Promise<Page<Post>> {
    this.require("threads_keyword_search");
    return this.posts("keyword_search", input, {
      q: input.query,
      search_type: input.sort === "latest" ? "RECENT" : "TOP",
      since: input.since,
      until: input.until,
    });
  }

  async getProfile(username: string): Promise<Profile> {
    this.require("threads_profile_discovery");
    const raw = object(await this.get("profile_lookup", { username }));
    const account = object(raw?.data) ?? raw;
    const profile = account && officialProfile(account);
    if (profile?.private)
      throw new ThreadsError("PRIVATE", "Threads marked this profile private.");
    if (!profile || profile.username !== username)
      throw new ThreadsError(
        "UPSTREAM_SCHEMA",
        "Threads did not return the requested profile.",
      );
    return profile;
  }

  async getUserPosts(username: string, input: PageInput): Promise<Page<Post>> {
    this.require("threads_profile_discovery");
    const page = await this.posts("profile_posts", input, { username });
    if (page.items.some((post) => post.author?.username !== username)) {
      throw new ThreadsError(
        "UPSTREAM_SCHEMA",
        "Threads returned an unexpected author for the public profile timeline.",
      );
    }
    return page;
  }

  // Authenticated media and replies must have independent logged-out evidence.
  async getPost(ref: PostRef): Promise<Post> {
    this.require("threads_basic");
    // Graph object IDs can differ from the public web media ID. Resolve the ID,
    // then use its canonical URL to find independently public content.
    if ("id" in ref) {
      const raw = object(await this.withFields(ref.id, {}, ""));
      const post = raw && raw.id === ref.id ? officialPost(raw) : undefined;
      if (!post)
        throw new ThreadsError(
          "UNAVAILABLE",
          "Meta did not return a public canonical URL for that ID.",
        );
      return this.witness({
        shortcode: post.shortcode,
        username: post.author?.username,
      });
    }
    const witness = await this.witness(ref);
    return witness;
  }

  async getReplies(ref: PostRef, input: PageInput): Promise<Page<Post>> {
    const { replies } = await this.conversation(ref, input, "replies");
    return replies!;
  }

  async getThread(ref: PostRef, input: PageInput): Promise<Thread> {
    return this.conversation(ref, input, "conversation");
  }

  async getUserReplies(
    username: string,
    input: PageInput,
  ): Promise<Page<Post>> {
    this.require("threads_read_replies");
    const raw = object(await this.get("me", { fields: "username" }));
    if (typeof raw?.username !== "string")
      throw new ThreadsError(
        "UPSTREAM_SCHEMA",
        "Threads did not identify the delegated account.",
      );
    if (raw.username.toLowerCase() !== username)
      unsupported(
        "The official user-replies endpoint only exposes the delegated account's replies.",
      );
    const page = await this.posts("me/replies", input, {}, RELATION);
    return this.verifyReplies(page);
  }

  private async conversation(
    ref: PostRef,
    input: PageInput,
    edge: "replies" | "conversation",
  ): Promise<Thread> {
    this.require("threads_read_replies");
    const post = await this.witness(ref);
    const page = await this.posts(
      `${this.graphId(ref, post)}/${edge}`,
      input,
      {},
      RELATION,
    );
    const replies = await this.verifyReplies(page);
    const ancestors: Post[] = [];
    const warnings = [
      "Meta may restrict this reply list to posts managed by the delegated Threads account.",
    ];
    if (edge === "conversation" && !input.cursor) {
      const seen = new Set([post.id]);
      let parent = post.parent;
      for (let depth = 0; parent && depth < 3; depth++) {
        const next = parent.shortcode
          ? { shortcode: parent.shortcode }
          : parent.upstreamId && /^\d{1,24}$/.test(parent.upstreamId)
            ? { id: parent.upstreamId }
            : undefined;
        if (!next) break;
        try {
          const ancestor = await this.witness(next);
          if (seen.has(ancestor.id)) break;
          seen.add(ancestor.id);
          ancestors.unshift(ancestor);
          parent = ancestor.parent;
        } catch (error) {
          if (
            !(error instanceof ThreadsError) ||
            !["PRIVATE", "DELETED", "UNAVAILABLE", "NOT_FOUND"].includes(
              error.code,
            )
          )
            throw error;
          break;
        }
      }
      if (parent)
        warnings.push(
          "Some ancestor posts could not be confirmed publicly or exceeded the traversal limit.",
        );
    }
    return {
      post,
      replies,
      ancestors: ancestors.length ? ancestors : undefined,
      warnings,
    };
  }

  private async verifyReplies(page: Page<Post>): Promise<Page<Post>> {
    const items: Post[] = [];
    for (let index = 0; index < page.items.length; index += 2) {
      const batch = await Promise.all(
        page.items.slice(index, index + 2).map(async (post) => {
          try {
            const visible = await this.witness({
              shortcode: post.shortcode,
              username: post.author?.username,
            });
            if (visible.id === post.id && visible.completeness === "record") {
              // Keep only the text/media that the logged-out surface actually published.
              return {
                ...visible,
                parent: visible.parent ?? post.parent,
                root: visible.root ?? post.root,
              };
            }
          } catch (error) {
            if (
              !(error instanceof ThreadsError) ||
              !["PRIVATE", "DELETED", "UNAVAILABLE", "NOT_FOUND"].includes(
                error.code,
              )
            )
              throw error;
          }
        }),
      );
      for (const item of batch) if (item) items.push(item);
    }
    return {
      ...page,
      items,
      omitted: (page.omitted ?? 0) + page.items.length - items.length,
    };
  }

  private graphId(ref: PostRef, post: Post): string {
    return "id" in ref
      ? ref.id
      : post.upstreamId && /^\d{1,24}$/.test(post.upstreamId)
        ? post.upstreamId
        : codeToMediaId(post.shortcode);
  }

  private async witness(ref: PostRef): Promise<Post> {
    if (!this.verifyPublic)
      unsupported(
        "This operation needs the logged-out web provider to verify public visibility.",
      );
    return this.verifyPublic(ref);
  }

  private require(scope: string): void {
    if (!this.has(scope))
      throw new ThreadsError(
        "UPSTREAM_PERMISSION",
        `Configure a Threads user grant with threads_basic and ${scope}.`,
      );
  }

  private async posts(
    path: string,
    input: PageInput,
    extra: Record<string, string | undefined>,
    relation = "",
  ): Promise<Page<Post>> {
    const parsed = PageResponse.safeParse(
      await this.withFields(
        path,
        { ...extra, limit: String(input.limit), after: input.cursor },
        relation,
      ),
    );
    if (!parsed.success)
      throw new ThreadsError(
        "UPSTREAM_SCHEMA",
        "Threads changed its paginated response.",
      );
    const { data, paging } = parsed.data;
    if (
      data.length &&
      data.every((raw) => !object(raw) || typeof object(raw)?.id !== "string")
    ) {
      throw new ThreadsError(
        "UPSTREAM_SCHEMA",
        "Threads returned unrecognized post records.",
      );
    }
    const unique = new Map<string, Post>();
    for (const item of data) {
      const raw = object(item);
      const post = raw && officialPost(raw);
      if (post) unique.set(post.id, post);
    }
    // Meta often emits a cursor without a next link. Rebuild the next request
    // locally and never follow an upstream URL containing an access token.
    const after = paging?.cursors?.after;
    const next =
      after && after !== input.cursor && data.length > 0 ? after : undefined;
    return {
      items: [...unique.values()],
      next,
      coverage: "upstream",
      omitted: data.length - unique.size,
    };
  }

  private async withFields(
    path: string,
    params: Record<string, string | undefined>,
    relation: string,
  ): Promise<unknown> {
    try {
      return await this.get(path, { ...params, fields: RICH + relation });
    } catch (error) {
      if (!(error instanceof FieldsError)) throw error;
      return this.get(path, { ...params, fields: CORE + relation });
    }
  }

  private async get(
    path: string,
    params: Record<string, string | undefined>,
  ): Promise<unknown> {
    const url = new URL(`/${this.version}/${path}`, this.begin);
    for (const [key, value] of Object.entries(params))
      if (value !== undefined) url.searchParams.set(key, value);
    const response = await this.http.request(url, {
      headers: {
        Authorization: `Bearer ${this.grant.token}`,
        Accept: "application/json",
      },
    });
    if (response.status === 401)
      throw new ThreadsError(
        "UPSTREAM_AUTH",
        "Meta rejected the Threads access token. Replace or refresh it.",
      );
    if (response.status === 410)
      throw new ThreadsError(
        "DELETED",
        "Meta reports that this resource is gone.",
      );
    let payload: unknown;
    try {
      payload = readJson(response.text);
    } catch (error) {
      if (response.status === 403) this.http.restrict();
      throw error;
    }
    const error = object(object(payload)?.error);
    if (!error && response.status === 403) this.http.restrict();
    if (error) {
      const code = error.code;
      const subcode = error.error_subcode;
      const message = String(error.message ?? "");
      if (subcode === 459 || /challenge|checkpoint/i.test(message))
        this.http.restrict();
      if ([4, 17, 32, 613, 80002, 80018].includes(Number(code)))
        this.http.cooldown(60);
      if (code === 190 || code === 102)
        throw new ThreadsError(
          "UPSTREAM_AUTH",
          "Meta rejected the Threads access token. Replace or refresh it.",
        );
      if (
        code === 100 &&
        /(?:nonexisting|unknown|non-existent) field/i.test(message)
      )
        throw new FieldsError();
      if (subcode === 33 || response.status === 404)
        throw new ThreadsError(
          "UNAVAILABLE",
          "Meta could not load this object and did not distinguish deletion, privacy and missing permissions.",
        );
      if (
        code === 10 ||
        (typeof code === "number" && code >= 200 && code <= 299) ||
        response.status === 403
      ) {
        throw new ThreadsError(
          "UPSTREAM_PERMISSION",
          "Meta denied the required Threads permission or advanced access for this operation.",
        );
      }
      throw new ThreadsError(
        "UPSTREAM_FAILURE",
        "Meta rejected the Threads API request.",
      );
    }
    if (response.status === 404)
      throw new ThreadsError("NOT_FOUND", "Meta did not find that resource.");
    if (response.status !== 200 || !object(payload))
      throw new ThreadsError(
        "UPSTREAM_SCHEMA",
        "Meta did not return the expected Threads object.",
      );
    return payload;
  }
}

class FieldsError extends ThreadsError {
  constructor() {
    super("UPSTREAM_SCHEMA", "Meta rejected a Threads field selection.");
  }
}
