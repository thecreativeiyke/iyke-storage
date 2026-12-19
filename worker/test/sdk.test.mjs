import test from "node:test";
import assert from "node:assert/strict";
import { createStorageClient, optimizeMedia } from "../../dist/index.js";

test("SDK rejects missing credentials and insecure non-local gateway URLs", () => {
  assert.throws(() => createStorageClient({ gatewayUrl: "https://gateway.example", apiKey: "" }), /apiKey is required/);
  assert.throws(() => createStorageClient({ gatewayUrl: "http://gateway.example", apiKey: "key" }), /must use HTTPS/);
  assert.throws(() => createStorageClient({ gatewayUrl: "https://user:pass@gateway.example", apiKey: "key" }), /must not contain credentials/);
  assert.throws(() => createStorageClient({ gatewayUrl: "https://gateway.example", apiKey: "key", defaultQuality: 1.1 }), /defaultQuality/);
  assert.throws(() => createStorageClient({ gatewayUrl: "https://gateway.example", apiKey: "key", maxDimension: 0 }), /maxDimension/);
});

test("SDK allows local HTTP development and normalizes the gateway URL", () => {
  const client = createStorageClient({ gatewayUrl: "http://localhost:8787///", apiKey: "  scoped-key  " });
  assert.equal(client["config"].gatewayUrl, "http://localhost:8787");
  assert.equal(client["config"].apiKey, "scoped-key");
});

test("media optimization rejects invalid dimensions and quality values", async () => {
  const file = { name: "sample.png", size: 10, type: "image/png" };
  await assert.rejects(() => optimizeMedia(file, { quality: Number.NaN }));
  await assert.rejects(() => optimizeMedia(file, { maxWidth: 0 }));
  await assert.rejects(() => optimizeMedia(file, { maxHeight: 10001 }));
});

test("SDK sends overwrite only when explicitly requested", async () => {
  const originalFetch = globalThis.fetch;
  let requestOptions;
  globalThis.fetch = async (_url, options) => {
    requestOptions = options;
    return new Response(JSON.stringify({
      success: true,
      data: { key: "demo/images/a.png", cdnUrl: "https://cdn.example/a.png", gatewayUrl: "/cdn/demo/images/a.png", filename: "a.png", size: 12, contentType: "image/png" },
    }), { status: 201, headers: { "Content-Type": "application/json" } });
  };
  try {
    const client = createStorageClient({ gatewayUrl: "https://gateway.example", apiKey: "scoped-key" });
    const file = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
    await client.upload(file, { skipOptimization: true, overwrite: true });
    assert.equal(new Headers(requestOptions.headers).get("x-overwrite"), "true");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("SDK reports non-JSON gateway responses with HTTP status for list and delete", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("<html>proxy error</html>", { status: 502 });
  try {
    const client = createStorageClient({ gatewayUrl: "https://gateway.example", apiKey: "scoped-key" });
    await assert.rejects(() => client.listFiles(), /invalid JSON response \(HTTP 502\)/);
    await assert.rejects(() => client.deleteFile("demo/images/a.png"), /invalid JSON response \(HTTP 502\)/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
