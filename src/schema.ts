import * as z from "zod/v4";

const str = z.string();
const url = z.url({ protocol: /^https?$/ });
const int = z.number().int().nonnegative();
const bool = z.boolean();
const timestamp = z.iso.datetime();
const opt = <T extends z.ZodType>(schema: T) => schema.optional();
export const Author = z.object({
  username: str,
  userId: opt(str),
  displayName: opt(str),
  avatar: opt(url),
  verified: opt(bool),
});
export const Profile = Author.extend({
  url,
  bio: opt(str),
  followers: opt(int),
  following: opt(int),
  views: opt(int),
  private: opt(bool),
  federated: opt(bool),
  links: opt(z.array(z.object({ url, title: opt(str) }))),
});
export const PostReference = z.object({
  id: opt(str),
  upstreamId: opt(str),
  shortcode: opt(str),
  url: opt(url),
  author: opt(Author),
  text: opt(str),
  createdAt: opt(timestamp),
});
const Media = z.object({
  type: z.enum(["image", "video", "gif", "audio", "unknown"]),
  url: opt(url),
  previewUrl: opt(url),
  description: opt(str),
  position: int,
  width: opt(int),
  height: opt(int),
  spoiler: opt(bool),
});
const Span = z.object({ start: int, length: int });
const Counts = z.object({
  likes: opt(int),
  replies: opt(int),
  reposts: opt(int),
  quotes: opt(int),
  views: opt(int),
  shares: opt(int),
});
const Poll = z.object({
  id: opt(str),
  expiresAt: opt(timestamp),
  expired: opt(bool),
  totalVotes: opt(int),
  options: z.array(
    z.object({
      title: str,
      votes: opt(int),
      percentage: opt(z.number().min(0).max(100)),
    }),
  ),
});
export const CompactPost = z.object({
  id: str,
  shortcode: str,
  url,
  source: z.enum(["web", "official"]),
  completeness: z.enum(["record", "preview"]),
  author: opt(Author),
  text: opt(str),
  createdAt: opt(timestamp),
  counts: opt(Counts),
  parent: opt(PostReference),
  root: opt(PostReference),
  hasReplies: opt(bool),
  isReply: opt(bool),
  textTruncated: opt(bool),
});
export const Post = CompactPost.extend({
  upstreamId: opt(str),
  textAttachments: opt(z.array(str)),
  media: opt(z.array(Media)),
  mediaType: opt(str),
  quotedPost: opt(PostReference),
  repostedPost: opt(PostReference),
  topicTags: opt(z.array(str)),
  links: opt(z.array(url)),
  mentions: opt(z.array(str)),
  poll: opt(Poll),
  spoiler: opt(
    z.object({
      media: opt(bool),
      text: opt(z.array(Span)),
      attachment: opt(z.array(Span)),
    }),
  ),
});
export type Post = z.infer<typeof Post>;
export type Reference = z.infer<typeof PostReference>;
export type Profile = z.infer<typeof Profile>;
export type Media = z.infer<typeof Media>;
export type Span = z.infer<typeof Span>;
export type Poll = z.infer<typeof Poll>;
export type CompactPost = z.infer<typeof CompactPost>;

export function compact(post: Post): CompactPost {
  const text = post.text?.slice(0, 700);
  const formatted = CompactPost.parse({
    ...post,
    text,
    textTruncated: post.text !== text || undefined,
  });
  // Relationship previews carry full text in the full response only.
  for (const relation of [formatted.parent, formatted.root]) {
    if (relation) delete relation.text;
  }
  return formatted;
}

export function postId(code: string): string {
  return `threads:${code}`;
}
