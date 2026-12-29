import type { D1PreparedStatement } from '@cloudflare/workers-types';
import { OpenAiTopicConversationAiProvider } from '../modules/topic-conversation/openai-topic-conversation-ai.provider';
import {
  CreateTopicConversationDto,
  CreateTopicConversationMessageDto,
  ListTopicConversationsDto,
} from '../modules/topic-conversation/dto';
import { requireOpenAI, body, validate, type App, type Ctx } from './http';
import { config } from './config';
import { ApiError } from './errors';
import { Sql, id, now, page, cursorId, uniqueConflict } from './sql';
import { events } from './stream';

type Topic = {
  id: string;
  title: string;
  scenario: string;
  createdAt: string;
  updatedAt: string;
};
type Session = {
  id: string;
  topic: string;
  createdAt: string;
  updatedAt: string;
};
type Message = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  correctionStatus: string | null;
  correctedText: string | null;
  correctionExplanation: string | null;
};
const notFound = () =>
  new ApiError('TOPIC_CONVERSATION_NOT_FOUND', '找不到主題對話', 404);
const select = `s.id,s.createdAt,s.updatedAt,json_object('id',t.id,'title',t.title,'scenario',t.scenario,'createdAt',t.createdAt,'updatedAt',t.updatedAt) topic`;
const from =
  'FROM TopicConversationSession s JOIN TopicConversationTopic t ON t.id=s.topicId WHERE t.userId=?';
function message(row: Message) {
  const {
    id,
    role,
    content,
    createdAt,
    correctionStatus,
    correctedText,
    correctionExplanation,
  } = row;
  return {
    id,
    role,
    content,
    createdAt,
    correction: correctionStatus
      ? {
          status: correctionStatus.toLowerCase(),
          suggestedText: correctedText,
          explanation: correctionExplanation,
        }
      : null,
  };
}
const dataForHints = (result: { suggestions: string[] }) => ({
  data: {
    suggestions: [
      ...new Set(result.suggestions.map((s) => s.trim()).filter(Boolean)),
    ].slice(0, 3),
  },
});

