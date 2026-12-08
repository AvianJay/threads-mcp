import {
  NUMERIC_ID,
  SHORTCODE,
  USERNAME,
  parsePostUrl,
  postURL,
  profileURL,
} from "../identifiers.ts";
import { Post, Profile, postId } from "../schema.ts";
import type { Media, Poll, Reference, Span } from "../schema.ts";

export type Raw = Record<string, unknown>;
export function object(value: unknown): Raw | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Raw)
    : undefined;
}
const list = (value: unknown): unknown[] | undefined =>
  Array.isArray(value) ? value : undefined;
const str = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const bool = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;
const identity = (value: unknown): string | undefined =>
  str(value) ?? (Number.isSafeInteger(value) ? String(value) : undefined);
const validName = (value: unknown) =>
  typeof value === "string" && USERNAME.test(value)
    ? value.toLowerCase()
    : undefined;
const validCode = (value: unknown) =>
  typeof value === "string" && SHORTCODE.test(value) ? value : undefined;

export function safeLink(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4096) return;
  try {
    const url = new URL(value);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    for (const key of url.searchParams.keys()) {
      if (
        /^(access[_-]?token|id[_-]?token|refresh[_-]?token|client[_-]?secret|sessionid|password|cookie|authorization)$/i.test(
          key,
        )
      )
        return;
    }
    return url.href;
  } catch {
    /* Unusable link. */
  }
}

function count(value: unknown): number | undefined {
  const n =
    typeof value === "string" && /^\d+(?:,\d{3})*$/.test(value)
      ? Number(value.replaceAll(",", ""))
      : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
    ? n
    : undefined;
}

function timestamp(value: unknown): string | undefined {
  if (
    typeof value !== "number" &&
    (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value))
  )
    return;
  const date = new Date(typeof value === "number" ? value * 1000 : value);
  if (
    Number.isFinite(date.getTime()) &&
    date.getUTCFullYear() >= 0 &&
    date.getUTCFullYear() <= 9999
  )
    return date.toISOString();
}

function profile(raw: Raw, official: boolean): Profile | undefined {
  const username = validName(raw.username);
  if (!username) return;
  const links = list(raw.bio_links)?.flatMap((value) => {
    const link = object(value);
    const url = safeLink(link?.url);
    return url ? [{ url, title: str(link?.title) }] : [];
  });
  const versions = list(raw.hd_profile_pic_versions)
    ?.map(object)
    .sort((a, b) => (count(b?.width) ?? 0) - (count(a?.width) ?? 0));
  const webAvatar =
    versions?.map((item) => safeLink(item?.url)).find(Boolean) ??
    safeLink(raw.profile_pic_url);
  const author = Profile.safeParse({
    username,
    url: profileURL(username),
    userId: identity(raw.pk ?? raw.id),
    displayName: str(official ? (raw.name ?? raw.display_name) : raw.full_name),
    avatar: official
      ? safeLink(raw.profile_picture_url ?? raw.threads_profile_picture_url)
      : webAvatar,
    verified: bool(raw.is_verified),
    private: bool(raw.text_post_app_is_private ?? raw.is_private),
    federated: bool(raw.text_post_app_has_fediverse_enabled),
    followers: count(raw.follower_count ?? raw.followers_count),
    following: count(raw.following_count),
    views: count(
      object(raw.text_post_app_public_views)?.text_post_app_public_view_count,
    ),
    bio:
      str(
        official ? (raw.biography ?? raw.threads_biography) : raw.biography,
      ) ?? fragments(object(raw.text_app_biography)).text,
    links,
  });
  return author.success ? author.data : undefined;
}
export const webProfile = (raw: Raw) => profile(raw, false);
export const officialProfile = (raw: Raw) => profile(raw, true);

function author(raw: unknown, official = false) {
  const account = object(raw);
  if (!account) return;
  const value = profile(account, official);
  if (!value) return;
  const { username, userId, displayName, avatar, verified } = value;
  return { username, userId, displayName, avatar, verified };
}

