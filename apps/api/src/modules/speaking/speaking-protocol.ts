import type { SessionStartEvent } from 'openai/resources/live/live';

export interface ConfigureEvent {
  type: 'session.configure';
  voice: string;
  interactionMode?: 'TURN_BASED' | 'REALTIME' | 'FULL_DUPLEX' | 'GPT_LIVE';
  instructions?: string;
  memory?: string;
  history?: Array<{ role: 'user' | 'assistant'; text: string }>;
  autoMemoryEnabled?: boolean;
  lastPractice?: {
    title: string;
    summary: string;
  };
  nextPractice?: {
    topic: string;
    speakingGoal: string;
    guidingQuestions: string[];
    recallTargets: string[];
  };
}

export interface LiveConfig {
  voice: string;
  instructions?: string;
  history?: Array<{ role: 'user' | 'assistant'; text: string }>;
}

export function buildLiveSessionStart(config: LiveConfig): SessionStartEvent {
  // 保守限制歷史字元量，避免超過 Live 啟動歷史的 token 上限。
  let remaining = 6000;
  const history = (config.history ?? [])
    .filter((item) => item.text?.trim())
    .slice(-128);
  const input: NonNullable<SessionStartEvent['session']['input']> = [];
  for (const item of history.reverse()) {
    const text = item.text.trim().slice(-remaining);
    if (!text) break;
    input.unshift(
      item.role === 'assistant'
        ? {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text }],
          }
        : {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text }],
          },
    );
    remaining -= text.length;
    if (remaining <= 0) break;
  }
  return {
    type: 'session.start',
    session: {
      model: 'gpt-live-1',
      instructions: config.instructions,
      audio: {
        format: { type: 'audio/pcm', rate: 24000 },
        output: { voice: config.voice },
      },
      input,
      delegation: { type: 'client' },
    },
  };
}

export class SpeakingProtocol {
  constructor(
    private readonly model: string,
    private readonly transcriptionModel: string,
  ) {}
  buildSessionUpdate(
    config: Omit<ConfigureEvent, 'type'>,
  ): Record<string, unknown> {
    const memory = config.memory?.trim();
    const lastPractice = this.buildLastPracticeContext(config.lastPractice);
    const nextPractice = this.buildNextPracticeContext(config.nextPractice);
    const instructions = [
      config.instructions?.trim(),
      memory ? `Long-term memory:\n${memory}` : '',
      lastPractice,
      nextPractice,
    ]
      .filter(Boolean)
      .join('\n\n');

    return {
      type: 'session.update',
      session: {
        type: 'realtime',
        model: this.model,
        output_modalities: ['audio'],
        instructions: instructions || undefined,
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: { model: this.transcriptionModel },
            turn_detection:
              config.interactionMode === 'FULL_DUPLEX'
                ? {
                    type: 'server_vad',
                    threshold: 0.5,
                    prefix_padding_ms: 300,
                    silence_duration_ms: 700,
                    create_response: true,
                    interrupt_response: true,
                  }
                : null,
          },
          output: {
            format: { type: 'audio/pcm', rate: 24000 },
            voice: config.voice,
          },
        },
        tools: config.autoMemoryEnabled
          ? [
              {
                type: 'function',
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
            ]
          : undefined,
      },
    };
  }

  private buildLastPracticeContext(
    lastPractice: ConfigureEvent['lastPractice'],
  ): string {
    if (!lastPractice) return '';

    const title = lastPractice.title?.trim();
    const summary = lastPractice.summary?.trim();
    if (!title && !summary) return '';

    return [
      'Previous conversation context (private background):',
      title ? `Topic: ${title}` : '',
      summary ? `Summary: ${summary}` : '',
      'If the user asks what you discussed last time, answer directly from this context. Otherwise, use it only when it helps the conversation continue naturally.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private buildNextPracticeContext(
    nextPractice: ConfigureEvent['nextPractice'],
  ): string {
    if (!nextPractice) return '';

    const topic = nextPractice.topic?.trim();
    const speakingGoal = nextPractice.speakingGoal?.trim();
    const guidingQuestions = (nextPractice.guidingQuestions ?? [])
      .map((question) => question.trim())
      .filter(Boolean)
      .slice(0, 3);
    const recallTargets = (nextPractice.recallTargets ?? [])
      .map((term) => term.trim())
      .filter(Boolean)
      .slice(0, 5);

    if (!topic && !speakingGoal && !guidingQuestions.length) return '';

    return [
      'Next practice context (private guidance):',
      topic ? `Topic: ${topic}` : '',
      speakingGoal ? `Speaking goal: ${speakingGoal}` : '',
      guidingQuestions.length
        ? `Possible directions: ${guidingQuestions.join(' / ')}`
        : '',
      recallTargets.length
        ? `Recall words: ${recallTargets.join(', ')}. Never quiz the user or force these words; use them only as quiet background context.`
        : '',
      'Open or continue this topic naturally, and immediately follow the user if they choose another topic.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  readMemoryCalls(event: Record<string, unknown> | null): Array<{
    callId: string;
    payload: { memory: string; reason?: string };
  }> {
    if (event?.['type'] !== 'response.done') return [];
    const response = event['response'] as { output?: unknown[] } | undefined;
    if (!Array.isArray(response?.output)) return [];

    return response.output.flatMap((rawItem) => {
      const item = rawItem as {
        type?: string;
        name?: string;
        call_id?: string;
        arguments?: string;
      };
      if (
        item.type !== 'function_call' ||
        item.name !== 'update_memory' ||
        !item.call_id
      ) {
        return [];
      }
      try {
        const payload = JSON.parse(item.arguments ?? '{}') as {
          memory?: string;
          reason?: string;
        };
        const memory = payload.memory?.trim();
        return memory
          ? [
              {
                callId: item.call_id,
                payload: { memory, reason: payload.reason?.trim() },
              },
            ]
          : [];
      } catch {
        return [];
      }
    });
  }
}
