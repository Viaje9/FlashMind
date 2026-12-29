import type { CollectionTools, LookupCard } from './collection-tools';
import { CollectionItemKindDto } from './dto/collection-item-kind.dto';
import type { CollectionAiCandidate } from './collection-ai.provider';
export class CollectionSuggestions {
  constructor(private readonly tools: Pick<CollectionTools, 'normalizeText'>) {}
  map(
    sessionId: string,
    sentenceCandidates: CollectionAiCandidate[],
    cards: LookupCard[],
  ) {
    const cardById = new Map(cards.map((card) => [card.id, card]));
    const availableCards = [...cardById.values()];

    return sentenceCandidates
      .map((candidate, index) => {
        const candidateSourceCardIds = this.mergeCardIds(
          candidate.sourceCardIds ?? [],
          this.findMatchedCardIds(candidate.text, availableCards),
        );
        const sourceCards = candidateSourceCardIds
          .flatMap((cardId) => {
            const card = cardById.get(cardId);
            if (
              !card ||
              this.isLowValueSourceWord(this.tools.normalizeText(card.front))
            ) {
              return [];
            }

            return [card];
          })
          .map((card) => ({
            id: card.id,
            text: card.front,
            meaning: card.meanings[0]?.zhMeaning ?? null,
          }));

        return {
          id: `${sessionId}-${Date.now()}-${index}`,
          kind: candidate.kind,
          text: candidate.text,
          meaning: candidate.meaning,
          sourceWord: candidate.sourceWord ?? null,
          sourceCards,
          existing: candidate.alreadySaved ?? false,
          added: false,
          collectionItemId: null,
          relatedCandidates: [],
        };
      })
      .filter((candidate) => candidate.kind === CollectionItemKindDto.SENTENCE);
  }

  private mergeCardIds(...groups: string[][]): string[] {
    return [...new Set(groups.flat().filter((cardId) => cardId.length > 0))];
  }

  private findMatchedCardIds(
    text: string,
    cards: Array<{ id: string; front: string }>,
  ): string[] {
    const normalizedText = this.tools.normalizeText(text);

    return cards
      .filter((card) => {
        const normalizedFront = this.tools.normalizeText(card.front);
        if (!normalizedFront) return false;
        if (this.isLowValueSourceWord(normalizedFront)) return false;
        if (normalizedFront.includes(' ')) {
          return normalizedText.includes(normalizedFront);
        }

        return new RegExp(`\\b${this.escapeRegExp(normalizedFront)}s?\\b`).test(
          normalizedText,
        );
      })
      .map((card) => card.id);
  }

  private isLowValueSourceWord(normalizedFront: string): boolean {
    return new Set([
      'a',
      'an',
      'am',
      'are',
      'be',
      'been',
      'being',
      'can',
      'could',
      'did',
      'do',
      'does',
      'had',
      'has',
      'have',
      'he',
      'her',
      'him',
      'i',
      'is',
      'it',
      'may',
      'might',
      'no',
      'not',
      'of',
      'please',
      'she',
      'that',
      'the',
      'they',
      'this',
      'to',
      'was',
      'we',
      'were',
      'will',
      'with',
      'without',
      'would',
      'you',
    ]).has(normalizedFront);
  }

  private escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
}
