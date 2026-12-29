import {
  FsrsService,
  type CardScheduleState,
} from '../modules/fsrs/fsrs.service';
import { AiService } from '../modules/ai/ai.service';
import { relatedExample } from '../modules/study/related-example';
import {
  getEffectiveDailyLimits,
  getStartOfStudyDay,
} from '../modules/study/study-day';
import {
  shuffleWithSpacing,
  MIN_FORWARD_REVERSE_SPACING,
} from '../modules/study/shuffle-with-spacing';
import { SubmitReviewDto } from '../modules/study/dto';
import { ownedDeck } from './deck-actions';
import { D1DeckStore } from './deck.store';
import { type CardRow, type MeaningRow } from './card.service';
import { ApiError } from './errors';
import { requireOpenAI, body, type App, type Ctx } from './http';
import { config } from './config';
import { Sql, id } from './sql';

type Direction = 'FORWARD' | 'REVERSE';
type Candidate = Pick<CardRow, 'id' | 'front' | 'note' | 'state'> & {
  meanings: MeaningRow[];
  direction: Direction;
  isNew: boolean;
};
function schedule(card: CardRow, reverse = false): CardScheduleState {
  const due = reverse ? card.reverseDue : card.due;
  const last = reverse ? card.reverseLastReview : card.lastReview;
  return {
    state: reverse ? card.reverseState : card.state,
    due: due ? new Date(due) : null,
    lastReview: last ? new Date(last) : null,
    stability: reverse ? card.reverseStability : card.stability,
    difficulty: reverse ? card.reverseDifficulty : card.difficulty,
    elapsedDays: reverse ? card.reverseElapsedDays : card.elapsedDays,
    scheduledDays: reverse ? card.reverseScheduledDays : card.scheduledDays,
    reps: reverse ? card.reverseReps : card.reps,
    lapses: reverse ? card.reverseLapses : card.lapses,
    learningStep: reverse ? card.reverseLearningStep : card.learningStep,
  };
}
async function summary(c: Ctx, deckId: string) {
  const deck = await ownedDeck(c, deckId);
  const at = new Date(),
    zone = c.get('user').timezone;
  const start = getStartOfStudyDay(at, deck.dailyResetHour, zone);
  const { effectiveNewCards, effectiveReviewCards } = getEffectiveDailyLimits(
    {
      ...deck,
      overrideDate: deck.overrideDate ? new Date(deck.overrideDate) : null,
    },
    at,
    zone,
  );
  const counts = await new D1DeckStore(c.env.DB).countsForDeck(
    deck.id,
    start.toISOString(),
    at.toISOString(),
  );
  const { todayNewStudied, todayReviewStudied } = counts;
  return {
    deck,
    at,
    data: {
      totalCards: counts.totalCount,
      newCount:
        counts.newCount + (deck.enableReverse ? counts.reverseNewCount : 0),
      reviewCount:
        counts.reviewCount +
        (deck.enableReverse ? counts.reverseReviewCount : 0),
      todayStudied: todayNewStudied + todayReviewStudied,
      dailyNewCards: effectiveNewCards,
      dailyReviewCards: effectiveReviewCards,
      todayNewStudied,
      todayReviewStudied,
    },
  };
}
async function candidates(
  sql: Sql,
  deckId: string,
  at: string,
  limit: number,
  isNew: boolean,
  direction: Direction,
): Promise<Candidate[]> {
  if (limit <= 0) return [];
  const reverse = direction === 'REVERSE',
    state = reverse ? 'reverseState' : 'state',
    due = reverse ? 'reverseDue' : 'due';
  const filter = isNew ? `${state}='NEW'` : `${state}<>'NEW' AND ${due}<=?`;
  const cards = await sql.all<
    Omit<Candidate, 'meanings'> & { meanings: string }
  >(
    `SELECT id,front,note,${state} state,
 (SELECT json_group_array(json_object('id',m.id,'zhMeaning',m.zhMeaning,'enExample',m.enExample,'zhExample',m.zhExample) ORDER BY m.sortOrder) FROM CardMeaning m WHERE m.cardId=c.id) meanings
 FROM Card c WHERE deckId=? AND ${filter} ORDER BY ${isNew ? 'createdAt' : due},rowid LIMIT ?`,
    deckId,
    ...(isNew ? [] : [at]),
    limit,
  );
  return cards.map((r) => ({
    ...r,
    meanings: JSON.parse(r.meanings) as MeaningRow[],
    direction,
    isNew,
  }));
}
async function ownedCard(sql: Sql, deckId: string, cardId: string) {
  const card = await sql.first<CardRow>(
    'SELECT * FROM Card WHERE deckId=? AND id=?',
    deckId,
    cardId,
  );
  if (!card) throw new ApiError('CARD_NOT_FOUND', '找不到此卡片', 404);
  return card;
}

