import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  createScheduledController,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { network } from "./network";

const JSON_HEADERS = { "Content-Type": "application/json" };

beforeEach(async () => {
  const stub = env.MYTUBE_STORE.get(env.MYTUBE_STORE.idFromName("mytube-global"));
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("DELETE FROM settings");
    state.storage.sql.exec("UPDATE app_state SET value = ? WHERE id = 1", '{"users":{}}');
  });
});

function newUsername(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

async function register(username: string, password = "test-password") {
  return SELF.fetch("https://mytube.test/api/register", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({
      username,
      password,
      confirmPassword: password,
      parole: "test-registration-parole",
    }),
  });
}

function authHeaders(username: string, password = "test-password"): HeadersInit {
  return {
    "Content-Type": "application/json",
    "X-Mytube-User": username,
    "X-Mytube-Pass": password,
  };
}

describe("MytubeStore Worker — Task 2: login/register/check-username", () => {
  it("registers and logs a user in", async () => {
    const username = newUsername("login");
    const registered = await register(username);
    expect(registered.status).toBe(200);

    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "test-password" }),
    });
    expect(login.status).toBe(200);
    const loginBody = (await login.json()) as Record<string, unknown>;
    expect(loginBody).not.toHaveProperty("salt");
    expect(loginBody).not.toHaveProperty("hash");
    expect(loginBody.username).toBe(username);
    expect(loginBody.channel_urls).toEqual([]);
    expect(loginBody.display_shorts).toEqual([]);
  });

  it("rejects wrong parole on register", async () => {
    const response = await SELF.fetch("https://mytube.test/api/register", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        username: newUsername("badparole"),
        password: "test-password",
        confirmPassword: "test-password",
        parole: "wrong-parole",
      }),
    });
    expect(response.status).toBe(403);
  });

  it("rejects mismatched confirmPassword on register", async () => {
    const response = await SELF.fetch("https://mytube.test/api/register", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        username: newUsername("mismatch"),
        password: "test-password",
        confirmPassword: "different-password",
        parole: "test-registration-parole",
      }),
    });
    expect(response.status).toBe(400);
  });

  it("rejects duplicate username", async () => {
    const username = newUsername("dupe");
    const first = await register(username);
    expect(first.status).toBe(200);
    const second = await register(username);
    expect(second.status).toBe(409);
  });

  it("rejects wrong password on login", async () => {
    const username = newUsername("wrongpw");
    await register(username);
    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "not-the-password" }),
    });
    expect(login.status).toBe(401);
  });

  it("check-username reports taken/available correctly", async () => {
    const username = newUsername("checker");
    const beforeRegister = await SELF.fetch("https://mytube.test/api/check-username", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username }),
    });
    expect((await beforeRegister.json())).toEqual({ taken: false });

    await register(username);
    const afterRegister = await SELF.fetch("https://mytube.test/api/check-username", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username }),
    });
    expect((await afterRegister.json())).toEqual({ taken: true });
  });

  it("rejects an unauthenticated request to an authenticated-only route", async () => {
    const response = await SELF.fetch("https://mytube.test/api/account", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ action: "delete" }),
    });
    expect(response.status).toBe(401);
  });
});

