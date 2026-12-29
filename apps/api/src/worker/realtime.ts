import type { WebSocket as WorkerSocket } from '@cloudflare/workers-types';
import { z } from 'zod';
import {
  SpeakingProtocol,
  buildLiveSessionStart,
  type ConfigureEvent,
} from '../modules/speaking/speaking-protocol';
import { SpeakingVoicePreviewDto } from '../modules/speaking/dto';
import { ApiError } from './errors';
import {
  openAIKey,
  origin,
  validate,
  type Bindings,
  type Ctx,
  MiB,
} from './http';

declare const WebSocketPair: typeof import('@cloudflare/workers-types').WebSocketPair;

const configuration = z.object({
  type: z.literal('session.configure'),
  voice: z.string().min(1),
  interactionMode: z
    .enum(['TURN_BASED', 'REALTIME', 'FULL_DUPLEX', 'GPT_LIVE'])
    .optional(),
  instructions: z.string().optional(),
  memory: z.string().optional(),
  autoMemoryEnabled: z.boolean().optional(),
  history: z
    .array(z.object({ role: z.enum(['user', 'assistant']), text: z.string() }))
    .optional(),
  lastPractice: z
    .object({ title: z.string(), summary: z.string() })
    .nullish()
    .transform((v) => v ?? undefined),
  nextPractice: z
    .object({
      topic: z.string(),
      speakingGoal: z.string(),
      guidingQuestions: z.array(z.string()).default([]),
      recallTargets: z.array(z.string()).default([]),
    })
    .nullish()
    .transform((v) => v ?? undefined),
});

const control = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('input_audio_buffer.append'),
    audio: z.string().min(1),
  }),
  z.object({ type: z.literal('input_audio_buffer.commit') }),
  z.object({ type: z.literal('response.cancel') }),
  z.object({ type: z.literal('session.close') }),
  z.object({
    type: z.literal('conversation.item.truncate'),
    item_id: z.string(),
    content_index: z.number().int().nonnegative(),
    audio_end_ms: z.number().int().nonnegative(),
  }),
]);

export function realtime(c: Ctx) {
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket')
    throw new ApiError('UPGRADE_REQUIRED', '請使用 WebSocket 連線', 400);
  if (c.req.header('origin') !== origin(c))
    throw new ApiError('ORIGIN_DENIED', '不允許此連線來源', 403);
  openAIKey(c.env);
  const pair = new WebSocketPair();
  attachRealtime(pair[1], c.env);
  return new Response(null, {
    status: 101,
    webSocket: pair[0],
  } as ResponseInit);
}

type Connect = (
  url: string,
  init: RequestInit,
) => Promise<{ webSocket?: WorkerSocket | null }>;
const connectUpstream: Connect = async (url, init) =>
  (await fetch(url, init)) as unknown as { webSocket?: WorkerSocket | null };

export function attachRealtime(
  client: WorkerSocket,
  env: Bindings,
  connect: Connect = connectUpstream,
) {
  const apiKey = openAIKey(env);
  const model = env.OPENAI_SPEAKING_AUDIO_MODEL ?? 'gpt-realtime-2.1-mini';
  const protocol = new SpeakingProtocol(
    model,
    env.OPENAI_SPEAKING_TRANSCRIPTION_MODEL ?? 'gpt-transcribe',
  );
  let upstream: WorkerSocket | undefined;
  let configured = false,
    live = false,
    ready = false,
    closed = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const send = (socket: WorkerSocket | undefined, event: unknown) => {
    if (socket?.readyState === 1) socket.send(JSON.stringify(event));
  };
  const error = (message: string) =>
    send(client, { type: 'error', error: { message } });
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(closeTimer);
    for (const socket of [client, upstream])
      if (socket?.readyState === 1) socket.close();
  };
  const fail = () => {
    error('即時口說連線失敗，請稍後再試');
    close();
  };
  const start = async (config: ConfigureEvent) => {
    live = config.interactionMode === 'GPT_LIVE';
    const path = live
      ? 'live/sessions'
      : 'realtime?model=' + encodeURIComponent(model);
    const response = await connect('https://api.openai.com/v1/' + path, {
      headers: { Authorization: 'Bearer ' + apiKey, Upgrade: 'websocket' },
    });
    const socket = response.webSocket;
    if (!socket) return fail();
    upstream = socket;
    socket.accept();
    if (closed) {
      socket.close();
      return;
    }
    socket.addEventListener('close', close);
    socket.addEventListener('error', fail);
    socket.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string' || closed) return;
      try {
        const event = JSON.parse(data) as Record<string, unknown>;
        if (event.type === 'error') return fail();
        if (
          !ready &&
          event.type === (live ? 'session.started' : 'session.updated')
        ) {
          ready = true;
          if (!live) {
            for (const { role, text } of config.history ?? []) {
              if (text.trim())
                send(socket, {
                  type: 'conversation.item.create',
                  item: {
                    type: 'message',
                    role,
                    content: [
                      {
                        type:
                          role === 'assistant' ? 'output_text' : 'input_text',
                        text: text.trim(),
                      },
                    ],
                  },
                });
            }
          }
          return send(client, { type: 'flashmind.session.ready' });
        }
        if (live && event.type === 'session.delegation.created') {
          const delegation = event.delegation as { id: string };
          return send(socket, {
            type: 'session.instructions.append',
            delegation_id: delegation.id,
            content:
              'Continue the English speaking practice directly. No external tools are available. Do not claim that a lookup or action was completed.',
          });
        }
        const calls =
          !live && config.autoMemoryEnabled
            ? protocol.readMemoryCalls(event)
            : [];
        if (calls.length) {
          for (const call of calls) {
            send(client, { type: 'flashmind.memory.updated', ...call.payload });
            send(socket, {
              type: 'conversation.item.create',
              item: {
                type: 'function_call_output',
                call_id: call.callId,
                output: JSON.stringify({ success: true }),
              },
            });
          }
          return send(socket, { type: 'response.create' });
        }
        if (client.readyState === 1) client.send(data);
        if (event.type === 'session.closed') close();
      } catch {
        fail();
      }
    });
    const update = protocol.buildSessionUpdate(config);
    const { instructions } = update.session as { instructions?: string };
    send(
      socket,
      live ? buildLiveSessionStart({ ...config, instructions }) : update,
    );
  };
  client.accept();
  client.addEventListener('close', close);
  client.addEventListener('error', close);
  client.addEventListener('message', ({ data }) => {
    if (closed) return;
    if (typeof data !== 'string' || data.length > 16 * MiB) return close();
    try {
      const raw: unknown = JSON.parse(data);
      if (!configured) {
        const config = configuration.parse(raw);
        validate(SpeakingVoicePreviewDto, { voice: config.voice });
        configured = true;
        void start(config).catch(fail);
        return;
      }
      const event = control.parse(raw);
      if (!ready || !upstream) return error('即時口說尚未就緒');
      if (event.type === 'session.close') {
        if (!live) return close();
        if (!closeTimer) {
          closeTimer = setTimeout(close, 15000);
          send(upstream, event);
        }
        return;
      }
      if (live) {
        if (event.type === 'input_audio_buffer.append')
          send(upstream, {
            type: 'session.input_audio.append',
            audio: event.audio,
          });
        return;
      }
      send(upstream, event);
      if (event.type === 'input_audio_buffer.commit')
        send(upstream, { type: 'response.create' });
    } catch {
      error('口說事件格式錯誤');
    }
  });
}
