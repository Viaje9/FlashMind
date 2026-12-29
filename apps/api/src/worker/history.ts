import type { D1PreparedStatement } from '@cloudflare/workers-types';
import { createHash } from 'node:crypto';
import {
  canonicalJson,
  speakingSourceKey,
  validateStructure,
  validateReviewDraft,
  SPEAKING_MAX_BYTES,
  SPEAKING_MAX_MESSAGES,
  type SpeakingHistoryMessage as Message,
  type SpeakingSessionCreate,
  type SpeakingLegacySession,
  type SpeakingSessionRecord,
  type SpeakingHistoryMigration,
  type SpeakingMessagesAppend,
  type SpeakingReviewDraft as Draft,
  type SpeakingReviewValidation,
  type SpeakingRecordedResult,
  type SpeakingContextWord,
  type SpeakingPracticeContext,
  type SpeakingSavedReview,
  type SpeakingMigrationResult,
  type SpeakingLegacySummaryInput,
} from '@flashmind/shared';
import { type App, type Ctx, origin, readJson } from './http';
import { contract, expectedAccount } from './contract';
import { ApiError } from './errors';
import { Sql, id, now, uniqueConflict } from './sql';
import { contextWords, reviewEvents } from './vocabulary';

type Row = Omit<SpeakingSessionRecord, 'reviewed'> & {
  sourceKey: string;
  reviewed: number;
};
type Receipt = {
  sessionId: string;
  reviewId: string | null;
  initialContentHash: string | null;
  reviewContentHash: string | null;
  deletedAt: string | null;
  actualUseCount: number;
  recommendationCount: number;
};
type MessageRow = Omit<Message, 'hasOriginalAudio' | 'translatedText'> & {
  ordinal: number;
  hasOriginalAudio: number;
  translatedText: string | null;
};
const digest = (value: unknown) =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');
const sourceKey = (ref: Draft['practice']['sourceRef']) =>
  digest(speakingSourceKey(ref));
const appKey = (conversationId: string) =>
  sourceKey({ system: 'flashmind', conversationId, sessionKey: 'app' });
const conflict = (message = '相同練習已有不同內容，請重新讀取紀錄') =>
  new ApiError('SPEAKING_CONFLICT', message, 409);
const invalidCursor = () => new ApiError('INVALID_CURSOR', '分頁游標無效', 400);
const iso = (time: string) => new Date(time).toISOString();
const sessionQuery = `SELECT s.id,s.clientSessionId,s.source,s.sourceKey,s.title,s.startedAt,s.endedAt,s.createdAt,s.updatedAt,s.revision,
 (SELECT count(*) FROM SpeakingMessage m WHERE m.sessionId=s.id) messageCount,
 (r.id IS NOT NULL OR EXISTS (SELECT 1 FROM SpeakingLegacySummary l WHERE l.sessionId=s.id)) reviewed,
 coalesce(r.summary,(SELECT text FROM SpeakingLegacySummary l WHERE l.sessionId=s.id ORDER BY l.ordinal DESC LIMIT 1)) summary
 FROM SpeakingSession s LEFT JOIN SpeakingReview r ON r.sessionId=s.id WHERE s.userId=?`;
const messagesQuery =
  'SELECT clientMessageId id,ordinal,role,text,createdAt,translatedText,hasOriginalAudio,transcriptStatus FROM SpeakingMessage WHERE sessionId=?';
function record(row: Row): SpeakingSessionRecord {
  const {
    id,
    clientSessionId,
    source,
    title,
    startedAt,
    endedAt,
    createdAt,
    updatedAt,
    revision,
    messageCount,
    reviewed,
    summary,
  } = row;
  return {
    id,
    clientSessionId,
    source,
    title,
    startedAt,
    endedAt,
    createdAt,
    updatedAt,
    revision,
    messageCount,
    reviewed: !!reviewed,
    summary,
  };
}
function message(row: MessageRow): Message {
  const {
    id,
    role,
    text,
    createdAt,
    transcriptStatus,
    translatedText,
    hasOriginalAudio,
  } = row;
  return {
    id,
    role,
    text,
    createdAt,
    transcriptStatus,
    ...(translatedText ? { translatedText } : {}),
    hasOriginalAudio: !!hasOriginalAudio,
  };
}
const canonicalMessage = (m: Message) => ({
  ...m,
  createdAt: iso(m.createdAt),
  translatedText: m.translatedText || null,
  hasOriginalAudio: m.hasOriginalAudio ?? false,
  transcriptStatus: m.transcriptStatus ?? 'available',
});
const same = (a: Message, b: Message) =>
  canonicalJson(canonicalMessage(a)) === canonicalJson(canonicalMessage(b));