describe("MytubeStore Worker — Task 3: account + reset-password", () => {
  it("change_password updates the hash and old password stops working", async () => {
    const username = newUsername("changepw");
    await register(username);
    const changed = await SELF.fetch("https://mytube.test/api/account", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "change_password", password: "new-password" }),
    });
    expect(changed.status).toBe(200);

    const oldLogin = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "test-password" }),
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "new-password" }),
    });
    expect(newLogin.status).toBe(200);
  });

  it("delete removes the user; a later login for that username 401s", async () => {
    const username = newUsername("deleteme");
    await register(username);
    const deleted = await SELF.fetch("https://mytube.test/api/account", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "delete" }),
    });
    expect(deleted.status).toBe(200);

    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "test-password" }),
    });
    expect(login.status).toBe(401);
  });

  it("reset-password with correct parole replaces the hash, keeps channel_urls intact", async () => {
    const username = newUsername("resetpw");
    await register(username);
    const stub = env.MYTUBE_STORE.get(env.MYTUBE_STORE.idFromName("mytube-global"));
    await runInDurableObject(stub, (_instance, state) => {
      const row = [...state.storage.sql.exec<{ value: string }>("SELECT value FROM app_state WHERE id = 1")][0];
      const appState = JSON.parse(row.value);
      appState.users[username].channel_urls = ["https://www.youtube.com/@example/videos"];
      state.storage.sql.exec("UPDATE app_state SET value = ? WHERE id = 1", JSON.stringify(appState));
    });

    const reset = await SELF.fetch("https://mytube.test/api/reset-password", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        username,
        password: "reset-password",
        confirmPassword: "reset-password",
        parole: "test-registration-parole",
      }),
    });
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual({ message: "password updated" });

    const oldLogin = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "test-password" }),
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "reset-password" }),
    });
    expect(newLogin.status).toBe(200);
    const body = (await newLogin.json()) as { channel_urls: string[] };
    expect(body.channel_urls).toEqual(["https://www.youtube.com/@example/videos"]);
  });

  it("reset-password 404s for an unknown username", async () => {
    const response = await SELF.fetch("https://mytube.test/api/reset-password", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        username: newUsername("ghost"),
        password: "reset-password",
        confirmPassword: "reset-password",
        parole: "test-registration-parole",
      }),
    });
    expect(response.status).toBe(404);
  });

  it("reset-password 403s on wrong parole", async () => {
    const username = newUsername("wrongparole");
    await register(username);
    const response = await SELF.fetch("https://mytube.test/api/reset-password", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        username,
        password: "reset-password",
        confirmPassword: "reset-password",
        parole: "nope",
      }),
    });
    expect(response.status).toBe(403);
  });
});

describe("MytubeStore Worker — Kurt user administration", () => {
  it("allows Kurt to list registered users and delete another user", async () => {
    const target = newUsername("admin-target");
    await register("kurt");
    await register(target);

    const list = await SELF.fetch("https://mytube.test/api/admin/users", {
      method: "POST",
      headers: authHeaders("kurt"),
      body: JSON.stringify({ action: "list" }),
    });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ users: [target, "kurt"] });

    const deleted = await SELF.fetch("https://mytube.test/api/admin/users", {
      method: "POST",
      headers: authHeaders("kurt"),
      body: JSON.stringify({ action: "delete", username: target }),
    });
    expect(deleted.status).toBe(200);
    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username: target, password: "test-password" }),
    });
    expect(login.status).toBe(401);
  });

  it("denies user administration to non-Kurt users and protects Kurt's account", async () => {
    const regular = newUsername("regular-admin");
    await register("kurt");
    await register(regular);

    const forbidden = await SELF.fetch("https://mytube.test/api/admin/users", {
      method: "POST",
      headers: authHeaders(regular),
      body: JSON.stringify({ action: "list" }),
    });
    expect(forbidden.status).toBe(403);

    const selfDelete = await SELF.fetch("https://mytube.test/api/admin/users", {
      method: "POST",
      headers: authHeaders("kurt"),
      body: JSON.stringify({ action: "delete", username: "kurt" }),
    });
    expect(selfDelete.status).toBe(400);

    const stillExists = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username: "kurt", password: "test-password" }),
    });
    expect(stillExists.status).toBe(200);
  });
});

const RETRY_NOTICE =
  "Couldn't fetch that from YouTube right now (it may be temporarily blocked or rate-limited). " +
  "Try again in a bit, or it'll retry automatically on tonight's refresh.";

function channelListHandler(channelId: string, channelName: string, found = true) {
  return http.get("https://www.googleapis.com/youtube/v3/channels", () =>
    HttpResponse.json({
      items: found
        ? [
            {
              id: channelId,
              snippet: { title: channelName },
              contentDetails: { relatedPlaylists: { uploads: "PLuploads" } },
            },
          ]
        : [],
    }));
}

function playlistItemsHandler(videoIds: string[]) {
  return http.get("https://www.googleapis.com/youtube/v3/playlistItems", () =>
    HttpResponse.json({ items: videoIds.map((id) => ({ contentDetails: { videoId: id } })) }));
}

function videosHandler(
  channelVideos: Array<{ id: string; durationSeconds: number }>,
  pinnedVideo?: { id: string; channelId: string; channelName: string },
) {
  return http.get("https://www.googleapis.com/youtube/v3/videos", ({ request }) => {
    const requestedId = new URL(request.url).searchParams.get("id") ?? "";
    if (pinnedVideo && requestedId === pinnedVideo.id) {
      return HttpResponse.json({
        items: [
          {
            id: pinnedVideo.id,
            snippet: {
              title: `title-${pinnedVideo.id}`,
              thumbnails: { default: { url: `thumb-${pinnedVideo.id}` } },
              publishedAt: "2026-01-01T00:00:00Z",
              channelId: pinnedVideo.channelId,
              channelTitle: pinnedVideo.channelName,
            },
            contentDetails: { duration: "PT2M0S" },
          },
        ],
      });
    }
    return HttpResponse.json({
      items: channelVideos.filter((v) => requestedId.split(",").includes(v.id)).map((v) => ({
        id: v.id,
        snippet: {
          title: `title-${v.id}`,
          thumbnails: { default: { url: `thumb-${v.id}` } },
          publishedAt: "2026-01-01T00:00:00Z",
          channelId: requestedId.split(",")[0],
          channelTitle: "unused",
        },
        contentDetails: { duration: `PT${v.durationSeconds}S` },
      })),
    });
  });
}

