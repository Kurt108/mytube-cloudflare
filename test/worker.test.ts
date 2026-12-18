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

export { authHeaders, newUsername, register };