export function studyRoutes(app: App) {
  app.get('/api/decks/:deckId/study/summary', async (c) =>
    c.json({ data: (await summary(c, c.req.param('deckId'))).data }),
  );
  app.get('/api/decks/:deckId/study/cards', async (c) => {
    const { deck, data, at } = await summary(c, c.req.param('deckId'));
    const sql = new Sql(c.env.DB);
    async function pool(limit: number, isNew: boolean) {
      const get = (direction: Direction) =>
        candidates(sql, deck.id, at.toISOString(), limit, isNew, direction);
      const [left, right] = await Promise.all([
        get('FORWARD'),
        deck.enableReverse ? get('REVERSE') : [],
      ]);
      const result: Candidate[] = [];
      for (
        let i = 0;
        i < Math.max(left.length, right.length) && result.length < limit;
        i++
      ) {
        if (left[i]) result.push(left[i]);
        if (right[i] && result.length < limit) result.push(right[i]);
      }
      return result;
    }
    const [reviews, fresh] = await Promise.all([
      pool(data.dailyReviewCards - data.todayReviewStudied, false),
      pool(data.dailyNewCards - data.todayNewStudied, true),
    ]);
    return c.json({
      data: shuffleWithSpacing(
        [...reviews, ...fresh],
        MIN_FORWARD_REVERSE_SPACING,
      ),
    });
  });
  app.post('/api/decks/:deckId/study/review', async (c) => {
    const deck = await ownedDeck(c, c.req.param('deckId'));
    const {
      cardId,
      rating,
      direction = 'FORWARD',
    } = await body(c, SubmitReviewDto);
    const sql = new Sql(c.env.DB),
      card = await ownedCard(sql, deck.id, cardId);
    const fsrs = new FsrsService(),
      at = new Date(),
      reverse = direction === 'REVERSE',
      prev = schedule(card, reverse);
    const { card: next } = fsrs.calculateNextReview(prev, rating, at, {
      requestRetention: deck.requestRetention,
      maximumInterval: deck.maximumInterval,
      learningSteps: fsrs.parseLearningSteps(deck.learningSteps),
      relearningSteps: fsrs.parseLearningSteps(deck.relearningSteps),
    });
    const column = (k: string) =>
      reverse ? 'reverse' + k[0].toUpperCase() + k.slice(1) : k;
    const entries = Object.entries(next) as [
      keyof CardScheduleState,
      CardScheduleState[keyof CardScheduleState],
    ][];
    // 以同方向的 reps 做樂觀鎖。只有本次更新成功才新增紀錄，D1 batch 失敗會整批回滾。
    const [update] = await c.env.DB.batch([
      sql.query(
        `UPDATE Card SET ${entries.map(([key]) => column(key) + '=?').join(',')},updatedAt=? WHERE id=? AND deckId=? AND ${column('reps')}=?`,
        ...entries.map(([, v]) => (v instanceof Date ? v.toISOString() : v)),
        at.toISOString(),
        cardId,
        deck.id,
        prev.reps,
      ),
      sql.query(
        `INSERT INTO ReviewLog(id,cardId,rating,reviewedAt,prevState,prevStability,prevDifficulty,newState,newStability,newDifficulty,scheduledDays,direction)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE changes()=1`,
        id(),
        cardId,
        rating.toUpperCase(),
        at.toISOString(),
        prev.state,
        prev.stability,
        prev.difficulty,
        next.state,
        next.stability,
        next.difficulty,
        next.scheduledDays,
        direction,
      ),
    ]);
    if (!update.meta.changes)
      throw new ApiError('REVIEW_CONFLICT', '排程已變更，請重新載入', 409);
    return c.json(
      {
        data: {
          cardId,
          rating,
          nextDue: next.due?.toISOString() ?? at.toISOString(),
          newState: next.state,
        },
      },
      201,
    );
  });
  app.post(
    '/api/decks/:deckId/study/cards/:cardId/related-example',
    requireOpenAI,
    async (c) => {
      const deck = await ownedDeck(c, c.req.param('deckId')),
        sql = new Sql(c.env.DB);
      const card = await ownedCard(sql, deck.id, c.req.param('cardId'));
      const cards = await sql.all<CardRow>(
        'SELECT c.* FROM Card c JOIN Deck d ON d.id=c.deckId WHERE d.userId=? AND c.id<>?',
        deck.userId,
        card.id,
      );
      return c.json(
        {
          data: await relatedExample(
            card,
            cards.map((r) => ({ front: r.front, ...schedule(r) })),
            new FsrsService(),
            new AiService(config(c.env)),
          ),
        },
        201,
      );
    },
  );
}
