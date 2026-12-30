# Drive Semantic Search

[![CI](https://github.com/awasthisach/Web-The-Ai-Duplicate-Finder/actions/workflows/ci.yml/badge.svg)](https://github.com/awasthisach/Web-The-Ai-Duplicate-Finder/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A local-first, privacy-focused client-side web app for **Google Drive** featuring Unicode/Devanagari-aware keyword & metadata search, **real Google Drive Move & folder management (no Delete)**, **MD5/SHA-256-verified duplicate organization with keep-one rules, Best photo mode, WAL Undo, and opt-in in-browser ONNX similarity**, real **IndexedDB offline file pinning**, and a **PBKDF2 + AES-GCM 256-bit Privacy Vault**.

**Live App:** [https://awasthisach.github.io/Web-The-Ai-Duplicate-Finder/](https://awasthisach.github.io/Web-The-Ai-Duplicate-Finder/)  
**Repository:** [https://github.com/awasthisach/Web-The-Ai-Duplicate-Finder](https://github.com/awasthisach/Web-The-Ai-Duplicate-Finder)

---

## Features

### 1. Google Drive Sync & Real Move (Move-Only — No Delete)
- **Authentication**: Google Sign-In via Firebase Auth popup/redirect and direct Google Identity Services (GIS) fallback. OAuth access tokens are kept **in memory only** (never saved to `sessionStorage` or `localStorage`), and sign-out attempts token revocation via a POST form body (not URL query string), reporting when revocation cannot be confirmed.
- **Drive Scope**: Uses `https://www.googleapis.com/auth/drive` so existing Drive files can be moved across folders and Shared Drives.
- **Real Folders & Move**: Fetches actual Drive folders (`mimeType = 'application/vnd.google-apps.folder'`), creates real Drive folders (`POST /drive/v3/files`), resolves the real My Drive root ID (`GET /drive/v3/files/root?fields=id`), and moves files using `PATCH /drive/v3/files/{id}?addParents=...&removeParents=...&supportsAllDrives=true`.
- **No Delete**: Delete/trash actions are intentionally excluded to prevent accidental data loss.
- **Pagination**: Syncs up to 5,000 files per run with clear truncation warning when capped.
- **Resilient API Calls**: `fetchWithBackoff` (`src/lib/rateLimit.ts`) retries only safe `GET`/`HEAD`/`OPTIONS` requests on `429`, `403` responses with recognized Google rate-limit reasons (`rateLimitExceeded`, `userRateLimitExceeded`, `dailyLimitExceeded`), and transient network failures. It supports both seconds and HTTP-date `Retry-After` values; mutating `POST`/`PATCH` requests are never automatically replayed.

### 2. Duplicate Organizer (MD5 / SHA-256, Keep-One Rules, WAL Undo & Opt-In ONNX)
- **Native Drive MD5 & Revision-Bound SHA-256**: Requests `md5Checksum` from Drive metadata (no download needed for binary files), plus **Verify SHA-256** on candidate groups. Live Drive files always download fresh bytes (never trusting potentially stale offline cache blobs), and SHA-256 hashes are bound to the exact `modifiedTime` snapshot.
- **Checksum-Gated Move**: Only checksum-confirmed duplicate groups can be selected and moved. Name/size candidates remain locked until matching SHA-256 hashes are verified. Exported Google Workspace hashes use the `export-sha256:` prefix and remain unconfirmed candidates; Drive shortcuts cannot be content-hashed.
- **Keep-One Rules & Best Photo Mode**: Deterministic 8-rule engine (`inKeepFolder`, `starred`, `ownedByMe`, `newestModified`, `noCopyMarkerInName`, `higherResolution`, `largerSize`, `driveIdTieBreak`) persisted in IndexedDB (`appState`), with reorderable priority controls, a Keep folder picker, collapsible Preview table, native `<dialog>` confirmation modal, and a guardrail blocking moves that would leave a group empty. Photo groups default to **Best photo mode** (`width × height` → size).
- **WAL Move & Drift-Safe Undo**: Persists a write-ahead `pending` entry in IndexedDB `moveLog` (DB v2) before each Drive `PATCH` (fail-closed if local log write fails). Definite `4xx` rejections (excluding `408`) clean up `pending`, while ambiguous network/timeout/`5xx` errors keep `pending` for reconciliation. **Undo last move** runs under Web Locks (`navigator.locks`) + in-process mutex, checks live `GET parents` before reversing, blocks external drift without overwriting, reconciles already-restored entries, separates `cleanup_pending` warnings, and offers an explicit **Dismiss & unlock Undo** action so a stuck entry never deadlocks older batches.
- **Honest Similarity % & Opt-In In-Browser ONNX**: Confirmed duplicates show `100% exact`; candidates show local metadata similarity (clamped `0–99%`) or opt-in neural cosine similarity (`0–99%`) computed entirely in a dedicated Web Worker with zero backend and zero new npm dependencies. Only metadata (name, category, tags, summary) is embedded — never file bytes. Runtime JS (`@huggingface/transformers@4.4.0/dist/transformers.min.js`), ORT WASM/MJS (`onnxruntime-web@1.31.1`, passed via verified `wasmBinary`), and pinned 40-char Hugging Face commit revisions (`Xenova/paraphrase-multilingual-MiniLM-L12-v2` ~113 MB Hindi/English or `Xenova/all-MiniLM-L6-v2` ~22 MB English) are SHA-256 verified before caching/execution, with stream byte-caps, `credentials: 'omit'`, `referrerPolicy: 'no-referrer'`, and one-click **Clear model cache**. Neural % never unlocks unconfirmed candidate moves.
- **Shortcuts & Workspace Files**: Detects `shortcutDetails` and labels shortcuts/Google Docs clearly instead of showing misleading `0 B`.

### 3. Cross-Lingual Keyword & Concept-Map Search (Hindi · Hinglish · English)
- **Script-Safe Tokenization**: Uses NFC normalization and Unicode property classes (`\p{L}\p{M}\p{N}`) so Hindi/Devanagari letters and combining marks (matras) match reliably.
- **Local Concept-Map Expansion & Fuzzy Matching**: Expands Hindi/Hinglish/English keywords using a static local concept map (e.g., `"employment"` ↔ `"बेरोजगारी"`, `"hemp"` ↔ `"भांग"`) plus prefix/stem matching — locally in the browser with `exact` / `semantic` / `fuzzy` badges. Default search is **keyword and concept-map matching, not neural/ML semantic search** (opt-in ONNX similarity in Duplicate Organizer is separate).
- **Empty & Punctuation Guards**: Empty or punctuation-only queries never produce false-positive matches.

### 4. Real Offline Pinning (IndexedDB)
- Pinning downloads actual file bytes (`?alt=media`) or exports Google Docs/Sheets/Slides (`/export`) and stores them in IndexedDB (`DriveSemanticOfflineDB`).
- Marks a file offline only after the IndexedDB write transaction completes; cache read/write/delete failures are surfaced rather than reported as success.
- Sync invalidates offline flags and removes cached blobs when a Drive file's `modifiedTime` changes or the file disappears from the listing.
- Demo workspace sample files are isolated from real Google accounts; demo uploads and folders remain local.
- Offline banner reports the exact number of cached files available.

### 5. Client-Side Encrypted Note Vault
- Encrypts notes directly in the browser using the **Web Crypto API**: **PBKDF2 (SHA-256, 600,000 iterations for v2; 310,000 iterations for legacy v1)** with random 16-byte salt and **AES-GCM 256-bit** with random 12-byte IV.
- Full UTF-8 / Devanagari support, a **12-character minimum for new passphrases**, backward-compatible decryption of existing v1 entries (upgraded to v2 KDF on successful unlock only after v2 write is read back and verified), **5-minute inactivity auto-lock** clearing decrypted text from memory, and in-place **Decrypt / View / Hide**.
- Passphrases are never stored. New v2 notes store `formatVersion: 2`, `kdfVersion: 2`, and `cipherVersion: 2`, encrypting the body and identifying metadata (title, category, tags, description, size, and creation time) together in one AES-GCM payload. Pre-AES-GCM Base64 entries (`iv-`/`salt-`) are never auto-decoded; they show **Re-enter note to migrate** so the user can re-enter and encrypt them safely. See [SECURITY.md](SECURITY.md).

---

## Development

Use **Node.js 24.12.0 or newer** (see `.nvmrc` and `package.json` engines).

```bash
# Install dependencies
npm ci

# Start dev server (http://localhost:3000)
npm run dev

# Typecheck
npm run lint

# Run unit & IndexedDB tests
npm test

# Production build & bundle size check
npm run build
npm run check:bundle

# Browser E2E smoke tests (requires Playwright Chromium)
npm run test:e2e
```

---

## Security Notes
- No API secrets or service account keys live in the client bundle.
- OAuth tokens remain in memory only; sign-out attempts revocation via POST body and reports when it cannot be confirmed.
- Text previews inside `FilePreviewModal` run inside a sandboxed `<iframe sandbox="">`.
- Opt-in ONNX similarity enforces SHA-256 + exact byte-length verification on runtime JS, ORT WASM/MJS, and pinned Hugging Face model files; see [SECURITY.md](SECURITY.md) for the `script-src blob: https://cdn.jsdelivr.net` CSP trade-off and vulnerability reporting.

## License
Licensed under the [MIT License](LICENSE).
