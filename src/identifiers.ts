import { ThreadsError } from "./errors.ts";
export const WEB_ORIGIN = "https://www.threads.com";
export const WEB_HOSTS = new Set([
  "threads.com",
  "www.threads.com",
  "threads.net",
  "www.threads.net",
]);
export const USERNAME = /^[a-z0-9._]{1,30}$/i;
export const SHORTCODE = /^[a-zA-Z0-9_-]{1,16}$/;
export const NUMERIC_ID = /^\d{1,24}$/;
const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export type PostRef =
  | { shortcode: string; username?: string }
  | { id: string }
  | { shareCode: string };

export function webUrl(input: string): URL | undefined {
  try {
    const url = new URL(input);
    if (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      WEB_HOSTS.has(url.hostname)
    )
      return url;
  } catch {
    /* Invalid URL. */
  }
}

export function parsePostUrl(
  input: string,
): { shortcode: string; username?: string } | undefined {
  const url = webUrl(input);
  if (!url) return;
  const parts = url.pathname.replace(/\/$/, "").split("/");
  if (parts.length === 4 && parts[1].startsWith("@") && parts[2] === "post") {
    const username = parts[1].slice(1);
    if (USERNAME.test(username) && SHORTCODE.test(parts[3]))
      return { shortcode: parts[3], username: username.toLowerCase() };
  }
  if (
    parts.length === 3 &&
    ["t", "post"].includes(parts[1]) &&
    SHORTCODE.test(parts[2])
  )
    return { shortcode: parts[2] };
}

export function parseShareUrl(input: string): string | undefined {
  return webUrl(input)?.pathname.match(
    /^\/share\/([A-Za-z0-9_-]{4,128})\/?$/,
  )?.[1];
}

export function parsePostRef(input: string): PostRef {
  const ref = parsePostUrl(input);
  if (ref) return ref;
  const shareCode = parseShareUrl(input);
  if (shareCode) return { shareCode };
  if (NUMERIC_ID.test(input)) return { id: input };
  if (SHORTCODE.test(input) && input.length >= 5) return { shortcode: input };
  throw new ThreadsError(
    "INVALID_INPUT",
    "Use a Threads post URL, shortcode, or numeric post ID.",
  );
}

export function codeToMediaId(code: string): string {
  let result = 0n;
  for (const digit of code)
    result = result * 64n + BigInt(ALPHABET.indexOf(digit));
  return result.toString();
}

export function mediaIdToCode(id: string): string {
  let remaining = BigInt(id);
  let result = "";
  while (remaining > 0n) {
    result = ALPHABET[Number(remaining % 64n)] + result;
    remaining /= 64n;
  }
  return result || "A";
}

export function postURL(shortcode: string, username?: string): string {
  return username
    ? `${WEB_ORIGIN}/@${username.toLowerCase()}/post/${shortcode}`
    : `${WEB_ORIGIN}/t/${shortcode}`;
}

export function profileURL(username: string): string {
  return `${WEB_ORIGIN}/@${username.toLowerCase()}`;
}

export function profileName(input: string): string {
  const name = input.replace(/^@/, "");
  if (USERNAME.test(name)) return name.toLowerCase();
  throw new ThreadsError(
    "INVALID_INPUT",
    "Use an exact Threads username, for example @threads.",
  );
}
