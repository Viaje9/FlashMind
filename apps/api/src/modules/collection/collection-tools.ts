export type LookupCard = {
  id: string;
  front: string;
  meanings: Array<{ zhMeaning: string }>;
};
type LookupItem = {
  id: string;
  kind: string;
  text: string;
  zhMeaning: string | null;
  cardLinks: Array<{ card: { front: string } }>;
};

// Nest 與 Worker 共用搜尋正規化及 AI 工具契約。
export abstract class CollectionTools {
  abstract searchUserCards(
    userId: string,
    query: string,
    limit?: number,
  ): Promise<LookupCard[]>;
  abstract getUserVocabularySummary(
    userId: string,
    limit?: number,
  ): Promise<{ totalCards: number; sampleCards: LookupCard[] }>;
  abstract findUserCardsByCandidateTexts(
    userId: string,
    texts: string[],
    limit?: number,
  ): Promise<LookupCard[]>;
  abstract searchCollectionItems(
    userId: string,
    query: string,
    limit?: number,
  ): Promise<LookupItem[]>;
  abstract findCollectionItemsByText(
    userId: string,
    texts: string[],
  ): Promise<{ kind: string; text: string }[]>;

  normalizeText(text: string): string {
    return text
      .normalize('NFKC')
      .replace(/[’‘]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  protected buildCardSearchTerms(query: string): string[] {
    if (!query) {
      return [];
    }

    return [
      ...new Set([
        query,
        ...this.extractEnglishCardTerms(query),
        ...this.extractCjkBigrams(query),
        ...this.extractCjkUnigrams(query),
      ]),
    ].slice(0, 60);
  }

  protected extractEnglishCardTerms(text: string): string[] {
    const stopWords = new Set([
      'a',
      'an',
      'and',
      'are',
      'before',
      'for',
      'i',
      'in',
      'is',
      'it',
      'of',
      'on',
      'or',
      'the',
      'to',
      'we',
      'you',
    ]);
    const terms: string[] = [];
    const words = text.toLowerCase().match(/[a-z][a-z'-]*/g) ?? [];

    for (const word of words) {
      const normalized = word.replace(/^'+|'+$/g, '');
      if (normalized.length < 2 || stopWords.has(normalized)) continue;

      terms.push(normalized);
      if (normalized.endsWith('ies') && normalized.length > 4) {
        terms.push(`${normalized.slice(0, -3)}y`);
      } else if (
        /(ses|xes|zes|ches|shes|oes)$/.test(normalized) &&
        normalized.length > 3
      ) {
        terms.push(normalized.slice(0, -2));
      } else if (normalized.endsWith('s') && normalized.length > 3) {
        terms.push(normalized.slice(0, -1));
      }
    }

    return terms;
  }

  private extractCjkBigrams(text: string): string[] {
    const cjkText = text.replace(/[^\u3400-\u9fff]/g, '');
    if (cjkText.length < 2) {
      return [];
    }

    const terms: string[] = [];
    for (let index = 0; index < cjkText.length - 1; index += 1) {
      terms.push(cjkText.slice(index, index + 2));
    }

    return terms;
  }

  private extractCjkUnigrams(text: string): string[] {
    const stopChars = new Set(
      '我你妳他她它們的了嗎呢吧啊要不可以在跟和或是有說想幫請用把給先再這那個一二三很就都也到去來會能'.split(
        '',
      ),
    );
    const chars = text.match(/[\u3400-\u9fff]/g) ?? [];

    return [...new Set(chars)].filter((char) => !stopChars.has(char));
  }
}
