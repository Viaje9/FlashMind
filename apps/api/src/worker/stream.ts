import { streamSSE } from 'hono/streaming';
import { HttpException } from '@nestjs/common';
import { ApiError } from './errors';
import type { Ctx } from './http';

export function events(
  c: Ctx,
  run: (
    send: (event: string, payload: unknown) => Promise<void>,
  ) => Promise<unknown>,
) {
  c.status(201);
  const response = streamSSE(c, async (stream) => {
    const send = async (event: string, payload: unknown) => {
      if (!stream.aborted)
        await stream.writeSSE({ event, data: JSON.stringify(payload) });
    };
    try {
      await send('result', await run(send));
      await send('done', {});
    } catch (error) {
      // 僅回傳應用程式定義的錯誤，避免將供應商的原始回應送到前端。
      const message =
        error instanceof ApiError || error instanceof HttpException
          ? error.message
          : 'AI 回覆失敗，請稍後重試';
      await send('error', { message });
    }
  });
  response.headers.set('Cache-Control', 'no-store, no-transform');
  response.headers.set('Content-Type', 'text/event-stream; charset=utf-8');
  return response;
}