describe("MytubeStore Worker — Task 6: /api/channels and /api/videos with immediate refresh", () => {
  it("adding a valid channel populates channels[] with videos", async () => {
    network.use(
      channelListHandler("UCexample", "Example Channel"),
      playlistItemsHandler(["cv1", "cv2"]),
      videosHandler([{ id: "cv1", durationSeconds: 240 }, { id: "cv2", durationSeconds: 210 }]),
    );
    const username = newUsername("addchannel");
    await register(username);
    const response = await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "add", url: "https://www.youtube.com/@examplechannel" }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.channel_urls).toEqual(["https://www.youtube.com/@examplechannel/videos"]);
    expect(body.channels).toHaveLength(1);
    expect(body.channels[0].videos.map((v: any) => v.id)).toEqual(["cv1", "cv2"]);
  });

  it("adds public X posts without calling the YouTube API and removes them", async () => {
    const username = newUsername("xpost");
    await register(username);
    const response = await SELF.fetch("https://mytube.test/api/videos", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({
        action: "add",
        url: "https://x.com/mom_agency_/status/2130670375285477579?ref_src=twsrc%5Etfw",
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.x_post_urls).toEqual(["https://x.com/mom_agency_/status/2130670375285477579"]);
    expect(body.pinned_video_urls).toEqual([]);

    const removed = await SELF.fetch("https://mytube.test/api/videos", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({
        action: "remove",
        url: "https://x.com/mom_agency_/status/2130670375285477579",
      }),
    });
    expect((await removed.json() as any).x_post_urls).toEqual([]);
  });

  it("persists a per-channel Shorts display preference", async () => {
    network.use(
      channelListHandler("UCexample", "Example Channel"),
      playlistItemsHandler(["long1", "short1"]),
      videosHandler([{ id: "long1", durationSeconds: 240 }, { id: "short1", durationSeconds: 30 }]),
    );
    const username = newUsername("shortspref");
    await register(username);
    const added = await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "add", url: "https://www.youtube.com/@examplechannel" }),
    });
    const addedBody = (await added.json()) as any;
    expect(addedBody.display_shorts).toEqual([]);
    expect(addedBody.channels[0].shorts.map((video: any) => video.id)).toEqual(["short1"]);

    const enabled = await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "set_shorts", channelId: "UCexample", enabled: true }),
    });
    expect((await enabled.json() as any).display_shorts).toEqual(["UCexample"]);

    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "test-password" }),
    });
    expect((await login.json() as any).display_shorts).toEqual(["UCexample"]);

    const disabled = await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "set_shorts", channelId: "UCexample", enabled: false }),
    });
    expect((await disabled.json() as any).display_shorts).toEqual([]);
  });

  it("refreshes cached channel videos when enabling Shorts", async () => {
    network.use(
      channelListHandler("UCexample", "Example Channel"),
      playlistItemsHandler(["short1"]),
      videosHandler([{ id: "short1", durationSeconds: 120 }]),
    );
    const username = newUsername("refreshshorts");
    await register(username);
    const stub = env.MYTUBE_STORE.get(env.MYTUBE_STORE.idFromName("mytube-global"));
    await runInDurableObject(stub, (_instance, durableState) => {
      const row = [...durableState.storage.sql.exec<{ value: string }>("SELECT value FROM app_state WHERE id = 1")][0];
      const appState = JSON.parse(row.value);
      appState.users[username].channel_urls = ["https://www.youtube.com/@examplechannel/videos"];
      appState.users[username].channels = [{
        id: "UCexample",
        name: "Example Channel",
        url: "https://www.youtube.com/channel/UCexample",
        source_url: "https://www.youtube.com/@examplechannel/videos",
        videos: [],
        shorts: [],
      }];
      durableState.storage.sql.exec("UPDATE app_state SET value = ? WHERE id = 1", JSON.stringify(appState));
    });

    const response = await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "set_shorts", channelId: "UCexample", enabled: true }),
    });
    const body = await response.json() as any;
    expect(body.channels[0].shorts.map((video: any) => video.id)).toEqual(["short1"]);
  });

  it("loads the next YouTube uploads page on demand", async () => {
    network.use(
      channelListHandler("UCexample", "Example Channel"),
      http.get("https://www.googleapis.com/youtube/v3/playlistItems", ({ request }) => {
        const pageToken = new URL(request.url).searchParams.get("pageToken");
        return HttpResponse.json({
          items: [{ contentDetails: { videoId: pageToken ? "page2" : "page1" } }],
          ...(!pageToken ? { nextPageToken: "next-page" } : {}),
        });
      }),
      videosHandler([
        { id: "page1", durationSeconds: 240 },
        { id: "page2", durationSeconds: 240 },
      ]),
    );
    const username = newUsername("loadmore");
    await register(username);
    const added = await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "add", url: "https://www.youtube.com/@examplechannel" }),
    });
    expect((await added.json() as any).channels[0].next_page_token).toBe("next-page");

    const loaded = await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "load_more", channelId: "UCexample" }),
    });
    const body = await loaded.json() as any;
    expect(body.channels[0].videos.map((video: any) => video.id)).toEqual(["page1", "page2"]);
    expect(body.channels[0].next_page_token).toBeNull();
  });

  it("adding an invalid channel URL 400s before touching the network", async () => {
    const username = newUsername("badchannel");
    await register(username);
    const response = await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "add", url: "https://example.com/not-youtube" }),
    });
    expect(response.status).toBe(400);
  });

  it("a channel fetch failure still saves the URL to channel_urls and returns the retry notice", async () => {
    network.use(channelListHandler("UCexample", "Example Channel", false));
    const username = newUsername("failchannel");
    await register(username);
    const response = await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "add", url: "https://www.youtube.com/@examplechannel" }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.notice).toBe(RETRY_NOTICE);
    expect(body.channel_urls).toEqual(["https://www.youtube.com/@examplechannel/videos"]);
    expect(body.channels).toEqual([]);
  });

  it("removing a channel drops it from channel_urls and channels[]", async () => {
    network.use(
      channelListHandler("UCexample", "Example Channel"),
      playlistItemsHandler(["cv1"]),
      videosHandler([{ id: "cv1", durationSeconds: 240 }]),
    );
    const username = newUsername("removechannel");
    await register(username);
    await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "add", url: "https://www.youtube.com/@examplechannel" }),
    });
    network.use(channelListHandler("UCexample", "Example Channel"), playlistItemsHandler([]), videosHandler([]));
    const response = await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "remove", url: "https://www.youtube.com/@examplechannel/videos" }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.channel_urls).toEqual([]);
    expect(body.channels).toEqual([]);
  });

  it("keeps a pinned video visible when its channel is already subscribed", async () => {
    network.use(
      channelListHandler("UCexample", "Example Channel"),
      playlistItemsHandler(["cv1"]),
      videosHandler([{ id: "cv1", durationSeconds: 240 }], {
        id: "pvTestVid01",
        channelId: "UCexample",
        channelName: "Example Channel",
      }),
    );
    const username = newUsername("dedup");
    await register(username);
    await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "add", url: "https://www.youtube.com/@examplechannel" }),
    });
    const response = await SELF.fetch("https://mytube.test/api/videos", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "add", url: "https://youtu.be/pvTestVid01" }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.pinned_video_urls).toEqual(["https://youtu.be/pvTestVid01"]);
    expect(body.pinned_channels).toHaveLength(1);
    expect(body.pinned_channels[0].videos.map((video: any) => video.id)).toEqual(["pvTestVid01"]);
  });

  it("subscribing to a pinned channel's underlying channel removes its pinned URLs and adds the real channel", async () => {
    network.use(
      channelListHandler("UCexample", "Example Channel", false),
      videosHandler([], {
        id: "pvTestVid01",
        channelId: "UCexample",
        channelName: "Example Channel",
      }),
    );
    const username = newUsername("subscribe");
    await register(username);
    const pinned = await SELF.fetch("https://mytube.test/api/videos", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ action: "add", url: "https://youtu.be/pvTestVid01" }),
    });
    expect((await pinned.json() as any).pinned_channels).toHaveLength(1);

    network.use(
      channelListHandler("UCexample", "Example Channel", true),
      playlistItemsHandler(["cv1"]),
      videosHandler([{ id: "cv1", durationSeconds: 240 }], {
        id: "pvTestVid01",
        channelId: "UCexample",
        channelName: "Example Channel",
      }),
    );
    const subscribed = await SELF.fetch("https://mytube.test/api/channels", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({
        action: "add",
        url: "https://www.youtube.com/@examplechannel",
        remove_pinned_urls: ["https://youtu.be/pvTestVid01"],
      }),
    });
    expect(subscribed.status).toBe(200);
    const body = (await subscribed.json()) as any;
    expect(body.pinned_video_urls).toEqual([]);
    expect(body.channel_urls).toEqual(["https://www.youtube.com/@examplechannel/videos"]);
    expect(body.pinned_channels).toEqual([]);
    expect(body.channels).toHaveLength(1);
  });

  it("concurrent mutations to different parts of user state both survive (re-read-before-save)", async () => {
    network.use(
      channelListHandler("UCexample", "Example Channel"),
      playlistItemsHandler(["cv1"]),
      videosHandler([{ id: "cv1", durationSeconds: 240 }], {
        id: "pvTestVid01",
        channelId: "UCother",
        channelName: "Other Channel",
      }),
    );
    const username = newUsername("concurrent");
    await register(username);

    const [channelResponse, videoResponse] = await Promise.all([
      SELF.fetch("https://mytube.test/api/channels", {
        method: "POST",
        headers: authHeaders(username),
        body: JSON.stringify({ action: "add", url: "https://www.youtube.com/@examplechannel" }),
      }),
      SELF.fetch("https://mytube.test/api/videos", {
        method: "POST",
        headers: authHeaders(username),
        body: JSON.stringify({ action: "add", url: "https://youtu.be/pvTestVid01" }),
      }),
    ]);
    expect(channelResponse.status).toBe(200);
    expect(videoResponse.status).toBe(200);

    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "test-password" }),
    });
    const body = (await login.json()) as any;
    expect(body.channel_urls).toEqual(["https://www.youtube.com/@examplechannel/videos"]);
    expect(body.pinned_video_urls).toEqual(["https://youtu.be/pvTestVid01"]);
  });
});

