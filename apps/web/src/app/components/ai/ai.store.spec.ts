import '@angular/compiler';
import { TestBed } from '@angular/core/testing';
import { AIService } from '@flashmind/api-client';
import { throwError } from 'rxjs';
import { expect, it } from 'vitest';
import { ApiError } from '../../models/api-error';
import { AiStore } from './ai.store';

it('AI 服務失效時維持原有失敗訊息與表單狀態', async () => {
  const generateCardContent = () => throwError(() => new ApiError('暫停', 'AI_UNAVAILABLE', 503));
  TestBed.configureTestingModule({
    providers: [{ provide: AIService, useValue: { generateCardContent } }],
  });
  const store = TestBed.inject(AiStore);
  expect(await store.generateCardContent('hello')).toBeNull();
  expect(store.generating()).toBe(false);
  expect(store.error()).toBe('AI 生成失敗，請稍後再試');
});
