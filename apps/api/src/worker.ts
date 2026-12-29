import 'reflect-metadata';
import { collectionRoutes } from './worker/collections';
import { topicRoutes } from './worker/topics';
import { historyRoutes } from './worker/history';
import { vocabularyRoutes } from './worker/vocabulary';
import { allow, cliApproval, publicIdentity } from './worker/identity';
import { studyRoutes } from './worker/study';
import { deckActions } from './worker/deck-actions';
import { HttpException } from '@nestjs/common';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { mediaRoutes } from './worker/media';
import { CreateDeckDto } from './modules/deck/dto';
import { body, cookieOptions, type Env, type Ctx } from './worker/http';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { D1Database } from '@cloudflare/workers-types';
import { LoginDto, RegisterDto } from './modules/auth/dto';
import { CreateCardDto, UpdateCardDto } from './modules/card/dto';
import { AuthService } from './worker/auth.service';
import { ApiError } from './worker/errors';
import { D1AuthStore } from './worker/auth.store';
import { DeckService } from './worker/deck.service';
import { D1DeckStore } from './worker/deck.store';
import { CardService } from './worker/card.service';
import { D1CardStore } from './worker/card.store';

const app = new Hono<Env>();
app.use('/api/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  if (
    c.req.method === 'POST' &&
    c.req.path.startsWith('/api/auth/') &&
    !c.req.path.endsWith('/logout')
  ) {
    const poll = c.req.path.endsWith('/exchange'),
      approve = c.req.path.endsWith('/approve');
    const limit = poll
      ? c.env.POLL_LIMIT
      : approve
        ? c.env.APPROVE_LIMIT
        : c.env.AUTH_LIMIT;
    const key =
      (c.req.header('cf-connecting-ip') ?? 'local') +
      ':' +
      (poll ? 'poll' : approve ? 'approve' : c.req.path);
    if (limit && !(await limit.limit({ key })).success)
      throw new ApiError('RATE_LIMITED', '登入請求過於頻繁，請稍後再試', 429);
  }
  await next();
});

function auth(db: D1Database): AuthService {
  return new AuthService(new D1AuthStore(db));
}

app.get('/api/health', async (context) => {
  await context.env.DB.prepare('SELECT 1').first();
  return context.json({ data: { status: 'ok' } });
});

app.post('/api/auth/register', async (context) => {
  if (context.env.WHITELIST_ENABLED !== 'false')
    throw new ApiError('WHITELIST_DENIED', '目前僅開放受邀使用者使用', 403);
  const input = await body(context, RegisterDto, 16 * 1024);
  const result = await auth(context.env.DB).register(input);
  setCookie(
    context,
    'session',
    result.token,
    cookieOptions(context.req.url, 24 * 60 * 60),
  );

  return context.json(result.user, 201);
});

app.post('/api/auth/login', async (context) => {
  const input = await body(context, LoginDto, 16 * 1024);
  const result = await auth(context.env.DB).login(input, (id) =>
    allow(context.env, id),
  );
  setCookie(
    context,
    'session',
    result.token,
    cookieOptions(
      context.req.url,
      input.rememberMe ? 30 * 24 * 60 * 60 : 24 * 60 * 60,
    ),
  );

  return context.json(result.user);
});

app.get('/api/auth/me', async (context) => {
  const result = await auth(context.env.DB).currentUser(
    getCookie(context, 'session'),
  );

  allow(context.env, result.data.id);
  return context.json(result);
});

app.post('/api/auth/logout', async (context) => {
  await auth(context.env.DB).logout(getCookie(context, 'session'));
  deleteCookie(context, 'session', cookieOptions(context.req.url, 0));

  return context.body(null, 204);
});

publicIdentity(app);
app.use('/api/*', async (c: Ctx, next) => {
  const { id, email, timezone } = await auth(c.env.DB).authenticate(
    getCookie(c, 'session'),
  );
  allow(c.env, id);
  c.set('user', { id, email, timezone });
  await next();
});

app.get('/api/decks', async (context) => {
  const user = context.get('user');
  const decks = await new DeckService(new D1DeckStore(context.env.DB)).list(
    user.id,
    user.timezone,
  );

  return context.json({ data: decks });
});

app.post('/api/decks', async (context) => {
  const user = context.get('user');
  const input = await body(context, CreateDeckDto);
  const result = await new DeckService(new D1DeckStore(context.env.DB)).create(
    user.id,
    input,
  );

  return context.json(result, 201);
});

app.get('/api/decks/:id', async (context) => {
  const user = context.get('user');
  const deck = await new DeckService(new D1DeckStore(context.env.DB)).get(
    context.req.param('id'),
    user.id,
  );

  return context.json({ data: deck });
});

app.get('/api/decks/:deckId/cards', async (context) => {
  const user = context.get('user');
  const cards = await new CardService(new D1CardStore(context.env.DB)).list(
    context.req.param('deckId'),
    user.id,
  );

  return context.json({ data: cards });
});

app.get('/api/decks/:deckId/cards/:cardId', async (context) => {
  const user = context.get('user');
  const card = await new CardService(new D1CardStore(context.env.DB)).get(
    context.req.param('cardId'),
    context.req.param('deckId'),
    user.id,
  );

  return context.json({ data: card });
});

app.post('/api/decks/:deckId/cards', async (context) => {
  const user = context.get('user');
  const input = await body(context, CreateCardDto);
  const result = await new CardService(new D1CardStore(context.env.DB)).create(
    context.req.param('deckId'),
    user.id,
    input,
  );

  return context.json(result, 201);
});

app.patch('/api/decks/:deckId/cards/:cardId', async (context) => {
  const user = context.get('user');
  const input = await body(context, UpdateCardDto);
  const result = await new CardService(new D1CardStore(context.env.DB)).update(
    context.req.param('cardId'),
    context.req.param('deckId'),
    user.id,
    input,
  );

  return context.json(result);
});

app.delete('/api/decks/:deckId/cards/:cardId', async (context) => {
  const user = context.get('user');
  await new CardService(new D1CardStore(context.env.DB)).delete(
    context.req.param('cardId'),
    context.req.param('deckId'),
    user.id,
  );

  return context.body(null, 204);
});

cliApproval(app);
deckActions(app);
studyRoutes(app);
vocabularyRoutes(app);
historyRoutes(app);
topicRoutes(app);
collectionRoutes(app);
mediaRoutes(app);
app.notFound((context) =>
  context.json({ error: { code: 'NOT_FOUND', message: '找不到資源' } }, 404),
);

app.onError((error, context) => {
  if (error instanceof ApiError) {
    return context.json(
      {
        error: {
          code: error.code,
          message: error.message,
          details: error.details,
        },
      },
      error.status,
    );
  }
  if (error instanceof HttpException) {
    const payload = error.getResponse();
    if (
      typeof payload === 'object' &&
      'error' in payload &&
      typeof payload.error === 'object' &&
      payload.error !== null &&
      'code' in payload.error &&
      'message' in payload.error
    ) {
      return context.json(
        {
          error: {
            code: String(payload.error.code),
            message: String(payload.error.message),
          },
        },
        error.getStatus() as ContentfulStatusCode,
      );
    }
  }
  console.error('[flashmind-worker]', error.name);
  return context.json(
    { error: { code: 'INTERNAL_ERROR', message: '伺服器發生錯誤' } },
    500,
  );
});

export default app;
