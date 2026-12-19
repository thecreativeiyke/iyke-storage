type Permission = "read" | "write" | "delete";

interface KeyRecord {
  id: string;
  name: string;
  project: string;
  prefix: string;
  permissions: Permission[];
  allowedFolders: string[];
  cdnHost?: string;
  createdAt: string;
  hash: string;
}

interface Scope {
  id: string;
  name: string;
  project: string;
  permissions: Permission[];
  allowedFolders: string[];
  cdnHost?: string;
}

interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

interface R2Object {
  key: string;
  size: number;
  etag: string;
  httpEtag: string;
  uploaded: Date;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  writeHttpMetadata(headers: Headers): void;
}

interface R2Bucket {
  get(key: string): Promise<(R2Object & { body: ReadableStream<Uint8Array> }) | null>;
  head(key: string): Promise<R2Object | null>;
  put(
    key: string,
    value: ArrayBuffer,
    options?: {
      onlyIf?: { etagDoesNotMatch?: string };
      httpMetadata?: { contentType?: string; cacheControl?: string };
      customMetadata?: Record<string, string>;
    },
  ): Promise<R2Object | null>;
  delete(key: string): Promise<void>;
  list(options: {
    prefix: string;
    limit: number;
    cursor?: string;
    include: ("customMetadata" | "httpMetadata")[];
  }): Promise<{ objects: R2Object[]; cursor?: string; truncated: boolean }>;
}

interface Env {
  STORAGE_BUCKET: R2Bucket;
  STORAGE_KEYS_KV?: KVNamespace;
  ROOT_ADMIN_SECRET_V2?: string;
  DEFAULT_CDN_HOST?: string;
  MAX_UPLOAD_BYTES?: string;
}

const SERVICE_VERSION = "2.1.0";
const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const HARD_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES = 128 * 1024;
const PERMISSIONS = new Set<Permission>(["read", "write", "delete"]);
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key, x-folder, x-filename, x-tags, x-alt, x-width, x-height, x-blur, x-overwrite",
  "Access-Control-Max-Age": "86400",
};

const CDN_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function fail(message: string, status: number): Response {
  return json({ success: false, error: message }, status);
}

async function hashKey(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let mismatch = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    mismatch |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return mismatch === 0;
}

function isRootAdmin(request: Request, env: Env): boolean {
  const configured = env.ROOT_ADMIN_SECRET_V2;
  const authorization = request.headers.get("Authorization") ?? "";
  if (!configured || !authorization.startsWith("Bearer ")) return false;
  return constantTimeEqual(authorization.slice(7).trim(), configured);
}

function validProject(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{1,62}$/.test(value);
}

function validFolder(value: unknown): value is string {
  return typeof value === "string" && (value === "*" || /^[a-z0-9][a-z0-9_-]{0,62}$/.test(value));
}

function validKeyRecord(value: unknown): value is KeyRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<KeyRecord>;
  return typeof record.id === "string" && record.id.length > 0
    && typeof record.name === "string" && record.name.length > 0
    && validProject(record.project)
    && typeof record.prefix === "string"
    && typeof record.hash === "string" && /^[a-f0-9]{64}$/.test(record.hash)
    && typeof record.createdAt === "string"
    && Array.isArray(record.permissions) && record.permissions.length > 0
    && record.permissions.every((permission) => PERMISSIONS.has(permission))
    && new Set(record.permissions).size === record.permissions.length
    && Array.isArray(record.allowedFolders) && record.allowedFolders.length > 0
    && record.allowedFolders.every(validFolder)
    && new Set(record.allowedFolders).size === record.allowedFolders.length
    && (!record.allowedFolders.includes("*") || record.allowedFolders.length === 1)
    && (record.cdnHost === undefined || (typeof record.cdnHost === "string" && isHttpsUrl(record.cdnHost)));
}

function isHttpsUrl(value: string): boolean {
  try { return new URL(value).protocol === "https:"; } catch { return false; }
}

async function authenticate(request: Request, env: Env): Promise<Scope | null> {
  const authorization = request.headers.get("Authorization") ?? "";
  const headerKey = request.headers.get("x-api-key") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : headerKey.trim();
  if (!token || !env.STORAGE_KEYS_KV) return null;

  const digest = await hashKey(token);
  const stored = await env.STORAGE_KEYS_KV.get(`key:${digest}`);
  if (!stored) return null;

  try {
    const record: unknown = JSON.parse(stored);
    if (!validKeyRecord(record) || record.hash !== digest) return null;
    // Do not write lastUsedAt on the request path: a delayed KV write can resurrect a revoked key.
    return {
      id: record.id,
      name: record.name,
      project: record.project,
      permissions: record.permissions,
      allowedFolders: record.allowedFolders,
      cdnHost: record.cdnHost,
    };
  } catch {
    return null;
  }
}

