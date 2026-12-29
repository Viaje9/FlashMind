import type { D1PreparedStatement } from '@cloudflare/workers-types';
import { AgentsCollectionAiProvider } from '../modules/collection/agents-collection-ai.provider';
import { CollectionSuggestions } from '../modules/collection/collection-suggestions';
import type { CollectionAiChatResult } from '../modules/collection/collection-ai.provider';
import {
  CreateCollectionItemDto,
  UpdateCollectionItemDto,
  ListCollectionItemsDto,
  CreateCollectionChatMessageDto,
  CollectionItemKindDto,
} from '../modules/collection/dto';
import { D1CollectionTools } from './collection-tools';
import { config } from './config';
import { ApiError } from './errors';
import { requireOpenAI, body, validate, type Ctx, type App } from './http';
import { events } from './stream';
import { Sql, id, now, uniqueConflict } from './sql';

type Item = {
  id: string;
  kind: string;
  text: string;
  zhMeaning: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
};
type Related = {
  owner: string;
  id: string;
  kind: string;
  text: string;
  meaning: string;
  parent: number;
  sourceWord: string | null;
};
type Link = { owner: string; id: string; text: string; meaning: string | null };
type ChatSession = {
  id: string;
  providerThreadId: string | null;
  title: string | null;
  createdAt: string;
  updatedAt: string;
};
const missing = () => new ApiError('NOT_FOUND', '找不到收藏項目', 404);
const invalid = () => new ApiError('VALIDATION_ERROR', '收藏內容不可為空', 400);
function decode(value?: string) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString()) as {
      id?: unknown;
    };
    if (typeof parsed.id === 'string' && parsed.id) return parsed.id;
  } catch {
    /* 統一回報游標格式錯誤 */
  }
  throw new ApiError('VALIDATION_ERROR', 'cursor 格式錯誤', 400);
}

