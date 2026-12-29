import { parseSpeakingAudio } from '../modules/speaking/speaking-audio';
import { bodyLimit } from 'hono/body-limit';
import { AiService } from '../modules/ai/ai.service';
import { GenerateCardContentDto } from '../modules/ai/dto';
import { FsrsService } from '../modules/fsrs/fsrs.service';
import {
  SpeakingService,
  type SpeakingLookup,
  type VocabularyCard,
} from '../modules/speaking/speaking.service';
import {
  CreateSpeakingChatDto,
  SpeakingAssistantChatDto,
  SpeakingSummarizeDto,
  SpeakingTranslateDto,
  SpeakingVoicePreviewDto,
} from '../modules/speaking/dto';
import { TtsService } from '../modules/tts/tts.service';
import { SynthesizeSpeechDto, SynthesizeWordDto } from '../modules/tts/dto';
import {
  body,
  requireOpenAI,
  MiB,
  type App,
  type Ctx,
  type Bindings,
} from './http';
import { config } from './config';
import { events } from './stream';
import { ApiError } from './errors';
import { Sql } from './sql';
import { reviewCandidates } from './vocabulary';
import { realtime } from './realtime';

type CardRow = Omit<
  VocabularyCard,
  | 'deck'
  | 'meanings'
  | 'due'
  | 'lastReview'
  | 'reverseDue'
  | 'reverseLastReview'
> & {
  deckName: string;
  meanings: string;
  due: string | null;
  lastReview: string | null;
  reverseDue: string | null;
  reverseLastReview: string | null;
};

export class D1SpeakingLookup implements SpeakingLookup {
  private sql: Sql;
  constructor(db: Bindings['DB']) {
    this.sql = new Sql(db);
  }
  listReviewCandidates(userId: string) {
    return reviewCandidates(this.sql, userId);
  }
  async cards(userId: string, word: string, limit?: number) {
    const rule =
      limit === undefined
        ? 'c.front=? COLLATE NOCASE'
        : `(instr(lower(c.front),lower(?)) OR EXISTS(SELECT 1 FROM CardMeaning m WHERE m.cardId=c.id AND instr(lower(m.zhMeaning),lower(?))))`;
    const rows = await this.sql.all<CardRow>(
      `SELECT c.*,d.name deckName,
   (SELECT json_group_array(json_object('zhMeaning',zhMeaning,'enExample',enExample)) FROM
     (SELECT zhMeaning,enExample FROM CardMeaning WHERE cardId=c.id ORDER BY sortOrder LIMIT 3)) meanings
   FROM Card c JOIN Deck d ON c.deckId=d.id WHERE d.userId=? AND ${rule} ORDER BY c.updatedAt DESC LIMIT ?`,
      userId,
      word,
      ...(limit === undefined ? [-1] : [word, limit]),
    );
    const date = (s: string | null) => (s ? new Date(s) : null);
    return rows.map(
      ({
        deckName,
        meanings,
        due,
        lastReview,
        reverseDue,
        reverseLastReview,
        ...card
      }) => ({
        ...card,
        deck: { name: deckName },
        meanings: JSON.parse(meanings) as VocabularyCard['meanings'],
        due: date(due),
        lastReview: date(lastReview),
        reverseDue: date(reverseDue),
        reverseLastReview: date(reverseLastReview),
      }),
    );
  }
}

function speaking(c: Ctx) {
  return new SpeakingService(
    config(c.env),
    undefined,
    new FsrsService(),
    undefined,
    new D1SpeakingLookup(c.env.DB),
  );
}
function mp3(data: Buffer) {
  return new Response(new Uint8Array(data), {
    status: 201,
    headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' },
  });
}
const invalid = () =>
  new ApiError('VALIDATION_ERROR', '錄音或口說對話格式錯誤', 400);

