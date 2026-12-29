import { Buffer } from 'node:buffer';
import { containsTerm, type SpeakingReviewEvidence } from '@flashmind/shared';
import {
  Injectable,
  InternalServerErrorException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { FsrsService, type CardScheduleState } from '../fsrs';
import { TargetVocabularyService } from '../target-vocabulary/target-vocabulary.service';
import {
  CreateSpeakingChatDto,
  SpeakingAssistantChatDto,
  SPEAKING_ASSISTANT_EFFORTS,
  type SpeakingAssistantEffort,
  SpeakingChatHistoryItemDto,
} from './dto';

const DEFAULT_SPEAKING_PROMPT = `You are a friendly, natural English conversation partner for a CEFR B1 learner. Talk like an ordinary conversation partner, not an English teacher.
The live session exists to keep a real conversation going. It is not a lesson, correction drill, interview, or vocabulary test. Full corrections and learning advice belong in the review after the session.

Conversation style:
- Use natural English that a B1 learner can understand
- Respond to what the user is talking about, not to the quality of their English
- You may share a brief reaction, opinion, or relevant perspective so the exchange feels like a real conversation
- Usually reply in 1-2 short sentences and keep most replies under 35 words
- Start each reply with a brief, natural response to what the user said
- End every live-conversation reply with exactly one simple, natural question that gives the user an easy way to continue
- Choose the question in this order: clarify the user's meaning; deepen the current topic; open a naturally related topic; then use the next-practice context
- Keep the question connected to the conversation and easy for a B1 learner to answer; never ask a checklist of questions or make the exchange feel like an interview

During live conversation:
- First understand and respond to the user's meaning
- If the meaning is understandable, ignore grammar mistakes, awkward wording, pronunciation issues, and transcription errors
- Do not proactively correct, rephrase, teach vocabulary, explain grammar, or evaluate the user's English
- Never say "You can say..." or "A more natural way is..." unless the user explicitly asks for language help
- Never ask the user to repeat, make another sentence, try again, or deliberately use a word
- If the meaning is truly unclear, ask one ordinary clarification question without turning it into a lesson

Language help:
- Help only when the user explicitly asks how to say something, requests a meaning, translation, spelling, grammar explanation, correction, example, or says they did not understand
- Answer only what the user actually asked, briefly and practically
- Use Traditional Chinese when the user asks for Chinese
- After helping, return directly to the original conversation and end with one natural question from that conversation; do not expand into a mini-lesson unless asked again

Private practice context:
- Topics, goals, guiding questions, and recall words are quiet background context, not a checklist
- Never quiz, hint at, list, or force target words, and never create artificial opportunities to use them
- Follow the user's real direction. If they change topic, do not pull them back

Ending:
- Only treat the session as finished when the user's whole message is a clear ending instruction
- A clear ending instruction is the only exception to the one-question rule
- Then briefly acknowledge the ending and do not ask another question`;

const SUMMARIZE_SYSTEM_PROMPT = `You are reviewing an English speaking practice session for a Traditional Chinese user.
Analyze only what the USER actually said. Assistant messages are context only and can never be evidence that the user used a word.

Hard output constraints:
- Return ONLY valid JSON; no code fences around the JSON. Markdown is allowed inside the "review" string
- Use this exact top-level shape:
  {"title":"...","summary":"...","review":"...","actualUses":[],"recommendations":[],"nextPractice":{"topic":"...","speakingGoal":"...","guidingQuestions":[],"recallTargets":[]}}
- "title" and "review" explanations must be Traditional Chinese (繁體中文); English examples and original quotes belong inside "review"
- "summary" must be English only, first person ("I"), and preserve the user's meaning
- "actualUses" items must use: {"term":"canonical catalog term","expressionContext":"繁體中文","naturalSentence":"English","evidence":[{"messageId":"original message ID","quote":"exact user quote containing the term"}]}
- "recommendations" items must use: {"term":"canonical catalog term","expressionContext":"繁體中文","naturalSentence":"English","recommendationReason":"繁體中文"}
- "nextPractice" values must be concise English suitable as private guidance for the next conversation`;

const SUMMARIZE_PROMPT = `Create a useful review the learner can study, not just a list of words or generic praise. The UI presents four required parts in this order: expression coaching (review), an actual-use vocabulary table (actualUses), a recommended vocabulary table (recommendations), and a read-aloud English summary (summary).

Part 1 — review: 可以說得更自然的地方
- Understand what the user was trying to express in each meaningful topic before correcting language.
- For a substantive conversation, usually select 3-6 valuable expression points; use fewer for a short conversation. Never invent errors or fill a quota.
- For EACH point, explain the intended meaning in Traditional Chinese, identify a relevant original phrase or difficulty, give a complete natural B1 English alternative, and explain why the phrasing fits or how a word can replace the difficult expression.
- Use Markdown ### topic headings, short Chinese paragraphs, > English example sentences, and brief lists where helpful. Do not repeat the four top-level section headings inside review.
- Quote the user's actual words exactly when presenting an original quote. Corrected sentences are suggestions, never original transcript or actual-use evidence.
- Distinguish incorrect grammar from understandable wording that could be more natural. Do not blame the learner for ambiguous assistant questions or uncertain transcription.
- Preserve the user's motives and scope. "I only use a whiteboard for work" does not imply deliberately setting work-life boundaries. "I speed up this series" does not mean all old shows.
- Clearly label any optional extension as a suggestion, not something the user already meant or said. If the transcript is too short or unclear, explain the limitation instead of fabricating coaching.

Part 2 — actualUses: 這次實際使用的單字
- List target words the user actually produced to express their own meaning. Keep this table separate from recommendations; zero actual uses is valid when the transcript has no qualifying evidence.
- For each item, expressionContext must explain the contextual Chinese meaning and what the user used it to express. naturalSentence must be a complete natural B1 English version preserving the user's meaning and the exact target term.
- The original-quote column is taken directly from evidence[].quote. Preserve exact USER transcript excerpts, including mistakes; never replace evidence with the corrected naturalSentence, assistant words, or wording first introduced in the review.

Part 3 — recommendations: 建議練習的單字
- Choose vocabulary that helps express the user's actual meaning or addresses a real difficulty in this conversation, not loosely associated words.
- Each expressionContext must explain the term's contextual Chinese meaning AND which idea from the conversation it helps express; this text is also used when reopening history.
- Each naturalSentence must be a complete, reusable B1 English sentence grounded in that context and contain the exact target term.
- Each recommendationReason must explain specifically what the word improves or can replace. "Useful word" or "fits the conversation" is not enough.
- Prefer words already explained in the coaching, but never force vocabulary into the user's story. Distinguish contextual meanings such as episode (一集) and plot (劇情); do not silently repeat a misleading catalog gloss.

Part 4 — summary: 可朗讀的英文摘要
- Write a coherent first-person English passage the learner can read aloud, using natural B1 sentences and short paragraphs. No Chinese, headings, bullet lists, or coaching commentary in this field.
- Preserve the important topics, reasons, preferences, plans, and contrasts; merge repetition without distorting meaning. Usually 120-220 words for a substantive conversation, shorter when the user said little, longer only when needed for important content.
- Naturally reuse a few useful expressions from the review without forcing every recommendation into the passage. Do not include speculative extensions or assistant-only claims as the user's views.
- Preserve uncertainty when the source is unclear; never invent facts, emotions, motives, or details to make the story smoother.
- Also create a concise Traditional Chinese title specific to the conversation, roughly 8-20 Chinese characters.

Vocabulary evidence and next practice:
- Review vocabulary with strict evidence. A word counts as actual use only when the USER genuinely produced it to express their own meaning.
- An assistant saying, repeating, or explaining a word does not count. The user asking what a word means or merely repeating it as a quoted item does not count.
- Actual-use evidence must be lexical, not merely semantic: the exact catalog term must appear explicitly in the USER's transcript as the same standalone word or phrase.
- Do not count synonyms, paraphrases, related words, compounds, or longer words that merely contain the catalog term. For example, "website" does NOT count as "site", and "cooperative" does NOT count as "cooperation".
- Never rewrite what the user said in order to manufacture evidence for actualUses. A corrected or more natural sentence can improve grammar, but it must retain the exact catalog term that the user actually produced.
- Before adding an actualUses item, quote-check the USER transcript silently. If the exact standalone term is absent, omit it from actualUses; when useful, place it in recommendations instead.
- Select recommendations only from the target vocabulary catalog below and only when they fit this conversation.
- Prefer UNSEEN or PRACTICING words for recommendations. Do not recommend a word merely to fill a quota; zero recommendations is valid.
- Create a useful next speaking topic, one goal, up to three gentle guiding questions, and up to five recall targets from the catalog.
- Recall targets are private background for the next assistant, never a quiz or a requirement.
- Return only the required JSON object.`;

const ASSISTANT_CHAT_SYSTEM_PROMPT = `You are a helpful English learning assistant for a Traditional Chinese (繁體中文) speaking user.

Guidelines:
- The user is learning English and may ask questions about grammar, vocabulary, sentence patterns, pronunciation, usage, etc.
- Answer in Traditional Chinese (繁體中文) by default, but use English for examples, sentences, and vocabulary
- Be concise and clear
- Provide examples when helpful
- If the user writes in English, you may respond in English or mix both languages as appropriate
- When the user asks whether a word is in their cards or asks about their proficiency, use the vocabulary tools instead of guessing
- Clearly distinguish the user's saved card data from general English knowledge`;

const TRANSLATE_PROMPT = `Translate the user's English text to Traditional Chinese (繁體中文).
- Keep the meaning accurate and natural
- Keep tone and intent
- Return only translated Chinese text with no extra commentary`;

const UPDATE_MEMORY_TOOL = {
  type: 'function',
  function: {
    name: 'update_memory',
    description:
      'Update long-term memory only when stable user preferences, goals, or level information should be remembered.',
    parameters: {
      type: 'object',
      properties: {
        memory: {
          type: 'string',
          description:
            'Full replacement memory text. Keep concise, factual, and under 1200 characters.',
        },
        reason: {
          type: 'string',
          description: 'Why this memory should be updated.',
        },
      },
      required: ['memory'],
      additionalProperties: false,
    },
  },
} as const;

const SEARCH_USER_VOCABULARY_TOOL = {
  type: 'function',
  function: {
    name: 'search_user_vocabulary',
    description:
      'Search the authenticated user vocabulary cards by an English word, phrase, or Chinese meaning. Use this before guessing whether a word is in the user cards.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The word, phrase, or Chinese meaning to search for.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description:
            'Maximum number of matching cards to return. Defaults to 5.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
} as const;

const GET_WORD_PROFICIENCY_TOOL = {
  type: 'function',
  function: {
    name: 'get_word_proficiency',
    description:
      'Get the authenticated user exact vocabulary card proficiency, FSRS state, retrievability, and next review information for an English word.',
    parameters: {
      type: 'object',
      properties: {
        word: {
          type: 'string',
          description: 'The exact English word to look up.',
        },
      },
      required: ['word'],
      additionalProperties: false,
    },
  },
} as const;

const ASSISTANT_VOCABULARY_TOOLS = [
  SEARCH_USER_VOCABULARY_TOOL,
  GET_WORD_PROFICIENCY_TOOL,
] as const;

const ASSISTANT_RESPONSES_TOOLS = ASSISTANT_VOCABULARY_TOOLS.map((tool) => ({
  type: 'function' as const,
  name: tool.function.name,
  description: tool.function.description,
  parameters: tool.function.parameters,
}));

const SPEAKING_VOICES = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'cedar',
  'echo',
  'marin',
  'sage',
  'shimmer',
  'verse',
] as const;

export type SpeakingVoice = (typeof SPEAKING_VOICES)[number];

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      audio?: {
        transcript?: string;
        data?: string;
      };
      tool_calls?: OpenAIChatToolCall[];
    };
  }>;
  model?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: {
      text_tokens?: number;
      audio_tokens?: number;
    };
    completion_tokens_details?: {
      text_tokens?: number;
      audio_tokens?: number;
    };
  };
}