describe("MytubeStore Worker — /api/share", () => {
  it("lists other registered users as share recipients", async () => {
    const sender = newUsername("recipientlist");
    const recipientB = newUsername("recipientb");
    const recipientA = newUsername("recipienta");
    await register(sender);
    await register(recipientB);
    await register(recipientA);

    const response = await SELF.fetch("https://mytube.test/api/share-recipients", {
      method: "POST",
      headers: authHeaders(sender),
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ usernames: [recipientA, recipientB] });
  });

  it("adds a shared YouTube video to the recipient's manual videos", async () => {
    network.use(videosHandler([], {
      id: "sharedVideo01",
      channelId: "UCexample",
      channelName: "Example Channel",
    }));
    const sender = newUsername("sender");
    const recipient = newUsername("recipient");
    await register(sender);
    await register(recipient);

    const response = await SELF.fetch("https://mytube.test/api/share", {
      method: "POST",
      headers: authHeaders(sender),
      body: JSON.stringify({ recipient, type: "video", url: "https://youtu.be/sharedVideo01" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ shared: true, recipient });

    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username: recipient, password: "test-password" }),
    });
    const body = (await login.json()) as any;
    expect(body.pinned_video_urls).toEqual(["https://youtu.be/sharedVideo01"]);
    expect(body.pinned_channels[0].videos.map((video: any) => video.id)).toEqual(["sharedVideo01"]);
  });

  it("adds a shared X video to the recipient's home videos", async () => {
    const sender = newUsername("senderx");
    const recipient = newUsername("recipientx");
    await register(sender);
    await register(recipient);

    const response = await SELF.fetch("https://mytube.test/api/share", {
      method: "POST",
      headers: authHeaders(sender),
      body: JSON.stringify({
        recipient,
        type: "video",
        url: "https://twitter.com/example/status/123456789",
      }),
    });
    expect(response.status).toBe(200);

    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username: recipient, password: "test-password" }),
    });
    expect((await login.json() as any).x_post_urls).toEqual(["https://x.com/example/status/123456789"]);
  });

  it("adds a shared channel to the recipient's subscriptions", async () => {
    network.use(
      channelListHandler("UCshared", "Shared Channel"),
      playlistItemsHandler(["sharedVideo01"]),
      videosHandler([{ id: "sharedVideo01", durationSeconds: 240 }]),
    );
    const sender = newUsername("senderchannel");
    const recipient = newUsername("recipientchannel");
    await register(sender);
    await register(recipient);

    const response = await SELF.fetch("https://mytube.test/api/share", {
      method: "POST",
      headers: authHeaders(sender),
      body: JSON.stringify({
        recipient,
        type: "channel",
        url: "https://www.youtube.com/@sharedchannel",
      }),
    });
    expect(response.status).toBe(200);

    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username: recipient, password: "test-password" }),
    });
    const body = (await login.json()) as any;
    expect(body.channel_urls).toEqual(["https://www.youtube.com/@sharedchannel/videos"]);
    expect(body.channels.map((channel: any) => channel.id)).toEqual(["UCshared"]);
  });

  it("rejects sharing to missing users and sharing with yourself", async () => {
    const sender = newUsername("shareerrors");
    await register(sender);

    const missingUser = await SELF.fetch("https://mytube.test/api/share", {
      method: "POST",
      headers: authHeaders(sender),
      body: JSON.stringify({
        recipient: newUsername("unknown"),
        type: "video",
        url: "https://x.com/example/status/123456789",
      }),
    });
    expect(missingUser.status).toBe(404);

    const selfShare = await SELF.fetch("https://mytube.test/api/share", {
      method: "POST",
      headers: authHeaders(sender),
      body: JSON.stringify({
        recipient: sender,
        type: "video",
        url: "https://x.com/example/status/123456789",
      }),
    });
    expect(selfShare.status).toBe(400);
  });
});