class Collections {
  readonly user: string;
  readonly sql: Sql;
  readonly tools: D1CollectionTools;
  constructor(readonly c: Ctx) {
    this.user = c.get('user').id;
    this.sql = new Sql(c.env.DB);
    this.tools = new D1CollectionTools(this.sql);
  }
  async list() {
    const q = validate(ListCollectionItemsDto, this.c.req.query());
    const limit = q.limit ?? 30,
      after = decode(q.cursor),
      kind = q.kind?.toUpperCase() ?? null,
      term = q.q?.trim() ?? '';
    const rows = await this.sql.all<Item>(
      `SELECT i.* FROM CollectionItem i WHERE i.userId=? AND (? IS NULL OR i.kind=?)
   AND (? IS NULL OR (i.createdAt,i.id)<(SELECT createdAt,id FROM CollectionItem WHERE userId=? AND id=?))
   AND (instr(lower(i.text),lower(?)) OR instr(lower(i.zhMeaning),lower(?)) OR EXISTS(
    SELECT 1 FROM CollectionItemCard l JOIN Card c ON c.id=l.cardId JOIN Deck d ON d.id=c.deckId WHERE l.collectionItemId=i.id AND d.userId=i.userId AND instr(lower(c.front),lower(?))))
   ORDER BY i.createdAt DESC,i.id DESC LIMIT ?`,
      this.user,
      kind,
      kind,
      after,
      this.user,
      after,
      term,
      term,
      term,
      limit + 1,
    );
    const hasMore = rows.length > limit;
    return {
      data: await this.expand(rows.slice(0, limit)),
      meta: {
        hasMore,
        nextCursor: hasMore
          ? Buffer.from(JSON.stringify({ id: rows[limit - 1].id })).toString(
              'base64url',
            )
          : null,
      },
    };
  }
  async get(key: string) {
    const item = await this.sql.first<Item>(
      'SELECT * FROM CollectionItem WHERE id=? AND userId=?',
      key,
      this.user,
    );
    if (!item) throw missing();
    return (await this.expand([item]))[0];
  }
  private async expand(rows: Item[]) {
    if (!rows.length) return [];
    const keys = JSON.stringify(rows.map((r) => r.id));
    const [links, related] = await Promise.all([
      this.sql.all<Link>(
        `SELECT l.collectionItemId owner,c.id,c.front text,(SELECT zhMeaning FROM CardMeaning WHERE cardId=c.id ORDER BY sortOrder LIMIT 1) meaning
    FROM CollectionItemCard l JOIN Card c ON c.id=l.cardId JOIN Deck d ON d.id=c.deckId WHERE d.userId=? AND l.collectionItemId IN (SELECT value FROM json_each(?)) ORDER BY l.createdAt,l.rowid`,
        this.user,
        keys,
      ),
      this.sql.all<Related>(
        `WITH edges AS (
    SELECT parentId owner,childId other,0 parent,sortOrder FROM CollectionItemRelation WHERE parentId IN (SELECT value FROM json_each(?))
    UNION ALL SELECT childId,parentId,1,sortOrder FROM CollectionItemRelation WHERE childId IN (SELECT value FROM json_each(?)))
    SELECT e.owner,e.parent,i.id,lower(i.kind) kind,i.text,coalesce(i.zhMeaning,'') meaning,
    (SELECT c.front FROM CollectionItemCard l JOIN Card c ON c.id=l.cardId JOIN Deck d ON d.id=c.deckId WHERE l.collectionItemId=i.id AND d.userId=i.userId ORDER BY l.createdAt,l.rowid LIMIT 1) sourceWord
    FROM edges e JOIN CollectionItem i ON i.id=e.other WHERE i.userId=? ORDER BY e.sortOrder`,
        keys,
        keys,
        this.user,
      ),
    ]);
    return rows.map(
      ({ id, kind, text, zhMeaning, note, createdAt, updatedAt }) => {
        const sourceCards = links
          .filter((l) => l.owner === id)
          .map(({ id, text, meaning }) => ({ id, text, meaning }));
        const relations = related.filter((r) => r.owner === id);
        const children = relations.filter((r) => !r.parent),
          parents = relations.filter((r) => r.parent);
        const sentence = kind === 'SENTENCE';
        const chunk = ({ id, kind, text, meaning }: Related) => ({
          id,
          kind,
          text,
          meaning,
          collectionItemId: id,
        });
        return {
          id,
          kind: kind.toLowerCase(),
          text,
          meaning: zhMeaning ?? '',
          note,
          createdAt,
          updatedAt,
          sourceCards,
          sourceWords: sourceCards.map((c) => c.text),
          breakdownItems: sentence
            ? children.map((r) => ({ ...chunk(r), sourceWord: r.sourceWord }))
            : [],
          relatedChunks: sentence
            ? []
            : (kind === 'COLLOCATION'
                ? parents.filter((p) => p.kind !== 'sentence')
                : children
              ).map(chunk),
          relatedSentences: sentence
            ? []
            : parents
                .filter((p) => p.kind === 'sentence')
                .map(({ id, text, meaning }) => ({
                  id,
                  text,
                  meaning,
                  collectionItemId: id,
                })),
        };
      },
    );
  }
  async create(dto: CreateCollectionItemDto) {
    const entries = [dto, ...(dto.relatedCandidates ?? [])];
    const sourceIds = [
      ...new Set(entries.flatMap((e) => e.sourceCardIds ?? [])),
    ];
    if (
      sourceIds.length &&
      (await this.tools.byIds(this.user, sourceIds)).length !== sourceIds.length
    )
      throw new ApiError('FORBIDDEN', '無權限連結指定卡片', 403);
    const at = now(),
      ops: D1PreparedStatement[] = [];
    const select =
      'SELECT id FROM CollectionItem WHERE userId=? AND kind=? AND normalizedText=?';
    const key = (input: { kind: string; text: string }) => [
      this.user,
      input.kind.toUpperCase(),
      this.tools.normalizeText(input.text),
    ];
    for (const [index, entry] of entries.entries()) {
      const keys = key(entry);
      if (!keys[2]) throw invalid();
      ops.push(
        this.sql.query(
          `INSERT INTO CollectionItem(id,userId,kind,normalizedText,text,zhMeaning,note,createdFrom,createdAt,updatedAt)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(userId,kind,normalizedText) DO UPDATE SET text=excluded.text,zhMeaning=coalesce(excluded.zhMeaning,zhMeaning),note=coalesce(excluded.note,note),updatedAt=excluded.updatedAt`,
          id(),
          ...keys,
          entry.text.trim(),
          entry.meaning?.trim() || null,
          index === 0 ? dto.note?.trim() || null : null,
          dto.createdFrom ?? (index ? 'ai_candidate' : 'manual'),
          at,
          at,
        ),
      );
      if (entry.sourceCardIds?.length)
        ops.push(
          this.sql.query(
            `INSERT INTO CollectionItemCard(id,collectionItemId,cardId,role,createdAt) SELECT lower(hex(randomblob(16))),(${select}),value,'source',? FROM json_each(?) WHERE true ON CONFLICT(collectionItemId,cardId,role) DO NOTHING`,
            ...keys,
            at,
            JSON.stringify(entry.sourceCardIds),
          ),
        );
      if ('type' in entry)
        ops.push(
          this.sql.query(
            `INSERT INTO CollectionItemRelation(id,parentId,childId,type,sortOrder,createdAt) VALUES (?,(${select}),(${select}),?,?,?) ON CONFLICT(parentId,childId,type) DO UPDATE SET sortOrder=excluded.sortOrder`,
            id(),
            ...key(dto),
            ...keys,
            entry.type.toUpperCase(),
            index - 1,
            at,
          ),
        );
    }
    ops.push(this.sql.query(select, ...key(dto)));
    const result = await this.sql.db.batch<{ id: string }>(ops);
    return this.get(result.at(-1)!.results[0].id);
  }
  async update(key: string, dto: UpdateCollectionItemDto) {
    const normalized = this.tools.normalizeText(dto.text);
    if (!normalized) throw invalid();
    try {
      const result = await this.sql
        .query(
          'UPDATE CollectionItem SET text=?,normalizedText=?,zhMeaning=?,updatedAt=? WHERE id=? AND userId=?',
          dto.text.trim(),
          normalized,
          dto.meaning?.trim() || null,
          now(),
          key,
          this.user,
        )
        .run();
      if (!result.meta.changes) throw missing();
    } catch (e) {
      if (uniqueConflict(e))
        throw new ApiError('COLLECTION_DUPLICATE', '已存在相同收藏', 409);
      throw e;
    }
    return this.get(key);
  }
  async session(key: string) {
    const session = await this.sql.first<ChatSession>(
      'SELECT id,providerThreadId,title,createdAt,updatedAt FROM CollectionChatSession WHERE id=? AND userId=?',
      key,
      this.user,
    );
    if (!session) throw new ApiError('NOT_FOUND', '找不到聊天 session', 404);
    return session;
  }
  async messages(key: string) {
    await this.session(key);
    const rows = await this.sql.all<{
      id: string;
      role: string;
      content: string;
      metadata: string | null;
      createdAt: string;
    }>(
      'SELECT id,lower(role) role,content,metadata,createdAt FROM CollectionChatMessage WHERE sessionId=? ORDER BY createdAt,rowid',
      key,
    );
    return rows.map(({ metadata, ...item }) => {
      const parsed: Partial<CollectionAiChatResult> = metadata
        ? ((JSON.parse(metadata) as Partial<CollectionAiChatResult> | null) ??
          {})
        : {};
      return {
        ...item,
        intent: parsed.intent ?? null,
        candidates: parsed.candidates ?? [],
        suggestedCards: parsed.suggestedCards ?? [],
      };
    });
  }
  async chat(
    sessionId: string,
    dto: CreateCollectionChatMessageDto,
    onMessageDelta?: (s: string) => Promise<void>,
  ) {
    const session = await this.session(sessionId);
    const provider = new AgentsCollectionAiProvider(
      this.tools,
      config(this.c.env),
    );
    await this.sql
      .insert('CollectionChatMessage', {
        id: id(),
        sessionId,
        role: 'USER',
        content: dto.message,
        createdAt: now(),
      })
      .run();
    const result = await provider.runChat({
      userId: this.user,
      sessionId,
      providerThreadId: session.providerThreadId,
      ...dto,
      onMessageDelta,
    });
    const end = now();
    await this.sql.db.batch([
      this.sql.query(
        'UPDATE CollectionChatSession SET providerThreadId=?,updatedAt=? WHERE id=? AND userId=?',
        result.providerThreadId ?? session.providerThreadId,
        end,
        sessionId,
        this.user,
      ),
      this.sql.insert('CollectionChatMessage', {
        id: id(),
        sessionId,
        role: 'ASSISTANT',
        content: result.message,
        metadata: JSON.stringify(result),
        createdAt: end,
      }),
    ]);
    const sentences = result.candidates.filter(
      (e) => e.kind === CollectionItemKindDto.SENTENCE,
    );
    const matched = await this.tools.findUserCardsByCandidateTexts(
      this.user,
      sentences.map((e) => e.text),
    );
    const explicit = await this.tools.byIds(
      this.user,
      sentences.flatMap((e) => e.sourceCardIds ?? []),
    );
    const candidates = new CollectionSuggestions(this.tools).map(
      sessionId,
      sentences,
      [...matched, ...explicit],
    );
    return {
      data: {
        sessionId,
        userMessage: dto.message,
        assistantMessage: result.message,
        intent: result.intent,
        candidates,
        suggestedCards: result.suggestedCards,
      },
    };
  }
}