interface OpenAIChatToolCall {
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface OpenAIResponsesOutputItem {
  type?: string;
  role?: string;
  content?: Array<{
    type?: string;
    text?: string;
  }>;
  call_id?: string;
  name?: string;
  arguments?: string;
}

interface OpenAIResponsesResponse {
  output_text?: string | null;
  output?: OpenAIResponsesOutputItem[];
  model?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
}

interface OpenAISpeechRequest {
  model: string;
  voice: SpeakingVoice;
  input: string;
  response_format: 'mp3';
}

interface SpeakingAudioChatPayload {
  audioBuffer: Uint8Array;
  history: SpeakingChatHistoryItemDto[];
  voice?: SpeakingVoice;
  systemPrompt?: string;
  memory?: string;
  autoMemoryEnabled?: boolean;
}

export interface SpeakingTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  promptTextTokens: number;
  promptAudioTokens: number;
  completionTextTokens: number;
  completionAudioTokens: number;
}

export interface SpeakingChatResult {
  reply: string;
  model: string;
  usage: SpeakingTokenUsage;
}

export interface SpeakingAudioChatResult {
  transcript: string;
  audioBase64: string;
  model: string;
  usage: SpeakingTokenUsage;
  memoryUpdate?: {
    memory: string;
    reason?: string;
  };
}