// Adapted from FzThreads' rich fragment parser. Offsets use UTF-16 code units.
function fragments(info?: Raw): {
  text?: string;
  links?: string[];
  mentions?: string[];
  spoilers?: Span[];
} {
  const values = list(object(info?.text_fragments)?.fragments);
  if (!values?.length) return {};
  let text = "";
  const links: string[] = [];
  const mentions: string[] = [];
  const spoilers: Span[] = [];
  let recognized = false;
  for (const value of values) {
    const item = object(value);
    if (!item) continue;
    const mention = object(item.mention_fragment);
    const name = validName(
      object(mention?.mentioned_user)?.username ?? mention?.username,
    );
    const rawLink =
      item.linkified_web_url ??
      object(item.link_fragment)?.uri ??
      object(item.link_fragment)?.url;
    const link = safeLink(rawLink);
    const part =
      str(item.plaintext) ??
      str(rawLink) ??
      str(item.linkified_in_app_url) ??
      (name ? `@${name}` : str(object(item.tag_fragment)?.display_name));
    if (name) mentions.push(name);
    if (link) links.push(link);
    if (part === undefined) continue;
    recognized = true;
    if (part.length && object(item.styling_info)?.is_spoiler === true)
      spoilers.push({ start: text.length, length: part.length });
    text += part;
  }
  return recognized ? { text, links, mentions, spoilers } : {};
}

function linkData(
  text: string | undefined,
  extra?: string[],
  mentions?: string[],
) {
  if (text === undefined && extra === undefined && mentions === undefined)
    return {};
  const links = new Set(extra);
  const names = new Set(mentions);
  for (const match of (text ?? "").matchAll(/https?:\/\/[^\s<>"']+/giu)) {
    const link = safeLink(match[0].replace(/[),.!?;:\]\u3002\uff0c]+$/u, ""));
    if (link) links.add(link);
  }
  for (const match of (text ?? "").matchAll(
    /(?:^|[^\p{L}\p{N}._@/:-])@([a-z\d._]{1,30})(?![a-z\d._])/giu,
  ))
    names.add(match[1].replace(/\.+$/, "").toLowerCase());
  return { links: [...links], mentions: [...names].filter(Boolean) };
}

function reference(
  raw: unknown,
  source: "web" | "official",
): Reference | undefined {
  const item = object(raw);
  if (
    item &&
    (item.is_private === true ||
      object(item.user)?.text_post_app_is_private === true)
  )
    return;
  const link = parsePostUrl(str(item?.permalink) ?? "");
  const shortcode = link?.shortcode ?? validCode(item?.shortcode ?? item?.code);
  const username =
    link?.username ?? validName(item?.username ?? object(item?.user)?.username);
  const upstreamId = identity(item?.pk ?? item?.id ?? raw);
  if (!shortcode && !(upstreamId && NUMERIC_ID.test(upstreamId))) return;
  return {
    id: shortcode ? postId(shortcode) : undefined,
    upstreamId,
    shortcode,
    url: shortcode ? postURL(shortcode, username) : undefined,
    author:
      source === "web"
        ? author(item?.user)
        : username
          ? { username }
          : undefined,
    text:
      source === "web"
        ? (fragments(object(item?.text_post_app_info)).text ??
          str(object(item?.caption)?.text))
        : str(item?.text),
    createdAt: timestamp(item?.timestamp ?? item?.taken_at),
  };
}

function webMedia(raw: Raw, spoiler?: boolean): Media[] | undefined {
  const carousel = list(raw.carousel_media);
  const source = carousel?.length ? carousel : [raw];
  const media = source.flatMap((value, position): Media[] => {
    const item = object(value);
    if (!item) return [];
    const image = object(list(object(item.image_versions2)?.candidates)?.[0]);
    const video = object(list(item.video_versions)?.[0]);
    const gif = object(item.giphy_media_info);
    const primary = video ?? image;
    const link = safeLink(primary?.url ?? gif?.url);
    if (!link) return [];
    return [
      {
        type: video ? "video" : image ? "image" : "gif",
        url: link,
        previewUrl: video ? safeLink(image?.url) : undefined,
        position,
        description: str(item.accessibility_caption),
        width: count(primary?.width ?? item.original_width),
        height: count(primary?.height ?? item.original_height),
        spoiler:
          spoiler === true
            ? true
            : (bool(object(item.text_post_app_info)?.is_spoiler_media) ??
              spoiler),
      },
    ];
  });
  return media.length || carousel !== undefined || raw.media_type === 19
    ? media
    : undefined;
}

