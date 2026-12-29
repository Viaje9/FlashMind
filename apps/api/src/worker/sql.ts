import type { D1Database } from '@cloudflare/workers-types';
import { ApiError } from './errors';

type Value = string | number | null | boolean;
export class Sql {
  constructor(readonly db: D1Database) {}
  query(sql: string, ...args: Value[]) {
    const stmt = this.db.prepare(sql);
    return args.length
      ? stmt.bind(...args.map((v) => (typeof v === 'boolean' ? Number(v) : v)))
      : stmt;
  }
  async all<T>(sql: string, ...args: Value[]) {
    return (await this.query(sql, ...args).all<T>()).results;
  }
  first<T>(sql: string, ...args: Value[]) {
    return this.query(sql, ...args).first<T>();
  }
  // 欄名僅由伺服器端定義，所有資料一律走 D1 參數。
  insert(table: string, values: Record<string, Value>) {
    const names = Object.keys(values);
    if (![table, ...names].every((k) => /^[a-zA-Z]+$/.test(k)))
      throw new Error('無效的資料欄位');
    return this.query(
      `INSERT INTO "${table}" (${names.map((k) => '"' + k + '"').join(',')}) VALUES (${names.map(() => '?').join(',')})`,
      ...Object.values(values),
    );
  }
}
export const id = () => crypto.randomUUID();
export const now = () => new Date().toISOString();
export const uniqueConflict = (e: unknown) =>
  e instanceof Error && e.message.includes('UNIQUE constraint failed');
export function page<T extends { id: string }>(rows: T[], limit: number) {
  const hasMore = rows.length > limit;
  return {
    data: rows.slice(0, limit),
    meta: {
      hasMore,
      nextCursor: hasMore
        ? Buffer.from(rows[limit - 1].id).toString('base64url')
        : null,
    },
  };
}
export function cursorId(cursor?: string) {
  if (!cursor) return null;
  const id = Buffer.from(cursor, 'base64url').toString('utf8').trim();
  if (!id) throw new ApiError('VALIDATION_ERROR', 'cursor 格式錯誤', 400);
  return id;
}