export function collectionRoutes(app: App) {
  app.get('/api/collections', async (c) =>
    c.json(await new Collections(c).list()),
  );
  app.post('/api/collections', async (c) =>
    c.json(
      {
        data: await new Collections(c).create(
          await body(c, CreateCollectionItemDto),
        ),
      },
      201,
    ),
  );
  app.get('/api/collections/:id', async (c) =>
    c.json({ data: await new Collections(c).get(c.req.param('id')) }),
  );
  app.patch('/api/collections/:id', async (c) =>
    c.json({
      data: await new Collections(c).update(
        c.req.param('id'),
        await body(c, UpdateCollectionItemDto),
      ),
    }),
  );
  app.delete('/api/collections/:id', async (c) => {
    const change = await new Sql(c.env.DB)
      .query(
        'DELETE FROM CollectionItem WHERE id=? AND userId=?',
        c.req.param('id'),
        c.get('user').id,
      )
      .run();
    if (!change.meta.changes) throw missing();
    return c.body(null, 204);
  });
  app.post('/api/collections/chat-sessions', async (c) => {
    const store = new Collections(c),
      key = id(),
      at = now();
    await store.sql
      .insert('CollectionChatSession', {
        id: key,
        userId: store.user,
        createdAt: at,
        updatedAt: at,
      })
      .run();
    return c.json({ data: await store.session(key) }, 201);
  });
  app.get('/api/collections/chat-sessions/:sessionId/messages', async (c) =>
    c.json({
      data: await new Collections(c).messages(c.req.param('sessionId')),
    }),
  );
  app.post(
    '/api/collections/chat-sessions/:sessionId/messages',
    requireOpenAI,
    async (c) =>
      c.json(
        await new Collections(c).chat(
          c.req.param('sessionId'),
          await body(c, CreateCollectionChatMessageDto),
        ),
        201,
      ),
  );
  app.post(
    '/api/collections/chat-sessions/:sessionId/messages/stream',
    requireOpenAI,
    async (c) => {
      const dto = await body(c, CreateCollectionChatMessageDto);
      return events(c, (send) =>
        new Collections(c).chat(c.req.param('sessionId'), dto, (delta) =>
          send('assistant_delta', { delta }),
        ),
      );
    },
  );
}
