import { Cache, Cursors } from "./control.ts";
import { ThreadsError, unsupported } from "./errors.ts";
import type { Config } from "./config.ts";
import type { Principal } from "./auth/mcp.ts";
import type { PostRef } from "./identifiers.ts";
import type { Post, Profile } from "./schema.ts";
import { UpstreamHttp } from "./providers/http.ts";
import type { Transport } from "./providers/http.ts";
import { OfficialProvider } from "./providers/official.ts";
import { PublicWebProvider } from "./providers/web.ts";
import type {
  Page,
  PageInput,
  Provider,
  SearchInput,
  Thread,
} from "./providers/types.ts";

type Official = Provider & { has(scope: string): boolean };
type CredentialProviders = { discovery?: Official; delegated?: Official };
type PageResult<T> = Omit<Page<T>, "next"> & { nextCursor?: string };

export class ThreadsService {
  constructor(
    private cache: Cache,
    private cursors: Cursors,
    private web?: Provider,
    private shared?: Official,
    private delegates = new Map<string, Official>(),
  ) {}

  for(principal: Principal) {
    const delegated = principal.subject
      ? this.delegates.get(principal.subject)
      : undefined;
    const discovery = delegated ?? this.shared;
    return new Research(principal, this.cache, this.cursors, this.web, {
      discovery,
      delegated,
    });
  }
}

export class Research {
  constructor(
    private principal: Principal,
    private cache: Cache,
    private cursors: Cursors,
    private web: Provider | undefined,
    private official: CredentialProviders,
  ) {}

  capabilities() {
    const { discovery, delegated } = this.official;
    return {
      anonymousWeb: this.web !== undefined,
      official: {
        keywordSearchConfigured:
          discovery?.has("threads_keyword_search") ?? false,
        profileDiscoveryConfigured:
          discovery?.has("threads_profile_discovery") ?? false,
        delegatedRepliesConfigured: Boolean(
          this.web && delegated?.has("threads_read_replies"),
        ),
      },
      tools: {
        search_posts: Boolean(
          discovery?.has("threads_keyword_search") || this.web?.searchPosts,
        ),
        search_profiles: Boolean(
          discovery?.has("threads_profile_discovery") ||
          this.web?.searchProfiles ||
          this.web?.getProfile,
        ),
        get_post: Boolean(this.web?.getPost),
        get_profile: Boolean(
          discovery?.has("threads_profile_discovery") || this.web?.getProfile,
        ),
        get_user_posts: Boolean(
          discovery?.has("threads_profile_discovery") || this.web?.getUserPosts,
        ),
        get_user_replies: Boolean(
          this.web?.getUserReplies ||
          (this.web && delegated?.has("threads_read_replies")),
        ),
        get_thread: Boolean(this.web?.getThread),
        get_replies: Boolean(this.web?.getReplies),
        get_quotes: Boolean(this.web?.getQuotes),
        get_trending: false,
      },
      note: "Configured Meta grants may still require app review, advanced access, or ownership. Public web availability varies by post.",
    };
  }

  searchPosts(input: SearchInput): Promise<PageResult<Post>> {
    if (
      input.since &&
      input.until &&
      Date.parse(input.since) >= Date.parse(input.until)
    ) {
      throw new ThreadsError(
        "INVALID_INPUT",
        "The since filter must be earlier than until.",
      );
    }
    if (input.until && Date.parse(input.until) > Date.now()) {
      throw new ThreadsError(
        "INVALID_INPUT",
        "The until filter cannot be in the future.",
      );
    }
    const { discovery } = this.official;
    const provider = discovery?.has("threads_keyword_search")
      ? discovery
      : this.web;
    if (!provider?.searchPosts)
      unsupported(
        "Keyword search requires a Threads access token with the approved threads_keyword_search scope.",
      );
    return this.page("search_posts", provider, input, (paging) =>
      provider.searchPosts!({ ...input, ...paging }),
    );
  }

  searchProfiles(
    query: string,
    input: PageInput,
  ): Promise<PageResult<Profile> & { mode: "search" | "exact_username" }> {
    if (this.web?.searchProfiles) {
      const web = this.web;
      return this.page(`search_profiles:${query}`, web, input, (paging) =>
        web.searchProfiles!(query, paging),
      ).then((page) => ({ ...page, mode: "search" }));
    }
    if (!/^@?[a-z0-9._]{1,30}$/i.test(query))
      unsupported(
        "The configured providers only support exact username lookup for profiles.",
      );
    if (input.cursor)
      throw new ThreadsError(
        "INVALID_CURSOR",
        "Exact profile lookup has no continuation cursor.",
      );
    return this.getProfile(query.replace(/^@/, "").toLowerCase()).then(
      (profile) => ({
        items: [profile],
        coverage: "visible_snapshot",
        mode: "exact_username",
      }),
    );
  }

  getPost(ref: PostRef): Promise<Post> {
    const provider = this.web;
    if (!provider?.getPost)
      unsupported(
        "Direct post retrieval requires the logged-out Threads web provider.",
      );
    return this.cached(provider, "post", ref, async () => {
      try {
        return await provider.getPost!(ref);
      } catch (error) {
        const official = this.official.discovery;
        if (
          !("id" in ref) ||
          !official?.getPost ||
          !official.has("threads_basic") ||
          !(error instanceof ThreadsError) ||
          !["UNAVAILABLE", "NOT_FOUND"].includes(error.code)
        )
          throw error;
        return official.getPost(ref);
      }
    });
  }

