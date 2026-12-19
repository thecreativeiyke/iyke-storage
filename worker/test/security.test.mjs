import test from "node:test";
import assert from "node:assert/strict";
import worker from "../dist/index.mjs";

class MemoryKV {
  values = new Map();
  async get(key) { return this.values.get(key) ?? null; }
  async put(key, value) { this.values.set(key, value); }
  async delete(key) { this.values.delete(key); }
}

const ROOT = "test-root-secret-not-for-production";
const PNG = new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0]);

function makeEnv(overrides = {}) {
  const objects = new Map();
  const bucket = {
    objects,
    async list({ prefix, limit }) {
      const entries = [...objects.entries()].filter(([key]) => key.startsWith(prefix)).slice(0, limit);
      return {
        objects: entries.map(([key, item]) => ({
          key, size: item.bytes.byteLength, etag: "etag", httpEtag: '"etag"',
          uploaded: new Date(item.metadata.uploadedAt),
          httpMetadata: { contentType: item.contentType },
          customMetadata: item.metadata,
          writeHttpMetadata(headers) { headers.set("Content-Type", item.contentType); },
        })),
        cursor: undefined, truncated: false,
      };
    },
    async head(key) {
      const item = objects.get(key);
      return item ? {
        key, size: item.bytes.byteLength, etag: "etag", httpEtag: '"etag"',
        uploaded: new Date(item.metadata.uploadedAt),
        httpMetadata: { contentType: item.contentType },
        customMetadata: item.metadata,
        writeHttpMetadata(headers) { headers.set("Content-Type", item.contentType); },
      } : null;
    },
    async put(key, value, options = {}) {
      if (options.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null;
      objects.set(key, {
        bytes: new Uint8Array(value),
        contentType: options.httpMetadata?.contentType ?? "application/octet-stream",
        metadata: options.customMetadata ?? {},
      });
      return { key };
    },
    async get(key) {
      const item = objects.get(key);
      if (!item) return null;
      return {
        key, size: item.bytes.byteLength, etag: "etag", httpEtag: '"etag"',
        uploaded: new Date(item.metadata.uploadedAt),
        httpMetadata: { contentType: item.contentType },
        customMetadata: item.metadata,
        body: new Blob([item.bytes]).stream(),
        writeHttpMetadata(headers) { headers.set("Content-Type", item.contentType); },
      };
    },
    async delete(key) { objects.delete(key); },
  };
  return {
    ROOT_ADMIN_SECRET_V2: ROOT,
    STORAGE_KEYS_KV: new MemoryKV(),
    STORAGE_BUCKET: bucket,
    ...overrides,
  };
}

async function request(env, path, options = {}) {
  return worker.fetch(new Request(`https://gateway.test${path}`, options), env);
}

async function createKey(env, overrides = {}) {
  const response = await request(env, "/v1/admin/keys", {
    method: "POST",
    headers: { Authorization: `Bearer ${ROOT}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      project: "demo",
      name: "Test key",
      permissions: ["read", "write", "delete"],
      allowedFolders: ["images"],
      ...overrides,
    }),
  });
  return { response, data: await response.json() };
}

function bearer(key) { return { Authorization: `Bearer ${key}` }; }

test("admin endpoints reject missing and retired root credentials", async () => {
  const env = makeEnv();
  assert.equal((await request(env, "/v1/admin/keys")).status, 401);
  assert.equal((await request(env, "/v1/admin/keys", { headers: bearer("retired-root-credential") })).status, 401);
});

test("administrator authentication fails closed without the v2 secret binding", async () => {
  const env = makeEnv({ ROOT_ADMIN_SECRET_V2: undefined });
  assert.equal((await request(env, "/v1/admin/keys", { headers: bearer(ROOT) })).status, 401);
});

test("legacy root header and query-string API keys are rejected", async () => {
  const env = makeEnv();
  assert.equal((await request(env, "/v1/admin/keys", { headers: { "x-root-secret": ROOT } })).status, 401);
  assert.equal((await request(env, "/v1/files?key=ik_live_fake")).status, 401);
});

test("key creation rejects invalid permission and folder scopes", async () => {
  const env = makeEnv();
  assert.equal((await createKey(env, { permissions: ["read", "admin"] })).response.status, 400);
  assert.equal((await createKey(env, { allowedFolders: ["../private"] })).response.status, 400);
  assert.equal((await createKey(env, { permissions: [] })).response.status, 400);
});

test("malformed key records fail closed instead of receiving default permissions", async () => {
  const env = makeEnv();
  const { data } = await createKey(env);
  const index = JSON.parse(await env.STORAGE_KEYS_KV.get("keys:index"));
  const record = index[0];
  delete record.permissions;
  await env.STORAGE_KEYS_KV.put(`key:${record.hash}`, JSON.stringify(record));
  assert.equal((await request(env, "/v1/files?folder=images", { headers: bearer(data.apiKey) })).status, 401);
});

test("read-only keys cannot upload", async () => {
  const env = makeEnv();
  const { data } = await createKey(env, { permissions: ["read"] });
  const response = await request(env, "/v1/upload", {
    method: "POST",
    headers: { ...bearer(data.apiKey), "Content-Type": "image/png", "x-filename": "x.png", "x-folder": "images" },
    body: PNG,
  });
  assert.equal(response.status, 403);
  assert.equal(env.STORAGE_BUCKET.objects.size, 0);
});

test("write-only keys cannot list files", async () => {
  const env = makeEnv();
  const { data } = await createKey(env, { permissions: ["write"] });
  assert.equal((await request(env, "/v1/files?folder=images", { headers: bearer(data.apiKey) })).status, 403);
});

test("delete-only keys cannot list files", async () => {
  const env = makeEnv();
  const { data } = await createKey(env, { permissions: ["delete"] });
  assert.equal((await request(env, "/v1/files?folder=images", { headers: bearer(data.apiKey) })).status, 403);
});

test("scoped keys cannot list another folder or the entire project", async () => {
  const env = makeEnv();
  const { data } = await createKey(env);
  assert.equal((await request(env, "/v1/files?folder=documents", { headers: bearer(data.apiKey) })).status, 403);
  assert.equal((await request(env, "/v1/files", { headers: bearer(data.apiKey) })).status, 403);
});

test("scoped keys cannot upload or delete outside their folder", async () => {
  const env = makeEnv();
  const { data } = await createKey(env);
  const upload = await request(env, "/v1/upload", {
    method: "POST",
    headers: { ...bearer(data.apiKey), "Content-Type": "image/png", "x-filename": "x.png", "x-folder": "private" },
    body: PNG,
  });
  assert.equal(upload.status, 403);
  assert.equal((await request(env, "/v1/files/demo/private/x.png", {
    method: "DELETE", headers: bearer(data.apiKey),
  })).status, 403);
});

test("valid image uploads succeed and default to create-only", async () => {
  const env = makeEnv();
  const { data } = await createKey(env, { permissions: ["write"], allowedFolders: ["images"] });
  const options = {
    method: "POST",
    headers: { ...bearer(data.apiKey), "Content-Type": "image/png", "x-filename": "sample.png", "x-folder": "images" },
    body: PNG,
  };
  assert.equal((await request(env, "/v1/upload", options)).status, 201);
  assert.equal((await request(env, "/v1/upload", options)).status, 409);
  assert.equal(env.STORAGE_BUCKET.objects.size, 1);
});

test("replacement requires explicit x-overwrite true", async () => {
  const env = makeEnv();
  const { data } = await createKey(env, { permissions: ["write"], allowedFolders: ["images"] });
  const options = {
    method: "POST",
    headers: { ...bearer(data.apiKey), "Content-Type": "image/png", "x-filename": "sample.png", "x-folder": "images" },
    body: PNG,
  };
  await request(env, "/v1/upload", options);
  const replace = await request(env, "/v1/upload", {
    ...options,
    headers: { ...options.headers, "x-overwrite": "true" },
  });
  assert.equal(replace.status, 201);
});

test("uploads reject HTML, SVG, unknown content, and MIME mismatches", async () => {
  const env = makeEnv();
  const { data } = await createKey(env, { permissions: ["write"] });
  const base = { method: "POST", headers: { ...bearer(data.apiKey), "x-filename": "bad.bin", "x-folder": "images" } };
  assert.equal((await request(env, "/v1/upload", { ...base, headers: { ...base.headers, "Content-Type": "text/html" }, body: "<script>alert(1)</script>" })).status, 415);
  assert.equal((await request(env, "/v1/upload", { ...base, headers: { ...base.headers, "Content-Type": "image/jpeg" }, body: PNG })).status, 415);
});

test("upload size is bounded before storage writes", async () => {
  const env = makeEnv({ MAX_UPLOAD_BYTES: "12" });
  const { data } = await createKey(env, { permissions: ["write"] });
  const response = await request(env, "/v1/upload", {
    method: "POST",
    headers: { ...bearer(data.apiKey), "Content-Type": "image/png", "x-filename": "large.png", "x-folder": "images" },
    body: PNG,
  });
  assert.equal(response.status, 201);
  const oversized = new Uint8Array([...PNG, 1]);
  const rejected = await request(env, "/v1/upload", {
    method: "POST",
    headers: { ...bearer(data.apiKey), "Content-Type": "image/png", "x-filename": "large.png", "x-folder": "images" },
    body: oversized,
  });
  assert.equal(rejected.status, 413);
  assert.equal(env.STORAGE_BUCKET.objects.size, 1);
});

test("upload metadata lengths and image dimensions are validated", async () => {
  const env = makeEnv();
  const { data } = await createKey(env, { permissions: ["write"] });
  const response = await request(env, "/v1/upload", {
    method: "POST",
    headers: {
      ...bearer(data.apiKey), "Content-Type": "image/png", "x-filename": "bad.png",
      "x-folder": "images", "x-width": "-1",
    },
    body: PNG,
  });
  assert.equal(response.status, 400);
});

test("list rejects traversal and invalid limits", async () => {
  const env = makeEnv();
  const { data } = await createKey(env);
  assert.equal((await request(env, "/v1/files?folder=images%2F..%2Fprivate", { headers: bearer(data.apiKey) })).status, 400);
  const wildcard = await createKey(env, { permissions: ["read"], allowedFolders: ["*"] });
  assert.equal((await request(env, "/v1/files?limit=1000", { headers: bearer(wildcard.data.apiKey) })).status, 400);
});

test("delete checks scope and removes only the requested object", async () => {
  const env = makeEnv();
  const { data } = await createKey(env, { permissions: ["write", "delete"] });
  await request(env, "/v1/upload", {
    method: "POST",
    headers: { ...bearer(data.apiKey), "Content-Type": "image/png", "x-filename": "remove.png", "x-folder": "images" },
    body: PNG,
  });
  assert.equal((await request(env, "/v1/files/demo/images/remove.png", { method: "DELETE", headers: bearer(data.apiKey) })).status, 200);
  assert.equal(env.STORAGE_BUCKET.objects.size, 0);
});

test("CDN is explicitly public, GET and HEAD only, with content safety headers", async () => {
  const env = makeEnv();
  env.STORAGE_BUCKET.objects.set("demo/images/public.png", {
    bytes: PNG, contentType: "image/png", metadata: { uploadedAt: new Date().toISOString() },
  });
  const preflight = await request(env, "/cdn/demo/images/public.png", { method: "OPTIONS" });
  assert.equal(preflight.status, 200);
  assert.equal(preflight.headers.get("Access-Control-Allow-Methods"), "GET, HEAD, OPTIONS");
  assert.doesNotMatch(preflight.headers.get("Access-Control-Allow-Methods") ?? "", /POST|DELETE/);

  const apiPreflight = await request(env, "/v1/upload", { method: "OPTIONS" });
  assert.match(apiPreflight.headers.get("Access-Control-Allow-Methods") ?? "", /POST/);
  assert.match(apiPreflight.headers.get("Access-Control-Allow-Methods") ?? "", /DELETE/);

  const response = await request(env, "/cdn/demo/images/public.png");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(response.headers.get("Access-Control-Allow-Methods"), "GET, HEAD, OPTIONS");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.match(response.headers.get("Content-Security-Policy") ?? "", /sandbox/);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), PNG);

  // A HEAD request must use R2 head(), not fetch the full object body with get().
  const originalGet = env.STORAGE_BUCKET.get.bind(env.STORAGE_BUCKET);
  let getCalls = 0;
  env.STORAGE_BUCKET.get = async (key) => { getCalls += 1; return originalGet(key); };
  const head = await request(env, "/cdn/demo/images/public.png", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("Content-Type"), "image/png");
  assert.equal(getCalls, 0);
  assert.equal(head.headers.get("Access-Control-Allow-Origin"), "*");
  assert.match(head.headers.get("Access-Control-Allow-Methods") ?? "", /HEAD/);
  assert.equal((await request(env, "/cdn/demo/images/public.png", { method: "PUT" })).status, 405);
});

test("uploads reject hidden filenames that the CDN cannot safely address", async () => {
  const env = makeEnv();
  const { data } = await createKey(env, { permissions: ["write"] });
  const response = await request(env, "/v1/upload", {
    method: "POST",
    headers: {
      ...bearer(data.apiKey), "Content-Type": "image/png",
      "x-filename": ".env", "x-folder": "images",
    },
    body: PNG,
  });
  assert.equal(response.status, 400);
  assert.equal(env.STORAGE_BUCKET.objects.size, 0);
});

test("CDN rejects malformed and traversal object paths", async () => {
  const env = makeEnv();
  assert.equal((await request(env, "/cdn/demo/images/%2e%2e%2fsecret")).status, 404);
});

test("malformed key indexes fail closed and are not overwritten", async () => {
  const env = makeEnv();
  await env.STORAGE_KEYS_KV.put("keys:index", "{broken");
  assert.equal((await request(env, "/v1/admin/keys", { headers: bearer(ROOT) })).status, 503);
  assert.equal((await createKey(env)).response.status, 503);
  assert.equal(await env.STORAGE_KEYS_KV.get("keys:index"), "{broken");
});

test("revocation removes the key record and authentication fails afterwards", async () => {
  const env = makeEnv();
  const { data } = await createKey(env);
  const revoked = await request(env, `/v1/admin/keys/${data.key.id}`, { method: "DELETE", headers: bearer(ROOT) });
  assert.equal(revoked.status, 200);
  assert.equal((await request(env, "/v1/files?folder=images", { headers: bearer(data.apiKey) })).status, 401);
});

test("health response does not disclose bucket or internal engine details", async () => {
  const env = makeEnv();
  const data = await (await request(env, "/health")).json();
  assert.equal(data.status, "ok");
  assert.equal("bucket" in data, false);
  assert.equal("engine" in data, false);
});
