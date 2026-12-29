import { DriveFile } from '../types';

export type SearchMatchType = 'exact' | 'semantic' | 'fuzzy';

export interface SearchResult {
  file: DriveFile;
  score: number;
  matchSnippet?: string;
  matchedFields: string[];
  matchType?: SearchMatchType;
}

/**
 * Curated cross-lingual semantic concept clusters (English <-> Hindi <-> Hinglish).
 * Runs 100% locally in the browser with zero backend or API key requirement.
 */
const SEMANTIC_CONCEPTS: string[][] = [
  ['finance', 'financial', 'budget', 'revenue', 'expense', 'tax', 'accounting', 'ledger', 'ebitda', 'बजट', 'वित्तीय', 'वित्त', 'खर्च', 'कर', 'राजस्व', 'आय', 'kharch', 'hisab'],
  ['employment', 'unemployment', 'job', 'jobs', 'career', 'hiring', 'recruitment', 'salary', 'wage', 'payroll', 'रोजगार', 'बेरोजगारी', 'नौकरी', 'वेतन', 'भर्ती', 'naukri', 'rojgar'],
  ['hemp', 'cannabis', 'harvest', 'agriculture', 'crop', 'farm', 'farmer', 'farming', 'cultivation', 'भांग', 'हेम्प', 'फसल', 'कृषि', 'खेती', 'किसान', 'kheti', 'fasal'],
  ['policy', 'policies', 'charter', 'guideline', 'guidelines', 'standard', 'standards', 'rule', 'rules', 'regulation', 'compliance', 'नीति', 'चार्टर', 'मानक', 'नियम', 'कानून', 'niyam'],
  ['report', 'reports', 'summary', 'analysis', 'review', 'audit', 'quarterly', 'annual', 'रिपोर्ट', 'प्रतिवेदन', 'समीक्षा', 'विश्लेषण', 'वार्षिक'],
  ['contract', 'agreement', 'mou', 'legal', 'clause', 'terms', 'nda', 'अनुबंध', 'समझौता', 'कानूनी', 'शर्तें', 'samjhauta'],
  ['meeting', 'minutes', 'mom', 'agenda', 'notes', 'discussion', 'बैठक', 'कार्यसूची', 'चर्चा', 'नोट्स', 'baithak'],
  ['invoice', 'bill', 'receipt', 'payment', 'purchase', 'order', 'चालान', 'बिल', 'रसीद', 'भुगतान', 'rasid'],
  ['project', 'plan', 'roadmap', 'timeline', 'proposal', 'strategy', 'परियोजना', 'योजना', 'रणनीति', 'प्रस्ताव', 'yojana'],
  ['launch', 'campaign', 'marketing', 'brand', 'global', 'outreach', 'release', 'शुभारंभ', 'लॉन्च', 'अभियान', 'वैश्विक', 'विपणन'],
  ['request', 'application', 'letter', 'email', 'mail', 'gmail', 'form', 'अनुरोध', 'आवेदन', 'पत्र', 'ईमेल', 'prarthana'],
  ['research', 'study', 'paper', 'data', 'ai', 'ml', 'neural', 'vector', 'embedding', 'शोध', 'अध्ययन', 'डेटा', 'विज्ञान'],
  ['presentation', 'slides', 'deck', 'keynote', 'ppt', 'pptx', 'प्रस्तुति', 'स्लाइड'],
  ['spreadsheet', 'sheet', 'excel', 'xlsx', 'csv', 'table', 'स्प्रेडशीट', 'तालिका'],
  ['document', 'doc', 'docx', 'pdf', 'text', 'file', 'दस्तावेज', 'फ़ाइल', 'फाइल'],
  ['image', 'photo', 'picture', 'screenshot', 'design', 'wireframe', 'mockup', 'छवि', 'फोटो', 'तस्वीर'],
];

const CONCEPT_LOOKUP = new Map<string, Set<string>>();
for (const group of SEMANTIC_CONCEPTS) {
  for (const raw of group) {
    const term = raw.normalize('NFC').toLowerCase();
    const existing = CONCEPT_LOOKUP.get(term) || new Set<string>();
    for (const peer of group) {
      const normalizedPeer = peer.normalize('NFC').toLowerCase();
      if (normalizedPeer !== term) existing.add(normalizedPeer);
    }
    CONCEPT_LOOKUP.set(term, existing);
  }
}

export function tokenize(text: string): string[] {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s.\-]/gu, ' ')
    .split(/\s+/)
    .filter(t => t.length > 0 && !/^[.\-]+$/.test(t));
}

