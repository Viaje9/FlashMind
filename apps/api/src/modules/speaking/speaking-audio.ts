import { BadRequestException } from '@nestjs/common';
import type { SpeakingChatHistoryItemDto } from './dto';
import type { SpeakingVoice } from './speaking.service';

const SPEAKING_VOICES: readonly SpeakingVoice[] = [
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

// NestJS 與 Workers 共用錄音表單解析，避免改動傳給口說服務的歷史、記憶與系統提示。
export function parseSpeakingAudio(
  audioBuffer: Uint8Array | undefined,
  body: Record<string, string | undefined>,
) {
  if (!audioBuffer?.length) throw createValidationError('audioFile 為必填欄位');
  return {
    audioBuffer,
    history: parseHistory(body.history),
    voice: parseVoice(body.voice),
    systemPrompt: body.systemPrompt,
    memory: body.memory,
    autoMemoryEnabled: parseBoolean(body.autoMemoryEnabled),
  };
}

function parseHistory(rawHistory?: string): SpeakingChatHistoryItemDto[] {
  if (!rawHistory?.trim()) {
    return [];
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(rawHistory);
  } catch {
    throw createValidationError('history 格式錯誤，需為 JSON 字串');
  }

  if (!Array.isArray(parsed)) {
    throw createValidationError('history 必須為陣列');
  }

  const items: SpeakingChatHistoryItemDto[] = [];

  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') {
      throw createValidationError('history 項目格式錯誤');
    }

    const role = (entry as { role?: string }).role;
    const text = (entry as { text?: string }).text;
    const audioBase64 = (entry as { audioBase64?: string }).audioBase64;

    if (role !== 'user' && role !== 'assistant') {
      throw createValidationError('history.role 必須為 user 或 assistant');
    }

    if (
      (text != null && typeof text !== 'string') ||
      (audioBase64 != null && typeof audioBase64 !== 'string')
    ) {
      throw createValidationError('history 項目格式錯誤');
    }

    if (!text?.trim() && !audioBase64?.trim()) {
      throw createValidationError('history 項目至少要有 text 或 audioBase64');
    }

    items.push({
      role,
      text: text?.trim() || undefined,
      audioBase64: audioBase64?.trim() || undefined,
    });
  }

  return items;
}

function parseVoice(rawVoice?: string): SpeakingVoice | undefined {
  if (!rawVoice?.trim()) {
    return undefined;
  }

  const voice = rawVoice.trim() as SpeakingVoice;
  if (!SPEAKING_VOICES.includes(voice)) {
    throw createValidationError('voice 格式錯誤');
  }

  return voice;
}

function parseBoolean(value?: string): boolean {
  if (!value) return false;
  return value === 'true' || value === '1';
}

function createValidationError(message: string) {
  return new BadRequestException({
    error: {
      code: 'VALIDATION_ERROR',
      message,
    },
  });
}
