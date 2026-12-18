import { bestThumbnail, parseDuration, toUnixTimestamp } from "./validators";
import type { ChannelData, VideoEntry } from "./types";

const API_BASE = "https://www.googleapis.com/youtube/v3";
const SHORT_MAX_SECONDS = 180;
const FETCH_LIMIT = 50;

export class YouTubeAPIError extends Error {}

async function apiGet(
  path: string,
  params: Record<string, string | number>,
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<any> {
  if (!apiKey) throw new YouTubeAPIError("YOUTUBE_API_KEY not set");
  const query = new URLSearchParams({ ...params, key: apiKey } as Record<string, string>);
  let response: Response;
  try {
    response = await fetchImpl(`${API_BASE}/${path}?${query.toString()}`);
  } catch (error) {
    throw new YouTubeAPIError(error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) {
    throw new YouTubeAPIError(`YouTube API ${path} returned ${response.status}`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new YouTubeAPIError(error instanceof Error ? error.message : String(error));
  }
}

function parseChannelRef(url: string): { kind: "forHandle" | "id" | "forUsername"; ref: string } {
  const segments = new URL(url).pathname.replace(/^\/+|\/+$/g, "").split("/");
  const first = segments[0] ?? "";
  if (first.startsWith("@")) return { kind: "forHandle", ref: first };
  // ponytail: "c/<name>" resolves via forUsername, same bug generate.py has today — surgical port, not a fix.
  if ((first === "channel" || first === "c" || first === "user") && segments.length > 1) {
    return { kind: first === "channel" ? "id" : "forUsername", ref: segments[1] };
  }
  throw new YouTubeAPIError(`unrecognized channel url: ${url}`);
}

export async function fetchChannel(
  url: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  pageToken?: string,
): Promise<ChannelData> {
  const { kind, ref } = parseChannelRef(url);
  const channelData = await apiGet("channels", { part: "snippet,contentDetails", [kind]: ref }, apiKey, fetchImpl);
  const channelItems = channelData.items ?? [];
  if (channelItems.length === 0) throw new YouTubeAPIError(`channel not found: ${url}`);
  const channel = channelItems[0];
  const uploadsPlaylist = channel.contentDetails.relatedPlaylists.uploads;

  const playlistParams: Record<string, string | number> = {
    part: "contentDetails",
    playlistId: uploadsPlaylist,
    maxResults: FETCH_LIMIT,
  };
  if (pageToken) playlistParams.pageToken = pageToken;
  const playlistData = await apiGet("playlistItems", playlistParams, apiKey, fetchImpl);
  const videoIds: string[] = (playlistData.items ?? []).map((item: any) => item.contentDetails.videoId);
  const videosData = videoIds.length
    ? await apiGet("videos", { part: "snippet,contentDetails", id: videoIds.join(",") }, apiKey, fetchImpl)
    : { items: [] };

  const entries: VideoEntry[] = (videosData.items ?? []).map((v: any) => ({
    id: v.id,
    title: v.snippet.title,
    url: `https://www.youtube.com/watch?v=${v.id}`,
    thumbnail: bestThumbnail(v.snippet.thumbnails),
    duration: parseDuration(v.contentDetails.duration),
    timestamp: toUnixTimestamp(v.snippet.publishedAt),
    channel_id: channel.id,
    is_new: false,
  }));

  // The Data API doesn't identify Shorts directly. Use YouTube's current three-minute limit as
  // a duration-based approximation and retain them separately for the per-channel toggle.
  const videos = entries.filter((entry) => entry.duration > SHORT_MAX_SECONDS);
  const shorts = entries.filter((entry) => entry.duration <= SHORT_MAX_SECONDS);

  return {
    id: channel.id,
    name: channel.snippet.title,
    url: `https://www.youtube.com/channel/${channel.id}`,
    source_url: url,
    videos,
    shorts,
    next_page_token: playlistData.nextPageToken ?? null,
  };
}

function extractVideoId(url: string): string {
  const parsed = new URL(url);
  if (parsed.hostname === "youtu.be") return parsed.pathname.replace(/^\/+/, "");
  const id = parsed.searchParams.get("v");
  if (!id) throw new YouTubeAPIError(`no video id in url: ${url}`);
  return id;
}

export async function fetchVideo(
  url: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<VideoEntry & { channel_id: string; channel_name: string; channel_url: string }> {
  const videoId = extractVideoId(url);
  const data = await apiGet("videos", { part: "snippet,contentDetails", id: videoId }, apiKey, fetchImpl);
  const items = data.items ?? [];
  if (items.length === 0) throw new YouTubeAPIError(`video not found: ${url}`);
  const v = items[0];
  const snippet = v.snippet;
  return {
    id: v.id,
    title: snippet.title,
    url: `https://www.youtube.com/watch?v=${v.id}`,
    thumbnail: bestThumbnail(snippet.thumbnails),
    duration: parseDuration(v.contentDetails.duration),
    timestamp: toUnixTimestamp(snippet.publishedAt),
    channel_id: snippet.channelId,
    is_new: true, // matches generate.py's build_pinned_channels, which always marks pinned videos as new
    channel_name: snippet.channelTitle,
    channel_url: `https://www.youtube.com/channel/${snippet.channelId}`,
  };
}

export async function searchVideos(
  query: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<VideoEntry[]> {
  const searchData = await apiGet(
    "search",
    { part: "snippet", type: "video", maxResults: 10, q: query },
    apiKey,
    fetchImpl,
  );
  const items = searchData.items ?? [];
  if (items.length === 0) return [];

  const ids: string[] = items.map((item: any) => item.id.videoId);
  const videosData = await apiGet("videos", { part: "contentDetails", id: ids.join(",") }, apiKey, fetchImpl);
  const durationById = new Map<string, number>(
    (videosData.items ?? []).map((v: any) => [v.id, parseDuration(v.contentDetails.duration)]),
  );

  return items.map((item: any) => ({
    id: item.id.videoId,
    title: item.snippet.title,
    url: `https://www.youtube.com/watch?v=${item.id.videoId}`,
    thumbnail: bestThumbnail(item.snippet.thumbnails),
    duration: durationById.get(item.id.videoId) ?? 0,
    timestamp: toUnixTimestamp(item.snippet.publishedAt),
    channel_id: item.snippet.channelId,
    is_new: false,
  }));
}