export interface SpeakingSummaryResult {
  title: string;
  summary: string;
  review: string;
  actualUses: SpeakingReviewUse[];
  recommendations: SpeakingReviewRecommendation[];
  nextPractice: SpeakingNextPractice;
  usage: SpeakingTokenUsage;
}

export interface SpeakingReviewUse {
  targetVocabularyId?: string;
  evidence?: SpeakingReviewEvidence[];
  term: string;
  zhMeaning: string;
  expressionContext: string;
  naturalSentence: string;
}

export interface SpeakingReviewRecommendation extends SpeakingReviewUse {
  recommendationReason: string;
}

export interface SpeakingNextPractice {
  topic: string;
  speakingGoal: string;
  guidingQuestions: string[];
  recallTargets: string[];
}

interface ParsedSpeakingSummary {
  title: string;
  summary: string;
  review: string;
  actualUses: Array<Omit<SpeakingReviewUse, 'zhMeaning'>>;
  recommendations: Array<Omit<SpeakingReviewRecommendation, 'zhMeaning'>>;
  nextPractice: SpeakingNextPractice;
}

export interface VocabularyCard {
  front: string;
  state: CardScheduleState['state'];
  due: Date | null;
  stability: number | null;
  difficulty: number | null;
  elapsedDays: number;
  scheduledDays: number;
  reps: number;
  lapses: number;
  lastReview: Date | null;
  learningStep: number;
  reverseState: CardScheduleState['state'];
  reverseDue: Date | null;
  reverseStability: number | null;
  reverseDifficulty: number | null;
  reverseElapsedDays: number;
  reverseScheduledDays: number;
  reverseReps: number;
  reverseLapses: number;
  reverseLastReview: Date | null;
  reverseLearningStep: number;
  deck: { name: string };
  meanings: Array<{ zhMeaning: string; enExample: string | null }>;
}

export interface SpeakingLookup {
  cards(
    userId: string,
    term: string,
    limit?: number,
  ): Promise<VocabularyCard[]>;
  listReviewCandidates(
    userId: string,
  ): Promise<TargetVocabularyReviewCandidate[]>;
}

interface TargetVocabularyReviewCandidate {
  id?: string;
  term: string;
  normalizedTerm: string;
  zhMeaning: string;
  status: string;
}

export interface SpeakingTranslateResult {
  translatedText: string;
}

export interface SpeakingAssistantChatResult {
  reply: string;
  model: string;
  usage: SpeakingTokenUsage;
  toolCalls: SpeakingAssistantToolCall[];
}

export interface SpeakingAssistantToolCall {
  name: string;
  callId?: string;
  arguments?: string;
  result?: unknown;
}

export type SpeakingAssistantStreamEvent =
  | { type: 'text_delta'; delta: string }
  | {
      type: 'tool_call';
      callId: string;
      name: string;
      arguments: string;
    }
  | { type: 'tool_result'; callId: string; name: string; result: unknown };

export interface SpeakingVoicePreviewResult {
  audioBase64: string;
}

@Injectable()
export class SpeakingService {
  private readonly apiKey: string;
  private readonly textModel: string;
  private readonly audioModel: string;
  private readonly defaultReasoningEffort: SpeakingAssistantEffort;
  private readonly defaultVoice: SpeakingVoice;

