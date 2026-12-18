import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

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

export { authHeaders, newUsername, register };
