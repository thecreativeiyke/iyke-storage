# Storage Gateway Worker

This directory contains the source recovered from the deployed `iyke-storage-gateway` Worker and the security regression suite.

The entrypoint is currently stored as an ES module at `src/index.mjs`. It was reconstructed from the deployed bundle because the original Worker source was not present in the canonical repository. Treat it as the authoritative maintained source going forward; do not edit the deployed bundle manually.

## Required bindings

| Binding | Type | Purpose |
| --- | --- | --- |
| `STORAGE_BUCKET` | R2 bucket | Existing `iyke-cloud` bucket |
| `STORAGE_KEYS_KV` | KV namespace | Hashed project API-key records and index |
| `ROOT_ADMIN_SECRET_V2` | Secret text | Administrator authentication |
| `DEFAULT_CDN_HOST` | Plain text, optional | Optional public CDN host override |

Never store the administrator secret as plain text, commit it, place it in a `.env` file tracked by Git, or include it in logs. The Worker must fail closed when `ROOT_ADMIN_SECRET_V2` is absent.

## Authentication contract

- Administrator operations use `Authorization: Bearer <root-secret>`.
- Project API operations use a scoped project key in the same Authorization header (or the `x-api-key` header).
- Query-string API keys are intentionally unsupported.
- The former development master-key bypass and legacy plaintext `IYKE_STORAGE_KEYS` fallback are removed.
- Existing KV project-key records are retained. Records without explicit permissions or folder scopes are interpreted conservatively as read-only access to `general`.

## Existing resource preservation

The deployed Worker currently binds to the existing `iyke-cloud` R2 bucket and the existing `iyke_storage_keys` KV namespace. Deployment must preserve those bindings and the current compatibility date, compatibility flags, usage model, and observability settings. Do not create replacement buckets or namespaces as part of this remediation.

No R2 object migration is required. No R2 objects should be deleted or rewritten during deployment.

## Checks

From the repository root:

```bash
npm ci
npm run check
```

The test suite uses Node's built-in test runner and mocked KV/R2 bindings. It does not require production credentials or mutate Cloudflare resources.

## Deployment gate

Do not deploy until the test suite passes and the `ROOT_ADMIN_SECRET_V2` secret binding has been provisioned. After deployment, verify the new administrator credential, rejection of retired credentials, existing KV project keys, and scoped upload/list/delete behavior. Remove the old plaintext `ROOT_ADMIN_SECRET` binding only after those checks succeed.