describe("MytubeStore Worker — Task 7: /api/watched, /api/favorite, /api/dismissed", () => {
  it("marking watched twice is a no-op", async () => {
    const username = newUsername("watchtwice");
    await register(username);
    for (let i = 0; i < 2; i += 1) {
      await SELF.fetch("https://mytube.test/api/watched", {
        method: "POST",
        headers: authHeaders(username),
        body: JSON.stringify({ videoId: "v1", on: true }),
      });
    }
    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "test-password" }),
    });
    const body = (await login.json()) as any;
    expect(body.watched).toEqual(["v1"]);
  });

  it("unmarking removes the ID", async () => {
    const username = newUsername("unmark");
    await register(username);
    await SELF.fetch("https://mytube.test/api/watched", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ videoId: "v1", on: true }),
    });
    const response = await SELF.fetch("https://mytube.test/api/watched", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ videoId: "v1", on: false }),
    });
    const body = (await response.json()) as any;
    expect(body.watched).toEqual([]);
  });

  it("favoriting with a video payload populates video_cache; without one, it does not", async () => {
    const username = newUsername("favcache");
    await register(username);
    const withPayload = await SELF.fetch("https://mytube.test/api/favorite", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ videoId: "v1", on: true, video: { id: "v1", title: "cached" } }),
    });
    const withBody = (await withPayload.json()) as any;
    expect(withBody.video_cache.v1).toEqual({ id: "v1", title: "cached" });

    const withoutPayload = await SELF.fetch("https://mytube.test/api/favorite", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ videoId: "v2", on: true }),
    });
    const withoutBody = (await withoutPayload.json()) as any;
    expect(withoutBody.video_cache.v2).toBeUndefined();
  });

  it("dismissed toggles independently of watched/favorite", async () => {
    const username = newUsername("dismiss");
    await register(username);
    await SELF.fetch("https://mytube.test/api/watched", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ videoId: "v1", on: true }),
    });
    const response = await SELF.fetch("https://mytube.test/api/dismissed", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ videoId: "v1", on: true }),
    });
    const body = (await response.json()) as any;
    expect(body.watched).toEqual(["v1"]);
    expect(body.dismissed).toEqual(["v1"]);
    expect(body.favorites).toEqual([]);
  });
});

