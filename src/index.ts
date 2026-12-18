import { DurableObject } from "cloudflare:workers";

interface Env {
  ASSETS: Fetcher;
  MYTUBE_STORE: DurableObjectNamespace<MytubeStore>;
  YOUTUBE_API_KEY?: string;
  REGISTRATION_PAROLE?: string;
  MIGRATION_SECRET?: string;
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

  async fetch(_request: Request): Promise<Response> {
    return Response.json({ error: "not found" }, { status: 404 });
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
};