function webPoll(value: unknown): Poll | undefined {
  const raw = object(value);
  if (!raw) return;
  const tallies = list(raw.tallies) ?? [];
  const options = tallies.flatMap((value) => {
    const option = object(value);
    const title = str(option?.text);
    return title ? [{ title, votes: count(option?.count) }] : [];
  });
  const all =
    options.length > 0 &&
    options.length === tallies.length &&
    options.every((option) => option.votes !== undefined);
  return {
    id: identity(raw.poll_id),
    options,
    expiresAt: timestamp(count(raw.expires_at)),
    expired: bool(raw.finished),
    totalVotes: all
      ? count(options.reduce((total, option) => total + (option.votes ?? 0), 0))
      : undefined,
  };
}

export function webPost(raw: Raw): Post | undefined {
  const user = object(raw.user);
  const info = object(raw.text_post_app_info);
  const link = parsePostUrl(str(raw.permalink ?? raw.canonical_url) ?? "");
  const shortcode = link?.shortcode ?? validCode(raw.code);
  const username = link?.username ?? validName(user?.username);
  if (
    !shortcode ||
    !username ||
    user?.text_post_app_is_private === true ||
    info?.is_post_unavailable === true ||
    info?.post_tombstone_info ||
    info?.private_reply_partner ||
    raw.is_internal_only === true ||
    raw.is_fb_only === true ||
    raw.is_private === true
  )
    return;
  const body = fragments(info);
  const attachment = fragments(object(info?.snippet_attachment_info));
  const text = body.text ?? str(object(raw.caption)?.text);
  const share = object(info?.share_info);
  const parentAuthor = author(info?.reply_to_author);
  const spoiler = bool(info?.is_spoiler_media);
  const topic = str(object(info?.tag_header)?.display_name);
  const linkAttachment = safeLink(object(info?.link_preview_attachment)?.url);
  const result = Post.safeParse({
    id: postId(shortcode),
    upstreamId: identity(raw.pk ?? raw.id),
    shortcode,
    url: postURL(shortcode, username),
    source: "web",
    completeness: "record",
    isReply: bool(info?.is_reply),
    author: author(user) ?? { username },
    text,
    createdAt: timestamp(raw.taken_at),
    counts: {
      likes:
        raw.like_and_view_counts_disabled === true
          ? undefined
          : count(raw.like_count),
      replies: count(info?.direct_reply_count),
      reposts: count(info?.repost_count ?? raw.repost_count),
      quotes: count(info?.quote_count ?? raw.quote_count),
      shares: count(info?.reshare_count ?? share?.reshare_count),
      views:
        raw.like_and_view_counts_disabled === true
          ? undefined
          : count(
              info?.view_count ??
                raw.view_count ??
                object(info?.public_view_count_card_attachment_info)
                  ?.view_count,
            ),
    },
    ...linkData(
      [text, attachment.text].filter((x) => x !== undefined).join("\n") || text,
      [
        ...(body.links ?? []),
        ...(attachment.links ?? []),
        ...(linkAttachment ? [linkAttachment] : []),
      ],
      [...(body.mentions ?? []), ...(attachment.mentions ?? [])],
    ),
    textAttachments:
      attachment.text !== undefined ? [attachment.text] : undefined,
    media: webMedia(raw, spoiler),
    mediaType: identity(raw.media_type),
    quotedPost: reference(share?.quoted_post, "web"),
    repostedPost: reference(share?.reposted_post ?? raw.reposted_post, "web"),
    parent:
      reference(
        info?.reply_to_post ?? raw.replied_to ?? info?.reply_to_post_id,
        "web",
      ) ?? (parentAuthor ? { author: parentAuthor } : undefined),
    root: reference(
      info?.root_post ?? raw.root_post ?? info?.root_post_id,
      "web",
    ),
    hasReplies:
      count(info?.direct_reply_count) === undefined
        ? undefined
        : count(info?.direct_reply_count)! > 0,
    topicTags: topic ? [topic] : undefined,
    poll: webPoll(info?.poll_attachment ?? info?.poll_info ?? raw.poll),
    spoiler: {
      media: spoiler,
      text: body.spoilers,
      attachment: attachment.spoilers,
    },
  });
  return result.success ? result.data : undefined;
}