describe("MytubeStore Worker — Task 8: /api/search", () => {
  it("returns videos with duration populated", async () => {
    network.use(
      http.get("https://www.googleapis.com/youtube/v3/search", () =>
        HttpResponse.json({
          items: [
            {
              id: { videoId: "sv1" },
              snippet: {
                title: "search result",
                thumbnails: { default: { url: "thumb-sv1" } },
                publishedAt: "2026-01-01T00:00:00Z",
                channelId: "UCsearch",
              },
            },
          ],
        })),
      http.get("https://www.googleapis.com/youtube/v3/videos", () =>
        HttpResponse.json({ items: [{ id: "sv1", contentDetails: { duration: "PT1M30S" } }] })),
    );
    const username = newUsername("search");
    await register(username);
    const response = await SELF.fetch("https://mytube.test/api/search", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ query: "some query" }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.videos).toHaveLength(1);
    expect(body.videos[0].duration).toBe(90);
  });

  it("empty query 400s", async () => {
    const username = newUsername("emptysearch");
    await register(username);
    const response = await SELF.fetch("https://mytube.test/api/search", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ query: "  " }),
    });
    expect(response.status).toBe(400);
  });

  it("a YouTube API error during search 502s, not a 500/unhandled throw", async () => {
    network.use(
      http.get("https://www.googleapis.com/youtube/v3/search", () => HttpResponse.json({}, { status: 500 })),
    );
    const username = newUsername("failsearch");
    await register(username);
    const response = await SELF.fetch("https://mytube.test/api/search", {
      method: "POST",
      headers: authHeaders(username),
      body: JSON.stringify({ query: "anything" }),
    });
    expect(response.status).toBe(502);
  });
});

