import { validateStructure } from '@flashmind/shared';
import { ApiError } from './errors';
import { type Ctx, readJson } from './http';

export async function contract<T>(
  c: Ctx,
  name: Parameters<typeof validateStructure>[0],
): Promise<T> {
  const data = await readJson(c);
  const issues = validateStructure(name, data);
  if (issues.length)
    throw new ApiError(
      'VALIDATION_ERROR',
      name.startsWith('CliAuthorization') ? '授權請求格式錯誤' : '資料格式錯誤',
      400,
      issues,
    );
  return data as T;
}

export function expectedAccount(expected: string, actual: string) {
  if (expected !== actual)
    throw new ApiError(
      'ACCOUNT_CHANGED',
      '登入帳號已變更，請重新確認帳號',
      403,
    );
}
