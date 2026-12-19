import test from "node:test";
import assert from "node:assert/strict";

const rawBase = process.env.STAGING_URL ?? "";
const adminSecret = process.env.STAGING_ADMIN_SECRET ?? "";
if (!rawBase || !adminSecret) {
  throw new Error("STAGING_URL and STAGING_ADMIN_SECRET are required");
}

const baseUrl = new URL(rawBase);
const EXPECTED_STAGING_HOST = "iyke-storage-gateway-staging.iyke-storage-gateway.workers.dev";
if (baseUrl.protocol !== "https:" || baseUrl.hostname !== EXPECTED_STAGING_HOST || baseUrl.pathname !== "/" || baseUrl.search || baseUrl.hash) {
  throw new Error(`Refusing non-staging or unexpected target: ${baseUrl.origin}`);
}
const BASE = baseUrl.origin;

const PNG_A = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_B = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x60, 0x00, 0x02, 0x00,
  0x00, 0x05, 0x00, 0x01, 0xa5, 0xf6, 0x45, 0x40,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);

const workflowId = (process.env.CIRCLE_WORKFLOW_ID ?? process.env.CIRCLE_BUILD_NUM ?? crypto.randomUUID())
  .toLowerCase()
  .replace(/[^a-z0-9]/g, "")
  .slice(0, 20);
const project = `ci${workflowId}`.slice(0, 63);
const keyName = `circleci-${workflowId}`;
const folder = "integration";
const filenames = ["first.png", "second.png"];
const expectedObjectKeys = filenames.map((name) => `${project}/${folder}/${name}`);
const adminHeaders = {
  Authorization: `Bearer ${adminSecret}`,
  "Content-Type": "application/json",
};
const state = { keyId: null, apiKey: null };

async function request(path, options = {}) {
  return fetch(`${BASE}${path}`, {
    ...options,
    signal: options.signal ?? AbortSignal.timeout(20_000),
  });
}

function apiHeaders() {
  assert.ok(state.apiKey, "API key must exist before making authenticated requests");
  return { Authorization: `Bearer ${state.apiKey}` };
}

