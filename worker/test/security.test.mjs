import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";

class MemoryKV {
  constructor() { this.values = new Map(); }
  async get(key) { return this.values.get(key) ?? null; }
  async put(key, value) { this.values.set(key, value); }
  async delete(key) { this.values.delete(key); }
}

function makeEnv(overrides = {}) {
  return {
    ROOT_ADMIN_SECRET_V2: "test-root-secret-not-for-production",
    STORAGE_KEYS_KV: new MemoryKV(),
    STORAGE_BUCKET: {
      async list() { return { objects: [], cursor: undefined, truncated: false }; },
      async head() { return { size: 1 }; },
      async delete() {},
      async put() {},
      async get() { return null; },
    },
    ...overrides,
  };
}

async function request(env, path, { method = "GET", headers = {}, body } = {}) {
  const pending = [];
  const response = await worker.fetch(new Request(`https://gateway.test${path}`, {
    method, headers, body,
  }), env, { waitUntil(promise) { pending.push(promise); } });
  await Promise.all(pending);
  return response;
}

async function createKey(env, options = {}) {
  const response = await request(env, "/v1/admin/keys", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-root-secret-not-for-production",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      project: "demo",
      name: "Regression test key",
      permissions: ["read", "delete"],
      allowedFolders: ["images"],
      ...options,
    }),
  });
  return { response, data: await response.json() };
}

test("admin endpoints reject requests without the configured root secret", async () => {
  const env = makeEnv();
  const response = await request(env, "/v1/admin/keys");
  assert.equal(response.status, 401);
});

test("admin endpoints reject the former hardcoded root credential", async () => {
  const env = makeEnv();
  const response = await request(env, "/v1/admin/keys", {
    headers: { Authorization: "Bearer retired-root-credential" },
  });
  assert.equal(response.status, 401);
});

test("the former development master API key is no longer accepted", async () => {
  const env = makeEnv();
  const response = await request(env, "/v1/files", {
    headers: { Authorization: "Bearer retired-dev-master-key" },
  });
  assert.equal(response.status, 401);
});

test("API keys in query strings are rejected", async () => {
  const env = makeEnv();
  const response = await request(env, "/v1/files?key=ik_live_not-a-real-key");
  assert.equal(response.status, 401);
});

test("admin key listing does not synthesize a development master key", async () => {
  const env = makeEnv();
  const response = await request(env, "/v1/admin/keys", {
    headers: { Authorization: "Bearer test-root-secret-not-for-production" },
  });
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.count, 0);
  assert.deepEqual(data.keys, []);
});

test("key creation rejects missing permission and folder scopes", async () => {
  const env = makeEnv();
  const { response, data } = await createKey(env, {
    permissions: undefined,
    allowedFolders: undefined,
  });
  assert.equal(response.status, 400);
  assert.match(data.error, /permissions/);
});

test("key creation rejects unknown permissions", async () => {
  const env = makeEnv();
  const { response, data } = await createKey(env, { permissions: ["read", "admin"] });
  assert.equal(response.status, 400);
  assert.match(data.error, /permissions/);
});

test("key creation rejects malformed folder scopes", async () => {
  const env = makeEnv();
  const { response, data } = await createKey(env, { allowedFolders: ["../private"] });
  assert.equal(response.status, 400);
  assert.match(data.error, /allowedFolders/);
});

test("a scoped key cannot list another folder", async () => {
  const env = makeEnv();
  const { response, data } = await createKey(env);
  assert.equal(response.status, 201);
  const list = await request(env, "/v1/files?folder=documents", {
    headers: { Authorization: `Bearer ${data.apiKey}` },
  });
  assert.equal(list.status, 403);
});

test("a scoped key cannot list the entire project without wildcard scope", async () => {
  const env = makeEnv();
  const { response, data } = await createKey(env);
  assert.equal(response.status, 201);
  const list = await request(env, "/v1/files", {
    headers: { Authorization: `Bearer ${data.apiKey}` },
  });
  assert.equal(list.status, 403);
});

test("a scoped key cannot delete an object in another folder", async () => {
  const env = makeEnv();
  const { response, data } = await createKey(env);
  assert.equal(response.status, 201);
  const remove = await request(env, "/v1/files/demo/private/secret.png", {
    method: "DELETE",
    headers: { Authorization: `Bearer ${data.apiKey}` },
  });
  assert.equal(remove.status, 403);
});

