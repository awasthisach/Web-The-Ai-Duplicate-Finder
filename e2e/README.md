# E2E Smoke Checklist (Optional Playwright Setup)

Install Playwright when ready to automate browser checks:

```bash
npm i -D @playwright/test
npx playwright install chromium
```

Suggested smoke cases (`e2e/smoke.spec.ts`):

1. Normal load renders Dashboard without `ErrorBoundary` fallback.
2. Demo Drive connects and displays sample files + folders with **no Delete buttons** anywhere.
3. Smart Search finds Hindi/Devanagari queries (`बजट`, `रिपोर्ट`) and returns empty results for punctuation-only queries (`!!!`).
4. Duplicate Organizer keeps unconfirmed candidates locked and shows **Move selected to folder** (no Trash/Delete).
5. Privacy Vault encrypts a Unicode/Devanagari note with PBKDF2 + AES-GCM-256, rejects wrong passphrases, and decrypts with the right passphrase.
6. Offline Files tab reflects only files actually pinned in IndexedDB.
7. `Select all visible` selects at most `PAGE_SIZE` (60) items.

Run against `npm run preview` (port 4173).
