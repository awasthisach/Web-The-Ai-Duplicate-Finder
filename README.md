# Drive Semantic Search

[![CI](https://github.com/awasthisach/Web-The-Ai-Duplicate-Finder/actions/workflows/ci.yml/badge.svg)](https://github.com/awasthisach/Web-The-Ai-Duplicate-Finder/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A local-first, privacy-focused client-side web app for **Google Drive** featuring Unicode/Devanagari-aware keyword & metadata search, **real Google Drive Move & folder management (no Delete)**, **MD5-verified duplicate organization**, real **IndexedDB offline file pinning**, and a **PBKDF2 + AES-GCM 256-bit Privacy Vault**.

**Repository:** [https://github.com/awasthisach/Web-The-Ai-Duplicate-Finder](https://github.com/awasthisach/Web-The-Ai-Duplicate-Finder)

---

## Features

### 1. Google Drive Sync & Real Move (Move-Only — No Delete)
- **Authentication**: Google Sign-In via Firebase Auth popup/redirect and direct Google Identity Services (GIS) fallback. OAuth access tokens are kept **in memory only** (never saved to `sessionStorage` or `localStorage`), and sign-out revokes tokens via a POST form body (not URL query string).
- **Drive Scope**: Uses `https://www.googleapis.com/auth/drive` so existing Drive files can be moved across folders and Shared Drives.
- **Real Folders & Move**: Fetches actual Drive folders (`mimeType = 'application/vnd.google-apps.folder'`), creates real Drive folders (`POST /drive/v3/files`), resolves the real My Drive root ID (`GET /drive/v3/files/root?fields=id`), and moves files using `PATCH /drive/v3/files/{id}?addParents=...&removeParents=...&supportsAllDrives=true`.
- **No Delete**: Delete/trash actions are intentionally excluded to prevent accidental data loss.
- **Pagination**: Syncs up to 5,000 files per run with clear truncation warning when capped.
- **Resilient API Calls**: `fetchWithBackoff` handles `429`/`403` rate limits and transient network failures with exponential backoff, jitter, `Retry-After`, and abortable sleep.

### 2. Duplicate Organizer (MD5 Checksum + Move Only)
- **Native Drive MD5**: Requests `md5Checksum` from Drive metadata (no full download required for binary files).
- **Safe Move Lock**: **Move selected to folder** unlocks only when files share a confirmed `md5Checksum` (or locally computed `sha256:` hash).
- **Workspace Native Separation**: Google Docs, Sheets, and Slides do not expose `md5Checksum` on Drive and are clearly separated as unconfirmed candidates.

### 3. Unicode / Devanagari Search
- **Script-Safe Tokenization**: Uses NFC normalization and Unicode property classes (`\p{L}\p{M}\p{N}`) so Hindi/Devanagari letters and combining marks (matras) match reliably.
- **Ranked Metadata Scoring**: Scores filename, tags, category, description/summary, and starred status. Empty or punctuation-only queries return no false-positive matches.

### 4. Real Offline Pinning (IndexedDB)
- Pinning downloads actual file bytes (`?alt=media`) or exports Google Docs/Sheets/Slides (`/export`) and stores them in IndexedDB (`DriveSemanticOfflineDB`).
- Only marks a file as offline after bytes are persisted; unpinning removes the cached blob.
- Offline banner reports the exact number of cached files available.

### 5. Client-Side Privacy Vault (Zero-Knowledge)
- Encrypts notes directly in the browser using the **Web Crypto API**: **PBKDF2 (SHA-256, 310,000 iterations)** with random 16-byte salt and **AES-GCM 256-bit** with random 12-byte IV.
- Full UTF-8 / Devanagari support, passphrase validation, and in-place **Decrypt / View / Hide**.
- Passphrases are never stored. Encrypted vault records, file metadata, and folders are persisted in **IndexedDB** (`DriveSemanticAppDB`).

---

## Development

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

*(Optional)* Configure `VITE_EMBED_ENDPOINT` in `.env` if you deploy an external authenticated embedding endpoint.

---

## Security Notes
- No API secrets or service account keys live in the client bundle.
- OAuth tokens remain in memory only and are revoked via POST body on sign-out.
- Text previews inside `FilePreviewModal` run inside a sandboxed `<iframe sandbox="">`.
- See [SECURITY.md](SECURITY.md) for vulnerability reporting.

## License
Licensed under the [MIT License](LICENSE).
