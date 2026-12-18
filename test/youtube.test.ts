import { describe, expect, it, vi } from "vitest";
import { fetchChannel, fetchVideo, searchVideos, YouTubeAPIError } from "../src/youtube";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function videoItem(id: string, durationSeconds: number, publishedAt: string) {
  return {
    id,
    snippet: {
      title: `title-${id}`,
      thumbnails: { default: { url: `thumb-${id}` } },
      publishedAt,
      channelId: "UCchannel",
      channelTitle: "Channel Name",
    },
    contentDetails: { duration: `PT${durationSeconds}S` },
  };
}

function channelFixture(videoItems: ReturnType<typeof videoItem>[], nextPageToken?: string): (url: string) => Response {
  const playlistItems = videoItems.map((v) => ({ contentDetails: { videoId: v.id } }));
  return (url: string) => {
    if (url.includes("/channels?")) {
      return jsonResponse({
        items: [
          {
            id: "UCchannel",
            snippet: { title: "Channel Name" },
            contentDetails: { relatedPlaylists: { uploads: "PLuploads" } },
          },
        ],
      });
    }
    if (url.includes("/playlistItems?")) {
      return jsonResponse({ items: playlistItems, ...(nextPageToken ? { nextPageToken } : {}) });
    }
    if (url.includes("/videos?")) return jsonResponse({ items: videoItems });
    throw new Error(`unexpected url: ${url}`);
  };
}

describe("fetchChannel", () => {
  it("separates videos up to three minutes as Shorts", async () => {
    const items = [
      videoItem("v1", 240, "2026-01-01T00:00:00Z"),
      videoItem("v2", 30, "2026-01-02T00:00:00Z"),
      videoItem("v3", 210, "2026-01-03T00:00:00Z"),
    ];
    const fetchImpl = vi.fn(async (url: string) => channelFixture(items)(url));
    const channel = await fetchChannel("https://www.youtube.com/@name/videos", "test-key", fetchImpl as any);
    expect(channel.videos.map((v) => v.id)).toEqual(["v1", "v3"]);
    expect(channel.shorts.map((v) => v.id)).toEqual(["v2"]);
  });

  it("classifies a three-minute video as a Short and a longer video as long-form", async () => {
    const items = [
      videoItem("short", 180, "2026-01-01T00:00:00Z"),
      videoItem("long", 181, "2026-01-02T00:00:00Z"),
    ];
    const fetchImpl = vi.fn(async (url: string) => channelFixture(items)(url));
    const channel = await fetchChannel("https://www.youtube.com/@name/videos", "test-key", fetchImpl as any);
    expect(channel.videos.map((v) => v.id)).toEqual(["long"]);
    expect(channel.shorts.map((v) => v.id)).toEqual(["short"]);
  });

  it("requests only 12 uploads at a time and separates Shorts from videos", async () => {
    const shorts = Array.from({ length: 5 }, (_, i) => videoItem(`short${i}`, 30, "2026-01-01T00:00:00Z"));
    const longs = Array.from({ length: 7 }, (_, i) => videoItem(`long${i}`, 240, "2026-01-01T00:00:00Z"));
    const items = [...shorts, ...longs];
    const fetchImpl = vi.fn(async (url: string) => channelFixture(items)(url));
    const channel = await fetchChannel("https://www.youtube.com/@name/videos", "test-key", fetchImpl as any);
    const playlistRequest = fetchImpl.mock.calls.find(([url]) => url.includes("/playlistItems?"))?.[0];
    expect(new URL(playlistRequest!).searchParams.get("maxResults")).toBe("12");
    expect(channel.videos).toHaveLength(7);
    expect(channel.videos.map((v) => v.id)).toEqual(longs.map((v) => v.id));
    expect(channel.shorts.map((v) => v.id)).toEqual(shorts.map((v) => v.id));
  });

  it("requests and returns the next uploads page token", async () => {
    const items = [videoItem("page2", 240, "2026-01-02T00:00:00Z")];
    const fetchImpl = vi.fn(async (url: string) => channelFixture(items)(url));
    const channel = await fetchChannel("https://www.youtube.com/@name/videos", "test-key", fetchImpl as any, "next");
    const playlistRequest = fetchImpl.mock.calls.find(([url]) => url.includes("/playlistItems?"))?.[0];
    expect(new URL(playlistRequest!).searchParams.get("pageToken")).toBe("next");
    expect(channel.videos.map((video) => video.id)).toEqual(["page2"]);
    expect(channel.next_page_token).toBeNull();
  });

  it("throws YouTubeAPIError when channels.list returns no items", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ items: [] }));
    await expect(
      fetchChannel("https://www.youtube.com/@name/videos", "test-key", fetchImpl as any),
    ).rejects.toThrow(YouTubeAPIError);
  });
});

describe("fetchVideo", () => {
  it("returns a VideoEntry with channel fields from the videos.list fixture", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ items: [videoItem("v1", 125, "2026-01-01T00:00:00Z")] }),
    );
    const video = await fetchVideo("https://youtu.be/v1", "test-key", fetchImpl as any);
    expect(video.id).toBe("v1");
    expect(video.duration).toBe(125);
    expect(video.channel_id).toBe("UCchannel");
    expect(video.channel_name).toBe("Channel Name");
    expect(video.channel_url).toBe("https://www.youtube.com/channel/UCchannel");
  });
});

describe("searchVideos", () => {
  it("makes exactly one follow-up videos.list call and merges durations when results are non-empty", async () => {
    const searchItems = ["s1", "s2", "s3"].map((id) => ({
      id: { videoId: id },
      snippet: {
        title: `title-${id}`,
        thumbnails: { default: { url: `thumb-${id}` } },
        publishedAt: "2026-01-01T00:00:00Z",
        channelId: "UCchannel",
      },
    }));
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/search?")) return jsonResponse({ items: searchItems });
      if (url.includes("/videos?")) {
        return jsonResponse({
          items: [
            { id: "s1", contentDetails: { duration: "PT1M0S" } },
            { id: "s2", contentDetails: { duration: "PT2M0S" } },
            { id: "s3", contentDetails: { duration: "PT3M0S" } },
          ],
        });
      }
      throw new Error(`unexpected url: ${url}`);
    });
    const videos = await searchVideos("some query", "test-key", fetchImpl as any);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(videos.map((v) => v.duration)).toEqual([60, 120, 180]);
  });

  it("skips the videos.list follow-up call when search.list returns zero results", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/search?")) return jsonResponse({ items: [] });
      throw new Error(`unexpected url: ${url}`);
    });
    const videos = await searchVideos("no matches", "test-key", fetchImpl as any);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(videos).toEqual([]);
  });
});
