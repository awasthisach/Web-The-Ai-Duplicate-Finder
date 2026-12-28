# Drive Semantic Search

[![CI](https://github.com/awasthisach/Web-The-Ai-Duplicate-Finder/actions/workflows/ci.yml/badge.svg)](https://github.com/awasthisach/Web-The-Ai-Duplicate-Finder/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A local-first, privacy-focused client-side web app for **Google Drive** featuring Unicode/Devanagari-aware keyword & metadata search, **real Google Drive Move & folder management (no Delete)**, **MD5-verified duplicate organization**, real **IndexedDB offline file pinning**, and a **PBKDF2 + AES-GCM 256-bit Privacy Vault**.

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
- **Resilient API Calls**: `fetchWithBackoff` retries only safe `GET`/`HEAD`/`OPTIONS` requests on `429`, recognized Google rate-limit `403` reasons, and transient network failures. It supports both seconds and HTTP-date `Retry-After` values; mutating `POST`/`PATCH` requests are never automatically replayed.

### 2. Duplicate Organizer (MD5 / SHA-256 + Safe Move-Only)
- **Native Drive MD5 & On-Demand SHA-256**: Requests `md5Checksum` from Drive metadata (no download needed for binary files), plus **Verify SHA-256** on candidate groups.
- **Checksum-Gated Move**: Only checksum-confirmed duplicate groups can be selected and moved. Name/size candidates remain blocked until matching SHA-256 hashes are verified; Drive shortcuts cannot be content-hashed.
- **Shortcuts & Workspace Files**: Detects `shortcutDetails` and labels shortcuts/Google Docs clearly instead of showing misleading `0 B`.

### 3. Cross-Lingual Keyword Search (Hindi · Hinglish · English)
- **Script-Safe Tokenization**: Uses NFC normalization and Unicode property classes (`\p{L}\p{M}\p{N}`) so Hindi/Devanagari letters and combining marks (matras) match reliably.
- **Local Concept Expansion & Fuzzy Matching**: Expands Hindi/Hinglish/English concepts (e.g., `"employment"` ↔ `"बेरोजगारी"`, `"hemp"` ↔ `"भांग"`) plus prefix/stem matching — 100% locally in the browser with `exact` / `semantic` / `fuzzy` badges. The semantic tier uses curated local concept expansion, not neural embeddings or a remote AI model.
- **Empty & Punctuation Guards**: Empty or punctuation-only queries never produce false-positive matches.

### 4. Real Offline Pinning (IndexedDB)
- Pinning downloads actual file bytes (`?alt=media`) or exports Google Docs/Sheets/Slides (`/export`) and stores them in IndexedDB (`DriveSemanticOfflineDB`).
- Marks a file offline only after the IndexedDB write transaction completes; cache read/write/delete failures are surfaced rather than reported as success.
- Sync invalidates offline flags and removes cached blobs when a Drive file's `modifiedTime` changes or the file disappears from the listing.
- Demo workspace sample files are isolated from real Google accounts; demo uploads and folders remain local.
- Offline banner reports the exact number of cached files available.

### 5. Client-Side Encrypted Note Vault
- Encrypts notes directly in the browser using the **Web Crypto API**: **PBKDF2 (SHA-256, 310,000 iterations)** with random 16-byte salt and **AES-GCM 256-bit** with random 12-byte IV.
- Full UTF-8 / Devanagari support, a **12-character minimum for new passphrases**, backward-compatible decryption of existing vault entries, and in-place **Decrypt / View / Hide**.
- Passphrases are never stored. New v2 notes encrypt the body and identifying metadata (title, category, tags, description, size, and creation time) together in one AES-GCM payload. Older v1 AES-GCM and pre-AES-GCM Base64 entries remain readable and are labelled as legacy; their historical metadata remains plaintext until the user explicitly migrates each unlocked note. Migration requires a confirmed new passphrase and persists the encrypted replacement before replacing the old record. Pre-AES-GCM Base64 note bodies are not encrypted at rest until migrated. See [SECURITY.md](SECURITY.md).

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
```

---

## Security Notes
- No API secrets or service account keys live in the client bundle.
- OAuth tokens remain in memory only; sign-out attempts revocation via POST body and reports when it cannot be confirmed.
- Text previews inside `FilePreviewModal` run inside a sandboxed `<iframe sandbox="">`.
- See [SECURITY.md](SECURITY.md) for vulnerability reporting.

## License
Licensed under the [MIT License](LICENSE).
