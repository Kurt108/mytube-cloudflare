const THUMBNAIL_ORDER = ["maxres", "standard", "high", "medium", "default"];

const CHANNEL_PATH = /^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)$/;
const CHANNEL_PATH_VIDEOS = /^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)\/videos$/;

export function normalizeChannelUrl(url: string): string {
  const trimmed = url.replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  if (parsed.protocol === "https:" && parsed.hostname === "www.youtube.com" && CHANNEL_PATH.test(parsed.pathname)) {
    return `${trimmed}/videos`;
  }
  return trimmed;
}

export function isValidChannelUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && parsed.hostname === "www.youtube.com" && CHANNEL_PATH_VIDEOS.test(parsed.pathname);
}

const VIDEO_URL_HOSTS = new Set(["www.youtube.com", "youtube.com", "m.youtube.com", "youtu.be"]);
const X_POST_HOSTS = new Set(["x.com", "www.x.com", "twitter.com", "www.twitter.com"]);

export function normalizeXPostUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || !X_POST_HOSTS.has(parsed.hostname)) return null;
  const match = /^\/([^/]+)\/status\/(\d+)\/?$/.exec(parsed.pathname);
  if (!match) return null;
  return `https://x.com/${match[1]}/status/${match[2]}`;
}

export function isValidXPostUrl(url: string): boolean {
  return normalizeXPostUrl(url) !== null;
}

export function isValidVideoUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.hostname === "youtu.be") {
    return /^\/[\w-]{6,}$/.test(parsed.pathname);
  }
  if (VIDEO_URL_HOSTS.has(parsed.hostname)) {
    return parsed.pathname === "/watch" && parsed.searchParams.has("v");
  }
  return false;
}

export function parseDuration(iso: string): number {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!match) return 0;
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = match[2] ? Number(match[2]) : 0;
  const seconds = match[3] ? Number(match[3]) : 0;
  return hours * 3600 + minutes * 60 + seconds;
}

export function toUnixTimestamp(iso: string): number {
  return Math.floor(new Date(iso).getTime() / 1000);
}

export function bestThumbnail(thumbnails: Record<string, { url: string }>): string {
  for (const key of THUMBNAIL_ORDER) {
    if (key in thumbnails) return thumbnails[key].url;
  }
  return "";
}
