import type { D1PreparedStatement } from '@cloudflare/workers-types';
import type {
  SpeakingContextWord,
  SpeakingRecordedResult,
} from '@flashmind/shared';
import {
  AddTargetVocabularyToDeckDto,
  ImportTargetVocabularyDto,
  ListTargetVocabularyDto,
} from '../modules/target-vocabulary/dto';
import { ApiError } from './errors';
import { body, validate, type App } from './http';
import { Sql, id, now } from './sql';

const normalize = (term: string) =>
  term
    .normalize('NFKC')
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
const notUsed = (message = '目標單字需先在 Speaking 實際使用後才能加入牌組') =>
  new ApiError('TARGET_VOCABULARY_NOT_USED', message, 422);
async function target(sql: Sql, userId: string, wordId: string) {
  const word = await sql.first<SpeakingContextWord>(
    'SELECT * FROM TargetVocabulary WHERE id=? AND userId=?',
    wordId,
    userId,
  );
  if (!word)
    throw new ApiError('TARGET_VOCABULARY_NOT_FOUND', '找不到此目標單字', 404);
  return word;
}
export function contextWords(sql: Sql, userId: string) {
  return sql.query(
    'SELECT id,term,zhMeaning,status,useCount,recommendationCount,expressionContext,naturalSentence,recommendationReason,addedCardId FROM TargetVocabulary WHERE userId=? ORDER BY id',
    userId,
  );
}
export function reviewCandidates(sql: Sql, userId: string) {
  return sql.all<
    Pick<SpeakingContextWord, 'id' | 'term' | 'status' | 'zhMeaning'> & {
      normalizedTerm: string;
    }
  >(
    `SELECT id,term,status,normalizedTerm,zhMeaning FROM TargetVocabulary WHERE userId=? ORDER BY CASE status WHEN 'UNSEEN' THEN 0 WHEN 'PRACTICING' THEN 1 WHEN 'USED' THEN 2 ELSE 3 END,createdAt`,
    userId,
  );
}

// 與 review 共用 D1 batch，僅較新的練習可覆寫例句及推薦原因。
export function reviewEvents(
  sql: Sql,
  userId: string,
  reviewId: string,
  result: SpeakingRecordedResult,
  practicedAt: string,
) {
  const events = [
    ...result.recommendations.map((r) => ({ ...r, type: 'recommendation' })),
    ...result.actualUses.map((r) => ({ ...r, type: 'actual-use' })),
  ];
  if (!events.length) return [];
  return [
    sql.query(
      `INSERT INTO SpeakingReviewEvent(id,reviewId,targetVocabularyId,type,practicedAt,payload)
  SELECT lower(hex(randomblob(16))),?,value->>'$.targetVocabularyId',value->>'$.type',?,value FROM json_each(?)`,
      reviewId,
      practicedAt,
      JSON.stringify(events),
    ),
    ...['recommendation', 'actual-use'].map((kind) =>
      sql.query(
        `UPDATE TargetVocabulary AS w SET
    recommendationCount=recommendationCount+(e.type='recommendation'),
    useCount=useCount+(e.type='actual-use'),
    status=CASE WHEN status IN ('ADDED','USED') THEN status WHEN e.type='actual-use' THEN 'USED' ELSE 'PRACTICING' END,
    expressionContext=CASE WHEN lastExpressionAt IS NULL OR lastExpressionAt<=e.practicedAt THEN e.payload->>'$.expressionContext' ELSE expressionContext END,
    naturalSentence=CASE WHEN lastExpressionAt IS NULL OR lastExpressionAt<=e.practicedAt THEN e.payload->>'$.naturalSentence' ELSE naturalSentence END,
    lastExpressionAt=max(coalesce(lastExpressionAt,''),e.practicedAt),
    recommendationReason=CASE WHEN e.type='recommendation' AND (lastRecommendationAt IS NULL OR lastRecommendationAt<=e.practicedAt) THEN e.payload->>'$.recommendationReason' ELSE recommendationReason END,
    lastRecommendationAt=CASE WHEN e.type='recommendation' THEN max(coalesce(lastRecommendationAt,''),e.practicedAt) ELSE lastRecommendationAt END,
    updatedAt=? FROM SpeakingReviewEvent e WHERE e.targetVocabularyId=w.id AND w.userId=? AND e.reviewId=? AND e.type=?`,
        now(),
        userId,
        reviewId,
        kind,
      ),
    ),
  ];
}