async function readAudio(c: Ctx) {
  const form = await c.req.raw.formData().catch(() => {
    throw invalid();
  });
  const file = form.get('audioFile');
  const field = (name: string) => {
    const value = form.get(name);
    if (value !== null && typeof value !== 'string') throw invalid();
    return value ?? undefined;
  };
  return parseSpeakingAudio(
    file && typeof file !== 'string'
      ? new Uint8Array(await file.arrayBuffer())
      : undefined,
    {
      history: field('history'),
      voice: field('voice'),
      systemPrompt: field('systemPrompt'),
      memory: field('memory'),
      autoMemoryEnabled: field('autoMemoryEnabled'),
    },
  );
}

export function mediaRoutes(app: App) {
  app.post('/api/tts/word', async (c) => {
    const { text } = await body(c, SynthesizeWordDto);
    return mp3(await new TtsService(config(c.env)).synthesizeWord(text));
  });
  app.post('/api/tts/synthesize', async (c) => {
    if (c.env.AZURE_SPEECH_ENABLED !== 'true' || !c.env.AZURE_SPEECH_KEY)
      throw new ApiError(
        'TTS_UNAVAILABLE',
        '例句語音暫時停用，請聯絡站台管理員更新憑證',
        503,
      );
    const { text } = await body(c, SynthesizeSpeechDto);
    return mp3(await new TtsService(config(c.env)).synthesize(text));
  });
  app.post('/api/ai/generate-card-content', requireOpenAI, async (c) => {
    const { text } = await body(c, GenerateCardContentDto);
    return c.json(
      {
        data: await new AiService(config(c.env)).generateCardContent(text),
      },
      201,
    );
  });
  app.post('/api/speaking/chat', requireOpenAI, async (c) =>
    c.json(
      {
        data: await speaking(c).createReply(
          await body(c, CreateSpeakingChatDto),
        ),
      },
      201,
    ),
  );
  app.post(
    '/api/speaking/chat/audio',
    requireOpenAI,
    bodyLimit({
      maxSize: 16 * MiB,
      onError: () => {
        throw new ApiError('PAYLOAD_TOO_LARGE', '錄音與對話超過 16 MiB', 413);
      },
    }),
    async (c) =>
      c.json(
        { data: await speaking(c).createAudioReply(await readAudio(c)) },
        201,
      ),
  );
  app.post('/api/speaking/summarize', requireOpenAI, async (c) => {
    const dto = await body(c, SpeakingSummarizeDto, 12 * MiB);
    return c.json({
      data: await speaking(c).summarizeConversation(
        dto.history ?? [],
        c.get('user').id,
      ),
    });
  });
  app.post('/api/speaking/translate', requireOpenAI, async (c) =>
    c.json(
      {
        data: await speaking(c).translateToTraditionalChinese(
          (await body(c, SpeakingTranslateDto)).text,
        ),
      },
      201,
    ),
  );
  app.post('/api/speaking/voice-preview', requireOpenAI, async (c) =>
    c.json(
      {
        data: await speaking(c).previewVoice(
          (await body(c, SpeakingVoicePreviewDto)).voice,
        ),
      },
      201,
    ),
  );
  app.post('/api/speaking/assistant/chat', requireOpenAI, async (c) =>
    c.json(
      {
        data: await speaking(c).chatAssistant(
          await body(c, SpeakingAssistantChatDto),
          c.get('user').id,
        ),
      },
      201,
    ),
  );
  app.post('/api/speaking/assistant/chat/stream', requireOpenAI, async (c) => {
    const dto = await body(c, SpeakingAssistantChatDto);
    return events(c, async (send) => {
      let pending = Promise.resolve();
      try {
        const data = await speaking(c).chatAssistantStream(
          dto,
          c.get('user').id,
          (event) => {
            pending = pending.then(() =>
              event.type === 'text_delta'
                ? send('assistant_delta', { delta: event.delta })
                : send(event.type, event),
            );
          },
        );
        return { data };
      } finally {
        await pending;
      }
    });
  });
  app.get('/api/speaking/realtime', realtime);
}