describe("MytubeStore Worker — Task 9: Cron Trigger + per-user scheduled refresh", () => {
  it("nightly refresh fills a channel with fewer than 12 videos from the next uploads page", async () => {
    const shorts = Array.from({ length: 12 }, (_, index) => ({
      id: `short${index}`,
      durationSeconds: 30,
    }));
    const longs = Array.from({ length: 12 }, (_, index) => ({
      id: `long${index}`,
      durationSeconds: 240,
    }));
    network.use(
      channelListHandler("UCexample", "Example Channel"),
      http.get("https://www.googleapis.com/youtube/v3/playlistItems", ({ request }) => {
        const pageToken = new URL(request.url).searchParams.get("pageToken");
        return HttpResponse.json({
          items: (pageToken ? longs : shorts).map((video) => ({
            contentDetails: { videoId: video.id },
          })),
          ...(!pageToken ? { nextPageToken: "second-page" } : {}),
        });
      }),
      videosHandler([...shorts, ...longs]),
    );
    const username = newUsername("cronbackfill");
    await register(username);

    const stub = env.MYTUBE_STORE.get(env.MYTUBE_STORE.idFromName("mytube-global"));
    await runInDurableObject(stub, (_instance, state) => {
      const row = [...state.storage.sql.exec<{ value: string }>("SELECT value FROM app_state WHERE id = 1")][0];
      const appState = JSON.parse(row.value);
      appState.users[username.toLowerCase()].channel_urls = ["https://www.youtube.com/@examplechannel/videos"];
      state.storage.sql.exec("UPDATE app_state SET value = ? WHERE id = 1", JSON.stringify(appState));
    });

    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);

    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "test-password" }),
    });
    const body = await login.json() as any;
    expect(body.channels[0].videos).toHaveLength(12);
    expect(body.channels[0].videos[0].id).toBe("long0");
    expect(body.channels[0].next_page_token).toBeNull();
  });

  it("scheduled() refreshes every user's channels and sets generated", async () => {
    network.use(
      channelListHandler("UCexample", "Example Channel"),
      playlistItemsHandler(["cv1"]),
      videosHandler([{ id: "cv1", durationSeconds: 240 }]),
    );
    const userA = newUsername("cronA");
    const userB = newUsername("cronB");
    await register(userA);
    await register(userB);

    const stub = env.MYTUBE_STORE.get(env.MYTUBE_STORE.idFromName("mytube-global"));
    await runInDurableObject(stub, (_instance, state) => {
      const row = [...state.storage.sql.exec<{ value: string }>("SELECT value FROM app_state WHERE id = 1")][0];
      const appState = JSON.parse(row.value);
      appState.users[userA.toLowerCase()].channel_urls = ["https://www.youtube.com/@examplechannel/videos"];
      appState.users[userB.toLowerCase()].channel_urls = ["https://www.youtube.com/@examplechannel/videos"];
      state.storage.sql.exec("UPDATE app_state SET value = ? WHERE id = 1", JSON.stringify(appState));
    });

    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);

    for (const username of [userA, userB]) {
      const login = await SELF.fetch("https://mytube.test/api/login", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ username, password: "test-password" }),
      });
      const body = (await login.json()) as any;
      expect(body.channels).toHaveLength(1);
      expect(body.channels[0].videos.map((v: any) => v.id)).toEqual(["cv1"]);
      expect(body.generated).not.toBeNull();
    }
  });

  it("a user with zero channels and zero pinned videos is a no-op refresh, not an error", async () => {
    const username = newUsername("cronempty");
    await register(username);

    const ctx = createExecutionContext();
    await expect(worker.scheduled(createScheduledController(), env, ctx)).resolves.toBeUndefined();
    await waitOnExecutionContext(ctx);

    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: "test-password" }),
    });
    const body = (await login.json()) as any;
    expect(body.channels).toEqual([]);
    expect(body.pinned_channels).toEqual([]);
  });
});

