# Drive Semantic Search Web

[![CI](https://github.com/awasthisach/Drive-Semantic-Search-Web/actions/workflows/ci.yml/badge.svg)](https://github.com/awasthisach/Drive-Semantic-Search-Web/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A local-first, privacy-focused client-side Progressive Web Application (PWA) for Google Drive featuring **three-tier hybrid search** (Gemini neural embeddings + BM25 inverted index + metadata matching), offline file pinning, client-side zero-knowledge encrypted vault, and SHA-256 duplicate verification.

**Live Deployment:** [https://awasthisach.github.io/Drive-Semantic-Search-Web/](https://awasthisach.github.io/Drive-Semantic-Search-Web/)

---

## Table of Contents

1. [Project Overview](#project-overview)
2. [Features](#features)
3. [Architecture & Search Implementation](#architecture--search-implementation)
4. [Technology Stack](#technology-stack)
5. [Installation](#installation)
6. [Usage](#usage)
7. [Optional Neural Embeddings Worker](#optional-neural-embeddings-worker)
8. [Testing & Verification](#testing--verification)
9. [Continuous Integration (CI)](#continuous-integration-ci)
10. [Contributing](#contributing)
11. [Security](#security)

---

## Project Overview

Standard Google Drive search relies heavily on exact keyword queries, making it difficult to find documents by conceptual intent or cross-lingual meaning. Furthermore, organizing large drives, cleaning duplicates safely, and accessing critical documents offline often exposes sensitive user data to third-party cloud indexing servers.

**Drive Semantic Search Web** solves this with a **client-first architecture**:
- **Local Indexing & Retrieval**: Your document text and vectors are stored directly in your browser's **IndexedDB** databases (`drive-content-index` and `drive-vector-index`).
- **Three-Tier Hybrid Search**: Combines **Neural Vector Search** (via Google Gemini embeddings), **BM25 Inverted Full-Text Postings**, and **Metadata Scoring** with cross-lingual query expansion (Hindi/Hinglish to English concepts).
- **Zero-Knowledge Privacy Vault**: Encrypts sensitive files client-side using PBKDF2 (310,000 iterations) and AES-GCM 256-bit encryption before saving.
- **Fail-Safe Offline Pinning & Duplicates**: Lets you pin files offline with SHA-256 integrity verification, and safely identifies duplicate files requiring cryptographic verification before deletion.

---

## Features

### 1. Google Drive Management & Sync
- **Authentication**: Seamless sign-in via Google Identity Services (GIS) and Firebase Auth.
- **Scope & Navigation**: Supports My Drive, Shared Drives, and All Drives with category filtering (Docs, Sheets, Slides, PDFs, Media, Archives).
- **Operations**: Upload, download, move, trash, restore, star, and create folders.
- **Incremental Sync**: Uses the Google Drive Changes API with change page tokens to quickly fetch delta updates without re-fetching entire listings.
- **Resilient API Handling**: `fetchWithBackoff` with automatic 429/403 backoff, jitter, and retry-after support.

### 2. Hybrid Semantic Search
- **Neural Semantic Retrieval**: Computes 768-dimensional embeddings using Gemini `gemini-embedding-2` to match conceptual meaning (e.g., searching for "employment policies" ranks Hindi documents mentioning "बेरोजगारी").
- **Okapi BM25 Full-Text Search**: In-browser inverted index with term frequency (TF) and inverse document frequency (IDF) over chunked document text.
- **Metadata Matching**: Real-time scoring on file names, file extensions, semantic summaries, and tags with exact match boosts.
- **Multilingual Query Expansion**: Normalizes and expands queries while preserving Devanagari combining marks.
- **Dynamic Snippet Highlighting**: Highlights matched keywords and extracts context snippets directly from best-matching document chunks.

### 3. Offline Pinning & Storage Management
- **IndexedDB LRU Cache**: Pin files for offline access with SHA-256 checksum verification.
- **Storage Quota Indicator**: Live browser storage quota tracking with warnings when approaching storage limits.
- **Cancellable Pinning**: Background downloads with `AbortController` cancellation support.

### 4. Client-Side Privacy Vault
- **Zero-Knowledge Architecture**: Files encrypted directly in browser memory before local storage.
- **Strong Cryptography**: Web Crypto API using PBKDF2 key derivation (310,000 iterations, SHA-256) and AES-GCM 256-bit encryption.
- **Web Worker Acceleration**: Offloads encryption/decryption to a dedicated Web Worker (`cryptoWorker.ts`) with seamless fallback to main thread.

### 5. Smart Duplicate Finder
- **Two-Pass Verification**: Fast pre-filtering on matching file size and name stems, followed by full SHA-256 cryptographic hashing.
- **Deletion Safety Lock**: File deletion/trash buttons remain disabled until cryptographic SHA-256 match is verified.

### 6. Diagnostics & PWA
- **In-Memory Ring Buffer**: Operational logging with automatic redaction of access tokens and credentials.
- **Progressive Web App**: Offline capability and home-screen installability via `vite-plugin-pwa`.

---

## Architecture & Search Implementation

```
                           User Query
                                │
                                ▼
                       Query Expansion (Hindi/Hinglish)
                                │
        ┌───────────────────────┼────────────────────────┐
        ▼                       ▼                        ▼
 Tier 1: Metadata        Tier 2: BM25 Body        Tier 3: Neural Search
 ────────────────        ─────────────────        ────────────────────
 • Filename match        • IndexedDB postings     • Gemini Embeddings (768-d)
 • Summary & tags        • Chunk size 800 chars   • Authenticated Worker
 • Starred bonus         • Inverted TF-IDF score  • Cosine Similarity (>= 0.22)
        │                       │                        │
        └───────────────────────┼────────────────────────┘
                                ▼
                     Hybrid Fusion Ranking
            Score = (0.55 × Neural) + (0.25 × BM25) + (0.20 × Metadata)
                                │
                                ▼
                      Ranked Results + Snippets
```

### Search Weights & Fallback Grace
- **When Neural Endpoint is Configured**:
  - `HYBRID_WEIGHTS = { neural: 0.55, bm25: 0.25, metadata: 0.20 }`
- **When Neural Endpoint is Offline or Unset**:
  - Automatically falls back to **BM25 + Metadata** search without throwing errors or breaking the UI.

---

## Technology Stack

| Layer | Technologies |
|---|---|
| **Frontend Framework** | React 19, TypeScript strict mode |
| **Build Tool & Bundler** | Vite 6, `@vitejs/plugin-react` |
| **Styling & Icons** | Tailwind CSS v4, Lucide React (`lucide-react`) |
| **Auth & Google Services** | Firebase Auth (v12), Google Identity Services (GIS), Google Drive API v3 |
| **Client Storage & Cache** | IndexedDB (`drive-content-index`, `drive-vector-index`, `drive-meta-store`) |
| **Cryptography** | Web Crypto API (PBKDF2, AES-GCM, SHA-256) + Dedicated Web Worker |
| **Embedding Engine** | Google Gemini `gemini-embedding-2` via Cloudflare Worker (`workers/embed`) |
| **Testing & Quality** | Vitest 5, `fake-indexeddb`, bundle size checker |
| **PWA** | `vite-plugin-pwa`, Workbox service worker |

---

## Installation

### Prerequisites
- **Node.js**: Version 20.x or 22.x LTS
- **npm**: Version 10 or higher
- A Google Cloud Project with the **Google Drive API** enabled and OAuth 2.0 Client ID credentials.

### Steps

1. **Clone the Repository:**
   ```bash
   git clone https://github.com/awasthisach/Drive-Semantic-Search-Web.git
   cd Drive-Semantic-Search-Web
   ```

2. **Install Dependencies:**
   ```bash
   npm ci
   ```

3. **Configure Environment:**
   Copy the example environment file:
   ```bash
   cp .env.example .env
   ```
   *(Optional)* If you deploy the neural embeddings worker, specify its URL:
   ```env
   VITE_EMBED_ENDPOINT=https://your-worker.workers.dev
   ```

4. **Firebase & OAuth Configuration:**
   Verify `firebase-applet-config.json` at the root contains your Firebase credentials and Google OAuth Client ID:
   ```json
   {
     "projectId": "your-project-id",
     "appId": "1:123456789:web:abcdef",
     "apiKey": "AIzaSy...",
     "authDomain": "your-project.firebaseapp.com",
     "oAuthClientId": "123456789-abc.apps.googleusercontent.com"
   }
   ```

5. **Start Development Server:**
   ```bash
   npm run dev
   ```
   Open [http://localhost:3000](http://localhost:3000) in your browser.

---

## Usage

### 1. Authenticating with Google Drive
- Click **Sign in with Google** on the login page.
- Grant read/write permissions to Google Drive to enable searching, file details, and offline downloads.

### 2. Indexing Content for Semantic & BM25 Search
- Click the **Index Content** button in the header toolbar.
- The app extracts readable text from supported Drive items (Docs, Sheets, plain text, markdown).
- Documents are split into overlapping 800-character chunks and saved into IndexedDB.
- If the neural worker is connected, text vectors are embedded and stored in the vector store.
- Re-indexing automatically computes content hashes to skip unmodified documents.

### 3. Searching Files
- Enter any query into the search bar.
- Use natural language queries (e.g., *"quarterly tax deduction estimates"*, *"project timeline meeting notes"*, or Hindi queries like *"बजट और वित्तीय रिपोर्ट"*).
- The hybrid ranking engine displays matching files with relevance scores, highlight badges, and context snippets.

### 4. Pinning Files Offline
- Hover over any file card or search result and click **Pin Offline**.
- Pinned files are saved to browser storage and accessible under the **Offline** tab even without an active internet connection.

### 5. Using the Encrypted Vault
- Navigate to the **Vault** tab.
- Set a strong master password.
- Files added to the vault are encrypted with AES-GCM 256-bit before being stored.

### 6. Detecting and Cleaning Duplicates
- Navigate to the **Duplicates** tab.
- Click **Scan for Duplicates** to run file comparison.
- Click **Verify Hashes** to compute cryptographic SHA-256 signatures before selecting files to delete.

---

## Optional Neural Embeddings Worker

For neural semantic search with Gemini embeddings:

1. **Navigate to the Worker directory:**
   ```bash
   cd workers/embed
   cp wrangler.toml.example wrangler.toml
   ```

2. **Set Worker Secrets:**
   ```bash
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put FIREBASE_PROJECT_ID
   ```

3. **Deploy to Cloudflare Workers:**
   ```bash
   npx wrangler deploy
   ```

4. **Connect the App:**
   Set `VITE_EMBED_ENDPOINT=https://your-worker.workers.dev` in your `.env` or GitHub Actions repository secrets.

---

## Testing & Verification

The project includes unit, integration, and security tests using Vitest and fake-indexeddb:

```bash
# Run all unit tests
npm test

# Run tests in watch mode
npm run test:watch

# Run TypeScript type-checking / linting
npm run lint

# Check production build & bundle budget
npm run build
npm run check:bundle
```

---

## Continuous Integration (CI)

A GitHub Actions workflow is configured in `.github/workflows/ci.yml` that automatically runs on every push and pull request to `main`:
1. Checks out repository code
2. Sets up Node.js 22 with npm cache
3. Installs dependencies (`npm ci`)
4. Verifies TypeScript types (`npm run lint`)
5. Executes all unit test suites (`npm test`)
6. Compiles production assets (`npm run build`)

---

## Contributing

Contributions are welcome! Please follow these steps:

1. **Fork the Repository** and create your branch from `main`:
   ```bash
   git checkout -b feature/your-feature-name
   ```
2. **Make your changes** following strict TypeScript standards and Tailwind utility conventions.
3. **Ensure all tests pass and types check:**
   ```bash
   npm run lint
   npm test
   npm run check:bundle
   ```
4. **Commit your changes** using descriptive, conventional commit messages:
   ```bash
   git commit -m "feat: add chunk-level vector caching optimization"
   ```
5. **Push to your branch and open a Pull Request**.

---

## Security

- **No Secrets in Client Bundle**: Never expose `GEMINI_API_KEY` or any service account key in client-side code or `VITE_*` environment variables.
- **Token Redaction**: Diagnostics automatically redact OAuth and ID tokens before export.
- **Reporting Vulnerabilities**: See [SECURITY.md](SECURITY.md) to report vulnerabilities via private GitHub advisory.

---

## License

This project is licensed under the Apache 2.0 / MIT License. See [LICENSE](LICENSE) for details.