export function vocabularyRoutes(app: App) {
  app.get('/api/target-vocabulary', async (c) => {
    const q = validate(ListTargetVocabularyDto, c.req.query());
    const term = q.q?.trim() ?? '';
    const data = await new Sql(c.env.DB).all(
      `SELECT * FROM TargetVocabulary WHERE userId=? AND (? IS NULL OR status=?) AND (instr(lower(term),lower(?)) OR instr(lower(zhMeaning),lower(?))) ORDER BY createdAt DESC,id DESC`,
      c.get('user').id,
      q.status ?? null,
      q.status ?? null,
      term,
      term,
    );
    return c.json({ data });
  });
  app.post('/api/target-vocabulary/import', async (c) => {
    const { words } = await body(c, ImportTargetVocabularyDto);
    const sql = new Sql(c.env.DB),
      user = c.get('user').id;
    const existing = new Set(
      (
        await sql.all<{ front: string }>(
          'SELECT c.front FROM Card c JOIN Deck d ON d.id=c.deckId WHERE d.userId=?',
          user,
        )
      ).map((r) => normalize(r.front)),
    );
    const rows = words
      .map((w) => ({
        id: id(),
        term: w.term.trim(),
        zhMeaning: w.zhMeaning.trim(),
        normalizedTerm: normalize(w.term),
      }))
      .filter((w) => !existing.has(w.normalizedTerm));
    const at = now(),
      alreadyInCards = words.length - rows.length;
    const insert = await sql
      .query(
        `INSERT INTO TargetVocabulary(id,userId,term,normalizedTerm,zhMeaning,createdAt,updatedAt)
   SELECT value->>'$.id',?,value->>'$.term',value->>'$.normalizedTerm',value->>'$.zhMeaning',?,? FROM json_each(?) WHERE true ON CONFLICT(userId,normalizedTerm) DO NOTHING`,
        user,
        at,
        at,
        JSON.stringify(rows),
      )
      .run();
    const added = insert.meta.changes;
    return c.json(
      {
        data: {
          total: words.length,
          added,
          alreadyInTargets: rows.length - added,
          alreadyInCards,
        },
      },
      201,
    );
  });
  app.post('/api/target-vocabulary/:id/add-to-deck', async (c) => {
    const sql = new Sql(c.env.DB),
      user = c.get('user').id,
      key = c.req.param('id');
    const dto = await body(c, AddTargetVocabularyToDeckDto);
    const word = await target(sql, user, key);
    if (word.status === 'ADDED' && word.addedCardId)
      return c.json({ data: word }, 201);
    if (word.status !== 'USED') throw notUsed();
    if (
      !(await sql.first(
        'SELECT id FROM Deck WHERE userId=? AND id=?',
        user,
        dto.deckId,
      ))
    )
      throw new ApiError('DECK_NOT_FOUND', '找不到此牌組', 404);
    const cards = await sql.all<{ id: string; front: string }>(
      'SELECT c.id,c.front FROM Card c JOIN Deck d ON d.id=c.deckId WHERE d.userId=?',
      user,
    );
    const term = normalize(dto.term);
    const existing = cards.find((card) => normalize(card.front) === term);
    const at = now(),
      cardId = existing?.id ?? id();
    const ops: D1PreparedStatement[] = [];
    if (!existing)
      ops.push(
        sql.query(
          `INSERT INTO Card(id,deckId,front,createdAt,updatedAt) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM TargetVocabulary WHERE userId=? AND id=? AND status='USED')`,
          cardId,
          dto.deckId,
          dto.term.trim(),
          at,
          at,
          user,
          key,
        ),
        sql.query(
          `INSERT INTO CardMeaning(id,cardId,zhMeaning,enExample,zhExample,createdAt,updatedAt) SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM Card WHERE id=?)`,
          id(),
          cardId,
          dto.zhMeaning.trim(),
          dto.naturalSentence?.trim() || null,
          dto.zhExample?.trim() || null,
          at,
          at,
          cardId,
        ),
      );
    ops.push(
      sql.query(
        "UPDATE TargetVocabulary SET status='ADDED',addedCardId=?,addedAt=?,updatedAt=? WHERE id=? AND userId=? AND status='USED'",
        cardId,
        at,
        at,
        key,
        user,
      ),
    );
    await sql.db.batch(ops);
    const data = await target(sql, user, key);
    if (data.status !== 'ADDED') throw notUsed();
    return c.json({ data }, 201);
  });
  app.post('/api/target-vocabulary/:id/reject-use', async (c) => {
    const sql = new Sql(c.env.DB),
      user = c.get('user').id,
      key = c.req.param('id');
    await target(sql, user, key);
    const data = await sql.first(
      `UPDATE TargetVocabulary SET status=CASE WHEN recommendationCount>0 THEN 'PRACTICING' ELSE 'UNSEEN' END,useCount=0,expressionContext=NULL,naturalSentence=NULL,updatedAt=? WHERE id=? AND userId=? AND status='USED' RETURNING *`,
      now(),
      key,
      user,
    );
    if (!data) throw notUsed('只能撤銷尚未加入牌組的已使用單字');
    return c.json({ data });
  });
}