function folderAllowed(scope: Scope, folder: string): boolean {
  return scope.allowedFolders.includes("*") || scope.allowedFolders.includes(folder.split("/")[0]);
}

function validRelativePath(value: string): boolean {
  if (!value || value.length > 256) return false;
  return value.split("/").every((segment) => /^[a-z0-9][a-z0-9_-]{0,62}$/.test(segment));
}

function maxUploadBytes(env: Env): number {
  const configured = env.MAX_UPLOAD_BYTES;
  if (!configured) return DEFAULT_MAX_UPLOAD_BYTES;
  if (!/^\d+$/.test(configured)) return DEFAULT_MAX_UPLOAD_BYTES;
  const value = Number(configured);
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(value, HARD_MAX_UPLOAD_BYTES)
    : DEFAULT_MAX_UPLOAD_BYTES;
}

async function readLimitedBody(request: Request, limit: number): Promise<ArrayBuffer | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output.buffer;
}

function sniffMime(bytes: Uint8Array): string | null {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(4, 8)) === "ftyp") return "video/mp4";
  if (starts(0x1a, 0x45, 0xdf, 0xa3)) return "video/webm";
  if (String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-") return "application/pdf";
  if (String.fromCharCode(...bytes.slice(0, 4)) === "wOF2") return "font/woff2";
  return null;
}

function boundedMetadata(value: string, max: number, field: string): string | null {
  return value.length <= max ? value : null;
}

