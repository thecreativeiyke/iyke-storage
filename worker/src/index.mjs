var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/index.ts
var CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key, x-project, x-folder, x-tags, x-alt, x-width, x-height, x-blur, x-filename",
  "Access-Control-Max-Age": "86400"
};
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS
    }
  });
}
__name(jsonResponse, "jsonResponse");
async function hashKey(rawKey) {
  const data = new TextEncoder().encode(rawKey);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(hashKey, "hashKey");
function isRootAdmin(request, env) {
  const authHeader = request.headers.get("Authorization");
  const configuredSecret = env.ROOT_ADMIN_SECRET_V2;
  if (!configuredSecret || !authHeader || !authHeader.startsWith("Bearer ")) return false;
  const token = authHeader.substring(7).trim();
  const expectedBytes = new TextEncoder().encode(configuredSecret);
  const tokenBytes = new TextEncoder().encode(token);
  let mismatch = expectedBytes.length ^ tokenBytes.length;
  const length = Math.max(expectedBytes.length, tokenBytes.length);
  for (let i = 0; i < length; i++) {
    mismatch |= (expectedBytes[i] || 0) ^ (tokenBytes[i] || 0);
  }
  return mismatch === 0;
}
__name(isRootAdmin, "isRootAdmin");
async function authenticate(request, env, ctx) {
  const authHeader = request.headers.get("Authorization");
  const apiKeyHeader = request.headers.get("x-api-key");
  const url = new URL(request.url);
  let token = "";
  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.substring(7).trim();
  } else if (apiKeyHeader) {
    token = apiKeyHeader.trim();
  }
  if (!token) {
    return { authorized: false, error: "Missing API key in Authorization header or x-api-key" };
  }
  if (env.STORAGE_KEYS_KV) {
    const hashed = await hashKey(token);
    const keyDataStr = await env.STORAGE_KEYS_KV.get(`key:${hashed}`);
    if (keyDataStr) {
      try {
        const record = JSON.parse(keyDataStr);
        if (ctx) {
          ctx.waitUntil(
            (async () => {
              record.lastUsedAt = (/* @__PURE__ */ new Date()).toISOString();
              await env.STORAGE_KEYS_KV.put(`key:${hashed}`, JSON.stringify(record));
            })()
          );
        }
        return {
          authorized: true,
          scope: {
            id: record.id,
            project: record.project,
            name: record.name,
            permissions: Array.isArray(record.permissions) ? record.permissions : ["read"],
            allowedFolders: Array.isArray(record.allowedFolders) ? record.allowedFolders : ["general"],
            cdnHost: record.cdnHost
          }
        };
      } catch (err) {
        console.error("Failed to parse key record from KV", err);
      }
    }
  }
  return { authorized: false, error: "Invalid or revoked API key" };
}
__name(authenticate, "authenticate");
var index_default = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }
    if (pathname === "/" || pathname === "/health") {
      return jsonResponse({
        status: "ok",
        service: "iyke-storage-gateway",
        version: "2.0.0",
        engine: "Cloudflare Workers + R2 + KV",
        bucket: "iyke-cloud",
        dynamicKeysSupported: !!env.STORAGE_KEYS_KV,
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    if (pathname.startsWith("/cdn/")) {
      return handleCdnDelivery(request, env, pathname.replace(/^\/cdn\//, ""));
    }
    if (pathname.startsWith("/v1/admin/keys")) {
      if (!isRootAdmin(request, env)) {
        return jsonResponse({ success: false, error: "Unauthorized: Invalid root administrator secret" }, 401);
      }
      if (pathname === "/v1/admin/keys" && request.method === "POST") {
        return handleAdminCreateKey(request, env);
      }
      if (pathname === "/v1/admin/keys" && request.method === "GET") {
        return handleAdminListKeys(env);
      }
      if (pathname.startsWith("/v1/admin/keys/") && request.method === "DELETE") {
        const keyId = decodeURIComponent(pathname.replace(/^\/v1\/admin\/keys\//, ""));
        return handleAdminRevokeKey(env, keyId);
      }
      return jsonResponse({ success: false, error: "Method not allowed for admin keys" }, 405);
    }
    const auth = await authenticate(request, env, ctx);
    if (!auth.authorized || !auth.scope) {
      return jsonResponse({ success: false, error: auth.error }, 401);
    }
    const scope = auth.scope;
    if (pathname === "/v1/upload" && request.method === "POST") {
      if (!scope.permissions.includes("write")) {
        return jsonResponse({ success: false, error: "Forbidden: API key does not have write permission" }, 403);
      }
      return handleUpload(request, env, scope);
    }
    if (pathname === "/v1/files" && request.method === "GET") {
      if (!scope.permissions.includes("read")) {
        return jsonResponse({ success: false, error: "Forbidden: API key does not have read permission" }, 403);
      }
      return handleListFiles(request, env, scope);
    }
    if (pathname.startsWith("/v1/files/") && request.method === "DELETE") {
      if (!scope.permissions.includes("delete")) {
        return jsonResponse({ success: false, error: "Forbidden: API key does not have delete permission" }, 403);
      }
      const keyToDelete = decodeURIComponent(pathname.replace(/^\/v1\/files\//, ""));
      return handleDeleteFile(env, scope, keyToDelete);
    }
    return jsonResponse({ success: false, error: "Route not found" }, 404);
  }
};
async function handleAdminCreateKey(request, env) {
  if (!env.STORAGE_KEYS_KV) {
    return jsonResponse({ success: false, error: "STORAGE_KEYS_KV namespace not bound" }, 500);
  }
  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ success: false, error: "Invalid JSON body" }, 400);
  }
  const rawProject = typeof body.project === "string" ? body.project.trim().toLowerCase() : "";
  const project = rawProject;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(project)) {
    return jsonResponse({ success: false, error: "Project must be 2-63 characters: lowercase letters, numbers, dashes, underscores; it must start with a letter or number" }, 400);
  }
  if (!name || name.length > 100) {
    return jsonResponse({ success: false, error: "Key name must be between 1 and 100 characters" }, 400);
  }
  const validPermissions = new Set(["read", "write", "delete"]);
  const permissions = body.permissions;
  const allowedFolders = body.allowedFolders;
  if (!Array.isArray(permissions) || permissions.length === 0 || permissions.some((p) => typeof p !== "string" || !validPermissions.has(p)) || new Set(permissions).size !== permissions.length) {
    return jsonResponse({ success: false, error: "permissions must be a non-empty unique list containing only read, write, or delete" }, 400);
  }
  if (!Array.isArray(allowedFolders) || allowedFolders.length === 0 || allowedFolders.some((f) => typeof f !== "string" || (f !== "*" && !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(f))) || new Set(allowedFolders).size !== allowedFolders.length || (allowedFolders.includes("*") && allowedFolders.length !== 1)) {
    return jsonResponse({ success: false, error: "allowedFolders must be a non-empty unique list of valid folder names; use * only when unrestricted access is intended" }, 400);
  }
  const cdnHost = body.cdnHost ? String(body.cdnHost).trim() : void 0;
  if (cdnHost) {
    try {
      if (new URL(cdnHost).protocol !== "https:") throw new Error("HTTPS required");
    } catch {
      return jsonResponse({ success: false, error: "cdnHost must be a valid HTTPS URL" }, 400);
    }
  }
  if (!project) {
    return jsonResponse({ success: false, error: "Project name is required (alphanumeric, dashes, underscores)" }, 400);
  }
  if (!name) {
    return jsonResponse({ success: false, error: "Key descriptive name is required" }, 400);
  }
  const randomEntropy = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").substring(0, 8);
  const rawKey = `ik_live_${project}_${randomEntropy}`;
  const keyId = `key_${crypto.randomUUID().replace(/-/g, "").substring(0, 12)}`;
  const hashed = await hashKey(rawKey);
  const prefix = `${rawKey.substring(0, Math.min(rawKey.indexOf("_", 8) + 5, rawKey.length - 6))}...${rawKey.slice(-4)}`;
  const record = {
    id: keyId,
    name,
    project,
    prefix,
    permissions,
    allowedFolders,
    cdnHost,
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    hash: hashed
  };
  await env.STORAGE_KEYS_KV.put(`key:${hashed}`, JSON.stringify(record));
  const indexStr = await env.STORAGE_KEYS_KV.get("keys:index");
  let indexList = [];
  if (indexStr) {
    try {
      const parsedIndex = JSON.parse(indexStr);
      indexList = Array.isArray(parsedIndex) ? parsedIndex.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry)) : [];
    } catch {
    }
  }
  indexList.unshift(record);
  try {
    await env.STORAGE_KEYS_KV.put("keys:index", JSON.stringify(indexList));
  } catch (error) {
    await env.STORAGE_KEYS_KV.delete(`key:${hashed}`);
    throw error;
  }
  return jsonResponse({
    success: true,
    message: "Dynamic API key successfully generated. Copy and store this secret safely; it will never be displayed again.",
    apiKey: rawKey,
    key: {
      id: record.id,
      name: record.name,
      project: record.project,
      prefix: record.prefix,
      permissions: record.permissions,
      allowedFolders: record.allowedFolders,
      cdnHost: record.cdnHost,
      createdAt: record.createdAt
    }
  }, 201);
}
__name(handleAdminCreateKey, "handleAdminCreateKey");
async function handleAdminListKeys(env) {
  if (!env.STORAGE_KEYS_KV) {
    return jsonResponse({ success: false, error: "STORAGE_KEYS_KV namespace not bound" }, 500);
  }
  const indexStr = await env.STORAGE_KEYS_KV.get("keys:index");
  let indexList = [];
  if (indexStr) {
    try {
      const parsedIndex = JSON.parse(indexStr);
      indexList = Array.isArray(parsedIndex) ? parsedIndex.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry)) : [];
    } catch {
    }
  }
  const safeKeys = indexList.map((k) => ({
      id: k.id,
      name: k.name,
      project: k.project,
      prefix: k.prefix,
      permissions: k.permissions,
      allowedFolders: k.allowedFolders,
      cdnHost: k.cdnHost,
      createdAt: k.createdAt,
      lastUsedAt: k.lastUsedAt
    }));
  return jsonResponse({
    success: true,
    count: safeKeys.length,
    keys: safeKeys
  });
}
__name(handleAdminListKeys, "handleAdminListKeys");
async function handleAdminRevokeKey(env, keyId) {
  if (!env.STORAGE_KEYS_KV) {
    return jsonResponse({ success: false, error: "STORAGE_KEYS_KV namespace not bound" }, 500);
  }
  const indexStr = await env.STORAGE_KEYS_KV.get("keys:index");
  let indexList = [];
  if (indexStr) {
    try {
      const parsedIndex = JSON.parse(indexStr);
      indexList = Array.isArray(parsedIndex) ? parsedIndex.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry)) : [];
    } catch {
    }
  }
  const targetIndex = indexList.findIndex((k) => k.id === keyId);
  if (targetIndex === -1) {
    return jsonResponse({ success: false, error: "Key not found" }, 404);
  }
  const target = indexList[targetIndex];
  if (!target.hash) return jsonResponse({ success: false, error: "Key index entry is missing its hash; manual repair required" }, 409);
  const storedRecord = await env.STORAGE_KEYS_KV.get(`key:${target.hash}`);
  if (!storedRecord) {
    indexList.splice(targetIndex, 1);
    await env.STORAGE_KEYS_KV.put("keys:index", JSON.stringify(indexList));
    return jsonResponse({ success: false, error: "Key record was already absent; stale index entry removed" }, 409);
  }
  await env.STORAGE_KEYS_KV.delete(`key:${target.hash}`);
  indexList.splice(targetIndex, 1);
  await env.STORAGE_KEYS_KV.put("keys:index", JSON.stringify(indexList));
  return jsonResponse({
    success: true,
    message: `API key '${target.name}' (${target.id}) has been permanently revoked.`,
    revokedId: keyId
  });
}
__name(handleAdminRevokeKey, "handleAdminRevokeKey");
async function handleUpload(request, env, scope) {
  const contentType = request.headers.get("content-type") || "";
  let fileBuffer = null;
  let filename = "";
  let folder = "general";
  let mime = "application/octet-stream";
  let tags = "";
  let alt = "";
  let width = "";
  let height = "";
  let blurDataURL = "";
  if (contentType.includes("multipart/form-data")) {
    const formData = await request.formData();
    const file = formData.get("file");
    if (!file || !(file instanceof File)) {
      return jsonResponse({ success: false, error: "No file provided in form-data ('file' field)" }, 400);
    }
    fileBuffer = await file.arrayBuffer();
    filename = file.name;
    mime = file.type || mime;
    folder = formData.get("folder") || folder;
    tags = formData.get("tags") || "";
    alt = formData.get("alt") || "";
    width = formData.get("width") || "";
    height = formData.get("height") || "";
    blurDataURL = formData.get("blurDataURL") || "";
  } else {
    fileBuffer = await request.arrayBuffer();
    filename = request.headers.get("x-filename") || `file_${Date.now()}`;
    mime = request.headers.get("content-type") || mime;
    folder = request.headers.get("x-folder") || folder;
    tags = request.headers.get("x-tags") || "";
    alt = request.headers.get("x-alt") || "";
    width = request.headers.get("x-width") || "";
    height = request.headers.get("x-height") || "";
    blurDataURL = request.headers.get("x-blur") || "";
  }
  if (!fileBuffer || fileBuffer.byteLength === 0) {
    return jsonResponse({ success: false, error: "Empty file received" }, 400);
  }
  const sanitizedFolder = String(folder).replace(/^\\/+|\\/+$/g, "").toLowerCase();
  const folderSegments = sanitizedFolder.split("/");
  if (!sanitizedFolder || sanitizedFolder.length > 256 || folderSegments.some((part) => !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(part))) {
    return jsonResponse({ success: false, error: "Invalid folder path" }, 400);
  }
  const rootFolder = folderSegments[0];
  const allowsAll = scope.allowedFolders.includes("*");
  if (!allowsAll && !scope.allowedFolders.includes(rootFolder)) {
    return jsonResponse(
      {
        success: false,
        error: `Folder '${rootFolder}' is not permitted for project '${scope.project}'. Allowed: ${scope.allowedFolders.join(", ")}`
      },
      403
    );
  }
  const cleanFilename = String(filename).toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/-+/g, "-");
  if (!cleanFilename || cleanFilename === "." || cleanFilename === ".." || cleanFilename.length > 255) {
    return jsonResponse({ success: false, error: "Invalid filename" }, 400);
  }
  const objectKey = `${scope.project}/${sanitizedFolder}/${cleanFilename}`;
  const customMetadata = {
    project: scope.project,
    folder: sanitizedFolder,
    filename: cleanFilename,
    uploadedAt: (/* @__PURE__ */ new Date()).toISOString(),
    size: fileBuffer.byteLength.toString()
  };
  if (tags) customMetadata.tags = tags;
  if (alt) customMetadata.alt = alt;
  if (width) customMetadata.width = width;
  if (height) customMetadata.height = height;
  if (blurDataURL) customMetadata.blurDataURL = blurDataURL;
  await env.STORAGE_BUCKET.put(objectKey, fileBuffer, {
    httpMetadata: {
      contentType: mime,
      cacheControl: "public, max-age=31536000, immutable"
    },
    customMetadata
  });
  const requestOrigin = new URL(request.url).origin;
  const cdnHost = (scope.cdnHost || env.DEFAULT_CDN_HOST || requestOrigin).replace(/\/+$/, "");
  const directCdnUrl = `${cdnHost}/cdn/${objectKey}`;
  return jsonResponse(
    {
      success: true,
      data: {
        key: objectKey,
        cdnUrl: directCdnUrl,
        gatewayUrl: `/cdn/${objectKey}`,
        filename: cleanFilename,
        size: fileBuffer.byteLength,
        contentType: mime,
        metadata: customMetadata,
        uploadedAt: customMetadata.uploadedAt
      }
    },
    201
  );
}
__name(handleUpload, "handleUpload");
async function handleListFiles(request, env, scope) {
  const url = new URL(request.url);
  const folder = url.searchParams.get("folder") || "";
  const limitValue = url.searchParams.get("limit") || "50";
  if (!/^\\d+$/.test(limitValue) || Number(limitValue) < 1 || Number(limitValue) > 100) {
    return jsonResponse({ success: false, error: "limit must be an integer between 1 and 100" }, 400);
  }
  const limit = Number(limitValue);
  const cursor = url.searchParams.get("cursor") || void 0;
  const tagFilter = url.searchParams.get("tag")?.toLowerCase();
  const normalizedFolder = folder.replace(/^\/+|\/+$/g, "").toLowerCase();
  const allowedFolders = Array.isArray(scope.allowedFolders) ? scope.allowedFolders : [];
  const rootFolder = normalizedFolder.split("/")[0];
  if (normalizedFolder.length > 256 || (normalizedFolder && normalizedFolder.split("/").some((part) => !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(part)))) {
    return jsonResponse({ success: false, error: "Invalid folder path" }, 400);
  }
  if (!normalizedFolder && !allowedFolders.includes("*")) {
    return jsonResponse({ success: false, error: "Specify a folder within this API key's allowed scope" }, 403);
  }
  if (!allowedFolders.includes("*") && normalizedFolder && !allowedFolders.includes(rootFolder)) {
    return jsonResponse({ success: false, error: "Forbidden: Folder is outside this API key's allowed scope" }, 403);
  }
  const prefix = normalizedFolder ? `${scope.project}/${normalizedFolder}/` : `${scope.project}/`;
  const listed = await env.STORAGE_BUCKET.list({
    prefix,
    limit,
    cursor,
    include: ["customMetadata", "httpMetadata"]
  });
  const requestOrigin = new URL(request.url).origin;
  const cdnHost = (scope.cdnHost || env.DEFAULT_CDN_HOST || requestOrigin).replace(/\/+$/, "");
  let files = listed.objects.map((obj) => ({
    key: obj.key,
    cdnUrl: `${cdnHost}/cdn/${obj.key}`,
    gatewayUrl: `/cdn/${obj.key}`,
    size: obj.size,
    etag: obj.etag,
    uploadedAt: obj.uploaded.toISOString(),
    contentType: obj.httpMetadata?.contentType || "application/octet-stream",
    metadata: obj.customMetadata || {}
  }));
  if (tagFilter) {
    files = files.filter((f) => {
      const tags = (f.metadata.tags || "").toLowerCase().split(",");
      return tags.some((t) => t.trim() === tagFilter);
    });
  }
  return jsonResponse({
    success: true,
    project: scope.project,
    count: files.length,
    cursor: listed.cursor,
    truncated: listed.truncated,
    files
  });
}
__name(handleListFiles, "handleListFiles");
async function handleDeleteFile(env, scope, key) {
  const relativeKey = key.startsWith(`${scope.project}/`) ? key.slice(scope.project.length + 1) : "";
  const keySegments = relativeKey.split("/");
  if (!relativeKey || keySegments.some((part) => !/^[a-z0-9][a-z0-9._-]{0,254}$/.test(part))) {
    return jsonResponse({ success: false, error: "Invalid object key" }, 400);
  }
  const rootFolder = keySegments[0];
  const allowedFolders = Array.isArray(scope.allowedFolders) ? scope.allowedFolders : [];
  if (!relativeKey || (!allowedFolders.includes("*") && !allowedFolders.includes(rootFolder))) {
    return jsonResponse(
      {
        success: false,
        error: `Forbidden: Cannot delete assets outside of project '${scope.project}'`
      },
      403
    );
  }
  const existing = await env.STORAGE_BUCKET.head(key);
  if (!existing) {
    return jsonResponse({ success: false, error: "File not found" }, 404);
  }
  await env.STORAGE_BUCKET.delete(key);
  return jsonResponse({
    success: true,
    deletedKey: key
  });
}
__name(handleDeleteFile, "handleDeleteFile");
async function handleCdnDelivery(request, env, key) {
  const ifNoneMatch = request.headers.get("If-None-Match");
  const object = await env.STORAGE_BUCKET.get(key);
  if (!object) {
    return new Response("Asset Not Found", { status: 404, headers: CORS_HEADERS });
  }
  if (ifNoneMatch && object.httpEtag === ifNoneMatch) {
    return new Response(null, { status: 304, headers: CORS_HEADERS });
  }
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(object.body, {
    status: 200,
    headers
  });
}
__name(handleCdnDelivery, "handleCdnDelivery");
export {
  index_default as default
};
