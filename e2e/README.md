# Browser E2E tests

The repository includes an executable Playwright suite in `e2e/*.e2e.ts`.

## Run locally

```bash
npm ci
npx playwright install chromium
npm run test:e2e
```

The GitHub Actions CI job installs Chromium and its system dependencies with:

```bash
npx playwright install --with-deps chromium
npm run test:e2e
```

## Current coverage

- App boot and Dashboard rendering.
- Hindi/Devanagari search and punctuation-only empty results.
- Vault note encryption/decryption with Unicode content and the 12-character passphrase minimum.
- Duplicate Organizer blocks selection and movement for unverified name/size candidates.
- Offline Files hydration reconciles saved `isOffline` flags against actual cached blobs in IndexedDB.

The suite uses a local Vite server and Chromium; it does not sign into a real Google account. Live Google OAuth, real Drive reads/moves, and account-mismatch flows remain separate integration-test work.