function officialMedia(raw: Raw): Media[] | undefined {
  const children = list(object(raw.children)?.data);
  const source = children ?? [raw];
  const media = source.flatMap((value, position): Media[] => {
    const item = object(value);
    if (!item) return [];
    const gif = safeLink(item.gif_url);
    const url = gif ?? safeLink(item.media_url);
    const previewUrl = safeLink(item.thumbnail_url);
    if (!url && !previewUrl) return [];
    const type = str(item.media_type)?.toLowerCase();
    return [
      {
        type: gif
          ? "gif"
          : type === "image" || type === "video" || type === "audio"
            ? type
            : "unknown",
        url,
        previewUrl,
        description: str(item.alt_text),
        position,
        spoiler: bool(item.is_spoiler_media ?? raw.is_spoiler_media),
      },
    ];
  });
  return media.length || children || raw.media_type === "TEXT_POST"
    ? media
    : undefined;
}

function officialPoll(value: unknown): Poll | undefined {
  const raw = object(value);
  if (!raw) return;
  return {
    expiresAt: timestamp(raw.expiration_timestamp),
    options: ["a", "b", "c", "d"].flatMap((key) => {
      const title = str(raw[`option_${key}`]);
      const number = raw[`option_${key}_votes_percentage`];
      const value =
        typeof number === "string" && /^\d+(?:\.\d+)?$/.test(number)
          ? Number(number)
          : number;
      return title
        ? [
            {
              title,
              percentage:
                typeof value === "number" && value >= 0 && value <= 100
                  ? value
                  : undefined,
            },
          ]
        : [];
    }),
  };
}

export function officialPost(raw: Raw): Post | undefined {
  // The official API omits permalink for copyright-restricted posts and certain private replies.
  const url = parsePostUrl(str(raw.permalink) ?? "");
  if (
    !url?.username ||
    raw.is_private === true ||
    raw.is_hidden === true ||
    raw.ghost_post_status
  )
    return;
  const shortcode = url.shortcode;
  const topic = str(raw.topic_tag);
  const text = str(raw.text);
  const attachment =
    str(raw.text_attachment) ?? str(object(raw.text_attachment)?.text);
  const link = safeLink(raw.link_attachment_url);
  const result = Post.safeParse({
    id: postId(shortcode),
    upstreamId: identity(raw.id),
    shortcode,
    url: postURL(shortcode, url.username),
    source: "official",
    completeness: "record",
    author: author(
      { ...raw, username: url.username, id: object(raw.owner)?.id },
      true,
    ),
    text,
    createdAt: timestamp(raw.timestamp),
    hasReplies: bool(raw.has_replies),
    isReply: bool(raw.is_reply),
    media: officialMedia(raw),
    mediaType: str(raw.media_type),
    textAttachments: attachment !== undefined ? [attachment] : undefined,
    quotedPost: reference(raw.quoted_post, "official"),
    repostedPost: reference(raw.reposted_post, "official"),
    parent: reference(raw.replied_to, "official"),
    root: reference(raw.root_post, "official"),
    topicTags: topic ? [topic] : undefined,
    ...linkData(
      [text, attachment].filter((x) => x !== undefined).join("\n") || text,
      link ? [link] : undefined,
    ),
    poll: officialPoll(raw.poll_attachment),
    spoiler: { media: bool(raw.is_spoiler_media) },
  });
  return result.success ? result.data : undefined;
}
