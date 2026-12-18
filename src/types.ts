export interface VideoEntry {
  id: string;
  title: string;
  url: string;
  thumbnail: string;
  duration: number;
  timestamp: number | null;
  channel_id: string;
  is_new: boolean;
}

export interface ChannelData {
  id: string;
  name: string;
  url: string;
  source_url: string;
  videos: VideoEntry[];
  shorts: VideoEntry[];
  next_page_token?: string | null;
}

export interface PinnedChannelData extends ChannelData {
  source_urls: string[]; // plural — multiple pinned videos can share a channel
}

export interface User {
  salt: string;
  hash: string | null;
  channel_urls: string[];
  pinned_video_urls: string[];
  x_post_urls: string[];
  watched: string[];
  favorites: string[];
  dismissed: string[];
  display_shorts: string[];
  video_cache: Record<string, VideoEntry>;
  channels: ChannelData[];
  pinned_channels: PinnedChannelData[];
  generated: string | null;
}

export interface AppState {
  users: Record<string, User>;
}

export interface Env {
  ASSETS: Fetcher;
  MYTUBE_STORE: DurableObjectNamespace<import("./index").MytubeStore>;
  YOUTUBE_API_KEY?: string;
  REGISTRATION_PAROLE?: string;
  MIGRATION_SECRET?: string;
}
