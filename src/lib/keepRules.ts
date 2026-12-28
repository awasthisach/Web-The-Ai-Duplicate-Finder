import { DriveFile } from '../types';
import { DuplicateGroup, isGoogleWorkspaceNative } from './duplicateEngine';
import { tokenize, expandSemanticTerms } from './searchEngine';

export type KeepRuleId =
  | 'inKeepFolder'
  | 'starred'
  | 'ownedByMe'
  | 'newestModified'
  | 'noCopyMarkerInName'
  | 'higherResolution'
  | 'largerSize'
  | 'driveIdTieBreak';

export type KeepRules = {
  order: KeepRuleId[];
  keepFolderId?: string | null;
  preferBestPhoto?: boolean;
};

export interface AutoSelectPlanEntry {
  groupHash: string;
  keeperId: string;
  keeperReason: string;
  copyIds: string[];
  confirmed: boolean;
  isPhotoGroup: boolean;
}

export interface AutoSelectResult {
  selectedIds: string[];
  plan: AutoSelectPlanEntry[];
}

export interface SimilarityResult {
  percent: number;
  kind: 'exact' | 'metadata';
  label: string;
}

export const DEFAULT_KEEP_RULES: KeepRules = {
  order: [
    'inKeepFolder',
    'starred',
    'ownedByMe',
    'newestModified',
    'noCopyMarkerInName',
    'higherResolution',
    'largerSize',
    'driveIdTieBreak',
  ],
  keepFolderId: null,
  preferBestPhoto: true,
};

export const KEEP_RULE_LABELS: Record<KeepRuleId, { label: string; hint: string }> = {
  inKeepFolder: {
    label: 'In Keep folder',
    hint: 'Prefer files already inside your chosen Keep folder',
  },
  starred: {
    label: 'Starred',
    hint: 'Prefer starred files',
  },
  ownedByMe: {
    label: 'Owned by me',
    hint: 'Prefer files you own',
  },
  newestModified: {
    label: 'Newest modified',
    hint: 'Prefer the latest valid modified date',
  },
  noCopyMarkerInName: {
    label: 'Clean filename (no "copy")',
    hint: 'Avoid names containing "copy", "copies", "(1)", or "copy of"',
  },
  higherResolution: {
    label: 'Higher photo resolution',
    hint: 'Prefer photos with larger width × height (from Drive metadata)',
  },
  largerSize: {
    label: 'Larger size',
    hint: 'Prefer larger binary files (ignores 0 B Workspace files)',
  },
  driveIdTieBreak: {
    label: 'Smallest Drive ID (tie-break)',
    hint: 'Deterministic fallback using lexicographically smallest file ID',
  },
};

const COPY_MARKER_RE = /\b(copy|copies)\b|\(\d+\)|copy of/i;
const VALID_RULE_IDS = new Set<KeepRuleId>(DEFAULT_KEEP_RULES.order);

export function isPhotoFile(file: DriveFile): boolean {
  return file.category === 'image' || (file.mimeType || '').startsWith('image/');
}

export function isPhotoGroup(group: DuplicateGroup): boolean {
  return group.files.length > 0 && group.files.every(isPhotoFile);
}

export function getPhotoPixels(file: DriveFile): number {
  const w = file.imageMediaMetadata?.width;
  const h = file.imageMediaMetadata?.height;
  if (typeof w !== 'number' || typeof h !== 'number' || w <= 0 || h <= 0) {
    return 0;
  }
  return w * h;
}

/**
 * Normalizes persisted or partial KeepRules so all 8 rules appear once in a valid order.
 */
