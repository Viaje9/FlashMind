import type { D1PreparedStatement } from '@cloudflare/workers-types';
import {
  ImportDeckDto,
  SetDailyOverrideDto,
  UpdateDeckDto,
} from '../modules/deck/dto';
import { ImportCardsDto } from '../modules/card/dto';
import { getStartOfStudyDay } from '../modules/study/study-day';
import { D1DeckStore } from './deck.store';
import { body, MiB, type App, type Ctx } from './http';
import { ApiError } from './errors';
import { id, now, Sql } from './sql';

export async function ownedDeck(c: Ctx, deckId: string, action = '存取') {
  const deck = await new D1DeckStore(c.env.DB).findById(deckId);
  if (!deck) throw new ApiError('DECK_NOT_FOUND', '找不到此牌組', 404);
  if (deck.userId !== c.get('user').id)
    throw new ApiError('FORBIDDEN', `無權限${action}此牌組`, 403);
  return deck;
}

function settings(d: Required<UpdateDeckDto>) {
  return {
    name: d.name,
    dailyNewCards: d.dailyNewCards,
    dailyReviewCards: d.dailyReviewCards,
    dailyResetHour: d.dailyResetHour,
    learningSteps: d.learningSteps,
    relearningSteps: d.relearningSteps,
    requestRetention: d.requestRetention,
    maximumInterval: d.maximumInterval,
    enableReverse: d.enableReverse,
  };
}

type ImportCard = {
  front: string;
  note?: string | null;
  meanings: {
    zhMeaning: string;
    enExample?: string | null;
    zhExample?: string | null;
    sortOrder?: number;
  }[];
};

// 透過 json_each 批次寫入，避免每張卡各一次 D1 查詢，牌組、卡片及釋義同一筆交易。
export function cardInserts(
  sql: Sql,
  deckId: string,
  cards: ImportCard[],
  at: string,
) {
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < cards.length; i += 200) {
    const chunk = cards.slice(i, i + 200).map((card) => ({
      id: id(),
      front: card.front,
      note: card.note?.trim() ? card.note : null,
      meanings: card.meanings,
    }));
    statements.push(
      sql.query(
        `INSERT INTO Card (id,deckId,front,note,createdAt,updatedAt)
   SELECT value->>'$.id',?,value->>'$.front',value->>'$.note',?,? FROM json_each(?)`,
        deckId,
        at,
        at,
        JSON.stringify(
          chunk.map(({ id, front, note }) => ({ id, front, note })),
        ),
      ),
      sql.query(
        `INSERT INTO CardMeaning (id,cardId,zhMeaning,enExample,zhExample,sortOrder,createdAt,updatedAt)
   SELECT value->>'$.id',value->>'$.cardId',value->>'$.zhMeaning',value->>'$.enExample',value->>'$.zhExample',value->>'$.sortOrder',?,? FROM json_each(?)`,
        at,
        at,
        JSON.stringify(
          chunk.flatMap((card) =>
            card.meanings.map((m, index) => ({
              ...m,
              id: id(),
              cardId: card.id,
              sortOrder: m.sortOrder ?? index,
            })),
          ),
        ),
      ),
    );
  }
  return statements;
}

