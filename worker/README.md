# Storage Gateway Worker

The maintained Worker source is `src/index.ts`. The generated `dist/index.mjs` bundle is build output and must not be edited or committed.

## Bindings

| Binding | Type | Purpose |
| --- | --- | --- |
| `STORAGE_BUCKET` | R2 bucket | Existing `iyke-cloud` bucket |
| `STORAGE_KEYS_KV` | KV namespace | Hashed project API-key records and index |
| `ROOT_ADMIN_SECRET_V2` | Secret text | Administrator authentication |
| `DEFAULT_CDN_HOST` | Plain text, optional | Public CDN host override |
| `MAX_UPLOAD_BYTES` | Plain text, optional | Upload limit; defaults to 10 MiB and is capped at 25 MiB |

Never store the administrator secret as plain text, commit it, put it in a tracked environment file, or include it in logs. The Worker fails closed when `ROOT_ADMIN_SECRET_V2` is absent.

## Authentication and compatibility

- Administrator operations use `Authorization: Bearer <root-secret>`.
- Project API operations use a scoped project key in the Authorization Bearer header or `x-api-key`.
- Query-string credentials, legacy root headers, the former development master-key bypass, and the legacy plaintext key fallback are unsupported.
- Existing KV key records must contain valid explicit permissions and folder scopes. Malformed records fail closed; the Worker does not silently widen or invent scopes.
- Authentication does not write `lastUsedAt` on every request. This avoids a delayed KV write recreating a record after a concurrent revoke.
- KV is eventually consistent. A successful revoke removes the key record in the namespace, but propagation is not instantaneous across all locations. Do not describe revocation as globally immediate.
- The `keys:index` value is a read-modify-write structure. Cloudflare KV does not provide transactions or compare-and-swap for this pattern; concurrent key creation/revocation can race. This remains a known limitation requiring a serialized control-plane design before relying on concurrent admin mutations.

## Upload policy

- Default maximum file size is 10 MiB. `MAX_UPLOAD_BYTES` may lower or raise it, but never above 25 MiB.
- Accepted content is verified by file signature for JPEG, PNG, GIF, WebP, MP4, WebM, PDF, and WOFF2. HTML, SVG, unknown types, and declared/file-signature mismatches are rejected.
- Metadata fields have length limits and image dimensions must be positive bounded integers.
- Uploads are create-only by default. A caller must send `x-overwrite: true` to replace an existing key. Create-only writes use R2 conditional put semantics, not a racy head-then-put check.
- CDN caching is five minutes, not immutable. This is intentional because explicit overwrites are supported.
- The CDN route is public and unauthenticated. API key folder scopes govern upload/list/delete operations; they do not make CDN objects private. Do not store confidential assets expecting the CDN path to enforce authorization.
- CDN responses set `X-Content-Type-Options: nosniff` and a restrictive sandbox CSP. This is defense in depth, not a substitute for private delivery or content isolation on a separate origin.

## Existing resource preservation

The deployed Worker binds to the existing `iyke-cloud` R2 bucket and `iyke_storage_keys` KV namespace. Deployment must preserve those bindings and the current compatibility date, compatibility flags, usage model, and observability settings. Do not create replacement buckets or namespaces as part of this remediation.

No R2 object migration is required. No existing R2 objects should be deleted or rewritten during deployment.

## Checks

From the repository root:

```bash
npm ci
npm run check
```

The check builds the SDK, type-checks the Worker source, bundles the Worker for the test runtime, and runs mocked KV/R2 regression tests. It does not require production credentials or mutate Cloudflare resources.

The tests do not fully emulate Cloudflare KV propagation, distributed admin concurrency, or the production Workers runtime. A Cloudflare-compatible integration test stage is still required before deployment.

## Deployment gate

Do not deploy until all checks pass and the `ROOT_ADMIN_SECRET_V2` secret binding has been provisioned. Deployment must preserve the existing R2/KV bindings and current Worker configuration. After deployment, verify the new administrator credential, rejection of retired credentials, existing KV project keys, and scoped upload/list/delete behavior. Remove the old plaintext `ROOT_ADMIN_SECRET` binding only after those checks succeed.
