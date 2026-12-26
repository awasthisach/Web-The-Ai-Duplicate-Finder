import { DriveFile, FileCategory } from '../types';

export interface SearchResult {
  file: DriveFile;
  score: number;
  matchSnippet?: string;
  matchedFields: string[];
}

export function tokenize(text: string): string[] {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s.\-]/gu, ' ')
    .split(/\s+/)
    .filter(t => t.length > 0 && !/^[.\-]+$/.test(t));
}

/**
 * Basic and fuzzy keyword matching on a file's metadata
 */
export function scoreFileByKeyword(file: DriveFile, queryTokens: string[]): { score: number; matchedFields: string[] } {
  if (queryTokens.length === 0) {
    return { score: 1, matchedFields: [] };
  }

  let totalScore = 0;
  const matchedFields: string[] = [];

  const lowerName = (file.name || '').normalize('NFC').toLowerCase();
  const lowerDesc = (file.description || file.semanticSummary || '').normalize('NFC').toLowerCase();
  const lowerCat = (file.category || '').normalize('NFC').toLowerCase();
  const tagsStr = (file.tags || []).join(' ').normalize('NFC').toLowerCase();

  for (const token of queryTokens) {
    let tokenScore = 0;

    // Exact name match
    if (lowerName === token) {
      tokenScore += 100;
      matchedFields.push('name');
    } else if (lowerName.includes(token)) {
      tokenScore += 30;
      matchedFields.push('name');
    }

    // Tag match
    if (tagsStr.includes(token)) {
      tokenScore += 20;
      matchedFields.push('tags');
    }

    // Category match
    if (lowerCat.includes(token)) {
      tokenScore += 15;
      matchedFields.push('category');
    }

    // Description / summary match
    if (lowerDesc.includes(token)) {
      tokenScore += 10;
      matchedFields.push('description');
    }

    if (tokenScore === 0) {
      // If a required token is completely missing from all metadata, penalize
      totalScore -= 5;
    } else {
      totalScore += tokenScore;
    }
  }

  // Starred boost
  if (file.starred && totalScore > 0) {
    totalScore += 5;
  }

  return { score: Math.max(0, totalScore), matchedFields: Array.from(new Set(matchedFields)) };
}

/**
 * Fast keyword search for file list
 */
export function searchFilesByKeyword(files: DriveFile[], query: string): DriveFile[] {
  const q = query.trim();
  if (!q) return files;

  const tokens = tokenize(q);
  if (tokens.length === 0) return [];
  const scored = files
    .map(file => {
      const { score } = scoreFileByKeyword(file, tokens);
      return { file, score };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored.map(item => item.file);
}

/**
 * Semantic / Keyword search with category filtering
 */
export function runSemanticSearch(
  query: string,
  files: DriveFile[],
  categoryFilter: string = 'all'
): SearchResult[] {
  let targetFiles = files;
  if (categoryFilter !== 'all') {
    targetFiles = files.filter(f => f.category === categoryFilter);
  }

  const cleanQuery = query.trim();
  if (!cleanQuery) {
    return targetFiles.map(f => ({
      file: f,
      score: 1,
      matchedFields: [],
    }));
  }

  const tokens = tokenize(cleanQuery);
  if (tokens.length === 0) return [];
  const results: SearchResult[] = [];

  for (const file of targetFiles) {
    const { score, matchedFields } = scoreFileByKeyword(file, tokens);
    if (score > 0) {
      results.push({
        file,
        score,
        matchedFields,
        matchSnippet: file.description || file.semanticSummary || file.name,
      });
    }
  }

  return results.sort((a, b) => b.score - a.score);
}