test("admin list remains usable with an empty key index", async () => {
  const env = makeEnv();
  await env.STORAGE_KEYS_KV.put("keys:index", "[]");
  const response = await request(env, "/v1/admin/keys", {
    headers: { Authorization: "Bearer test-root-secret-not-for-production" },
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.keys, []);
});

test("the legacy x-root-secret header is not accepted", async () => {
  const env = makeEnv();
  const response = await request(env, "/v1/admin/keys", {
    headers: { "x-root-secret": "test-root-secret-not-for-production" },
  });
  assert.equal(response.status, 401);
});

test("a scoped key cannot upload outside its allowed folder", async () => {
  const env = makeEnv();
  let writes = 0;
  env.STORAGE_BUCKET.put = async () => { writes += 1; };
  const { response, data } = await createKey(env, {
    permissions: ["write"],
    allowedFolders: ["images"],
  });
  assert.equal(response.status, 201);
  const upload = await request(env, "/v1/upload", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${data.apiKey}`,
      "Content-Type": "text/plain",
      "x-filename": "sample.txt",
      "x-folder": "private",
    },
    body: "test content",
  });
  assert.equal(upload.status, 403);
  assert.equal(writes, 0);
});

test("a scoped key can upload inside its allowed folder", async () => {
  const env = makeEnv();
  let storedKey = null;
  env.STORAGE_BUCKET.put = async (key) => { storedKey = key; };
  const { response, data } = await createKey(env, {
    permissions: ["write"],
    allowedFolders: ["images"],
  });
  assert.equal(response.status, 201);
  const upload = await request(env, "/v1/upload", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${data.apiKey}`,
      "Content-Type": "text/plain",
      "x-filename": "sample.txt",
      "x-folder": "images",
    },
    body: "test content",
  });
  assert.equal(upload.status, 201);
  assert.equal(storedKey, "demo/images/sample.txt");
});

test("listing rejects path traversal folder values", async () => {
  const env = makeEnv();
  const { response, data } = await createKey(env);
  assert.equal(response.status, 201);
  const list = await request(env, "/v1/files?folder=images%2F..%2Fprivate", {
    headers: { Authorization: `Bearer ${data.apiKey}` },
  });
  assert.equal(list.status, 400);
});

test("revoking a valid key removes its authentication record", async () => {
  const env = makeEnv();
  const { response, data } = await createKey(env);
  assert.equal(response.status, 201);
  const revoke = await request(env, `/v1/admin/keys/${data.key.id}`, {
    method: "DELETE",
    headers: { Authorization: "Bearer test-root-secret-not-for-production" },
  });
  assert.equal(revoke.status, 200);
  const use = await request(env, "/v1/files?folder=images", {
    headers: { Authorization: `Bearer ${data.apiKey}` },
  });
  assert.equal(use.status, 401);
});

test("admin listing tolerates malformed KV index contents", async () => {
  const env = makeEnv();
  await env.STORAGE_KEYS_KV.put("keys:index", "{not-json");
  const response = await request(env, "/v1/admin/keys", {
    headers: { Authorization: "Bearer test-root-secret-not-for-production" },
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.keys, []);
});

test("admin listing ignores non-object index entries", async () => {
  const env = makeEnv();
  await env.STORAGE_KEYS_KV.put("keys:index", JSON.stringify([null, "bad", 42]));
  const response = await request(env, "/v1/admin/keys", {
    headers: { Authorization: "Bearer test-root-secret-not-for-production" },
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.keys, []);
});

test("listing rejects invalid limits", async () => {
  const env = makeEnv();
  const { response, data } = await createKey(env, {
    permissions: ["read"],
    allowedFolders: ["*"],
  });
  assert.equal(response.status, 201);
  const list = await request(env, "/v1/files?limit=1000", {
    headers: { Authorization: `Bearer ${data.apiKey}` },
  });
  assert.equal(list.status, 400);
});

test("administrator authentication fails closed when the secret binding is absent", async () => {
  const env = makeEnv({ ROOT_ADMIN_SECRET_V2: undefined });
  const response = await request(env, "/v1/admin/keys", {
    headers: { Authorization: "Bearer test-root-secret-not-for-production" },
  });
  assert.equal(response.status, 401);
});
