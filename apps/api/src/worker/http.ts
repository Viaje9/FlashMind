import 'reflect-metadata';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { D1Database, Fetcher, RateLimit } from '@cloudflare/workers-types';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { AuthUser } from './auth.service';
import { ApiError } from './errors';

export type Bindings = {
  DB: D1Database;
  AUTH_LIMIT?: RateLimit;
  APPROVE_LIMIT?: RateLimit;
  POLL_LIMIT?: RateLimit;
  ASSETS: Fetcher;
  OPENAI_API_KEY?: string;
  OPENAI_ENABLED?: string;
  AZURE_SPEECH_ENABLED?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  AZURE_SPEECH_KEY?: string;
  AZURE_SPEECH_REGION?: string;
  FRONTEND_URL?: string;
  WHITELIST_ENABLED?: string;
  WHITELIST_USER_IDS?: string;
  OPENAI_SPEAKING_AUDIO_MODEL?: string;
  OPENAI_SPEAKING_TRANSCRIPTION_MODEL?: string;
  COLLECTION_CODEX_MODEL?: string;
};
export type Env = {
  Bindings: Bindings;
  Variables: { user: Pick<AuthUser, 'id' | 'email' | 'timezone'> };
};
export type App = Hono<Env>;
export type Ctx = Context<Env>;
export const MiB = 1024 * 1024;

export async function readJson(c: Ctx, limit = 2 * MiB): Promise<unknown> {
  const req = c.req.raw;
  if (
    !req.headers
      .get('content-type')
      ?.toLowerCase()
      .startsWith('application/json')
  )
    throw new ApiError('INVALID_JSON', '請使用 JSON 格式', 400);
  const tooLarge = () =>
    new ApiError('PAYLOAD_TOO_LARGE', '請求內容超過大小限制', 413);
  if (Number(req.headers.get('content-length')) > limit) throw tooLarge();
  const reader = req.body?.getReader();
  if (!reader) throw new ApiError('INVALID_JSON', '缺少 JSON 內容', 400);
  const decoder = new TextDecoder();
  let length = 0,
    text = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      void reader.cancel();
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    throw new ApiError('INVALID_JSON', 'JSON 格式錯誤', 400);
  }
}

export function validate<T extends object>(
  type: new () => T,
  value: unknown,
): T {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ApiError('VALIDATION_ERROR', '輸入資料格式錯誤', 400);
  const dto = plainToInstance(type, value);
  if (validateSync(dto, { whitelist: true, stopAtFirstError: true }).length)
    throw new ApiError('VALIDATION_ERROR', '輸入資料格式錯誤', 400);
  return dto;
}
export async function body<T extends object>(
  c: Ctx,
  type: new () => T,
  limit?: number,
) {
  return validate(type, await readJson(c, limit));
}
export function origin(c: Ctx) {
  return new URL(c.env.FRONTEND_URL || c.req.url).origin;
}
export function cookieOptions(requestUrl: string, maxAge: number) {
  return {
    httpOnly: true,
    secure: new URL(requestUrl).protocol === 'https:',
    sameSite: 'Strict' as const,
    path: '/',
    maxAge,
  };
}

export function openAIKey(env: Bindings) {
  if (env.OPENAI_ENABLED !== 'true' || !env.OPENAI_API_KEY)
    throw new ApiError(
      'AI_UNAVAILABLE',
      'AI 服務暫時停用，請聯絡站台管理員更新憑證',
      503,
    );
  return env.OPENAI_API_KEY;
}
export const requireOpenAI: MiddlewareHandler<Env> = async (c, next) => {
  openAIKey(c.env);
  await next();
};
