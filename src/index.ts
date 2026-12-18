import { DurableObject } from "cloudflare:workers";
import type { AppState, ChannelData, Env, PinnedChannelData, User } from "./types";
import {
  isValidChannelUrl,
  isValidVideoUrl,
  normalizeChannelUrl,
  normalizeXPostUrl,
} from "./validators";
import { fetchChannel, fetchVideo, searchVideos } from "./youtube";

const PBKDF2_ITERATIONS = 100_000; // Cloudflare Workers caps Web Crypto PBKDF2 at 100k, not mytube's old 200k — see README.

const RETRY_NOTICE =
  "Couldn't fetch that from YouTube right now (it may be temporarily blocked or rate-limited). " +
  "Try again in a bit, or it'll retry automatically on tonight's refresh.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonResponse(status: number, payload: Record<string, unknown>): Response {
  return Response.json(payload, { status });
}

function normalizeState(value: unknown): AppState {
  if (!isRecord(value) || !isRecord(value.users)) {
    throw new Error("invalid state format");
  }
  const users: Record<string, User> = {};
  for (const [name, rawUser] of Object.entries(value.users)) {
    if (!isRecord(rawUser)) throw new Error(`invalid user state for ${name}`);
    if (typeof rawUser.salt !== "string" || (rawUser.hash !== null && typeof rawUser.hash !== "string")) {
      throw new Error(`invalid credentials for ${name}`);
    }
    users[name] = {
      salt: rawUser.salt,
      hash: rawUser.hash as string | null,
      channel_urls: Array.isArray(rawUser.channel_urls) ? (rawUser.channel_urls as string[]) : [],
      pinned_video_urls: Array.isArray(rawUser.pinned_video_urls) ? (rawUser.pinned_video_urls as string[]) : [],
      x_post_urls: Array.isArray(rawUser.x_post_urls) ? (rawUser.x_post_urls as string[]) : [],
      watched: Array.isArray(rawUser.watched) ? (rawUser.watched as string[]) : [],
      favorites: Array.isArray(rawUser.favorites) ? (rawUser.favorites as string[]) : [],
      dismissed: Array.isArray(rawUser.dismissed) ? (rawUser.dismissed as string[]) : [],
      display_shorts: Array.isArray(rawUser.display_shorts) ? (rawUser.display_shorts as string[]) : [],
      video_cache: isRecord(rawUser.video_cache) ? (rawUser.video_cache as User["video_cache"]) : {},
      channels: Array.isArray(rawUser.channels) ? (rawUser.channels as User["channels"]) : [],
      pinned_channels: Array.isArray(rawUser.pinned_channels) ? (rawUser.pinned_channels as User["pinned_channels"]) : [],
      generated: typeof rawUser.generated === "string" ? rawUser.generated : null,
    };
  }
  return { users };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function passwordHash(password: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

async function hashPassword(password: string): Promise<{ salt: string; hash: string }> {
  const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await passwordHash(password, salt) };
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  let mismatch = leftBytes.length ^ rightBytes.length;
  const length = Math.max(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    mismatch |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return mismatch === 0;
}

async function verifyPassword(password: string, salt: string, expected: string): Promise<boolean> {
  return constantTimeEqual(await passwordHash(password, salt), expected);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  const parsed: unknown = JSON.parse(text || "{}");
  if (!isRecord(parsed)) throw new SyntaxError("invalid json");
  return parsed;
}

function userSlice(state: AppState, name: string): Record<string, unknown> {
  const { salt: _salt, hash: _hash, ...rest } = state.users[name];
  return { username: name, ...rest };
}

export class MytubeStore extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS app_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        value TEXT NOT NULL
      )`,
    );
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
    );
    ctx.storage.sql.exec("INSERT OR IGNORE INTO app_state (id, value) VALUES (1, ?)", '{"users":{}}');
  }

  private getState(): AppState {
    for (const row of this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM app_state WHERE id = 1")) {
      return normalizeState(JSON.parse(row.value) as unknown);
    }
    throw new Error("application state is missing");
  }

  private saveState(state: AppState): void {
    this.ctx.storage.sql.exec("UPDATE app_state SET value = ? WHERE id = 1", JSON.stringify(state));
  }

  private setting(key: string): string | null {
    for (const row of this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)) {
      return row.value;
    }
    return null;
  }

  private setSetting(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private deleteSetting(key: string): void {
    this.ctx.storage.sql.exec("DELETE FROM settings WHERE key = ?", key);
  }

  // Public for the same reason as refreshUser — called only from scheduled() via RPC.
  async listUsernames(): Promise<string[]> {
    return Object.keys(this.getState().users);
  }

  private async authenticatedUser(request: Request): Promise<string | null> {
    const name = (request.headers.get("X-Mytube-User") ?? "").toLowerCase();
    const password = request.headers.get("X-Mytube-Pass");
    if (!name || !password) return null;
    const user = this.getState().users[name];
    if (!user?.hash) return null;
    return (await verifyPassword(password, user.salt, user.hash)) ? name : null;
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method !== "POST") return jsonResponse(404, { error: "not found" });

    let body: Record<string, unknown>;
    try {
      body = await readJson(request);
    } catch {
      return jsonResponse(400, { error: "invalid json" });
    }

    if (pathname.startsWith("/api/admin/import/")) return this.handleImport(request, pathname, body);
    if (pathname === "/api/login") return this.login(body);
    if (pathname === "/api/register") return this.register(body);
    if (pathname === "/api/check-username") return this.checkUsername(body);
    if (pathname === "/api/reset-password") return this.resetPassword(body);

    const name = await this.authenticatedUser(request);
    if (!name) return jsonResponse(401, { error: "unauthorized" });

    if (pathname === "/api/account") return this.account(name, body);
    if (pathname === "/api/admin/users") return this.adminUsers(name, body);
    if (pathname === "/api/channels") return this.channels(name, body);
    if (pathname === "/api/videos") return this.videos(name, body);
    if (pathname === "/api/share-recipients") return this.shareRecipients(name);
    if (pathname === "/api/share") return this.share(name, body);
    if (pathname === "/api/watched") return this.toggleVideoSet(name, "watched", body);
    if (pathname === "/api/favorite") return this.toggleVideoSet(name, "favorites", body);
    if (pathname === "/api/dismissed") return this.toggleVideoSet(name, "dismissed", body);
    if (pathname === "/api/search") return this.search(body);
    return jsonResponse(404, { error: "not found" });
  }

  private async search(body: Record<string, unknown>): Promise<Response> {
    const query = typeof body.query === "string" ? body.query.trim() : "";
    if (!query) return jsonResponse(400, { error: "query required" });
    try {
      const videos = await searchVideos(query, this.env.YOUTUBE_API_KEY ?? "");
      return jsonResponse(200, { videos });
    } catch {
      return jsonResponse(502, { error: "search failed" });
    }
  }

  private async handleImport(
    request: Request,
    pathname: string,
    body: Record<string, unknown>,
  ): Promise<Response> {
    if (!this.env.MIGRATION_SECRET) return jsonResponse(503, { error: "migration is not configured" });
    const authorization = request.headers.get("Authorization") ?? "";
    if (!constantTimeEqual(authorization, `Bearer ${this.env.MIGRATION_SECRET}`)) {
      return jsonResponse(401, { error: "unauthorized" });
    }
    if (this.setting("legacy_import_complete") === "1") {
      return jsonResponse(409, { error: "legacy import already completed" });
    }

    if (pathname === "/api/admin/import/state") {
      let state: AppState;
      try {
        state = normalizeState(body);
      } catch (error) {
        return jsonResponse(400, { error: error instanceof Error ? error.message : "invalid state format" });
      }
      const importStarted = this.setting("legacy_import_started") === "1";
      if (!importStarted && Object.keys(this.getState().users).length > 0) {
        return jsonResponse(409, { error: "legacy import must start before app data is created" });
      }
      this.saveState(state);
      this.setSetting("legacy_import_started", "1");
      return jsonResponse(200, { imported_users: Object.keys(state.users).length });
    }

    if (pathname === "/api/admin/import/complete") {
      this.setSetting("legacy_import_complete", "1");
      this.deleteSetting("legacy_import_started");
      return jsonResponse(200, { imported: true });
    }

    return jsonResponse(404, { error: "not found" });
  }

  private async toggleVideoSet(
    name: string,
    bucket: "watched" | "favorites" | "dismissed",
    body: Record<string, unknown>,
  ): Promise<Response> {
    const videoId = typeof body.videoId === "string" ? body.videoId : "";
    if (!videoId) return jsonResponse(400, { error: "videoId required" });
    const on = Boolean(body.on);

    const state = this.getState();
    const user = state.users[name];
    if (on && !user[bucket].includes(videoId)) user[bucket] = [...user[bucket], videoId];
    else if (!on) user[bucket] = user[bucket].filter((id) => id !== videoId);
    if (bucket === "favorites" && on && body.video) {
      user.video_cache = { ...user.video_cache, [videoId]: body.video as User["video_cache"][string] };
    }
    this.saveState(state);
    return jsonResponse(200, userSlice(state, name));
  }

  // ponytail: refreshes one user's whole channel/pinned-video set in a single DO call; assumes
  // a user's channel+pinned-video count fits Workers Free's 50-external-subrequest-per-invocation
  // cap (today's biggest user is ~45). Split a user's own refresh across multiple DO calls if a
  // user ever exceeds that.
  // Public (not `private`) so scheduled() on the default export can call it over the DO's RPC
  // interface via the stub — this is never reachable over HTTP, since no fetch() route exposes it.
  async refreshUser(
    name: string,
    fillChannels = false,
  ): Promise<{ failedChannels: string[]; failedPinned: string[] }> {
    const state = this.getState();
    const user = state.users[name];
    const apiKey = this.env.YOUTUBE_API_KEY ?? "";

    const failedChannels: string[] = [];
    const channels: ChannelData[] = [];
    for (const url of user.channel_urls) {
      try {
        let channel = await fetchChannel(url, apiKey);
        const previous = user.channels.find((c) => c.id === channel.id);
        const prevIds = new Set([...(previous?.videos ?? []), ...(previous?.shorts ?? [])].map((v) => v.id));
        const markNew = (videos: ChannelData["videos"]) =>
          videos.map((video) => ({ ...video, is_new: !prevIds.has(video.id) }));
        channel.videos = markNew(channel.videos);
        channel.shorts = markNew(channel.shorts);
        let backfillFailed = false;
        while (fillChannels && channel.videos.length < 12 && channel.next_page_token) {
          try {
            const nextPage = await fetchChannel(url, apiKey, fetch, channel.next_page_token);
            channel = {
              ...channel,
              videos: [...channel.videos, ...markNew(nextPage.videos)],
              shorts: [...channel.shorts, ...markNew(nextPage.shorts)],
              next_page_token: nextPage.next_page_token,
            };
          } catch {
            backfillFailed = true;
            break;
          }
        }
        channels.push(channel);
        if (backfillFailed) failedChannels.push(url);
      } catch {
        failedChannels.push(url);
      }
    }

    const failedPinned: string[] = [];
    const groups = new Map<string, PinnedChannelData>();
    for (const url of user.pinned_video_urls) {
      let video;
      try {
        video = await fetchVideo(url, apiKey);
      } catch {
        failedPinned.push(url);
        continue;
      }
      let group = groups.get(video.channel_id);
      if (!group) {
        group = {
          id: video.channel_id,
          name: video.channel_name,
          url: video.channel_url,
          source_url: url,
          source_urls: [],
          videos: [],
          shorts: [],
        };
        groups.set(video.channel_id, group);
      }
      group.source_urls.push(url);
      group.videos.push({
        id: video.id,
        title: video.title,
        url: video.url,
        thumbnail: video.thumbnail,
        duration: video.duration,
        timestamp: video.timestamp,
        channel_id: video.channel_id,
        is_new: video.is_new,
      });
    }

    const latestState = this.getState();
    const latestUser = latestState.users[name];
    if (latestUser) {
      latestUser.channels = channels;
      latestUser.pinned_channels = [...groups.values()];
      latestUser.generated = new Date().toISOString();
      this.saveState(latestState);
    }
    return { failedChannels, failedPinned };
  }

  private async refreshChannel(name: string, channelId: string, pageToken?: string): Promise<void> {
    const user = this.getState().users[name];
    const previous = user.channels.find((channel) => channel.id === channelId);
    if (!previous) throw new Error("channel not found");

    const channel = await fetchChannel(
      previous.source_url,
      this.env.YOUTUBE_API_KEY ?? "",
      fetch,
      pageToken,
    );
    const previousIds = new Set(
      [...(previous.videos ?? []), ...(previous.shorts ?? [])].map((video) => video.id),
    );
    channel.videos = channel.videos.map((video) => ({ ...video, is_new: !previousIds.has(video.id) }));
    channel.shorts = channel.shorts.map((video) => ({ ...video, is_new: !previousIds.has(video.id) }));

    const latestState = this.getState();
    const latestUser = latestState.users[name];
    const channelIndex = latestUser?.channels.findIndex((item) => item.id === channelId) ?? -1;
    if (!latestUser || channelIndex < 0) return;

    if (pageToken) {
      const current = latestUser.channels[channelIndex];
      const mergeVideos = (existing: ChannelData["videos"], incoming: ChannelData["videos"]) => {
        const byId = new Map(existing.map((video) => [video.id, video]));
        for (const video of incoming) byId.set(video.id, video);
        return [...byId.values()];
      };
      channel.videos = mergeVideos(current.videos ?? [], channel.videos);
      channel.shorts = mergeVideos(current.shorts ?? [], channel.shorts);
    }

    latestUser.channels[channelIndex] = channel;
    latestUser.generated = new Date().toISOString();
    this.saveState(latestState);
  }

  private async channels(name: string, body: Record<string, unknown>): Promise<Response> {
    const action = body.action;
    if (action === "load_more") {
      const channelId = typeof body.channelId === "string" ? body.channelId.trim() : "";
      if (!channelId) return jsonResponse(400, { error: "channelId required" });
      const channel = this.getState().users[name].channels.find((item) => item.id === channelId);
      if (!channel) return jsonResponse(404, { error: "channel not found" });
      if (channel.next_page_token === null) return jsonResponse(200, userSlice(this.getState(), name));
      try {
        await this.refreshChannel(name, channelId, channel.next_page_token ?? undefined);
      } catch {
        return jsonResponse(502, { error: "couldn't load more channel videos" });
      }
      return jsonResponse(200, userSlice(this.getState(), name));
    }

    if (action === "set_shorts") {
      const channelId = typeof body.channelId === "string" ? body.channelId.trim() : "";
      if (!channelId || typeof body.enabled !== "boolean") {
        return jsonResponse(400, { error: "channelId and enabled are required" });
      }
      const state = this.getState();
      const user = state.users[name];
      if (!user.channels.some((channel) => channel.id === channelId)) {
        return jsonResponse(404, { error: "channel not found" });
      }
      user.display_shorts = body.enabled
        ? [...new Set([...user.display_shorts, channelId])]
        : user.display_shorts.filter((id) => id !== channelId);
      this.saveState(state);
      let notice: string | undefined;
      if (body.enabled) {
        try {
          await this.refreshChannel(name, channelId);
        } catch {
          notice = RETRY_NOTICE;
        }
      }
      const response = userSlice(this.getState(), name);
      if (notice) response.notice = notice;
      return jsonResponse(200, response);
    }

    const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
    const url = normalizeChannelUrl(rawUrl);
    let notice: string | undefined;

    if (action === "add" && url) {
      if (!isValidChannelUrl(url)) return jsonResponse(400, { error: "invalid channel url" });
      const state = this.getState();
      const user = state.users[name];
      let changed = false;
      if (!user.channel_urls.includes(url)) {
        user.channel_urls.push(url);
        changed = true;
      }
      const removePinnedUrls = Array.isArray(body.remove_pinned_urls) ? (body.remove_pinned_urls as string[]) : [];
      for (const pinnedUrl of removePinnedUrls) {
        if (user.pinned_video_urls.includes(pinnedUrl)) {
          user.pinned_video_urls = user.pinned_video_urls.filter((u) => u !== pinnedUrl);
          changed = true;
        }
      }
      if (changed) {
        this.saveState(state);
        const { failedChannels } = await this.refreshUser(name);
        if (failedChannels.includes(url)) notice = RETRY_NOTICE;
      }
    } else if (action === "remove" && url) {
      const state = this.getState();
      const user = state.users[name];
      user.channel_urls = user.channel_urls.filter((u) => u !== url);
      this.saveState(state);
      await this.refreshUser(name);
    } else {
      return jsonResponse(400, { error: "action and url required" });
    }

    const response = userSlice(this.getState(), name);
    if (notice) response.notice = notice;
    return jsonResponse(200, response);
  }

  private async videos(name: string, body: Record<string, unknown>): Promise<Response> {
    const action = body.action;
    const url = typeof body.url === "string" ? body.url.trim() : "";
    let notice: string | undefined;

    if (action === "add" && url) {
      const xPostUrl = normalizeXPostUrl(url);
      if (!isValidVideoUrl(url) && !xPostUrl) return jsonResponse(400, { error: "invalid video url" });
      const state = this.getState();
      const user = state.users[name];
      if (xPostUrl) {
        if (!user.x_post_urls.includes(xPostUrl)) user.x_post_urls.push(xPostUrl);
        this.saveState(state);
      } else if (!user.pinned_video_urls.includes(url)) {
        user.pinned_video_urls.push(url);
        this.saveState(state);
        const { failedPinned } = await this.refreshUser(name);
        if (failedPinned.includes(url)) notice = RETRY_NOTICE;
      }
    } else if (action === "remove" && url) {
      const state = this.getState();
      const user = state.users[name];
      const xPostUrl = normalizeXPostUrl(url);
      if (xPostUrl) user.x_post_urls = user.x_post_urls.filter((item) => item !== xPostUrl);
      user.pinned_video_urls = user.pinned_video_urls.filter((u) => u !== url);
      this.saveState(state);
      if (!xPostUrl) await this.refreshUser(name);
    } else {
      return jsonResponse(400, { error: "action and url required" });
    }

    const response = userSlice(this.getState(), name);
    if (notice) response.notice = notice;
    return jsonResponse(200, response);
  }

  private async share(name: string, body: Record<string, unknown>): Promise<Response> {
    const recipientName = typeof body.recipient === "string" ? body.recipient.trim().toLowerCase() : "";
    const type = body.type;
    const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
    if (!recipientName || !rawUrl || (type !== "video" && type !== "channel")) {
      return jsonResponse(400, { error: "recipient, type, and url required" });
    }
    if (recipientName === name) return jsonResponse(400, { error: "you cannot share with yourself" });

    const state = this.getState();
    const recipient = state.users[recipientName];
    if (!recipient?.hash) return jsonResponse(404, { error: "MyTube user not found" });

    let shouldRefresh = false;
    let refreshUrl = "";
    if (type === "video") {
      const xPostUrl = normalizeXPostUrl(rawUrl);
      if (xPostUrl) {
        if (!recipient.x_post_urls.includes(xPostUrl)) {
          recipient.x_post_urls.push(xPostUrl);
          this.saveState(state);
        }
      } else if (isValidVideoUrl(rawUrl)) {
        if (!recipient.pinned_video_urls.includes(rawUrl)) {
          recipient.pinned_video_urls.push(rawUrl);
          refreshUrl = rawUrl;
          shouldRefresh = true;
          this.saveState(state);
        }
      } else {
        return jsonResponse(400, { error: "invalid video url" });
      }
    } else {
      const url = normalizeChannelUrl(rawUrl);
      if (!isValidChannelUrl(url)) return jsonResponse(400, { error: "invalid channel url" });
      if (!recipient.channel_urls.includes(url)) {
        recipient.channel_urls.push(url);
        refreshUrl = url;
        shouldRefresh = true;
        this.saveState(state);
      }
    }

    let notice: string | undefined;
    if (shouldRefresh) {
      if (type === "video") {
        const { failedPinned } = await this.refreshUser(recipientName);
        if (failedPinned.includes(refreshUrl)) notice = RETRY_NOTICE;
      } else {
        const { failedChannels } = await this.refreshUser(recipientName);
        if (failedChannels.includes(refreshUrl)) notice = RETRY_NOTICE;
      }
    }
    const response: Record<string, unknown> = { shared: true, recipient: recipientName };
    if (notice) response.notice = notice;
    return jsonResponse(200, response);
  }

  private shareRecipients(name: string): Response {
    const usernames = Object.entries(this.getState().users)
      .filter(([username, user]) => username !== name && Boolean(user.hash))
      .map(([username]) => username)
      .sort();
    return jsonResponse(200, { usernames });
  }

  private async login(body: Record<string, unknown>): Promise<Response> {
    const name = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!name || !password) return jsonResponse(400, { error: "username and password required" });
    const state = this.getState();
    const user = state.users[name];
    if (!user?.hash) return jsonResponse(401, { error: "unknown user" });
    if (!(await verifyPassword(password, user.salt, user.hash))) {
      return jsonResponse(401, { error: "wrong password" });
    }
    return jsonResponse(200, userSlice(state, name));
  }

  private async register(body: Record<string, unknown>): Promise<Response> {
    if (!this.env.REGISTRATION_PAROLE) return jsonResponse(503, { error: "registration is not configured" });
    if (body.parole !== this.env.REGISTRATION_PAROLE) return jsonResponse(403, { error: "wrong parole" });
    const name = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const confirmPassword = typeof body.confirmPassword === "string" ? body.confirmPassword : "";
    if (!name || !password) return jsonResponse(400, { error: "username and password required" });
    if (password !== confirmPassword) return jsonResponse(400, { error: "passwords do not match" });
    const state = this.getState();
    if (state.users[name]) return jsonResponse(409, { error: "username taken" });
    const credentials = await hashPassword(password);
    const latestState = this.getState();
    if (latestState.users[name]) return jsonResponse(409, { error: "username taken" });
    latestState.users[name] = {
      ...credentials,
      channel_urls: [],
      pinned_video_urls: [],
      x_post_urls: [],
      watched: [],
      favorites: [],
      dismissed: [],
      display_shorts: [],
      video_cache: {},
      channels: [],
      pinned_channels: [],
      generated: null,
    };
    this.saveState(latestState);
    return jsonResponse(200, userSlice(latestState, name));
  }

  private async checkUsername(body: Record<string, unknown>): Promise<Response> {
    const name = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
    const taken = name in this.getState().users;
    return jsonResponse(200, { taken });
  }

  private async resetPassword(body: Record<string, unknown>): Promise<Response> {
    if (!this.env.REGISTRATION_PAROLE) return jsonResponse(503, { error: "password reset is not configured" });
    if (body.parole !== this.env.REGISTRATION_PAROLE) return jsonResponse(403, { error: "wrong parole" });
    const name = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const confirmPassword = typeof body.confirmPassword === "string" ? body.confirmPassword : "";
    if (!name || !password) return jsonResponse(400, { error: "username and password required" });
    if (password !== confirmPassword) return jsonResponse(400, { error: "passwords do not match" });

    const state = this.getState();
    if (!state.users[name]) return jsonResponse(404, { error: "user not found" });
    const credentials = await hashPassword(password);
    const latestState = this.getState();
    const user = latestState.users[name];
    if (!user) return jsonResponse(404, { error: "user not found" });
    latestState.users[name] = { ...user, ...credentials };
    this.saveState(latestState);
    return jsonResponse(200, { message: "password updated" });
  }

  private async account(name: string, body: Record<string, unknown>): Promise<Response> {
    const action = body.action;
    const state = this.getState();
    if (action === "delete") {
      delete state.users[name];
      this.saveState(state);
      return jsonResponse(200, { ok: true });
    }
    if (action === "change_password") {
      const password = typeof body.password === "string" ? body.password : "";
      if (!password) return jsonResponse(400, { error: "password required" });
      const credentials = await hashPassword(password);
      const latestState = this.getState();
      const latestUser = latestState.users[name];
      if (!latestUser) return jsonResponse(401, { error: "unauthorized" });
      latestState.users[name] = { ...latestUser, ...credentials };
      this.saveState(latestState);
      return jsonResponse(200, { ok: true });
    }
    return jsonResponse(400, { error: "action required" });
  }

  private adminUsers(name: string, body: Record<string, unknown>): Response {
    if (name !== "kurt") return jsonResponse(403, { error: "admin access required" });
    const action = body.action;
    const state = this.getState();
    if (action === "list") {
      const users = Object.entries(state.users)
        .filter(([, user]) => Boolean(user.hash))
        .map(([username]) => username)
        .sort();
      return jsonResponse(200, { users });
    }
    if (action === "delete") {
      const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
      if (!username) return jsonResponse(400, { error: "username required" });
      if (username === name) return jsonResponse(400, { error: "cannot delete the admin account" });
      if (!state.users[username]) return jsonResponse(404, { error: "user not found" });
      delete state.users[username];
      this.saveState(state);
      return jsonResponse(200, { ok: true });
    }
    return jsonResponse(400, { error: "action required" });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/")) {
      const id = env.MYTUBE_STORE.idFromName("mytube-global");
      const stub = env.MYTUBE_STORE.get(id);
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const id = env.MYTUBE_STORE.idFromName("mytube-global");
    const stub = env.MYTUBE_STORE.get(id);
    const usernames = await stub.listUsernames();
    ctx.waitUntil(Promise.allSettled(usernames.map((name) => stub.refreshUser(name, true))).then(() => undefined));
  },
};