async function handleUpload(request: Request, env: Env, scope: Scope): Promise<Response> {
  const limit = maxUploadBytes(env);
  const contentType = request.headers.get("Content-Type") ?? "";
  const multipart = contentType.toLowerCase().startsWith("multipart/form-data");
  const declaredLength = request.headers.get("Content-Length");
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > limit + (multipart ? MULTIPART_OVERHEAD_BYTES : 0))) {
    return fail("Upload exceeds the configured size limit", 413);
  }
  if (multipart && declaredLength === null) return fail("Content-Length is required for multipart uploads", 411);

  const bodyLimit = limit + (multipart ? MULTIPART_OVERHEAD_BYTES : 0);
  const body = await readLimitedBody(request, bodyLimit);
  if (!body) return fail("Upload exceeds the configured size limit or has no body", 413);

  let bytes = new Uint8Array(body);
  let filename = request.headers.get("x-filename") ?? `upload-${Date.now()}`;
  let folder = request.headers.get("x-folder") ?? "general";
  let declaredMime = multipart ? "" : contentType.split(";")[0].trim().toLowerCase();
  let tags = request.headers.get("x-tags") ?? "";
  let alt = request.headers.get("x-alt") ?? "";
  let width = request.headers.get("x-width") ?? "";
  let height = request.headers.get("x-height") ?? "";
  let blurDataURL = request.headers.get("x-blur") ?? "";

  if (multipart) {
    try {
      const formRequest = new Request(request.url, {
        method: "POST",
        headers: { "Content-Type": contentType },
        body,
      });
      const form = await formRequest.formData();
      const file = form.get("file");
      if (!(file instanceof File)) return fail("A file field is required", 400);
      if (file.size === 0) return fail("Empty file received", 400);
      if (file.size > limit) return fail("File exceeds the configured size limit", 413);
      bytes = new Uint8Array(await file.arrayBuffer());
      filename = file.name;
      declaredMime = file.type.toLowerCase();
      folder = String(form.get("folder") ?? folder);
      tags = String(form.get("tags") ?? tags);
      alt = String(form.get("alt") ?? alt);
      width = String(form.get("width") ?? width);
      height = String(form.get("height") ?? height);
      blurDataURL = String(form.get("blurDataURL") ?? blurDataURL);
    } catch {
      return fail("Malformed multipart upload", 400);
    }
  }

  if (bytes.byteLength === 0) return fail("Empty file received", 400);
  if (bytes.byteLength > limit) return fail("File exceeds the configured size limit", 413);

  const detectedMime = sniffMime(bytes);
  const allowedMime = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "video/mp4", "video/webm", "application/pdf", "font/woff2"]);
  if (!detectedMime || !allowedMime.has(detectedMime) || (declaredMime && declaredMime !== "application/octet-stream" && declaredMime !== detectedMime)) {
    return fail("Unsupported or mismatched file type. HTML and SVG are not accepted.", 415);
  }

  const normalizedFolder = folder.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!validRelativePath(normalizedFolder)) return fail("Invalid folder path", 400);
  if (!folderAllowed(scope, normalizedFolder)) return fail("Folder is outside this API key's allowed scope", 403);

  const cleanFilename = filename.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/-+/g, "-");
  // Keep object names compatible with the CDN path validator and reject hidden/dotfile names.
  if (!/^[a-z0-9][a-z0-9._-]{0,254}$/.test(cleanFilename)) {
    return fail("Invalid filename", 400);
  }
  for (const [value, max, field] of [[tags, 512, "tags"], [alt, 512, "alt"], [width, 8, "width"], [height, 8, "height"], [blurDataURL, 4096, "blurDataURL"]] as const) {
    if (boundedMetadata(value, max, field) === null) return fail(`Metadata field '${field}' is too long`, 400);
  }
  for (const dimension of [width, height]) {
    if (dimension && (!/^\d+$/.test(dimension) || Number(dimension) < 1 || Number(dimension) > 100000)) {
      return fail("Image dimensions must be positive integers", 400);
    }
  }
  if (blurDataURL && !/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/.test(blurDataURL)) {
    return fail("blurDataURL must be a WebP data URL", 400);
  }

  const objectKey = `${scope.project}/${normalizedFolder}/${cleanFilename}`;
  const overwrite = request.headers.get("x-overwrite") === "true";
  const metadata: Record<string, string> = {
    project: scope.project,
    folder: normalizedFolder,
    filename: cleanFilename,
    uploadedAt: new Date().toISOString(),
    size: String(bytes.byteLength),
  };
  if (tags) metadata.tags = tags;
  if (alt) metadata.alt = alt;
  if (width) metadata.width = width;
  if (height) metadata.height = height;
  if (blurDataURL) metadata.blurDataURL = blurDataURL;

  const stored = await env.STORAGE_BUCKET.put(objectKey, bodyFor(bytes), {
    ...(overwrite ? {} : { onlyIf: { etagDoesNotMatch: "*" } }),
    httpMetadata: {
      contentType: detectedMime,
      cacheControl: "public, max-age=300",
    },
    customMetadata: metadata,
  });
  if (!stored) return fail("An object already exists at this key. Set x-overwrite: true to replace it.", 409);

  const origin = new URL(request.url).origin;
  const cdnHost = (scope.cdnHost || env.DEFAULT_CDN_HOST || origin).replace(/\/+$/, "");
  return json({
    success: true,
    data: {
      key: objectKey,
      cdnUrl: `${cdnHost}/cdn/${objectKey}`,
      gatewayUrl: `/cdn/${objectKey}`,
      filename: cleanFilename,
      size: bytes.byteLength,
      contentType: detectedMime,
      metadata,
      uploadedAt: metadata.uploadedAt,
    },
  }, 201);
}

