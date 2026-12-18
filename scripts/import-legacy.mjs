#!/usr/bin/env node
import { access, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

async function checkedFetch(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const message = await response.text();
    throw new Error(`${url.pathname} failed (${response.status}): ${message}`);
  }
  return response;
}

async function postJson(baseUrl, path, secret, value) {
  return checkedFetch(new URL(path, baseUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(value),
  });
}

function normalizeUser(user) {
  return {
    salt: user.salt,
    hash: user.hash,
    channel_urls: user.channel_urls ?? [],
    pinned_video_urls: user.pinned_video_urls ?? [],
    watched: user.watched ?? [],
    favorites: user.favorites ?? [],
    dismissed: user.dismissed ?? [],
    video_cache: user.video_cache ?? {},
    channels: [],
    pinned_channels: [],
    generated: null,
  };
}

async function main() {
  const [target, statePath = resolve(ROOT, "state.json")] = process.argv.slice(2);
  const secret = process.env.MIGRATION_SECRET;
  if (!target || !secret) {
    throw new Error("Usage: MIGRATION_SECRET=<secret> node scripts/import-legacy.mjs <worker-url> [state.json]");
  }
  const baseUrl = new URL(target);
  if (!["http:", "https:"].includes(baseUrl.protocol)) throw new Error("Worker URL must use HTTP or HTTPS");
  await access(statePath);
  const legacyState = JSON.parse(await readFile(statePath, "utf8"));
  if (!legacyState || typeof legacyState.users !== "object" || Array.isArray(legacyState.users)) {
    throw new Error("Legacy state file has no users object");
  }

  const users = {};
  for (const [username, user] of Object.entries(legacyState.users)) {
    users[username] = normalizeUser(user);
  }

  const stateResponse = await postJson(baseUrl, "/api/admin/import/state", secret, { users });
  const importedState = await stateResponse.json();
  console.log(`Imported state for ${importedState.imported_users} users.`);

  await checkedFetch(new URL("/api/admin/import/complete", baseUrl), {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}` },
  });
  console.log("Import complete.");
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