export function deckActions(app: App) {
  app.patch('/api/decks/:id', async (c) => {
    const d = await ownedDeck(c, c.req.param('id'), '修改');
    const input = await body(c, UpdateDeckDto);
    const patch = Object.entries(
      input as Record<string, string | number | boolean>,
    ).filter(([, v]) => v != null);
    // SQL 欄位名稱只取自既有設定清單。
    const fields = patch.filter(([k]) => Object.hasOwn(settings(d), k));
    const updatedAt = now();
    await new Sql(c.env.DB)
      .query(
        `UPDATE Deck SET ${fields.map(([k]) => k + '=?,').join('')}updatedAt=? WHERE id=? AND userId=?`,
        ...fields.map(([, v]) => v),
        updatedAt,
        d.id,
        d.userId,
      )
      .run();
    const updated = await ownedDeck(c, d.id);
    return c.json({
      data: {
        id: d.id,
        ...settings(updated),
        createdAt: d.createdAt,
        updatedAt: updated.updatedAt,
      },
    });
  });
  app.delete('/api/decks/:id', async (c) => {
    const d = await ownedDeck(c, c.req.param('id'), '刪除');
    await new Sql(c.env.DB)
      .query('DELETE FROM Deck WHERE id=? AND userId=?', d.id, d.userId)
      .run();
    return c.body(null, 204);
  });
  app.put('/api/decks/:deckId/daily-override', async (c) => {
    const d = await ownedDeck(c, c.req.param('deckId'));
    const { newCards, reviewCards } = await body(c, SetDailyOverrideDto);
    if ((newCards ?? Infinity) < d.dailyNewCards)
      throw new ApiError(
        'OVERRIDE_BELOW_DEFAULT',
        `覆寫值必須大於或等於預設值（每日新卡上限：${d.dailyNewCards}）`,
        422,
      );
    if ((reviewCards ?? Infinity) < d.dailyReviewCards)
      throw new ApiError(
        'OVERRIDE_BELOW_DEFAULT',
        `覆寫值必須大於或等於預設值（每日複習上限：${d.dailyReviewCards}）`,
        422,
      );
    const at = new Date();
    await new Sql(c.env.DB)
      .query(
        'UPDATE Deck SET overrideNewCards=?,overrideReviewCards=?,overrideDate=?,updatedAt=? WHERE id=? AND userId=?',
        newCards ?? null,
        reviewCards ?? null,
        getStartOfStudyDay(
          at,
          d.dailyResetHour,
          c.get('user').timezone,
        ).toISOString(),
        at.toISOString(),
        d.id,
        d.userId,
      )
      .run();
    return c.json({
      data: {
        effectiveNewCards: newCards ?? d.dailyNewCards,
        effectiveReviewCards: reviewCards ?? d.dailyReviewCards,
      },
    });
  });
  app.get('/api/decks/:id/export', async (c) => {
    const d = await ownedDeck(c, c.req.param('id'));
    const rows = await new Sql(c.env.DB).all<{
      front: string;
      note: string | null;
      meanings: string;
    }>(
      `SELECT c.front,c.note,
   (SELECT json_group_array(json_object('zhMeaning',m.zhMeaning,'enExample',m.enExample,'zhExample',m.zhExample,'sortOrder',m.sortOrder) ORDER BY m.sortOrder) FROM CardMeaning m WHERE m.cardId=c.id) meanings
   FROM Card c WHERE c.deckId=? ORDER BY c.createdAt,c.rowid`,
      d.id,
    );
    return c.json({
      data: {
        version: 1,
        ...settings(d),
        cards: rows.map((r) => ({
          ...r,
          meanings: JSON.parse(r.meanings) as ImportCard['meanings'],
        })),
      },
    });
  });
  app.post('/api/decks/import', async (c) => {
    const dto = await body(c, ImportDeckDto, 16 * MiB);
    const sql = new Sql(c.env.DB),
      userId = c.get('user').id;
    const names = new Set(
      (
        await sql.all<{ name: string }>(
          'SELECT name FROM Deck WHERE userId=?',
          userId,
        )
      ).map((d) => d.name),
    );
    let name = dto.name;
    if (names.has(name)) {
      name = dto.name + '（匯入）';
      for (let i = 2; names.has(name); i++)
        name = dto.name + '（匯入 ' + i + '）';
    }
    const deckId = id(),
      at = now();
    await c.env.DB.batch([
      sql.insert('Deck', {
        id: deckId,
        userId,
        ...settings(dto),
        name,
        createdAt: at,
        updatedAt: at,
      }),
      ...cardInserts(sql, deckId, dto.cards, at),
    ]);
    return c.json({ data: { id: deckId, name } }, 201);
  });
  app.post('/api/decks/:deckId/cards/import', async (c) => {
    const deck = await ownedDeck(c, c.req.param('deckId'));
    const { cards } = await body(c, ImportCardsDto, 16 * MiB);
    const errors: { index: number; message: string }[] = [];
    const valid: ImportCard[] = [];
    for (const [index, card] of cards.entries()) {
      const meanings = card.meanings
        .filter((m) => m.zhMeaning.trim())
        .map((m) => ({
          zhMeaning: m.zhMeaning.trim(),
          enExample: m.enExample?.trim() || null,
          zhExample: m.zhExample?.trim() || null,
        }));
      if (!card.front.trim() || !meanings.length)
        errors.push({
          index,
          message: card.front.trim()
            ? '至少需要一筆有效的 zhMeaning'
            : 'front 欄位為必填',
        });
      else valid.push({ front: card.front.trim(), note: card.note, meanings });
    }
    if (valid.length)
      await c.env.DB.batch(
        cardInserts(new Sql(c.env.DB), deck.id, valid, now()),
      );
    return c.json(
      {
        data: {
          total: cards.length,
          success: valid.length,
          failed: errors.length,
          errors,
        },
      },
      201,
    );
  });
}