function bodyFor(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function handleList(request: Request, env: Env, scope: Scope): Promise<Response> {
  const url = new URL(request.url);
  const folder = (url.searchParams.get("folder") ?? "").replace(/^\/+|\/+$/g, "").toLowerCase();
  const limitValue = url.searchParams.get("limit") ?? "50";
  if (!/^\d+$/.test(limitValue) || Number(limitValue) < 1 || Number(limitValue) > 100) {
    return fail("limit must be an integer between 1 and 100", 400);
  }
  if (folder && !validRelativePath(folder)) return fail("Invalid folder path", 400);
  if (!folder && !scope.allowedFolders.includes("*")) return fail("Specify a folder within this API key's allowed scope", 403);
  if (folder && !folderAllowed(scope, folder)) return fail("Folder is outside this API key's allowed scope", 403);

  const listed = await env.STORAGE_BUCKET.list({
    prefix: folder ? `${scope.project}/${folder}/` : `${scope.project}/`,
    limit: Number(limitValue),
    cursor: url.searchParams.get("cursor") || undefined,
    include: ["customMetadata", "httpMetadata"],
  });
  const origin = new URL(request.url).origin;
  const cdnHost = (scope.cdnHost || env.DEFAULT_CDN_HOST || origin).replace(/\/+$/, "");
  const tag = url.searchParams.get("tag")?.toLowerCase();
  const files = listed.objects.map((object) => ({
    key: object.key,
    cdnUrl: `${cdnHost}/cdn/${object.key}`,
    gatewayUrl: `/cdn/${object.key}`,
    size: object.size,
    etag: object.etag,
    uploadedAt: object.uploaded.toISOString(),
    contentType: object.httpMetadata?.contentType || "application/octet-stream",
    metadata: object.customMetadata || {},
  })).filter((file) => !tag || (file.metadata.tags || "").toLowerCase().split(",").some((item) => item.trim() === tag));

  return json({ success: true, project: scope.project, count: files.length, cursor: listed.cursor, truncated: listed.truncated, files });
}

async function handleDelete(env: Env, scope: Scope, key: string): Promise<Response> {
  const segments = key.split("/");
  if (segments.length < 3 || segments[0] !== scope.project || !validRelativePath(segments.slice(1, -1).join("/")) || !/^[a-z0-9][a-z0-9._-]{0,254}$/.test(segments.at(-1) ?? "")) {
    return fail("Invalid object key", 400);
  }
  if (!folderAllowed(scope, segments[1])) return fail("Object is outside this API key's allowed scope", 403);
  if (!await env.STORAGE_BUCKET.head(key)) return fail("File not found", 404);
  await env.STORAGE_BUCKET.delete(key);
  return json({ success: true, deletedKey: key });
}

async function handleCdn(request: Request, env: Env, encodedKey: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD", ...CDN_CORS_HEADERS } });
  }
  let key: string;
  try { key = decodeURIComponent(encodedKey); } catch { return new Response("Not Found", { status: 404, headers: CDN_CORS_HEADERS }); }
  const segments = key.split("/");
  if (segments.length < 3 || segments.some((part) => !/^[a-z0-9][a-z0-9._-]{0,254}$/.test(part))) {
    return new Response("Not Found", { status: 404, headers: CDN_CORS_HEADERS });
  }

  // HEAD must not retrieve or stream the object's body from R2.
  let object: R2Object | null;
  let responseBody: ReadableStream<Uint8Array> | null = null;

  if (request.method === "HEAD") {
    object = await env.STORAGE_BUCKET.head(key);
  } else {
    const bodyObject = await env.STORAGE_BUCKET.get(key);
    object = bodyObject;
    responseBody = bodyObject?.body ?? null;
  }

  if (!object) return new Response("Asset Not Found", { status: 404, headers: CDN_CORS_HEADERS });
  const headers = new Headers(CDN_CORS_HEADERS);
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set("Cache-Control", "public, max-age=300");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  if (request.headers.get("If-None-Match") === object.httpEtag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(responseBody, { status: 200, headers });
}

async function readKeyIndex(kv: KVNamespace): Promise<KeyRecord[] | null> {
  const value = await kv.get("keys:index");
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    return parsed.every(validKeyRecord) ? parsed : null;
  } catch {
    return null;
  }
}

