import {
  CollectionTools,
  type LookupCard,
} from '../modules/collection/collection-tools';
import { Sql } from './sql';

export class D1CollectionTools extends CollectionTools {
  constructor(readonly sql: Sql) {
    super();
  }
  private async cards(
    user: string,
    filter: string,
    values: string[],
    limit: number,
  ) {
    const rows = await this.sql.all<{
      id: string;
      front: string;
      meaning: string | null;
    }>(
      `SELECT c.id,c.front,(SELECT zhMeaning FROM CardMeaning m WHERE m.cardId=c.id ORDER BY m.sortOrder LIMIT 1) meaning FROM Card c JOIN Deck d ON c.deckId=d.id WHERE d.userId=? AND ${filter} ORDER BY c.updatedAt DESC LIMIT ?`,
      user,
      ...values,
      limit,
    );
    return rows.map(
      ({ id, front, meaning }): LookupCard => ({
        id,
        front,
        meanings: meaning ? [{ zhMeaning: meaning }] : [],
      }),
    );
  }
  async getUserVocabularySummary(user: string, limit = 20) {
    const [count, sampleCards] = await Promise.all([
      this.sql.first<{ n: number }>(
        'SELECT count(*) n FROM Card c JOIN Deck d ON d.id=c.deckId WHERE d.userId=?',
        user,
      ),
      this.searchUserCards(user, '', limit),
    ]);
    return { totalCards: count?.n ?? 0, sampleCards };
  }
  searchUserCards(user: string, query: string, limit = 20) {
    const terms = this.buildCardSearchTerms(query.trim());
    return terms.length
      ? this.cards(
          user,
          `EXISTS(SELECT 1 FROM json_each(?) t WHERE instr(lower(c.front),lower(t.value)) OR EXISTS(SELECT 1 FROM CardMeaning m WHERE m.cardId=c.id AND instr(lower(m.zhMeaning),lower(t.value))))`,
          [JSON.stringify(terms)],
          limit,
        )
      : this.cards(user, '1', [], limit);
  }
  byIds(user: string, ids: string[]) {
    return this.cards(
      user,
      'c.id IN (SELECT value FROM json_each(?))',
      [JSON.stringify(ids)],
      ids.length,
    );
  }
  findUserCardsByCandidateTexts(user: string, texts: string[], limit = 120) {
    const terms = [
      ...new Set(texts.flatMap((t) => this.extractEnglishCardTerms(t))),
    ];
    return this.cards(
      user,
      'lower(c.front) IN (SELECT value FROM json_each(?))',
      [JSON.stringify(terms)],
      limit,
    );
  }
  async searchCollectionItems(user: string, q: string, limit = 20) {
    const rows = await this.sql.all<{
      id: string;
      kind: string;
      text: string;
      zhMeaning: string | null;
      fronts: string;
    }>(
      `SELECT i.id,i.kind,i.text,i.zhMeaning,
    (SELECT json_group_array(c.front) FROM CollectionItemCard l JOIN Card c ON c.id=l.cardId JOIN Deck d ON d.id=c.deckId WHERE l.collectionItemId=i.id AND d.userId=i.userId) fronts
    FROM CollectionItem i WHERE i.userId=? AND (instr(lower(i.text),lower(?)) OR instr(lower(i.zhMeaning),lower(?))) ORDER BY i.updatedAt DESC LIMIT ?`,
      user,
      q.trim(),
      q.trim(),
      limit,
    );
    return rows.map(({ fronts, ...item }) => ({
      ...item,
      cardLinks: (JSON.parse(fronts) as string[]).map((front) => ({
        card: { front },
      })),
    }));
  }
  findCollectionItemsByText(user: string, texts: string[]) {
    return this.sql.all<{ kind: string; text: string }>(
      'SELECT kind,text FROM CollectionItem WHERE userId=? AND normalizedText IN (SELECT value FROM json_each(?))',
      user,
      JSON.stringify(texts.map((t) => this.normalizeText(t))),
    );
  }
}