export function expandSemanticTerms(token: string): string[] {
  const normalized = token.normalize('NFC').toLowerCase();
  const related = CONCEPT_LOOKUP.get(normalized);
  return related ? Array.from(related) : [];
}

function containsTerm(text: string, term: string): boolean {
  // Treat punctuation as a token boundary; never match short concepts inside unrelated words.
  return tokenize(text.replace(/[._-]/g, ' ')).includes(term);
}

function hasPrefixStemMatch(haystackTokens: string[], queryToken: string): boolean {
  if (queryToken.length < 3) return false;
  return haystackTokens.some(ht => ht.startsWith(queryToken) || (ht.length >= 4 && queryToken.startsWith(ht)));
}

/**
 * Multi-tier local search scoring: exact keyword -> cross-lingual semantic expansion -> fuzzy prefix match.
 */
export function scoreFileByKeyword(
  file: DriveFile,
  queryTokens: string[]
): { score: number; matchedFields: string[]; matchType?: SearchMatchType } {
  if (queryTokens.length === 0) {
    return { score: 1, matchedFields: [] };
  }

  let totalScore = 0;
  const matchedFields: string[] = [];
  let sawExact = false;
  let sawSemantic = false;
  let sawFuzzy = false;

  const lowerName = (file.name || '').normalize('NFC').toLowerCase();
  const lowerDesc = (file.description || file.semanticSummary || '').normalize('NFC').toLowerCase();
  const lowerCat = (file.category || '').normalize('NFC').toLowerCase();
  const tagsStr = (file.tags || []).join(' ').normalize('NFC').toLowerCase();
  const haystackTokens = tokenize(`${lowerName} ${tagsStr} ${lowerCat} ${lowerDesc}`);

  for (const token of queryTokens) {
    let tokenScore = 0;

    // 1. Exact / substring keyword match
    if (lowerName === token) {
      tokenScore += 100;
      matchedFields.push('name');
      sawExact = true;
    } else if (containsTerm(lowerName, token)) {
      tokenScore += 30;
      matchedFields.push('name');
      sawExact = true;
    }

    if (containsTerm(tagsStr, token)) {
      tokenScore += 20;
      matchedFields.push('tags');
      sawExact = true;
    }

    if (containsTerm(lowerCat, token)) {
      tokenScore += 15;
      matchedFields.push('category');
      sawExact = true;
    }

    if (containsTerm(lowerDesc, token)) {
      tokenScore += 10;
      matchedFields.push('description');
      sawExact = true;
    }

    // 2. Cross-lingual / conceptual semantic expansion (Hindi <-> English <-> Hinglish)
    if (tokenScore === 0) {
      const semanticPeers = expandSemanticTerms(token);
      for (const peer of semanticPeers) {
        if (containsTerm(lowerName, peer)) {
          tokenScore += 22;
          matchedFields.push('name (semantic)');
          sawSemantic = true;
          break;
        }
        if (containsTerm(tagsStr, peer) || containsTerm(lowerCat, peer)) {
          tokenScore += 14;
          matchedFields.push('tags (semantic)');
          sawSemantic = true;
          break;
        }
        if (containsTerm(lowerDesc, peer)) {
          tokenScore += 9;
          matchedFields.push('description (semantic)');
          sawSemantic = true;
          break;
        }
      }
    }

    // 3. Fuzzy stem / prefix match
    if (tokenScore === 0 && hasPrefixStemMatch(haystackTokens, token)) {
      tokenScore += 8;
      matchedFields.push('fuzzy');
      sawFuzzy = true;
    }

    if (tokenScore === 0) {
      totalScore -= 5;
    } else {
      totalScore += tokenScore;
    }
  }

  if (file.starred && totalScore > 0) {
    totalScore += 5;
  }

  const finalScore = Math.max(0, totalScore);
  const matchType: SearchMatchType | undefined =
    finalScore === 0
      ? undefined
      : sawExact
        ? 'exact'
        : sawSemantic
          ? 'semantic'
          : sawFuzzy
            ? 'fuzzy'
            : undefined;

  return {
    score: finalScore,
    matchedFields: Array.from(new Set(matchedFields)),
    matchType,
  };
}

/**
 * Fast keyword + cross-lingual semantic search for file list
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
 * Semantic & Cross-Lingual search with category filtering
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
    const { score, matchedFields, matchType } = scoreFileByKeyword(file, tokens);
    if (score > 0) {
      results.push({
        file,
        score,
        matchedFields,
        matchType,
        matchSnippet: file.description || file.semanticSummary || file.name,
      });
    }
  }

  return results.sort((a, b) => b.score - a.score);
}