async function readJson(response, label) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    assert.fail(`${label}: expected JSON, received HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
}

async function upload(filename, bytes) {
  return request("/v1/upload", {
    method: "POST",
    headers: {
      ...apiHeaders(),
      "Content-Type": "image/png",
      "x-folder": folder,
      "x-filename": filename,
    },
    body: bytes,
  });
}

async function cleanup() {
  const failures = [];
  if (state.apiKey) {
    const cleanupKeys = new Set(expectedObjectKeys);
    try {
      const initialList = await request(`/v1/files?folder=${folder}&limit=100`, { headers: apiHeaders() });
      if (initialList.status === 200) {
        const data = await readJson(initialList, "pre-cleanup list");
        for (const file of data.files ?? []) {
          if (typeof file.key === "string" && file.key.startsWith(`${project}/${folder}/`)) {
            cleanupKeys.add(file.key);
          }
        }
      } else {
        failures.push(`pre-cleanup list: HTTP ${initialList.status}`);
      }
    } catch (error) {
      failures.push(`pre-cleanup list: ${error.message}`);
    }

    for (const key of cleanupKeys) {
      try {
        const response = await request(`/v1/files/${encodeURIComponent(key)}`, {
          method: "DELETE",
          headers: apiHeaders(),
        });
        if (![200, 404].includes(response.status)) {
          failures.push(`object cleanup ${key}: HTTP ${response.status}`);
        }
      } catch (error) {
        failures.push(`object cleanup ${key}: ${error.message}`);
      }

      try {
        const response = await request(`/cdn/${key}`);
        if (response.status !== 404) {
          failures.push(`object verification ${key}: expected 404, received ${response.status}`);
        }
      } catch (error) {
        failures.push(`object verification ${key}: ${error.message}`);
      }
    }

    try {
      const listed = await request(`/v1/files?folder=${folder}&limit=100`, { headers: apiHeaders() });
      if (listed.status !== 200) {
        failures.push(`empty-prefix verification: HTTP ${listed.status}`);
      } else {
        const data = await readJson(listed, "cleanup list verification");
        if (!Array.isArray(data.files) || data.files.length !== 0) {
          failures.push(`empty-prefix verification: ${Array.isArray(data.files) ? data.files.length : "invalid"} objects remain`);
        }
      }
    } catch (error) {
      failures.push(`empty-prefix verification: ${error.message}`);
    }
  }

  if (!state.keyId) {
    try {
      const response = await request("/v1/admin/keys", { headers: adminHeaders });
      if (response.status === 200) {
        const data = await readJson(response, "cleanup key lookup");
        const matching = data.keys?.find((key) => key.name === keyName);
        if (matching?.id) state.keyId = matching.id;
      } else {
        failures.push(`key lookup for cleanup: HTTP ${response.status}`);
      }
    } catch (error) {
      failures.push(`key lookup for cleanup: ${error.message}`);
    }
  }

  if (state.keyId) {
    try {
      const response = await request(`/v1/admin/keys/${encodeURIComponent(state.keyId)}`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      if (![200, 404].includes(response.status)) {
        failures.push(`key revocation: HTTP ${response.status}`);
      }
    } catch (error) {
      failures.push(`key revocation: ${error.message}`);
    }
  }

  if (state.apiKey) {
    try {
      const response = await request(`/v1/files?folder=${folder}`, { headers: apiHeaders() });
      if (response.status !== 401) {
        failures.push(`revocation verification: expected 401, received ${response.status}`);
      }
    } catch (error) {
      failures.push(`revocation verification: ${error.message}`);
    }
  }

  if (failures.length) {
    throw new Error(`Staging cleanup was not fully verified:\n- ${failures.join("\n- ")}`);
  }
}

test("deployed staging Worker performs real R2 and KV operations", async () => {
  try {
    const health = await request("/health");
    assert.equal(health.status, 200);
    assert.equal((await readJson(health, "health")).status, "ok");

    assert.equal((await request("/v1/admin/keys")).status, 401);
    assert.equal((await request("/v1/admin/keys", {
      headers: { Authorization: "Bearer deliberately-wrong-staging-secret" },
    })).status, 401);

    const createdResponse = await request("/v1/admin/keys", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        project,
        name: keyName,
        permissions: ["read", "write", "delete"],
        allowedFolders: [folder],
      }),
    });
    assert.equal(createdResponse.status, 201);
    const created = await readJson(createdResponse, "create API key");
    assert.equal(created.success, true);
    state.keyId = typeof created.key?.id === "string" ? created.key.id : null;
    state.apiKey = typeof created.apiKey === "string" ? created.apiKey : null;
    assert.equal(typeof state.keyId, "string");
    assert.equal(typeof state.apiKey, "string");

    const firstUpload = await upload(filenames[0], PNG_A);
    assert.equal(firstUpload.status, 201);
    const firstData = await readJson(firstUpload, "first upload");
    assert.equal(firstData.data.key, expectedObjectKeys[0]);

    const duplicate = await upload(filenames[0], PNG_A);
    assert.equal(duplicate.status, 409, "default upload must be create-only");

    const overwrite = await request("/v1/upload", {
      method: "POST",
      headers: {
        ...apiHeaders(),
        "Content-Type": "image/png",
        "x-folder": folder,
        "x-filename": filenames[0],
        "x-overwrite": "true",
      },
      body: PNG_B,
    });
    assert.equal(overwrite.status, 201, "explicit overwrite must replace the existing R2 object");
    assert.equal((await readJson(overwrite, "overwrite")).data.key, expectedObjectKeys[0]);

    const secondUpload = await upload(filenames[1], PNG_A);
    assert.equal(secondUpload.status, 201);
    assert.equal((await readJson(secondUpload, "second upload")).data.key, expectedObjectKeys[1]);

    const cdnGet = await request(`/cdn/${expectedObjectKeys[0]}`);
    assert.equal(cdnGet.status, 200);
    assert.equal(cdnGet.headers.get("Content-Type"), "image/png");
    assert.deepEqual(Buffer.from(await cdnGet.arrayBuffer()), PNG_B, "CDN GET must return the overwritten R2 bytes");

    const cdnHead = await request(`/cdn/${expectedObjectKeys[0]}`, { method: "HEAD" });
    assert.equal(cdnHead.status, 200);
    assert.equal(cdnHead.headers.get("Content-Type"), "image/png");
    assert.equal(cdnHead.headers.get("Access-Control-Allow-Origin"), "*");
    assert.ok(cdnHead.headers.get("ETag"), "HEAD should expose the stored object's ETag");
    assert.equal((await cdnHead.arrayBuffer()).byteLength, 0, "HEAD response must not contain a body");

    const outsideScope = await request("/v1/upload", {
      method: "POST",
      headers: {
        ...apiHeaders(),
        "Content-Type": "image/png",
        "x-folder": "outside",
        "x-filename": "denied.png",
      },
      body: PNG_A,
    });
    assert.equal(outsideScope.status, 403);

    const invalidMime = await request("/v1/upload", {
      method: "POST",
      headers: {
        ...apiHeaders(),
        "Content-Type": "image/svg+xml",
        "x-folder": folder,
        "x-filename": "rejected.svg",
      },
      body: "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
    });
    assert.equal(invalidMime.status, 415);

    const firstPageResponse = await request(`/v1/files?folder=${folder}&limit=1`, { headers: apiHeaders() });
    assert.equal(firstPageResponse.status, 200);
    const firstPage = await readJson(firstPageResponse, "first list page");
    assert.equal(firstPage.files.length, 1);
    assert.equal(firstPage.truncated, true);
    assert.equal(typeof firstPage.cursor, "string");
    assert.ok(firstPage.cursor.length > 0);

    const secondPageResponse = await request(
      `/v1/files?folder=${folder}&limit=1&cursor=${encodeURIComponent(firstPage.cursor)}`,
      { headers: apiHeaders() },
    );
    assert.equal(secondPageResponse.status, 200);
    const secondPage = await readJson(secondPageResponse, "second list page");
    assert.equal(secondPage.files.length, 1);
    assert.equal(secondPage.truncated, false);
    assert.deepEqual(
      new Set([...firstPage.files, ...secondPage.files].map((file) => file.key)),
      new Set(expectedObjectKeys),
    );

    const apiPreflight = await request("/v1/upload", {
      method: "OPTIONS",
      headers: { "Access-Control-Request-Method": "POST" },
    });
    assert.equal(apiPreflight.status, 200);
    assert.match(apiPreflight.headers.get("Access-Control-Allow-Methods") ?? "", /POST/);
    assert.match(apiPreflight.headers.get("Access-Control-Allow-Headers") ?? "", /Authorization/);

    const cdnPreflight = await request("/cdn/example/project/file.png", {
      method: "OPTIONS",
      headers: { "Access-Control-Request-Method": "GET" },
    });
    assert.equal(cdnPreflight.status, 200);
    assert.equal(cdnPreflight.headers.get("Access-Control-Allow-Methods"), "GET, HEAD, OPTIONS");
    assert.doesNotMatch(cdnPreflight.headers.get("Access-Control-Allow-Methods") ?? "", /POST|DELETE/);

    for (const key of expectedObjectKeys) {
      const deleted = await request(`/v1/files/${encodeURIComponent(key)}`, {
        method: "DELETE",
        headers: apiHeaders(),
      });
      assert.equal(deleted.status, 200);
      assert.equal((await request(`/cdn/${key}`)).status, 404);
    }

    const revoked = await request(`/v1/admin/keys/${encodeURIComponent(state.keyId)}`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    assert.equal(revoked.status, 200);
    assert.equal((await request(`/v1/files?folder=${folder}`, { headers: apiHeaders() })).status, 401);
    state.keyId = null;
    state.apiKey = null;
  } finally {
    await cleanup();
  }
});