const MIGRATION_HEADERS = { Authorization: "Bearer test-migration-secret" };

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashAtIterations(password: string, salt: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations },
    key,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

describe("MytubeStore Worker — Task 10: migration import endpoints", () => {
  it("import 401s with wrong bearer token", async () => {
    const response = await SELF.fetch("https://mytube.test/api/admin/import/state", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: "Bearer wrong-secret" },
      body: JSON.stringify({ users: {} }),
    });
    expect(response.status).toBe(401);
  });

  it("import populates state, is retrievable via login afterward", async () => {
    const salt = "legacy-salt";
    const hash = await hashAtIterations("legacy-password", salt, 100_000);
    const imported = await SELF.fetch("https://mytube.test/api/admin/import/state", {
      method: "POST",
      headers: { ...JSON_HEADERS, ...MIGRATION_HEADERS },
      body: JSON.stringify({
        users: {
          "legacy-user": {
            salt,
            hash,
            channel_urls: ["https://www.youtube.com/@legacy/videos"],
            pinned_video_urls: [],
            watched: [],
            favorites: [],
            dismissed: [],
            video_cache: {},
          },
        },
      }),
    });
    expect(imported.status).toBe(200);
    expect(await imported.json()).toEqual({ imported_users: 1 });

    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username: "legacy-user", password: "legacy-password" }),
    });
    expect(login.status).toBe(200);
    const body = (await login.json()) as any;
    expect(body.channel_urls).toEqual(["https://www.youtube.com/@legacy/videos"]);
    expect(body.display_shorts).toEqual([]);
  });

  it("an old 200k-iteration password hash silently fails login after import, rather than crashing", async () => {
    const salt = "legacy-salt";
    const oldHash = await hashAtIterations("legacy-password", salt, 200_000);
    const imported = await SELF.fetch("https://mytube.test/api/admin/import/state", {
      method: "POST",
      headers: { ...JSON_HEADERS, ...MIGRATION_HEADERS },
      body: JSON.stringify({
        users: {
          "legacy-user": {
            salt,
            hash: oldHash,
            channel_urls: [],
            pinned_video_urls: [],
            watched: [],
            favorites: [],
            dismissed: [],
            video_cache: {},
          },
        },
      }),
    });
    expect(imported.status).toBe(200);

    const login = await SELF.fetch("https://mytube.test/api/login", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ username: "legacy-user", password: "legacy-password" }),
    });
    expect(login.status).toBe(401); // Workers caps PBKDF2 at 100k; an old 200k hash never verifies again.
  });

  it("import refuses once the DO already has users and import was never started", async () => {
    await register(newUsername("existinguser"));
    const response = await SELF.fetch("https://mytube.test/api/admin/import/state", {
      method: "POST",
      headers: { ...JSON_HEADERS, ...MIGRATION_HEADERS },
      body: JSON.stringify({ users: {} }),
    });
    expect(response.status).toBe(409);
  });

  it("import then complete; a second import attempt 409s", async () => {
    const first = await SELF.fetch("https://mytube.test/api/admin/import/state", {
      method: "POST",
      headers: { ...JSON_HEADERS, ...MIGRATION_HEADERS },
      body: JSON.stringify({ users: {} }),
    });
    expect(first.status).toBe(200);

    const complete = await SELF.fetch("https://mytube.test/api/admin/import/complete", {
      method: "POST",
      headers: MIGRATION_HEADERS,
      body: "{}",
    });
    expect(complete.status).toBe(200);

    const second = await SELF.fetch("https://mytube.test/api/admin/import/state", {
      method: "POST",
      headers: { ...JSON_HEADERS, ...MIGRATION_HEADERS },
      body: JSON.stringify({ users: {} }),
    });
    expect(second.status).toBe(409);
  });
});

// "import 503s with no MIGRATION_SECRET configured" is not covered here: vitest.config.ts's
// miniflare.bindings always sets a test MIGRATION_SECRET for every test in this file, and there's
// no per-test binding override mechanism in this plugin version — so the "unset" 503 path has no
// practical test short of a second vitest.config.ts. kauftracker's own test suite doesn't cover
// this path either, for the same reason. The 401/409 paths above cover the rest of handleImport.

export { authHeaders, newUsername, register };
