# Security Policy

## Supported versions

Only the latest `main` branch of this repository is supported.

## What this app does

Drive Semantic Search is a **client-side browser SPA / PWA** that:

- Obtains a Google OAuth access token (Drive scope) via Firebase Auth / Google Identity Services (GIS)
- Calls the Google Drive API directly from the browser (Move-only — **no Drive Delete/Trash actions**)
- Stores offline-pinned file bytes in **IndexedDB** (`DriveSemanticOfflineDB`) and metadata/vault ciphertext in **IndexedDB** (`DriveSemanticAppDB`)
- Derives Privacy Vault keys with **Web Crypto API: PBKDF2 (SHA-256, 600,000 iterations for v2; 310,000 iterations for legacy v1) + AES-GCM 256-bit** with per-note random 16-byte salt and 12-byte IV

## Security controls & known limitations

| Topic | Status |
|-------|--------|
| Firebase Auth persistence | Uses the Firebase SDK browser-default persistence (normally LOCAL); this is separate from the Google Drive OAuth access token, which is held in memory only. |
| OAuth scope | `https://www.googleapis.com/auth/drive` (required so existing Drive files can be moved across folders/Shared Drives) |
| Access token storage | **In-memory only** (never persisted in `sessionStorage` or `localStorage`); Firebase-provider tokens are bound to the Firebase UID that received them. Standalone GIS tokens are bound to the returned Google account email and are accepted with a Firebase session only when the emails match; mismatched GIS account selection is rejected. Cached-token access validates the active identity, and initial Firebase auth hydration does not erase a valid standalone GIS session. A missing credential token requires a fresh sign-in instead of falling back to a previous token. Revocation attempted via POST form body on sign-out; failures are surfaced |
| Vault threat model | New v2 notes encrypt body and identifying metadata (title, category, tags, description, size, creation time) together using PBKDF2-SHA256 (600,000 iterations, `kdfVersion: 2`, `cipherVersion: 2`) + AES-GCM. Older v1 AES-GCM records (missing `kdfVersion`, 310,000 iterations) are re-encrypted to v2 KDF on successful unlock only after decryption succeeds and the written v2 record is read back and verified (on any failure, the v1 record is kept). Pre-AES-GCM Base64 entries (`iv-`/`salt-`) are **not** auto-decoded; the user must use **Re-enter note to migrate** with a confirmed 12-character passphrase. The Vault auto-locks after 5 minutes of inactivity and clears decrypted text from React state; timers are stopped on unmount. Does not protect against active XSS on this origin. |
| Search | Local Unicode/Devanagari-aware keyword and static concept-map matching (`src/lib/searchEngine.ts`) — **not** neural/ML semantic search (opt-in ONNX similarity is separate); no server-side secrets |
| Duplicate checks | Uses native Google Drive `md5Checksum` and locally computed `sha256:` hashes. Only checksum-confirmed groups can be moved; name/size candidates are blocked until matching SHA-256 hashes are verified. Moving changes Drive parents and may affect access; review the destination before confirming. |
| File previews | Text previews render inside a sandboxed `<iframe sandbox="">` |
| API retries | Automatic retries are limited to safe `GET`/`HEAD`/`OPTIONS` methods on `429`, `403` only for recognized Google rate-limit reasons (`rateLimitExceeded`, `userRateLimitExceeded`, `dailyLimitExceeded`), and transient network failures (`src/lib/rateLimit.ts`). `Retry-After` supports seconds and HTTP-date values. Mutating `POST`/`PATCH` requests are not replayed. |
| Automated security | Production `npm audit --omit=dev --audit-level=high` runs in `.github/workflows/deploy.yml`, and GitHub Actions in `.github/workflows/` are pinned to full commit SHAs. **CodeQL Code Scanning, Secret Scanning, and Dependabot alerts are not configured in this repository's code** (there is no `.github/workflows/codeql.yml` or `.github/dependabot.yml`). Whether any GitHub-hosted settings are enabled is **not verified in repo** — check **GitHub → Settings → Code security** (or the repository **Security** tab). |
| Offline cache | Real bytes stored in browser IndexedDB (`DriveSemanticOfflineDB`); writes/deletes wait for transaction completion and storage failures are surfaced. A sync invalidates and purges cached Drive bytes when the remote `modifiedTime` changes or the file disappears. Drive blobs are cleared on sign-out when storage permits. |
| Opt-in ONNX similarity | Disabled by default; runs entirely in a dedicated Web Worker with zero backend. Runtime JS (`@huggingface/transformers@4.4.0`), ORT WASM/MJS (`onnxruntime-web@1.31.1`), and Hugging Face model files (pinned 40-char commit revisions) are SHA-256 verified before caching/execution, fetched with `credentials: 'omit'` and `referrerPolicy: 'no-referrer'`, and capped to exact manifest byte lengths. `script-src` includes `blob:` and `https://cdn.jsdelivr.net` solely as an explicit trade-off to import the verified runtime module inside the worker; `connect-src` includes `https://huggingface.co` and `https://*.hf.co` (narrow `*.hf.co` to the exact redirect host after live verification). XSS defense-in-depth on this origin remains critical. |

## Reporting a vulnerability

Please open a **private** security advisory on GitHub (Security → Advisories → New draft advisory), or email the repository owner via the GitHub profile contact.

Do **not** file public issues for unfixed token/XSS/Drive-abuse findings.

Include:

1. Impact description
2. Steps to reproduce
3. Affected commit SHA if known

We aim to acknowledge reports within 14 days.