  getProfile(username: string): Promise<Profile> {
    const { discovery } = this.official;
    const provider = discovery?.has("threads_profile_discovery")
      ? discovery
      : this.web;
    if (!provider?.getProfile)
      unsupported(
        "Profile lookup requires the web provider or the official threads_profile_discovery scope.",
      );
    return this.cached(provider, "profile", username, () =>
      provider.getProfile!(username),
    );
  }

  getUserPosts(username: string, input: PageInput): Promise<PageResult<Post>> {
    const { discovery } = this.official;
    const provider = discovery?.has("threads_profile_discovery")
      ? discovery
      : this.web;
    if (!provider?.getUserPosts)
      unsupported(
        "Profile timelines require an approved threads_profile_discovery grant.",
      );
    return this.page(`user_posts:${username}`, provider, input, (paging) =>
      provider.getUserPosts!(username, paging),
    );
  }

  getUserReplies(
    username: string,
    input: PageInput,
  ): Promise<PageResult<Post>> {
    const { delegated } = this.official;
    const provider =
      delegated?.has("threads_read_replies") && this.web ? delegated : this.web;
    if (!provider?.getUserReplies)
      unsupported(
        "User reply history is unavailable without a matching delegated Threads account.",
      );
    return this.page(`user_replies:${username}`, provider, input, (paging) =>
      provider.getUserReplies!(username, paging),
    );
  }

  getReplies(ref: PostRef, input: PageInput): Promise<PageResult<Post>> {
    const { delegated } = this.official;
    const provider =
      delegated?.has("threads_read_replies") && this.web ? delegated : this.web;
    if (!provider?.getReplies)
      unsupported("No provider can retrieve replies for this post.");
    return this.page(
      `replies:${JSON.stringify(ref)}`,
      provider,
      input,
      (paging) => provider.getReplies!(ref, paging),
    );
  }

  async getThread(
    ref: PostRef,
    input: PageInput,
  ): Promise<Omit<Thread, "replies"> & { replies?: PageResult<Post> }> {
    const { delegated } = this.official;
    const provider =
      delegated?.has("threads_read_replies") && this.web ? delegated : this.web;
    if (!provider?.getThread)
      unsupported("No provider can retrieve this conversation.");
    const scope = this.scope(provider, `thread:${JSON.stringify(ref)}`, input);
    const cursor = input.cursor
      ? this.cursors.decode(input.cursor, scope)
      : undefined;
    const thread = await this.cached(
      provider,
      "thread",
      { ref, limit: input.limit, cursor },
      () => provider.getThread!(ref, { ...input, cursor }),
    );
    return {
      ...thread,
      replies: thread.replies && this.wrap(thread.replies, scope),
    };
  }

  getQuotes(ref: PostRef, input: PageInput): Promise<PageResult<Post>> {
    const web = this.web;
    if (!web?.getQuotes)
      unsupported(
        "No configured provider exposes the public list of posts quoting this post.",
      );
    return this.page(`quotes:${JSON.stringify(ref)}`, web, input, (paging) =>
      web.getQuotes!(ref, paging),
    );
  }

  private scope(provider: Provider, action: string, input: PageInput): string {
    const { cursor: _cursor, ...query } = input;
    return JSON.stringify([this.principal.key, provider.name, action, query]);
  }

  private async page<T>(
    action: string,
    provider: Provider,
    input: PageInput,
    read: (input: PageInput) => Promise<Page<T>>,
  ): Promise<PageResult<T>> {
    const scope = this.scope(provider, action, input);
    const cursor = input.cursor
      ? this.cursors.decode(input.cursor, scope)
      : undefined;
    const result = await this.cache.get(JSON.stringify([scope, cursor]), () =>
      read({ limit: input.limit, cursor }),
    );
    return this.wrap(result, scope);
  }

  private wrap<T>({ next, ...page }: Page<T>, scope: string): PageResult<T> {
    return { ...page, nextCursor: next && this.cursors.encode(next, scope) };
  }

  private cached<T>(
    provider: Provider,
    name: string,
    parameters: unknown,
    read: () => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify([
      this.principal.key,
      provider.name,
      name,
      parameters,
    ]);
    return this.cache.get(key, read);
  }
}

export function buildService(
  config: Config,
  transport?: Transport,
): ThreadsService {
  const options = {
    timeoutMs: config.THREADS_TIMEOUT_MS,
    retries: config.THREADS_RETRIES,
    concurrency: config.THREADS_CONCURRENCY,
  };
  const web = config.THREADS_WEB_ENABLED
    ? new PublicWebProvider(
        new UpstreamHttp(
          { ...options, requestsPerMinute: config.THREADS_WEB_RPM },
          transport,
        ),
        config.THREADS_WEB_RICH,
      )
    : undefined;
  const witness = web ? web.getPost.bind(web) : undefined;
  const create = (grant: NonNullable<Config["shared"]>) =>
    new OfficialProvider(
      new UpstreamHttp(
        { ...options, requestsPerMinute: config.THREADS_OFFICIAL_RPM },
        transport,
      ),
      config.THREADS_GRAPH_VERSION,
      grant,
      witness,
    );
  const users = new Map(
    [...config.userGrants].map(([subject, grant]) => [subject, create(grant)]),
  );
  return new ThreadsService(
    new Cache(config.CACHE_TTL_SECONDS * 1000, config.CACHE_MAX_ENTRIES),
    new Cursors(config.cursorKey),
    web,
    config.shared ? create(config.shared) : undefined,
    users,
  );
}