async function handleCreateKey(request: Request, env: Env): Promise<Response> {
  const kv = env.STORAGE_KEYS_KV;
  if (!kv) return fail("STORAGE_KEYS_KV namespace not bound", 500);
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail("Invalid JSON body", 400);
    body = parsed as Record<string, unknown>;
  } catch { return fail("Invalid JSON body", 400); }

  const project = typeof body.project === "string" ? body.project.trim().toLowerCase() : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const permissions = body.permissions;
  const folders = body.allowedFolders;
  if (!validProject(project)) return fail("Project must be 2-63 lowercase letters, numbers, dashes, or underscores", 400);
  if (!name || name.length > 100) return fail("Key name must be between 1 and 100 characters", 400);
  if (!Array.isArray(permissions) || !permissions.length || permissions.some((p) => typeof p !== "string" || !PERMISSIONS.has(p as Permission)) || new Set(permissions).size !== permissions.length) {
    return fail("permissions must be a non-empty unique list containing read, write, or delete", 400);
  }
  if (!Array.isArray(folders) || !folders.length || folders.some((folder) => !validFolder(folder)) || new Set(folders).size !== folders.length || (folders.includes("*") && folders.length !== 1)) {
    return fail("allowedFolders must be a non-empty unique list; use * only for unrestricted access", 400);
  }
  const cdnHost = typeof body.cdnHost === "string" && body.cdnHost.trim() ? body.cdnHost.trim() : undefined;
  if (cdnHost && !isHttpsUrl(cdnHost)) return fail("cdnHost must be a valid HTTPS URL", 400);

  const index = await readKeyIndex(kv);
  if (!index) return fail("Key index is malformed; refusing to modify it", 503);
  const rawKey = `ik_live_${project}_${crypto.randomUUID().replace(/-/g, "")}`;
  const digest = await hashKey(rawKey);
  const record: KeyRecord = {
    id: `key_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
    name, project, prefix: `ik_live_${project}_...${rawKey.slice(-4)}`,
    permissions: permissions as Permission[],
    allowedFolders: folders as string[],
    cdnHost,
    createdAt: new Date().toISOString(),
    hash: digest,
  };
  await kv.put(`key:${digest}`, JSON.stringify(record));
  try {
    await kv.put("keys:index", JSON.stringify([record, ...index]));
  } catch (error) {
    await kv.delete(`key:${digest}`);
    throw error;
  }
  const { hash: _hash, ...publicRecord } = record;
  return json({ success: true, message: "Copy this API key now; it will not be shown again.", apiKey: rawKey, key: publicRecord }, 201);
}

async function handleListKeys(env: Env): Promise<Response> {
  if (!env.STORAGE_KEYS_KV) return fail("STORAGE_KEYS_KV namespace not bound", 500);
  const index = await readKeyIndex(env.STORAGE_KEYS_KV);
  if (!index) return fail("Key index is malformed", 503);
  return json({ success: true, count: index.length, keys: index.map(({ hash: _hash, ...record }) => record) });
}

async function handleRevokeKey(env: Env, id: string): Promise<Response> {
  const kv = env.STORAGE_KEYS_KV;
  if (!kv) return fail("STORAGE_KEYS_KV namespace not bound", 500);
  const index = await readKeyIndex(kv);
  if (!index) return fail("Key index is malformed; refusing to modify it", 503);
  const target = index.find((record) => record.id === id);
  if (!target) return fail("Key not found", 404);
  const stored = await kv.get(`key:${target.hash}`);
  if (!stored) return fail("Key record is already absent; manual index repair is required", 409);
  await kv.delete(`key:${target.hash}`);
  await kv.put("keys:index", JSON.stringify(index.filter((record) => record.id !== id)));
  return json({ success: true, revokedId: id });
}

const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") {
      const headers = path.startsWith("/cdn/") ? CDN_CORS_HEADERS : CORS_HEADERS;
      return new Response(null, { headers });
    }

    if (path === "/" || path === "/health") {
      return json({ status: "ok", service: "iyke-storage-gateway", version: SERVICE_VERSION });
    }
    if (path.startsWith("/cdn/")) return handleCdn(request, env, path.slice(5));

    if (path === "/v1/admin/keys" || path.startsWith("/v1/admin/keys/")) {
      if (!isRootAdmin(request, env)) return fail("Unauthorized", 401);
      if (path === "/v1/admin/keys" && request.method === "POST") return handleCreateKey(request, env);
      if (path === "/v1/admin/keys" && request.method === "GET") return handleListKeys(env);
      if (path.startsWith("/v1/admin/keys/") && request.method === "DELETE") {
        let id: string;
        try { id = decodeURIComponent(path.slice("/v1/admin/keys/".length)); } catch { return fail("Invalid key ID", 400); }
        return handleRevokeKey(env, id);
      }
      return fail("Method not allowed for admin keys", 405);
    }

    const scope = await authenticate(request, env);
    if (!scope) return fail("Missing, invalid, or revoked API key", 401);
    if (path === "/v1/upload" && request.method === "POST") {
      if (!scope.permissions.includes("write")) return fail("API key does not have write permission", 403);
      return handleUpload(request, env, scope);
    }
    if (path === "/v1/files" && request.method === "GET") {
      if (!scope.permissions.includes("read")) return fail("API key does not have read permission", 403);
      return handleList(request, env, scope);
    }
    if (path.startsWith("/v1/files/") && request.method === "DELETE") {
      if (!scope.permissions.includes("delete")) return fail("API key does not have delete permission", 403);
      let key: string;
      try { key = decodeURIComponent(path.slice("/v1/files/".length)); } catch { return fail("Invalid object key", 400); }
      return handleDelete(env, scope, key);
    }
    return fail("Route not found", 404);
  },
};

export default worker;
