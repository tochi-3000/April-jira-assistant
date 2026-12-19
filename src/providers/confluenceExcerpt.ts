const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
};

const RELEVANCE_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'all',
  'be',
  'by',
  'can',
  'do',
  'does',
  'for',
  'from',
  'has',
  'have',
  'how',
  'in',
  'is',
  'it',
  'its',
  'last',
  'must',
  'of',
  'on',
  'or',
  'our',
  'please',
  'provide',
  'required',
  'support',
  'supported',
  'that',
  'the',
  'their',
  'this',
  'to',
  'up',
  'we',
  'what',
  'when',
  'where',
  'whether',
  'which',
  'will',
  'with',
  'within',
  'you',
  'your'
]);

/**
 * Decodes common named HTML entities and numeric decimal/hex entities.
 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff) {
        return String.fromCodePoint(codePoint);
      }
      return full;
    }
    if (entity.startsWith('#')) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff) {
        return String.fromCodePoint(codePoint);
      }
      return full;
    }
    const lower = entity.toLowerCase();
    return NAMED_HTML_ENTITIES[lower] ?? full;
  });
}

/**
 * Removes Confluence highlight markers and HTML tags, decodes HTML entities,
 * and collapses consecutive whitespace.
 */
export function cleanConfluenceExcerpt(raw: string | undefined): string {
  if (!raw) {
    return '';
  }
  const stripped = raw
    .replace(/@@@hl@@@|@@@endhl@@@/g, '')
    .replace(/<(br|\/p|\/li|\/h[1-6]|\/tr|\/div)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '');

  return decodeHtmlEntities(stripped)
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Trims text cleanly at a sentence or word boundary <= `maxLen` characters.
 * Never truncates mid-word.
 */
export function trimAtWordBoundary(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) {
    return clean;
  }
  if (maxLen <= 1) {
    return '…';
  }

  const budget = maxLen - 1;
  const windowText = clean.slice(0, budget);

  // Prefer ending on a sentence boundary when it preserves at least 55% of budget
  const minSentenceIdx = Math.floor(budget * 0.55);
  const sentenceEnds = [
    windowText.lastIndexOf('. '),
    windowText.lastIndexOf('! '),
    windowText.lastIndexOf('? ')
  ];
  const bestSentenceEnd = Math.max(...sentenceEnds);
  if (bestSentenceEnd >= minSentenceIdx) {
    return clean.slice(0, bestSentenceEnd + 1).trim();
  }

  const lastSpace = windowText.lastIndexOf(' ');
  const cutoff = lastSpace > Math.floor(budget * 0.4) ? lastSpace : budget;
  return `${clean.slice(0, cutoff).replace(/[,;:—–-]+$/, '').trim()}…`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractAllQueryTerms(
  questionText: string,
  category?: string | null
): string[] {
  const combined = `${category ?? ''} ${questionText}`;
  const rawTokens =
    combined.match(/[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*/g) ?? [];
  const seen = new Set<string>();
  const terms: string[] = [];

  for (const token of rawTokens) {
    const clean = token.trim();
    const lower = clean.toLowerCase();
    if (!clean || clean.length < 2 || RELEVANCE_STOP_WORDS.has(lower)) {
      continue;
    }
    if (/^\d+$/.test(clean) && clean.length < 3) {
      continue;
    }
    if (!seen.has(lower)) {
      seen.add(lower);
      terms.push(clean);
    }
  }

  return terms;
}

function computeTermWeight(term: string): number {
  if (/[\d._-]/.test(term)) {
    return 4;
  }
  if (term.length >= 6) {
    return 3;
  }
  if (term.length >= 4) {
    return 2;
  }
  return 1;
}

/**
 * Scores how strongly `text` matches all meaningful query terms from
 * `category + questionText` using word-boundary checks.
 */
export function scoreTextRelevance(
  text: string,
  questionText: string,
  category?: string | null
): number {
  if (!text.trim()) {
    return 0;
  }
  const terms = extractAllQueryTerms(questionText, category);
  if (terms.length === 0) {
    return 0;
  }

  let score = 0;
  for (const term of terms) {
    const pattern = new RegExp(`\\b${escapeRegExp(term)}\\b`, 'i');
    if (pattern.test(text)) {
      score += computeTermWeight(term);
    }
  }
  return score;
}

interface StorageSection {
  heading: string;
  body: string;
}

function splitStorageHtmlIntoSections(storageHtml: string): StorageSection[] {
  const sections: StorageSection[] = [];
  const tokenRe = /<(h[1-6]|p|ul|ol)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let currentHeading = '';
  let currentBodyParts: string[] = [];
  let match: RegExpExecArray | null;

  const flush = () => {
    const body = currentBodyParts.join(' ').replace(/\s+/g, ' ').trim();
    if (body) {
      sections.push({ heading: currentHeading, body });
    }
    currentBodyParts = [];
  };

  while ((match = tokenRe.exec(storageHtml)) !== null) {
    const tag = (match[1] ?? '').toLowerCase();
    const innerText = cleanConfluenceExcerpt(match[2] ?? '');
    if (!innerText) {
      continue;
    }

    if (tag.startsWith('h')) {
      flush();
      currentHeading = innerText;
    } else {
      currentBodyParts.push(innerText);
    }
  }
  flush();

  if (sections.length === 0) {
    const wholeText = cleanConfluenceExcerpt(storageHtml);
    if (wholeText) {
      sections.push({ heading: '', body: wholeText });
    }
  }

  return sections;
}

/**
 * Extracts the single highest keyword-overlap section from a Confluence v2
 * XHTML storage body so multi-section pages return the exact paragraph relevant
 * to the RFP question rather than the page's leading paragraph.
 */
export function extractBestConfluencePassage(
  storageHtml: string,
  questionText: string,
  category?: string | null,
  maxLen = 320
): { excerpt: string; score: number } {
  const sections = splitStorageHtmlIntoSections(storageHtml);
  if (sections.length === 0) {
    return { excerpt: '', score: 0 };
  }

  let bestSection = sections[0]!;
  let bestScore = -1;

  for (const section of sections) {
    const headingScore = section.heading
      ? scoreTextRelevance(section.heading, questionText, category)
      : 0;
    const bodyScore = scoreTextRelevance(section.body, questionText, category);
    // Weight body slightly higher than heading so direct answer content wins ties
    const combinedScore = bodyScore + headingScore * 0.75;

    if (combinedScore > bestScore) {
      bestScore = combinedScore;
      bestSection = section;
    }
  }

  const formatted = bestSection.heading
    ? `${bestSection.heading}: ${bestSection.body}`
    : bestSection.body;

  return {
    excerpt: trimAtWordBoundary(formatted, maxLen),
    score: Math.max(0, bestScore)
  };
}
