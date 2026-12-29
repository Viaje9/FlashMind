import '@angular/compiler';
import { computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TTSService } from '@flashmind/api-client';
import { of, Subject, throwError } from 'rxjs';
import { ApiError } from '../../models/api-error';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpeakingAudioPlayerService } from '../speaking/speaking-audio-player.service';
import { createAudioCacheKey } from './tts.domain';
import { TtsStore } from './tts.store';

class MockAudioPlayer {
  private readonly playingKeyState = signal<string | null>(null);
  private readonly pausedKeyState = signal<string | null>(null);
  readonly playingKey = computed(() => this.playingKeyState());
  readonly pausedKey = computed(() => this.pausedKeyState());
  readonly play = vi.fn(async (_blob: Blob, key: string) => {
    this.playingKeyState.set(key);
    this.pausedKeyState.set(null);
  });
  readonly pause = vi.fn(() => {
    this.pausedKeyState.set(this.playingKeyState());
    this.playingKeyState.set(null);
  });
  readonly resume = vi.fn(async () => {
    this.playingKeyState.set(this.pausedKeyState());
    this.pausedKeyState.set(null);
  });
  readonly stop = vi.fn(() => {
    this.playingKeyState.set(null);
    this.pausedKeyState.set(null);
  });
  readonly clearError = vi.fn();

  finish(key: string): void {
    if (this.playingKeyState() === key) {
      this.playingKeyState.set(null);
      this.pausedKeyState.set(null);
    }
  }
}

describe('TtsStore', () => {
  let store: TtsStore;
  let audioPlayer: MockAudioPlayer;

  beforeEach(() => {
    audioPlayer = new MockAudioPlayer();

    TestBed.configureTestingModule({
      providers: [
        TtsStore,
        {
          provide: TTSService,
          useValue: {
            synthesizeSpeech: vi.fn().mockReturnValue(of(new Blob(['audio']))),
            synthesizeWord: vi.fn().mockReturnValue(of(new Blob(['word-audio']))),
          },
        },
        {
          provide: SpeakingAudioPlayerService,
          useValue: audioPlayer,
        },
      ],
    });

    store = TestBed.inject(TtsStore);
  });

  it('句子播放完畢後應清除播放文字', async () => {
    await store.play('No sauce, please.');
    TestBed.flushEffects();

    expect(store.isPlaying('No sauce, please.')).toBe(true);

    audioPlayer.finish(createAudioCacheKey('No sauce, please.'));
    TestBed.flushEffects();

    expect(store.isPlaying('No sauce, please.')).toBe(false);
    expect(store.playingText()).toBeNull();
  });

  it('停止後才完成的語音請求不能開始播放', async () => {
    const response = new Subject<Blob>();
    vi.mocked(TestBed.inject(TTSService).synthesizeSpeech).mockReturnValue(response as never);
    const pending = store.play('Hello');
    store.stop();
    response.next(new Blob(['audio']));
    response.complete();
    await pending;
    expect(audioPlayer.play).not.toHaveBeenCalled();
    expect(store.playingText()).toBeNull();
  });

  it('新片段播放後，舊請求不能覆蓋播放狀態', async () => {
    const response = new Subject<Blob>();
    vi.mocked(TestBed.inject(TTSService).synthesizeSpeech).mockReturnValueOnce(response as never);
    const pending = store.play('Old text');
    await store.play('New text');
    response.next(new Blob(['old audio']));
    response.complete();
    await pending;
    expect(audioPlayer.play).toHaveBeenCalledTimes(1);
    expect(store.playingText()).toBe('New text');
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each([401, 500, 503])('例句服務回傳 %i 時，維持原本的播放失敗行為', async (status) => {
    const synth = {
      getVoices: vi.fn(() => [{ lang: 'en-US', localService: true }]),
      speak: vi.fn(),
    };
    vi.stubGlobal('speechSynthesis', synth);
    vi.stubGlobal('SpeechSynthesisUtterance', class {});
    const service = TestBed.inject(TTSService);
    vi.mocked(service.synthesizeSpeech).mockReturnValue(
      throwError(() => new ApiError('暫時無法使用', undefined, status)),
    );
    await store.play('Please check my sentence.');
    expect(store.error()).toBe('語音播放失敗');
    expect(store.playingText()).toBeNull();
    expect(store.loadingText()).toBeNull();
    expect(audioPlayer.play).not.toHaveBeenCalled();
    expect(service.synthesizeWord).not.toHaveBeenCalled();
    expect(synth.speak).not.toHaveBeenCalled();
    expect(synth.getVoices).not.toHaveBeenCalled();
  });

  it('單字發音仍獨立使用原本的單字服務', async () => {
    const service = TestBed.inject(TTSService);
    await store.playWord('sample');
    expect(service.synthesizeWord).toHaveBeenCalledWith({ text: 'sample' });
    expect(service.synthesizeSpeech).not.toHaveBeenCalled();
    expect(audioPlayer.play).toHaveBeenCalledOnce();
    expect(store.playingText()).toBe('sample');
  });
});