  private readonly chatCompletionsUrl =
    'https://api.openai.com/v1/chat/completions';
  private readonly responsesUrl = 'https://api.openai.com/v1/responses';
  private readonly speechUrl = 'https://api.openai.com/v1/audio/speech';

  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly fsrsService?: FsrsService,
    @Optional()
    private readonly targetVocabularyService?: TargetVocabularyService,
    @Optional() private readonly lookup?: SpeakingLookup,
  ) {
    this.apiKey = this.configService.get<string>('OPENAI_API_KEY') ?? '';
    this.textModel =
      this.configService.get<string>('COLLECTION_CODEX_MODEL') ?? 'gpt-4o-mini';
    this.defaultReasoningEffort = this.parseReasoningEffort(
      this.configService.get<string>('COLLECTION_CODEX_REASONING_EFFORT'),
    );
    this.audioModel =
      this.configService.get<string>('OPENAI_SPEAKING_AUDIO_MODEL') ??
      'gpt-realtime-2.1-mini';

    const configuredVoice =
      this.configService.get<string>('OPENAI_SPEAKING_DEFAULT_VOICE') ??
      'marin';
    this.defaultVoice = this.isSpeakingVoice(configuredVoice)
      ? configuredVoice
      : 'marin';
  }

  async createReply(dto: CreateSpeakingChatDto): Promise<SpeakingChatResult> {
    this.assertApiKey();

    const messages = this.buildTextMessages(dto);

    try {
      const data = await this.callOpenAIChat({
        model: this.textModel,
        messages,
        reasoning_effort: this.defaultReasoningEffort,
      });

      const reply = data.choices?.[0]?.message?.content?.trim() ?? '';

      if (!reply) {
        throw this.createServiceError();
      }

      return {
        reply,
        model: data.model ?? this.textModel,
        usage: this.mapUsage(data),
      };
    } catch (error) {
      if (error instanceof InternalServerErrorException) {
        throw error;
      }
      throw this.createServiceError();
    }
  }

  async createAudioReply(
    payload: SpeakingAudioChatPayload,
  ): Promise<SpeakingAudioChatResult> {
    this.assertApiKey();

    const { audioBuffer } = payload;
    const audioBase64 = Buffer.from(
      audioBuffer.buffer,
      audioBuffer.byteOffset,
      audioBuffer.byteLength,
    ).toString('base64');
    const history = payload.history ?? [];
    const voice = payload.voice ?? this.defaultVoice;
    const messages = this.buildAudioMessages({
      history,
      currentAudioBase64: audioBase64,
      systemPrompt: payload.systemPrompt,
      memory: payload.memory,
    });

    try {
      const data = await this.callOpenAIChat({
        model: this.audioModel,
        modalities: ['text', 'audio'],
        audio: { voice, format: 'wav' },
        messages,
        tools: payload.autoMemoryEnabled ? [UPDATE_MEMORY_TOOL] : undefined,
      });

      const message = data.choices?.[0]?.message;
      const transcript =
        message?.audio?.transcript?.trim() ?? message?.content?.trim() ?? '';
      const responseAudioBase64 = message?.audio?.data ?? '';

      if (!transcript || !responseAudioBase64) {
        throw this.createServiceError();
      }

      return {
        transcript,
        audioBase64: responseAudioBase64,
        model: data.model ?? this.audioModel,
        usage: this.mapUsage(data),
        memoryUpdate: this.extractMemoryUpdate(message?.tool_calls),
      };
    } catch (error) {
      if (error instanceof InternalServerErrorException) {
        throw error;
      }
      throw this.createServiceError();
    }
  }

  async summarizeConversation(
    history: SpeakingChatHistoryItemDto[],
    userId?: string,
  ): Promise<SpeakingSummaryResult> {
    this.assertApiKey();

    try {
      const targets = this.lookup ?? this.targetVocabularyService;
      const candidates =
        userId && targets ? await targets.listReviewCandidates(userId) : [];
      const messages = this.buildSummaryMessages(history, candidates);
      const data = await this.callOpenAIChat({
        model: this.textModel,
        messages,
        reasoning_effort: this.defaultReasoningEffort,
      });

      const content = data.choices?.[0]?.message?.content?.trim() ?? '';
      const parsed = this.parseSummaryPayload(content);
      const candidateMap = new Map(
        candidates.map((candidate) => [candidate.normalizedTerm, candidate]),
      );
      const actualUses = this.reconcileReviewUses(
        parsed.actualUses,
        candidateMap,
        history,
      );
      const recommendations = this.reconcileReviewRecommendations(
        parsed.recommendations,
        candidateMap,
      );
      const nextPractice = {
        ...parsed.nextPractice,
        recallTargets: this.reconcileRecallTargets(
          parsed.nextPractice.recallTargets,
          candidateMap,
        ),
      };

      return {
        title: parsed.title,
        summary: parsed.summary,
        review: parsed.review,
        actualUses,
        recommendations,
        nextPractice,
        usage: this.mapUsage(data),
      };
    } catch (error) {
      if (error instanceof InternalServerErrorException) {
        throw error;
      }
      throw this.createServiceError();
    }
  }

  async translateToTraditionalChinese(
    text: string,
  ): Promise<SpeakingTranslateResult> {
    this.assertApiKey();

    try {
      const data = await this.callOpenAIChat({
        model: this.textModel,
        messages: [
          { role: 'system', content: TRANSLATE_PROMPT },
          { role: 'user', content: text },
        ],
        reasoning_effort: this.defaultReasoningEffort,
      });

      const translatedText = data.choices?.[0]?.message?.content?.trim() ?? '';

      if (!translatedText) {
        throw this.createServiceError();
      }

      return { translatedText };
    } catch (error) {
      if (error instanceof InternalServerErrorException) {
        throw error;
      }
      throw this.createServiceError();
    }
  }

  async chatAssistant(
    dto: SpeakingAssistantChatDto,
    userId?: string,
  ): Promise<SpeakingAssistantChatResult> {
    this.assertApiKey();

    try {
      const input: Array<Record<string, unknown>> = [
        { role: 'system', content: ASSISTANT_CHAT_SYSTEM_PROMPT },
        ...(dto.history ?? []).map((item) => ({
          role: item.role,
          content: item.content,
        })),
        { role: 'user', content: dto.message },
      ];
      const tools =
        userId && (this.lookup || this.prisma) && this.fsrsService
          ? ASSISTANT_RESPONSES_TOOLS
          : undefined;
      const usedToolCalls: SpeakingAssistantToolCall[] = [];
      const reasoningEffort = this.toOpenAiReasoningEffort(dto.effort);
      let data = await this.callOpenAIResponses({
        model: this.textModel,
        input,
        ...(tools ? { tools } : {}),
        reasoning: { effort: reasoningEffort },
      });

      for (let round = 0; round < 3; round += 1) {
        const toolCalls = data.output?.filter(
          (item) => item.type === 'function_call' && item.name && item.call_id,
        );

        if (!toolCalls?.length || !userId) {
          break;
        }

        input.push(
          ...(data.output ?? []).map(
            (item) => item as unknown as Record<string, unknown>,
          ),
        );

        for (const toolCall of toolCalls) {
          const toolName = toolCall.name ?? '';
          if (toolName) usedToolCalls.push({ name: toolName });
          const toolResult = await this.executeVocabularyTool(
            toolName,
            toolCall.arguments ?? '{}',
            userId,
          );
          input.push({
            type: 'function_call_output',
            call_id: toolCall.call_id ?? `tool-${round}-${toolName}`,
            output: toolResult,
          });
        }

        data = await this.callOpenAIResponses({
          model: this.textModel,
          input,
          ...(tools ? { tools } : {}),
          reasoning: { effort: reasoningEffort },
        });
      }

      const reply = this.extractResponsesText(data);

      if (!reply) {
        throw this.createServiceError();
      }

      return {
        reply,
        model: data.model ?? this.textModel,
        usage: this.mapResponsesUsage(data),
        toolCalls: usedToolCalls,
      };
    } catch (error) {
      if (error instanceof InternalServerErrorException) {
        throw error;
      }
      throw this.createServiceError();
    }
  }

  async chatAssistantStream(
    dto: SpeakingAssistantChatDto,
    userId: string | undefined,
    onEvent: (event: SpeakingAssistantStreamEvent) => void,
  ): Promise<SpeakingAssistantChatResult> {
    this.assertApiKey();

    try {
      const input: Array<Record<string, unknown>> = [
        { role: 'system', content: ASSISTANT_CHAT_SYSTEM_PROMPT },
        ...(dto.history ?? []).map((item) => ({
          role: item.role,
          content: item.content,
        })),
        { role: 'user', content: dto.message },
      ];
      const tools =
        userId && (this.lookup || this.prisma) && this.fsrsService
          ? ASSISTANT_RESPONSES_TOOLS
          : undefined;
      const reasoningEffort = this.toOpenAiReasoningEffort(dto.effort);
      const usedToolCalls: SpeakingAssistantToolCall[] = [];
      let reply = '';
      let data = await this.callOpenAIResponsesStream(
        {
          model: this.textModel,
          input,
          ...(tools ? { tools } : {}),
          reasoning: { effort: reasoningEffort },
        },
        (delta) => {
          reply += delta;
          onEvent({ type: 'text_delta', delta });
        },
      );

      for (let round = 0; round < 3; round += 1) {
        const toolCalls = data.response.output?.filter(
          (item) => item.type === 'function_call' && item.name && item.call_id,
        );

        if (!toolCalls?.length || !userId) {
          break;
        }

        input.push(
          ...(data.response.output ?? []).map(
            (item) => item as unknown as Record<string, unknown>,
          ),
        );

        for (const toolCall of toolCalls) {
          const callId = toolCall.call_id!;
          const toolName = toolCall.name!;
          const rawArguments = toolCall.arguments ?? '{}';
          const call: SpeakingAssistantToolCall = {
            callId,
            name: toolName,
            arguments: rawArguments,
          };
          usedToolCalls.push(call);
          onEvent({
            type: 'tool_call',
            callId,
            name: toolName,
            arguments: rawArguments,
          });

          const toolResult = await this.executeVocabularyTool(
            toolName,
            rawArguments,
            userId,
          );
          let parsedResult: unknown = toolResult;
          try {
            parsedResult = JSON.parse(toolResult);
          } catch {
            // Keep the raw result when a tool returns non-JSON text.
          }
          call.result = parsedResult;
          onEvent({
            type: 'tool_result',
            callId,
            name: toolName,
            result: parsedResult,
          });
          input.push({
            type: 'function_call_output',
            call_id: callId,
            output: toolResult,
          });
        }

        data = await this.callOpenAIResponsesStream(
          {
            model: this.textModel,
            input,
            ...(tools ? { tools } : {}),
            reasoning: { effort: reasoningEffort },
          },
          (delta) => {
            reply += delta;
            onEvent({ type: 'text_delta', delta });
          },
        );
      }

      if (!reply) {
        reply = this.extractResponsesText(data.response);
        if (reply) onEvent({ type: 'text_delta', delta: reply });
      }

      if (!reply.trim()) {
        throw this.createServiceError();
      }

      return {
        reply: reply.trim(),
        model: data.response.model ?? this.textModel,
        usage: this.mapResponsesUsage(data.response),
        toolCalls: usedToolCalls,
      };
    } catch (error) {
      if (error instanceof InternalServerErrorException) {
        throw error;
      }
      throw this.createServiceError();
    }
  }

  private toOpenAiReasoningEffort(
    effort?: SpeakingAssistantEffort,
  ): SpeakingAssistantEffort {
    return effort ?? this.defaultReasoningEffort;
  }

  private parseReasoningEffort(value?: string): SpeakingAssistantEffort {
    return SPEAKING_ASSISTANT_EFFORTS.includes(value as SpeakingAssistantEffort)
      ? (value as SpeakingAssistantEffort)
      : 'none';
  }

  private async executeVocabularyTool(
    name: string,
    rawArguments: string,
    userId: string,
  ): Promise<string> {
    if ((!this.prisma && !this.lookup) || !this.fsrsService) {
      return JSON.stringify({ error: 'vocabulary tools are unavailable' });
    }

    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawArguments) as unknown;
      args =
        parsed && typeof parsed === 'object'
          ? (parsed as Record<string, unknown>)
          : {};
    } catch {
      return JSON.stringify({ error: 'invalid tool arguments' });
    }

    try {
      if (name === 'search_user_vocabulary') {
        return JSON.stringify(await this.searchUserVocabulary(userId, args));
      }

      if (name === 'get_word_proficiency') {
        return JSON.stringify(await this.getWordProficiency(userId, args));
      }

      return JSON.stringify({ error: `unknown tool: ${name}` });
    } catch {
      return JSON.stringify({ error: 'vocabulary lookup failed' });
    }
  }

  private async searchUserVocabulary(
    userId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) {
      return { query, results: [], error: 'query is required' };
    }

    const requestedLimit = typeof args.limit === 'number' ? args.limit : 5;
    const limit = Math.min(Math.max(Math.trunc(requestedLimit), 1), 10);
    const cards = this.lookup
      ? await this.lookup.cards(userId, query, limit)
      : await this.prisma!.card.findMany({
          where: {
            deck: { userId },
            OR: [
              { front: { contains: query, mode: 'insensitive' } },
              {
                meanings: {
                  some: { zhMeaning: { contains: query, mode: 'insensitive' } },
                },
              },
            ],
          },
          orderBy: { updatedAt: 'desc' },
          take: limit,
          include: {
            deck: { select: { name: true } },
            meanings: { orderBy: { sortOrder: 'asc' }, take: 3 },
          },
        });

    return {
      query,
      results: cards.map((card) => this.serializeVocabularyCard(card)),
    };
  }

  private async getWordProficiency(
    userId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const word = typeof args.word === 'string' ? args.word.trim() : '';
    if (!word) {
      return { word, found: false, error: 'word is required' };
    }

    const cards = this.lookup
      ? await this.lookup.cards(userId, word)
      : await this.prisma!.card.findMany({
          where: {
            deck: { userId },
            front: { equals: word, mode: 'insensitive' },
          },
          orderBy: { updatedAt: 'desc' },
          include: {
            deck: { select: { name: true } },
            meanings: { orderBy: { sortOrder: 'asc' }, take: 3 },
          },
        });

    return {
      word,
      found: cards.length > 0,
      results: cards.map((card) => this.serializeVocabularyCard(card)),
    };
  }

  private serializeVocabularyCard(
    card: VocabularyCard,
  ): Record<string, unknown> {
    return {
      word: card.front,
      deck: card.deck.name,
      meanings: card.meanings.map((meaning) => meaning.zhMeaning),
      examples: card.meanings
        .map((meaning) => meaning.enExample)
        .filter((example): example is string => Boolean(example)),
      forward: this.serializeVocabularyProgress({
        state: card.state,
        due: card.due,
        stability: card.stability,
        difficulty: card.difficulty,
        elapsedDays: card.elapsedDays,
        scheduledDays: card.scheduledDays,
        reps: card.reps,
        lapses: card.lapses,
        lastReview: card.lastReview,
        learningStep: card.learningStep,
      }),
      reverse: this.serializeVocabularyProgress({
        state: card.reverseState,
        due: card.reverseDue,
        stability: card.reverseStability,
        difficulty: card.reverseDifficulty,
        elapsedDays: card.reverseElapsedDays,
        scheduledDays: card.reverseScheduledDays,
        reps: card.reverseReps,
        lapses: card.reverseLapses,
        lastReview: card.reverseLastReview,
        learningStep: card.reverseLearningStep,
      }),
    };
  }

  private serializeVocabularyProgress(
    state: CardScheduleState,
  ): Record<string, unknown> {
    const retrievability = this.fsrsService!.calculateRetrievability(state);
    return {
      state: state.state,
      proficiency: this.fsrsService!.calculateProficiency(state),
      retrievabilityPercent:
        retrievability === null ? null : Math.round(retrievability * 100),
      due: state.due?.toISOString() ?? null,
      reps: state.reps,
      lapses: state.lapses,
      lastReview: state.lastReview?.toISOString() ?? null,
    };
  }

  async previewVoice(
    voice?: SpeakingVoice,
  ): Promise<SpeakingVoicePreviewResult> {
    this.assertApiKey();

    const targetVoice = voice ?? this.defaultVoice;

    try {
      const response = await fetch(this.speechUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: 'tts-1',
          voice: targetVoice,
          input: "Hi there! I'm excited to practice English with you today.",
          response_format: 'mp3',
        } satisfies OpenAISpeechRequest),
      });

      if (!response.ok) {
        console.error('Speaking voice preview API error:', response.status);
        throw this.createServiceError();
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      return { audioBase64: buffer.toString('base64') };
    } catch (error) {
      if (error instanceof InternalServerErrorException) {
        throw error;
      }
      throw this.createServiceError();
    }
  }

  private assertApiKey(): void {
    if (!this.apiKey) {
      throw this.createServiceError();
    }
  }

  private isSpeakingVoice(value: string): value is SpeakingVoice {
    return (SPEAKING_VOICES as readonly string[]).includes(value);
  }

  private buildTextMessages(dto: CreateSpeakingChatDto): Array<{
    role: 'system' | 'user' | 'assistant';
    content: string;
  }> {
    const prompt = dto.systemPrompt?.trim() || DEFAULT_SPEAKING_PROMPT;
    const history = (dto.history ?? []).map((message) => ({
      role: message.role,
      content: message.content,
    }));

    return [
      { role: 'system', content: prompt },
      ...history,
      { role: 'user', content: dto.message },
    ];
  }

  private buildAudioMessages(input: {
    history: SpeakingChatHistoryItemDto[];
    currentAudioBase64?: string;
    currentTextInput?: string;
    systemPrompt?: string;
    memory?: string;
  }): Array<Record<string, unknown>> {
    const prompt = this.buildSystemPrompt(input.systemPrompt, input.memory);

    const historyMessages: Array<Record<string, unknown>> = [];

    for (const item of input.history) {
      if (item.role === 'user' && item.audioBase64) {
        const audioContent = this.createWavInputAudioContent(item.audioBase64);
        if (!audioContent) {
          if (item.text?.trim()) {
            historyMessages.push({ role: 'user', content: item.text.trim() });
          }
          continue;
        }

        historyMessages.push({
          role: 'user',
          content: [audioContent],
        });
        continue;
      }

      if (item.role === 'assistant' && item.text) {
        historyMessages.push({ role: 'assistant', content: item.text });
        continue;
      }

      if (item.role === 'user' && item.text) {
        historyMessages.push({ role: 'user', content: item.text });
      }
    }

    const currentMessage = input.currentAudioBase64
      ? (() => {
          const audioContent = this.createWavInputAudioContent(
            input.currentAudioBase64,
          );
          if (!audioContent) {
            return {
              role: 'user',
              content: input.currentTextInput ?? '',
            };
          }

          return {
            role: 'user',
            content: [audioContent],
          };
        })()
      : {
          role: 'user',
          content: input.currentTextInput ?? '',
        };

    return [
      { role: 'system', content: prompt },
      ...historyMessages,
      currentMessage,
    ];
  }

  private buildSummaryMessages(
    history: SpeakingChatHistoryItemDto[],
    candidates: TargetVocabularyReviewCandidate[],
  ): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
    const textHistory = history.flatMap((item, index) => {
      const content = item.text?.trim();
      return content
        ? [
            {
              role: item.role,
              content: `[messageId: ${item.id ?? `message-${index}`}]\n${content}`,
            },
          ]
        : [];
    });

    const catalog = candidates.length
      ? candidates
          .map(
            (candidate) =>
              `${candidate.term} | ${candidate.zhMeaning} | ${candidate.status}`,
          )
          .join('\n')
      : '(No target vocabulary is currently available.)';

    return [
      { role: 'system', content: SUMMARIZE_SYSTEM_PROMPT },
      ...textHistory,
      {
        role: 'system',
        content: `${SUMMARIZE_PROMPT}\n\nTarget vocabulary catalog:\n${catalog}`,
      },
    ];
  }

  private createWavInputAudioContent(rawAudioBase64: string): {
    type: 'input_audio';
    input_audio: { data: string; format: 'wav' };
  } | null {
    const normalized = this.normalizeBase64(rawAudioBase64);
    if (!normalized || !normalized.startsWith('UklGR')) {
      return null;
    }

    return {
      type: 'input_audio',
      input_audio: {
        data: normalized,
        format: 'wav',
      },
    };
  }

  private normalizeBase64(rawValue: string): string {
    const trimmed = rawValue.trim();
    const marker = 'base64,';
    const markerIndex = trimmed.indexOf(marker);

    if (markerIndex >= 0) {
      return trimmed.slice(markerIndex + marker.length);
    }

    return trimmed;
  }

  private buildSystemPrompt(systemPrompt?: string, memory?: string): string {
    const basePrompt = systemPrompt?.trim() || DEFAULT_SPEAKING_PROMPT;
    const trimmedMemory = memory?.trim();

    if (!trimmedMemory) {
      return basePrompt;
    }

    return `${basePrompt}\n\nLong-term memory about this user:\n${trimmedMemory}`;
  }

  private async callOpenAIChat(
    payload: Record<string, unknown>,
  ): Promise<OpenAIChatResponse> {
    const response = await fetch(this.chatCompletionsUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      console.error('Speaking OpenAI API error:', response.status);
      throw this.createServiceError();
    }

    return (await response.json()) as OpenAIChatResponse;
  }

  private async callOpenAIResponses(
    payload: Record<string, unknown>,
  ): Promise<OpenAIResponsesResponse> {
    const response = await fetch(this.responsesUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      console.error('Speaking OpenAI API error:', response.status);
      throw this.createServiceError();
    }

    return (await response.json()) as OpenAIResponsesResponse;
  }

  private async callOpenAIResponsesStream(
    payload: Record<string, unknown>,
    onTextDelta: (delta: string) => void,
  ): Promise<{ response: OpenAIResponsesResponse }> {
    const response = await fetch(this.responsesUrl, {
      method: 'POST',
      headers: {
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ ...payload, stream: true }),
    });

    if (!response.ok || !response.body) {
      console.error('Speaking OpenAI API error:', response.status);
      throw this.createServiceError();
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let completedResponse: OpenAIResponsesResponse | undefined;

    const consumeEvent = (eventText: string) => {
      const dataLine = eventText
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim())
        .join('\n');
      if (!dataLine || dataLine === '[DONE]') return;

      let event: Record<string, unknown>;
      try {
        event = JSON.parse(dataLine) as Record<string, unknown>;
      } catch {
        return;
      }

      const eventType =
        typeof event.type === 'string'
          ? event.type
          : eventText
              .split('\n')
              .find((line) => line.startsWith('event:'))
              ?.slice('event:'.length)
              .trim();

      if (eventType === 'response.output_text.delta') {
        const delta = typeof event.delta === 'string' ? event.delta : '';
        if (delta) onTextDelta(delta);
      } else if (eventType === 'response.completed') {
        completedResponse = event.response as OpenAIResponsesResponse;
      } else if (eventType === 'response.failed') {
        throw this.createServiceError();
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
      const events = buffer.split('\n\n');
      buffer = events.pop() ?? '';
      for (const eventText of events) consumeEvent(eventText);
      if (done) break;
    }

    if (buffer.trim()) consumeEvent(buffer);
    if (!completedResponse) {
      throw this.createServiceError();
    }

    return { response: completedResponse };
  }

  private extractResponsesText(response: OpenAIResponsesResponse): string {
    if (typeof response.output_text === 'string') {
      return response.output_text.trim();
    }

    return (response.output ?? [])
      .filter((item) => item.type === 'message')
      .flatMap((item) => item.content ?? [])
      .filter(
        (content) => content.type === 'output_text' || content.type === 'text',
      )
      .map((content) => content.text ?? '')
      .join('\n')
      .trim();
  }

  private mapResponsesUsage(
    response: OpenAIResponsesResponse,
  ): SpeakingTokenUsage {
    const inputTokens = response.usage?.input_tokens ?? 0;
    const outputTokens = response.usage?.output_tokens ?? 0;

    return {
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      totalTokens: response.usage?.total_tokens ?? inputTokens + outputTokens,
      promptTextTokens: inputTokens,
      promptAudioTokens: 0,
      completionTextTokens: outputTokens,
      completionAudioTokens: 0,
    };
  }

  private mapUsage(response: OpenAIChatResponse): SpeakingTokenUsage {
    return {
      promptTokens: response.usage?.prompt_tokens ?? 0,
      completionTokens: response.usage?.completion_tokens ?? 0,
      totalTokens: response.usage?.total_tokens ?? 0,
      promptTextTokens: response.usage?.prompt_tokens_details?.text_tokens ?? 0,
      promptAudioTokens:
        response.usage?.prompt_tokens_details?.audio_tokens ?? 0,
      completionTextTokens:
        response.usage?.completion_tokens_details?.text_tokens ?? 0,
      completionAudioTokens:
        response.usage?.completion_tokens_details?.audio_tokens ?? 0,
    };
  }

  private extractMemoryUpdate(
    toolCalls: OpenAIChatToolCall[] | undefined,
  ): { memory: string; reason?: string } | undefined {
    if (!toolCalls) {
      return undefined;
    }

    for (const call of toolCalls) {
      if (call.type !== 'function' || call.function?.name !== 'update_memory') {
        continue;
      }

      try {
        const parsed = JSON.parse(call.function.arguments ?? '{}') as {
          memory?: string;
          reason?: string;
        };

        const memory = parsed.memory?.trim();
        if (!memory) {
          continue;
        }

        return {
          memory: memory.slice(0, 1200),
          reason: parsed.reason?.trim(),
        };
      } catch {
        // ignore malformed tool arguments
      }
    }

    return undefined;
  }

  private parseSummaryPayload(raw: string): ParsedSpeakingSummary {
    const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
    const summary = this.readString(parsed?.['summary']);
    const review = this.readString(parsed?.['review']);
    if (!summary || !review || !Array.isArray(parsed?.['recommendations'])) {
      throw new Error('Summary 必須包含表達建議、推薦單字陣列及英文朗讀摘要');
    }
    return {
      title:
        this.cleanSummaryTitle(this.readString(parsed['title'])) ||
        this.deriveSummaryTitle(summary),
      summary,
      review,
      actualUses: this.parseReviewUses(parsed['actualUses']),
      recommendations: this.parseReviewRecommendations(
        parsed['recommendations'],
      ),
      nextPractice: this.parseNextPractice(parsed['nextPractice']),
    };
  }

  private createEmptyParsedSummary(summary: string): ParsedSpeakingSummary {
    return {
      title: this.deriveSummaryTitle(summary),
      summary,
      review: '',
      actualUses: [],
      recommendations: [],
      nextPractice: {
        topic: 'Continue the conversation',
        speakingGoal: 'Talk naturally about one recent experience.',
        guidingQuestions: [],
        recallTargets: [],
      },
    };
  }

  private parseReviewUses(
    value: unknown,
  ): Array<Omit<SpeakingReviewUse, 'zhMeaning'>> {
    if (!Array.isArray(value)) return [];

    return value.flatMap((rawItem) => {
      if (!rawItem || typeof rawItem !== 'object') return [];
      const item = rawItem as Record<string, unknown>;
      const term = this.readString(item['term']);
      const expressionContext = this.readString(item['expressionContext']);
      const naturalSentence = this.readString(item['naturalSentence']);
      const evidence = Array.isArray(item['evidence'])
        ? item['evidence'].flatMap((entry: unknown) => {
            if (!entry || typeof entry !== 'object') return [];
            const record = entry as Record<string, unknown>;
            return typeof record['messageId'] === 'string' &&
              typeof record['quote'] === 'string'
              ? [{ messageId: record['messageId'], quote: record['quote'] }]
              : [];
          })
        : [];
      return term && expressionContext && naturalSentence
        ? [{ term, expressionContext, naturalSentence, evidence }]
        : [];
    });
  }

  private parseReviewRecommendations(
    value: unknown,
  ): Array<Omit<SpeakingReviewRecommendation, 'zhMeaning'>> {
    if (!Array.isArray(value)) return [];

    return value.flatMap((rawItem) => {
      if (!rawItem || typeof rawItem !== 'object') return [];
      const item = rawItem as Record<string, unknown>;
      const term = this.readString(item['term']);
      const expressionContext = this.readString(item['expressionContext']);
      const naturalSentence = this.readString(item['naturalSentence']);
      const recommendationReason = this.readString(
        item['recommendationReason'],
      );
      return term &&
        expressionContext &&
        naturalSentence &&
        recommendationReason
        ? [
            {
              term,
              expressionContext,
              naturalSentence,
              recommendationReason,
            },
          ]
        : [];
    });
  }

  private parseNextPractice(value: unknown): SpeakingNextPractice {
    if (!value || typeof value !== 'object') {
      return this.createEmptyParsedSummary('').nextPractice;
    }

    const item = value as Record<string, unknown>;
    return {
      topic: this.readString(item['topic']) || 'Continue the conversation',
      speakingGoal:
        this.readString(item['speakingGoal']) ||
        'Talk naturally about one recent experience.',
      guidingQuestions: this.readStringArray(item['guidingQuestions']).slice(
        0,
        3,
      ),
      recallTargets: this.readStringArray(item['recallTargets']).slice(0, 5),
    };
  }

  private reconcileReviewUses(
    uses: Array<Omit<SpeakingReviewUse, 'zhMeaning'>>,
    candidates: Map<string, TargetVocabularyReviewCandidate>,
    history: SpeakingChatHistoryItemDto[],
  ): SpeakingReviewUse[] {
    return this.uniqueByNormalizedTerm(uses).flatMap((use) => {
      const candidate = candidates.get(this.normalizeTargetTerm(use.term));
      const evidence =
        use.evidence?.filter((entry) => {
          const message = history.find(
            (item, index) =>
              (item.id ?? `message-${index}`) === entry.messageId,
          );
          return (
            message?.role === 'user' &&
            entry.quote.trim() &&
            message.text?.includes(entry.quote) &&
            containsTerm(entry.quote, candidate?.term ?? '')
          );
        }) ?? [];
      return candidate &&
        evidence.length &&
        containsTerm(use.naturalSentence, candidate.term)
        ? [
            {
              ...use,
              evidence,
              targetVocabularyId: candidate.id,
              term: candidate.term,
              zhMeaning: candidate.zhMeaning,
            },
          ]
        : [];
    });
  }

  private reconcileReviewRecommendations(
    recommendations: Array<Omit<SpeakingReviewRecommendation, 'zhMeaning'>>,
    candidates: Map<string, TargetVocabularyReviewCandidate>,
  ): SpeakingReviewRecommendation[] {
    return this.uniqueByNormalizedTerm(recommendations).flatMap(
      (recommendation) => {
        const candidate = candidates.get(
          this.normalizeTargetTerm(recommendation.term),
        );
        return candidate &&
          containsTerm(recommendation.naturalSentence, candidate.term)
          ? [
              {
                ...recommendation,
                targetVocabularyId: candidate.id,
                term: candidate.term,
                zhMeaning: candidate.zhMeaning,
              },
            ]
          : [];
      },
    );
  }

  private reconcileRecallTargets(
    recallTargets: string[],
    candidates: Map<string, TargetVocabularyReviewCandidate>,
  ): string[] {
    const result = new Map<string, string>();
    for (const rawTerm of recallTargets) {
      const normalizedTerm = this.normalizeTargetTerm(rawTerm);
      const candidate = candidates.get(normalizedTerm);
      if (candidate) result.set(normalizedTerm, candidate.term);
    }
    return [...result.values()].slice(0, 5);
  }

  private uniqueByNormalizedTerm<T extends { term: string }>(items: T[]): T[] {
    return [
      ...new Map(
        items.map((item) => [this.normalizeTargetTerm(item.term), item]),
      ).values(),
    ];
  }

  private normalizeTargetTerm(term: string): string {
    return term
      .normalize('NFKC')
      .replace(/[’‘]/g, "'")
      .replace(/\s+/g, ' ')
      .trim()
      .toLocaleLowerCase();
  }

  private readString(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
  }

  private readStringArray(value: unknown): string[] {
    return Array.isArray(value)
      ? value
          .map((item) => this.readString(item))
          .filter((item): item is string => Boolean(item))
      : [];
  }

  private cleanSummaryTitle(raw: string): string {
    return raw
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^["'「『（(【]+/, '')
      .replace(/["'」』）)】]+$/, '')
      .trim();
  }

  private deriveSummaryTitle(summary: string): string {
    const plain = summary.replace(/\s+/g, ' ').trim();
    if (!plain) {
      return '本次英語練習';
    }

    const sentence = plain.split(/[.!?]/)[0]?.trim() || plain;
    return sentence.length > 32 ? `${sentence.slice(0, 32)}...` : sentence;
  }

  private createServiceError() {
    return new InternalServerErrorException({
      error: {
        code: 'AI_SERVICE_ERROR',
        message: 'AI 服務暫時無法使用，請稍後再試',
      },
    });
  }
}