export function normalizeKeepRules(raw?: Partial<KeepRules> | null): KeepRules {
  const seen = new Set<KeepRuleId>();
  const order: KeepRuleId[] = [];
  if (Array.isArray(raw?.order)) {
    for (const id of raw.order) {
      if (VALID_RULE_IDS.has(id) && !seen.has(id)) {
        seen.add(id);
        order.push(id);
      }
    }
  }
  for (const id of DEFAULT_KEEP_RULES.order) {
    if (!seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  }
  return {
    order,
    keepFolderId:
      typeof raw?.keepFolderId === 'string' && raw.keepFolderId.trim()
        ? raw.keepFolderId.trim()
        : null,
    preferBestPhoto: typeof raw?.preferBestPhoto === 'boolean' ? raw.preferBestPhoto : true,
  };
}

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function applyRule(
  candidates: DriveFile[],
  ruleId: KeepRuleId,
  rules: KeepRules
): DriveFile[] {
  switch (ruleId) {
    case 'inKeepFolder': {
      const keepId = rules.keepFolderId?.trim();
      if (!keepId) return [];
      return candidates.filter(f => Array.isArray(f.parents) && f.parents.includes(keepId));
    }
    case 'starred': {
      return candidates.filter(f => f.starred === true);
    }
    case 'ownedByMe': {
      return candidates.filter(f => f.ownedByMe === true);
    }
    case 'newestModified': {
      let maxTs = -Infinity;
      const parsed: Array<{ file: DriveFile; ts: number }> = [];
      for (const file of candidates) {
        const ts = Date.parse(file.modifiedTime);
        if (!Number.isNaN(ts)) {
          parsed.push({ file, ts });
          if (ts > maxTs) maxTs = ts;
        }
      }
      if (parsed.length === 0) return [];
      return parsed.filter(item => item.ts === maxTs).map(item => item.file);
    }
    case 'noCopyMarkerInName': {
      return candidates.filter(f => !COPY_MARKER_RE.test(f.name || ''));
    }
    case 'higherResolution': {
      let maxPx = 0;
      const withPx: Array<{ file: DriveFile; px: number }> = [];
      for (const file of candidates) {
        const px = getPhotoPixels(file);
        if (px > 0) {
          withPx.push({ file, px });
          if (px > maxPx) maxPx = px;
        }
      }
      if (withPx.length === 0) return [];
      return withPx.filter(item => item.px === maxPx).map(item => item.file);
    }
    case 'largerSize': {
      const eligible = candidates.filter(
        f => !isGoogleWorkspaceNative(f.mimeType || '') && typeof f.size === 'number' && f.size > 0
      );
      if (eligible.length === 0) return [];
      let maxSize = 0;
      for (const file of eligible) {
        if (file.size > maxSize) maxSize = file.size;
      }
      return eligible.filter(f => f.size === maxSize);
    }
    case 'driveIdTieBreak': {
      const smallest = candidates.reduce((best, cur) =>
        compareIds(cur.id, best.id) < 0 ? cur : best
      );
      return [smallest];
    }
  }
}

function resolveEffectiveOrder(group: DuplicateGroup, rules: KeepRules): KeepRuleId[] {
  const baseOrder =
    Array.isArray(rules?.order) && rules.order.length > 0
      ? rules.order
      : DEFAULT_KEEP_RULES.order;

  // Level A "Best photo" mode: for photo groups, prioritize resolution -> largerSize first
  if (rules.preferBestPhoto && isPhotoGroup(group)) {
    const rest = baseOrder.filter(r => r !== 'higherResolution' && r !== 'largerSize');
    return ['higherResolution', 'largerSize', ...rest];
  }
  return baseOrder;
}

/**
 * Picks a single deterministic keeper from group.files by applying rules in order.
 * Each rule narrows the candidate set; rules matching zero or all candidates are skipped.
 * The final fallback is always the lexicographically smallest Drive file id.
 */
export function pickKeeper(
  group: DuplicateGroup,
  rules: KeepRules = DEFAULT_KEEP_RULES
): { keeper: DriveFile; reason: string } {
  if (!group.files || group.files.length === 0) {
    throw new Error('Cannot pick a keeper from an empty duplicate group.');
  }
  if (group.files.length === 1) {
    return { keeper: group.files[0], reason: 'onlyFile' };
  }

  let candidates = [...group.files];
  const order = resolveEffectiveOrder(group, rules);

  for (const ruleId of order) {
    const narrowed = applyRule(candidates, ruleId, rules);
    if (narrowed.length === 1) {
      return { keeper: narrowed[0], reason: ruleId };
    }
    if (narrowed.length > 1 && narrowed.length < candidates.length) {
      candidates = narrowed;
    }
  }

  // Guaranteed deterministic fallback even if custom rule order omits driveIdTieBreak
  const fallback = candidates.reduce((best, cur) =>
    compareIds(cur.id, best.id) < 0 ? cur : best
  );
  return { keeper: fallback, reason: 'driveIdTieBreak' };
}

/**
 * Computes which duplicate copies to select without mutating or moving any file.
 * Single-file groups are ignored. Candidate groups are skipped unless includeCandidates is true.
 */
export function autoSelectCopies(
  groups: DuplicateGroup[],
  rules: KeepRules,
  opts: { includeCandidates: boolean }
): AutoSelectResult {
  const plan: AutoSelectPlanEntry[] = [];
  const selectedSet = new Set<string>();

  for (const group of groups) {
    if (!group.files || group.files.length < 2) {
      continue;
    }
    if (!group.confirmed && !opts.includeCandidates) {
      continue;
    }

    const { keeper, reason } = pickKeeper(group, rules);
    let copyIds = group.files.filter(f => f.id !== keeper.id).map(f => f.id);

    // Guardrail: never allow a group to be left with zero files in place
    if (group.files.length - copyIds.length < 1) {
      copyIds = [];
    }

    for (const id of copyIds) {
      selectedSet.add(id);
    }

    plan.push({
      groupHash: group.hash,
      keeperId: keeper.id,
      keeperReason: reason,
      copyIds,
      confirmed: group.confirmed,
      isPhotoGroup: isPhotoGroup(group),
    });
  }

  return {
    selectedIds: Array.from(selectedSet),
    plan,
  };
}

function expandTokenSet(tokens: string[]): Set<string> {
  const set = new Set<string>();
  for (const token of tokens) {
    set.add(token);
    for (const peer of expandSemanticTerms(token)) {
      set.add(peer);
    }
  }
  return set;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Computes an honest similarity percentage against a group's keeper.
 * - Confirmed MD5/SHA-256 groups always return 100% ('exact').
 * - Unconfirmed candidates use local Unicode/concept metadata similarity (name, tags/summary,
 *   MIME/category, size ratio) and are strictly capped at 99% so they never masquerade as exact matches.
 */
export function computeSimilarityScore(
  file: DriveFile,
  keeper: DriveFile,
  groupConfirmed: boolean,
  groupHash?: string
): SimilarityResult {
  if (groupConfirmed) {
    const label = groupHash?.startsWith('sha256:')
      ? 'SHA-256 exact'
      : groupHash?.startsWith('md5:')
        ? 'MD5 exact'
        : 'Verified exact';
    return { percent: 100, kind: 'exact', label };
  }

  const nameTokensA = tokenize(file.name || '');
  const nameTokensB = tokenize(keeper.name || '');
  const conceptA = expandTokenSet(nameTokensA);
  const conceptB = expandTokenSet(nameTokensB);

  const exactNameScore = jaccardSimilarity(new Set(nameTokensA), new Set(nameTokensB));
  const conceptNameScore = jaccardSimilarity(conceptA, conceptB);
  const nameScore = Math.max(exactNameScore, conceptNameScore * 0.92);

  const normA = (file.name || '').normalize('NFC').trim().toLowerCase();
  const normB = (keeper.name || '').normalize('NFC').trim().toLowerCase();
  const exactNormScore =
    normA && normB && normA === normB
      ? 1
      : normA && normB && (normA.includes(normB) || normB.includes(normA))
        ? 0.7
        : 0;

  const mimeScore =
    file.mimeType && file.mimeType === keeper.mimeType
      ? 1
      : file.category && file.category === keeper.category
        ? 0.7
        : 0;

  const sizeA = file.size || 0;
  const sizeB = keeper.size || 0;
  const bothWorkspaceZero =
    isGoogleWorkspaceNative(file.mimeType || '') &&
    isGoogleWorkspaceNative(keeper.mimeType || '') &&
    sizeA === 0 &&
    sizeB === 0;
  const sizeScore =
    bothWorkspaceZero
      ? 0.6
      : sizeA > 0 && sizeB > 0
        ? Math.min(sizeA, sizeB) / Math.max(sizeA, sizeB)
        : 0;

  const metaTokensA = expandTokenSet(
    tokenize(`${(file.tags || []).join(' ')} ${file.description || ''} ${file.semanticSummary || ''}`)
  );
  const metaTokensB = expandTokenSet(
    tokenize(`${(keeper.tags || []).join(' ')} ${keeper.description || ''} ${keeper.semanticSummary || ''}`)
  );
  const metaScore = jaccardSimilarity(metaTokensA, metaTokensB);

  const weighted =
    nameScore * 0.45 +
    exactNormScore * 0.15 +
    mimeScore * 0.15 +
    sizeScore * 0.15 +
    metaScore * 0.1;

  const percent = Math.min(99, Math.max(0, Math.round(weighted * 100)));
  return {
    percent,
    kind: 'metadata',
    label: 'Metadata similarity',
  };
}