function pagination(c: Ctx, kind: 'sessions' | 'messages', owner: string) {
  const limit = Number(c.req.query('limit') || 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new ApiError('INVALID_LIMIT', 'limit 須介於 1 到 100', 400);
  const value = c.req.query('cursor');
  type Cursor = { time: string; id: string; ordinal: number };
  let cursor: Cursor | undefined;
  if (value) {
    try {
      if (value.length > 1000) throw invalidCursor();
      const data = JSON.parse(
        Buffer.from(value, 'base64url').toString(),
      ) as Cursor & { kind: string; owner: string };
      if (data.kind !== kind || data.owner !== owner) throw invalidCursor();
      if (
        kind === 'sessions'
          ? typeof data.time !== 'string' ||
            !Number.isFinite(Date.parse(data.time)) ||
            typeof data.id !== 'string'
          : !Number.isInteger(data.ordinal) || data.ordinal < 0
      )
        throw invalidCursor();
      cursor = data;
    } catch {
      throw invalidCursor();
    }
  }
  return {
    limit,
    cursor,
    meta: (hasMore: boolean, last: object) => ({
      hasMore,
      nextCursor: hasMore
        ? Buffer.from(JSON.stringify({ kind, owner, ...last })).toString(
            'base64url',
          )
        : null,
    }),
  };
}

function checkMessages(messages: Message[], from: string, end?: string) {
  const ids = new Set<string>();
  let previous = Date.parse(from);
  if (end && Date.parse(end) < previous)
    throw new ApiError('TIME_INVALID', '場次時間倒序', 400);
  for (const m of messages) {
    if (ids.has(m.id)) throw conflict('訊息 ID 不得重複');
    ids.add(m.id);
    const time = Date.parse(m.createdAt);
    if (time < previous || (end && time > Date.parse(end)))
      throw new ApiError('TIME_INVALID', '訊息時間不在有效順序內', 400);
    if (!m.text.trim() && m.transcriptStatus !== 'unavailable')
      throw new ApiError(
        'TRANSCRIPT_REQUIRED',
        '空文字須明確標記逐字稿不可用',
        400,
      );
    previous = time;
  }
  return ids;
}

class History {
  readonly sql: Sql;
  readonly user: string;
  constructor(readonly c: Ctx) {
    this.sql = new Sql(c.env.DB);
    this.user = c.get('user').id;
  }
  async owned(key: string) {
    const row = await this.sql.first<Row>(
      sessionQuery + ' AND s.id=?',
      this.user,
      key,
    );
    if (!row) throw new ApiError('SPEAKING_NOT_FOUND', '找不到口說紀錄', 404);
    return row;
  }
  receipt(source: string, key: string) {
    return this.sql.first<Receipt>(
      'SELECT * FROM SpeakingWriteReceipt WHERE userId=? AND source=? AND sourceKey=?',
      this.user,
      source,
      key,
    );
  }
  async list() {
    const { cursor, limit, meta } = pagination(this.c, 'sessions', this.user);
    const rows = await this.sql.all<Row>(
      sessionQuery +
        (cursor ? ' AND (s.startedAt,s.id)<(?,?)' : '') +
        ' ORDER BY s.startedAt DESC,s.id DESC LIMIT ?',
      this.user,
      ...(cursor ? [iso(cursor.time), cursor.id] : []),
      limit + 1,
    );
    const last = rows[limit - 1];
    return {
      data: rows.slice(0, limit).map(record),
      meta: meta(rows.length > limit, { time: last?.startedAt, id: last?.id }),
    };
  }
  async detail(key: string) {
    const session = record(await this.owned(key));
    const [review, legacySummaries] = await Promise.all([
      this.sql.first<{ payload: string }>(
        'SELECT payload FROM SpeakingReview WHERE sessionId=?',
        key,
      ),
      this.sql.all<SpeakingLegacySummaryInput>(
        'SELECT clientMessageId id,text,ordinal,createdAt FROM SpeakingLegacySummary WHERE sessionId=? ORDER BY ordinal',
        key,
      ),
    ]);
    return {
      session,
      review: review
        ? (JSON.parse(review.payload) as SpeakingRecordedResult)
        : null,
      legacySummaries,
    };
  }
  async listMessages(key: string) {
    await this.owned(key);
    const { cursor, limit, meta } = pagination(
      this.c,
      'messages',
      this.user + ':' + key,
    );
    const rows = await this.sql.all<MessageRow>(
      messagesQuery + ' AND ordinal>? ORDER BY ordinal LIMIT ?',
      key,
      cursor?.ordinal ?? -1,
      limit + 1,
    );
    return {
      data: rows.slice(0, limit).map(message),
      meta: meta(rows.length > limit, { ordinal: rows[limit - 1]?.ordinal }),
    };
  }
  private insertMessages(
    key: string,
    messages: Message[],
    offset = 0,
    revision = 0,
  ) {
    // 版本不符時子查詢傳回 NULL，NOT NULL 約束會使整個 batch 回滾。
    return this.sql.query(
      `INSERT INTO SpeakingMessage(id,sessionId,clientMessageId,ordinal,role,text,translatedText,transcriptStatus,hasOriginalAudio,createdAt)
   SELECT lower(hex(randomblob(16))),(SELECT id FROM SpeakingSession WHERE id=? AND userId=? AND revision=?),value->>'$.id',key+?,value->>'$.role',value->>'$.text',value->>'$.translatedText',value->>'$.transcriptStatus',value->>'$.hasOriginalAudio',value->>'$.createdAt' FROM json_each(?)`,
      key,
      this.user,
      revision,
      offset,
      JSON.stringify(messages.map(canonicalMessage)),
    );
  }
  async create(
    input: SpeakingSessionCreate | SpeakingLegacySession,
    retry = true,
  ): Promise<{ sessionId: string; exists: boolean }> {
    const key = appKey(input.clientSessionId),
      hash = digest(input),
      found = await this.receipt('APP', key);
    if (found) {
      if (found.deletedAt || found.initialContentHash !== hash)
        throw conflict();
      return { sessionId: found.sessionId, exists: true };
    }
    const legacy = 'messages' in input ? input : null;
    const sessionId = id(),
      at = now(),
      userId = this.user;
    const ops = [
      this.sql.insert('SpeakingSession', {
        id: sessionId,
        userId,
        source: 'APP',
        sourceKey: key,
        clientSessionId: input.clientSessionId,
        title: input.title,
        startedAt: iso(input.startedAt),
        endedAt: legacy ? iso(legacy.endedAt) : null,
        legacyPracticeContext: legacy?.legacyPracticeContext
          ? JSON.stringify(legacy.legacyPracticeContext)
          : null,
        createdAt: at,
        updatedAt: at,
      }),
      this.sql.insert('SpeakingWriteReceipt', {
        id: id(),
        userId,
        source: 'APP',
        sourceKey: key,
        sessionId,
        initialContentHash: hash,
        createdAt: at,
      }),
    ];
    if (legacy) {
      const ids = checkMessages(
          legacy.messages,
          legacy.startedAt,
          legacy.endedAt,
        ),
        summaries = new Set<string>();
      for (const item of legacy.summaries) {
        if (
          ids.has(item.id) ||
          summaries.has(item.id) ||
          Date.parse(item.createdAt) < Date.parse(legacy.startedAt) ||
          Date.parse(item.createdAt) > Date.parse(legacy.endedAt)
        )
          throw new ApiError('VALIDATION_ERROR', '舊摘要識別或時間錯誤', 400);
        summaries.add(item.id);
      }
      if (
        legacy.legacyPracticeContext &&
        !summaries.has(legacy.legacyPracticeContext.summaryId)
      )
        throw new ApiError('VALIDATION_ERROR', '下次計畫無法對應到舊摘要', 400);
      ops.push(
        this.insertMessages(sessionId, legacy.messages),
        this.sql.query(
          `INSERT INTO SpeakingLegacySummary(id,sessionId,clientMessageId,text,ordinal,createdAt)
    SELECT lower(hex(randomblob(16))),?,value->>'$.id',value->>'$.text',value->>'$.ordinal',value->>'$.createdAt' FROM json_each(?)`,
          sessionId,
          JSON.stringify(
            legacy.summaries.map((s) => ({
              ...s,
              createdAt: iso(s.createdAt),
            })),
          ),
        ),
      );
    }
    try {
      await this.sql.db.batch(ops);
    } catch (e) {
      if (retry && uniqueConflict(e)) return this.create(input, false);
      throw e;
    }
    return { sessionId, exists: false };
  }
  async append(
    key: string,
    input: SpeakingMessagesAppend,
    retry = true,
  ): Promise<SpeakingSessionRecord> {
    expectedAccount(input.expectedUserId, this.user);
    const session = await this.owned(key);
    const rows = await this.sql.all<MessageRow>(
      messagesQuery + ' ORDER BY ordinal',
      key,
    );
    const existing = new Map(rows.map((r) => [r.id, message(r)]));
    const ids = new Set<string>();
    const fresh = input.messages.filter((m) => {
      if (ids.has(m.id)) throw conflict('訊息 ID 不得重複');
      ids.add(m.id);
      const saved = existing.get(m.id);
      if (saved && !same(saved, m)) throw conflict('已保存的訊息內容不同');
      return !saved;
    });
    if (!fresh.length) return record(session);
    if (session.source !== 'APP' || session.reviewed)
      throw conflict('已整理的紀錄不可追加，請建立新練習');
    if (session.revision !== input.revision)
      throw conflict('場次版本已更新，請重新讀取後再試');
    if (rows.length + fresh.length > SPEAKING_MAX_MESSAGES)
      throw new ApiError('MESSAGE_LIMIT', '每場最多 2000 則訊息', 422);
    checkMessages(
      fresh,
      rows.at(-1)?.createdAt ?? session.startedAt,
      input.endedAt,
    );
    try {
      await this.sql.db.batch([
        this.insertMessages(key, fresh, rows.length, session.revision),
        this.sql.query(
          'UPDATE SpeakingSession SET revision=revision+1,endedAt=coalesce(?,endedAt),updatedAt=? WHERE id=? AND userId=?',
          input.endedAt ? iso(input.endedAt) : null,
          now(),
          key,
          this.user,
        ),
      ]);
    } catch (e) {
      if (
        retry &&
        e instanceof Error &&
        e.message.includes('constraint failed')
      )
        return this.append(key, input, false);
      throw e;
    }
    return record(await this.owned(key));
  }
  async delete(key: string) {
    await this.owned(key);
    await this.sql.db.batch([
      this.sql.query(
        'UPDATE SpeakingWriteReceipt SET deletedAt=? WHERE userId=? AND sessionId=?',
        now(),
        this.user,
        key,
      ),
      this.sql.query(
        'DELETE FROM SpeakingSession WHERE id=? AND userId=?',
        key,
        this.user,
      ),
    ]);
  }
  async context() {
    const [words, sessions] = await this.sql.db.batch([
      contextWords(this.sql, this.user),
      this.sql.query(
        `SELECT s.id sessionId,s.source,s.title,s.startedAt,s.endedAt,r.payload,s.legacyPracticeContext,
  coalesce(r.summary,(SELECT text FROM SpeakingLegacySummary l WHERE l.sessionId=s.id ORDER BY l.ordinal DESC LIMIT 1)) summary
  FROM SpeakingSession s LEFT JOIN SpeakingReview r ON r.sessionId=s.id WHERE s.userId=? AND s.endedAt IS NOT NULL AND (r.id IS NOT NULL OR EXISTS(SELECT 1 FROM SpeakingLegacySummary l WHERE l.sessionId=s.id)) ORDER BY s.endedAt DESC,s.id DESC LIMIT 1`,
        this.user,
      ),
    ]);
    const targetVocabulary = words.results as SpeakingContextWord[];
    const last = sessions.results[0] as
      | (NonNullable<SpeakingPracticeContext['lastPractice']> & {
          payload: string | null;
          legacyPracticeContext: string | null;
        })
      | undefined;
    const { payload, legacyPracticeContext, ...lastPractice } = last ?? {};
    const result: SpeakingPracticeContext = {
      schemaVersion: 1,
      userId: this.user,
      generatedAt: now(),
      vocabularyVersion: digest(targetVocabulary),
      vocabularyCount: targetVocabulary.length,
      targetVocabulary,
      lastPractice: last
        ? (lastPractice as SpeakingPracticeContext['lastPractice'])
        : null,
      nextPractice: payload
        ? (JSON.parse(payload) as SpeakingRecordedResult).nextPractice
        : legacyPracticeContext
          ? (
              JSON.parse(legacyPracticeContext) as NonNullable<
                SpeakingLegacySession['legacyPracticeContext']
              >
            ).plan
          : null,
    };
    if (Buffer.byteLength(JSON.stringify(result)) > SPEAKING_MAX_BYTES)
      throw new ApiError(
        'CONTEXT_TOO_LARGE',
        '完整上下文超過大小限制，不會截斷資料',
        422,
      );
    return result;
  }
  async validate(
    value: unknown,
  ): Promise<{ result: SpeakingReviewValidation; session?: Row }> {
    const structural = validateStructure('SpeakingReviewDraft', value);
    if (structural.length)
      return {
        result: {
          valid: false,
          contentHash: null,
          errors: structural,
          warnings: [],
        },
      };
    const draft = value as Draft,
      p = draft.practice;
    const words = (
      await contextWords(this.sql, this.user).all<SpeakingContextWord>()
    ).results;
    const errors = validateReviewDraft(draft, {
      userId: this.user,
      words,
      apiOrigin: origin(this.c),
    });
    let session: Row | undefined;
    if (p.source === 'APP' && p.sessionId) {
      session = await this.owned(p.sessionId);
      const stored = await this.sql.all<MessageRow>(
        messagesQuery + ' ORDER BY ordinal',
        p.sessionId,
      );
      if (
        session.source !== 'APP' ||
        session.sourceKey !== sourceKey(p.sourceRef) ||
        session.startedAt !== iso(p.startedAt) ||
        stored.length !== p.messages.length ||
        stored.some((m, i) => !same(message(m), p.messages[i]))
      ) {
        errors.push({
          path: '/practice',
          code: 'SESSION_MISMATCH',
          message: '草稿文字或來源與 App 已保存的場次不同',
        });
      }
    }
    return {
      session,
      result: {
        valid: !errors.length,
        contentHash: digest(draft),
        errors,
        warnings: [],
      },
    };
  }
  async save(draft: Draft, retry = true): Promise<SpeakingSavedReview> {
    const userId = this.user,
      p = draft.practice,
      key = sourceKey(p.sourceRef),
      hash = digest(draft);
    if (
      draft.target.userId !== userId ||
      draft.target.apiOrigin !== origin(this.c)
    )
      throw new ApiError(
        'REVIEW_TARGET_MISMATCH',
        '草稿帳號或環境與目前登入不同',
        422,
      );
    const receipt = await this.receipt(p.source, key);
    if (receipt?.deletedAt)
      throw conflict('這場歷史已刪除，不能以重試重新建立');
    if (receipt?.reviewId) {
      if (receipt.reviewContentHash !== hash) throw conflict();
      const { sessionId, reviewId, actualUseCount, recommendationCount } =
        receipt;
      return {
        sessionId,
        reviewId,
        actualUseCount,
        recommendationCount,
        status: 'alreadySaved',
      };
    }
    const { result, session } = await this.validate(draft);
    if (!result.valid)
      throw new ApiError(
        'REVIEW_INVALID',
        'Review 驗證不符',
        422,
        result.errors,
      );
    if (session?.reviewed) throw conflict('原紀錄已整理，請建立新練習');
    if (
      (p.source === 'LOCAL' && receipt) ||
      (receipt && receipt.sessionId !== session?.id)
    )
      throw conflict();
    const sessionId = session?.id ?? id(),
      reviewId = id(),
      at = now(),
      ended = iso(p.endedAt);
    const actualUseCount = draft.result.actualUses.length,
      recommendationCount = draft.result.recommendations.length;
    const ops: D1PreparedStatement[] = [];
    if (p.source === 'LOCAL')
      ops.push(
        this.sql.insert('SpeakingSession', {
          id: sessionId,
          userId,
          source: p.source,
          sourceKey: key,
          clientSessionId: p.sourceRef.conversationId,
          title: p.title,
          startedAt: iso(p.startedAt),
          endedAt: ended,
          createdAt: at,
          updatedAt: at,
        }),
        this.insertMessages(sessionId, p.messages),
      );
    ops.push(
      this.sql.query(
        `INSERT INTO SpeakingReview(id,sessionId,schemaVersion,contentHash,summary,payload,createdAt)
   VALUES (?,(SELECT id FROM SpeakingSession WHERE id=? AND userId=? AND revision=?),1,?,?,?,?)`,
        reviewId,
        sessionId,
        userId,
        session?.revision ?? 0,
        hash,
        draft.result.summary,
        JSON.stringify(draft.result),
        at,
      ),
      ...reviewEvents(this.sql, userId, reviewId, draft.result, ended),
      this.sql.query(
        'UPDATE SpeakingSession SET revision=revision+1,title=?,endedAt=?,updatedAt=? WHERE id=? AND userId=?',
        p.title,
        ended,
        at,
        sessionId,
        userId,
      ),
      receipt
        ? this.sql.query(
            'UPDATE SpeakingWriteReceipt SET reviewId=?,reviewContentHash=?,actualUseCount=?,recommendationCount=? WHERE userId=? AND sessionId=?',
            reviewId,
            hash,
            actualUseCount,
            recommendationCount,
            userId,
            sessionId,
          )
        : this.sql.insert('SpeakingWriteReceipt', {
            id: id(),
            userId,
            source: p.source,
            sourceKey: key,
            sessionId,
            reviewId,
            reviewContentHash: hash,
            actualUseCount,
            recommendationCount,
            createdAt: at,
          }),
    );
    try {
      await this.sql.db.batch(ops);
    } catch (e) {
      if (
        retry &&
        e instanceof Error &&
        e.message.includes('constraint failed')
      )
        return this.save(draft, false);
      throw e;
    }
    return {
      sessionId,
      reviewId,
      actualUseCount,
      recommendationCount,
      status: 'saved',
    };
  }
}

export function historyRoutes(app: App) {
  app.get('/api/speaking/sessions', async (c) =>
    c.json(await new History(c).list()),
  );
  app.post('/api/speaking/sessions', async (c) => {
    const input = await contract<SpeakingSessionCreate>(
      c,
      'SpeakingSessionCreate',
    );
    const h = new History(c);
    expectedAccount(input.expectedUserId, h.user);
    const { sessionId } = await h.create(input);
    return c.json({ data: record(await h.owned(sessionId)) }, 201);
  });
  app.get('/api/speaking/sessions/:id', async (c) =>
    c.json({ data: await new History(c).detail(c.req.param('id')) }),
  );
  app.get('/api/speaking/sessions/:id/messages', async (c) =>
    c.json(await new History(c).listMessages(c.req.param('id'))),
  );
  app.post('/api/speaking/sessions/:id/messages', async (c) =>
    c.json({
      data: await new History(c).append(
        c.req.param('id'),
        await contract<SpeakingMessagesAppend>(c, 'SpeakingMessagesAppend'),
      ),
    }),
  );
  app.delete('/api/speaking/sessions/:id', async (c) => {
    await new History(c).delete(c.req.param('id'));
    return c.body(null, 204);
  });
  app.get('/api/speaking/practice-context', async (c) =>
    c.json({ data: await new History(c).context() }),
  );
  app.post('/api/speaking/reviews/validate', async (c) =>
    c.json({ data: (await new History(c).validate(await readJson(c))).result }),
  );
  app.post('/api/speaking/reviews', async (c) => {
    const data = await new History(c).save(
      await contract<Draft>(c, 'SpeakingReviewDraft'),
    );
    return c.json({ data }, data.status === 'saved' ? 201 : 200);
  });
  app.post('/api/speaking/history-migrations', async (c) => {
    const input = await contract<SpeakingHistoryMigration>(
      c,
      'SpeakingHistoryMigration',
    );
    const h = new History(c);
    expectedAccount(input.expectedUserId, h.user);
    const data: SpeakingMigrationResult[] = [];
    for (const item of input.sessions) {
      const { clientSessionId } = item;
      try {
        const { sessionId, exists } = await h.create(item);
        data.push({
          clientSessionId,
          sessionId,
          status: exists ? 'alreadyImported' : 'imported',
          message: null,
        });
      } catch (e) {
        data.push({
          clientSessionId,
          sessionId: null,
          status:
            e instanceof ApiError && e.status === 409 ? 'conflict' : 'failed',
          message:
            e instanceof ApiError
              ? e.message
              : '搬移未完成，原資料保留，請稍後重試',
        });
      }
    }
    return c.json({ data });
  });
}
