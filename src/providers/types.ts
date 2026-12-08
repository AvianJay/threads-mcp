import type { PostRef } from "../identifiers.ts";
import type { Post, Profile } from "../schema.ts";

export type PageInput = { limit: number; cursor?: string };
export type SearchInput = PageInput & {
  query: string;
  sort: "relevance" | "latest";
  since?: string;
  until?: string;
};
export type Page<T> = {
  items: T[];
  next?: string;
  coverage: "upstream" | "visible_snapshot";
  omitted?: number;
  upstreamMayHaveMore?: boolean;
};
export type Thread = {
  post: Post;
  ancestors?: Post[];
  replies?: Page<Post>;
  warnings: string[];
};

export interface Provider {
  readonly name: string;
  getPost?(ref: PostRef): Promise<Post>;
  getProfile?(username: string): Promise<Profile>;
  searchPosts?(input: SearchInput): Promise<Page<Post>>;
  searchProfiles?(query: string, input: PageInput): Promise<Page<Profile>>;
  getUserPosts?(username: string, input: PageInput): Promise<Page<Post>>;
  getUserReplies?(username: string, input: PageInput): Promise<Page<Post>>;
  getReplies?(ref: PostRef, input: PageInput): Promise<Page<Post>>;
  getThread?(ref: PostRef, input: PageInput): Promise<Thread>;
  getQuotes?(ref: PostRef, input: PageInput): Promise<Page<Post>>;
}