class Topics {
  readonly sql: Sql;
  readonly user: string;
  constructor(readonly c: Ctx) {
    this.sql = new Sql(c.env.DB);
    this.user = c.get('user').id;
  }
  get ai() {
    return new OpenAiTopicConversationAiProvider(config(this.c.env));
  }
  async list() {
    const input = validate(ListTopicConversationsDto, this.c.req.query());
    const limit = input.limit ?? 20,
      after = cursorId(input.cursor);
    const rows = await this.sql.all<
      Session & { messageCount: number; lastMessagePreview: string }
    >(
      `SELECT ${select},
   (SELECT count(*) FROM TopicConversationMessage m WHERE m.sessionId=s.id) messageCount,
   coalesce((SELECT content FROM TopicConversationMessage m WHERE m.sessionId=s.id ORDER BY m.createdAt DESC,m.rowid DESC LIMIT 1),'') lastMessagePreview
   ${from} AND (? IS NULL OR (s.updatedAt,s.id)<(SELECT s.updatedAt,s.id ${from} AND s.id=?)) ORDER BY s.updatedAt DESC,s.id DESC LIMIT ?`,
      this.user,
      after,
      this.user,
      after,
      limit + 1,
    );
    return page(
      rows.map((r) => ({ ...r, topic: JSON.parse(r.topic) as Topic })),
      limit,
    );
  }
  async get(key: string) {
    const row = await this.sql.first<Session>(
      `SELECT ${select} ${from} AND s.id=?`,
      this.user,
      key,
    );
    if (!row) throw notFound();
    const messages = await this.sql.all<Message>(
      `SELECT id,lower(role) role,content,createdAt,correctionStatus,correctedText,correctionExplanation FROM TopicConversationMessage WHERE sessionId=? ORDER BY createdAt,rowid`,
      key,
    );
    return {
      ...row,
      topic: JSON.parse(row.topic) as Topic,
      messages: messages.map(message),
    };
  }
  async draft() {
    const excludedTopics = await this.sql.all<{
      title: string;
      scenario: string;
    }>(
      'SELECT title,scenario FROM TopicConversationTopic WHERE userId=? ORDER BY createdAt DESC LIMIT 100',
      this.user,
    );
    const result = await this.ai.generateTopic({ excludedTopics });
    return {
      title: result.title.trim(),
      scenario: result.scenario.trim(),
      openingMessage: result.openingMessage.trim(),
    };
  }
  async create(dto: CreateTopicConversationDto, existing?: string) {
    const title = dto.title.trim(),
      scenario = dto.scenario.trim(),
      content = dto.openingMessage.trim();
    if (!title || !scenario || !content)
      throw new ApiError('VALIDATION_ERROR', '主題草稿內容不完整', 400);
    const topicId = existing ?? id(),
      sessionId = id(),
      createdAt = now(),
      updatedAt = createdAt;
    const ops: D1PreparedStatement[] = [];
    if (!existing)
      ops.push(
        this.sql.insert('TopicConversationTopic', {
          id: topicId,
          userId: this.user,
          title,
          scenario,
          normalizedTitle: title
            .normalize('NFKC')
            .toLowerCase()
            .replace(/[\p{P}\p{S}\s]+/gu, ''),
          createdAt,
          updatedAt,
        }),
      );
    ops.push(
      this.sql.insert('TopicConversationSession', {
        id: sessionId,
        topicId,
        createdAt,
        updatedAt,
      }),
      this.sql.insert('TopicConversationMessage', {
        id: id(),
        sessionId,
        role: 'ASSISTANT',
        content,
        createdAt,
      }),
    );
    try {
      await this.sql.db.batch(ops);
    } catch (e) {
      if (uniqueConflict(e))
        throw new ApiError(
          'TOPIC_CONVERSATION_DUPLICATE_TOPIC',
          '這個主題已經存在，請產生另一個新主題',
          409,
        );
      throw e;
    }
    return this.get(sessionId);
  }
  async replay(key: string) {
    const { topic, messages } = await this.get(key);
    const first = messages.find((m) => m.role === 'assistant');
    if (!first) throw notFound();
    return this.create({ ...topic, openingMessage: first.content }, topic.id);
  }
  async context(key: string) {
    const {
      topic: { title, scenario },
      messages,
    } = await this.get(key);
    return {
      topic: { title, scenario },
      history: messages.map(({ role, content }) => ({ role, content })),
    };
  }
  async reply(
    sessionId: string,
    content: string,
    onReplyDelta?: (s: string) => Promise<void>,
  ) {
    if (!content.trim())
      throw new ApiError('VALIDATION_ERROR', '訊息不可為空', 400);
    const context = await this.context(sessionId);
    // 先保存使用者訊息。供應商失敗時仍能從原場次讀到送出的內容。
    const submitted = { id: id(), content: content.trim(), createdAt: now() };
    await this.sql
      .insert('TopicConversationMessage', {
        ...submitted,
        sessionId,
        role: 'USER',
      })
      .run();
    const result = await this.ai.continueConversation({
      ...context,
      message: submitted.content,
      onReplyDelta,
    });
    const { status, correctedText, explanation } = result.correction;
    const user = {
      ...submitted,
      correctionStatus: status.toUpperCase(),
      correctedText:
        status === 'correct' ? null : correctedText?.trim() || null,
      correctionExplanation:
        status === 'correct' ? null : explanation?.trim() || null,
    };
    const assistant = {
      id: id(),
      content: result.reply.trim(),
      createdAt: now(),
    };
    await this.sql.db.batch([
      this.sql.query(
        'UPDATE TopicConversationMessage SET correctionStatus=?, correctedText=?, correctionExplanation=? WHERE id=? AND sessionId=?',
        user.correctionStatus,
        user.correctedText,
        user.correctionExplanation,
        user.id,
        sessionId,
      ),
      this.sql.insert('TopicConversationMessage', {
        ...assistant,
        sessionId,
        role: 'ASSISTANT',
      }),
      this.sql.query(
        'UPDATE TopicConversationSession SET updatedAt=? WHERE id=?',
        assistant.createdAt,
        sessionId,
      ),
    ]);
    return {
      data: {
        userMessage: message({ ...user, role: 'user' }),
        assistantMessage: { ...assistant, role: 'assistant', correction: null },
      },
    };
  }
}
export function topicRoutes(app: App) {
  app.get('/api/topic-conversations', async (c) =>
    c.json(await new Topics(c).list()),
  );
  app.post('/api/topic-conversations', async (c) =>
    c.json(
      {
        data: await new Topics(c).create(
          await body(c, CreateTopicConversationDto),
        ),
      },
      201,
    ),
  );
  app.post('/api/topic-conversations/draft', requireOpenAI, async (c) =>
    c.json({ data: await new Topics(c).draft() }, 201),
  );
  app.post('/api/topic-conversations/draft/hint', requireOpenAI, async (c) => {
    const { title, scenario, openingMessage } = await body(
      c,
      CreateTopicConversationDto,
    );
    return c.json(
      dataForHints(
        await new Topics(c).ai.generateHint({
          topic: { title: title.trim(), scenario: scenario.trim() },
          history: [{ role: 'assistant', content: openingMessage.trim() }],
        }),
      ),
      201,
    );
  });
  app.get('/api/topic-conversations/:id', async (c) =>
    c.json({ data: await new Topics(c).get(c.req.param('id')) }),
  );
  app.delete('/api/topic-conversations/:id', async (c) => {
    const result = await new Sql(c.env.DB)
      .query(
        'DELETE FROM TopicConversationSession WHERE id=? AND topicId IN (SELECT id FROM TopicConversationTopic WHERE userId=?)',
        c.req.param('id'),
        c.get('user').id,
      )
      .run();
    if (!result.meta.changes) throw notFound();
    return c.body(null, 204);
  });
  app.post('/api/topic-conversations/:id/replay', async (c) =>
    c.json({ data: await new Topics(c).replay(c.req.param('id')) }, 201),
  );
  app.post('/api/topic-conversations/:id/hint', requireOpenAI, async (c) => {
    const topics = new Topics(c);
    return c.json(
      dataForHints(
        await topics.ai.generateHint(await topics.context(c.req.param('id'))),
      ),
      201,
    );
  });
  app.post('/api/topic-conversations/:id/messages', requireOpenAI, async (c) =>
    c.json(
      await new Topics(c).reply(
        c.req.param('id'),
        (await body(c, CreateTopicConversationMessageDto)).message,
      ),
      201,
    ),
  );
  app.post(
    '/api/topic-conversations/:id/messages/stream',
    requireOpenAI,
    async (c) => {
      const { message } = await body(c, CreateTopicConversationMessageDto);
      return events(c, (send) =>
        new Topics(c).reply(c.req.param('id'), message, (delta) =>
          send('assistant_delta', { delta }),
        ),
      );
    },
  );
}
