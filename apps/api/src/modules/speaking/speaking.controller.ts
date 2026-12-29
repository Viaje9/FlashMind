import {
  ArgumentsHost,
  BadRequestException,
  Body,
  Catch,
  Controller,
  ExceptionFilter,
  HttpCode,
  Header,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { WhitelistGuard } from '../auth/whitelist.guard';
import type { AuthenticatedRequest } from '../auth/auth.guard';
import {
  CreateSpeakingChatDto,
  SpeakingAssistantChatDto,
  SpeakingSummarizeDto,
  SpeakingTranslateDto,
  SpeakingVoicePreviewDto,
} from './dto';
import { SpeakingService } from './speaking.service';
import { parseSpeakingAudio } from './speaking-audio';

interface UploadedAudioFile {
  buffer: Buffer;
}

@Catch(BadRequestException)
class SpeakingAudioBadRequestLogFilter implements ExceptionFilter<BadRequestException> {
  catch(exception: BadRequestException, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();
    const payload = exception.getResponse();
    const message = this.getMessage(payload);

    if (message.includes('Field value too long')) {
      const headers = request.headers as Record<string, unknown>;
      const contentLength = this.readHeaderValue(headers['content-length']);
      const contentType = this.readHeaderValue(headers['content-type']);
      const field = message.split(' - ')[1] ?? 'unknown';

      console.error('[SpeakingController] Multipart field value too long', {
        field,
        method: request.method,
        path: request.originalUrl ?? request.url,
        contentLength,
        contentType,
      });
    }

    response.status(exception.getStatus()).json(payload);
  }

  private getMessage(payload: unknown): string {
    if (!payload || typeof payload !== 'object') {
      return '';
    }

    const message = (payload as { message?: string | string[] }).message;
    if (Array.isArray(message)) {
      return message.join(', ');
    }

    return typeof message === 'string' ? message : '';
  }

  private readHeaderValue(value: unknown): string | undefined {
    if (typeof value === 'string') {
      return value;
    }

    if (Array.isArray(value) && typeof value[0] === 'string') {
      return value[0];
    }

    return undefined;
  }
}

@Controller('speaking')
@UseGuards(AuthGuard, WhitelistGuard)
export class SpeakingController {
  constructor(private readonly speakingService: SpeakingService) {}

  @Post('chat')
  async createSpeakingReply(@Body() dto: CreateSpeakingChatDto) {
    const result = await this.speakingService.createReply(dto);
    return { data: result };
  }

  @Post('chat/audio')
  @UseFilters(SpeakingAudioBadRequestLogFilter)
  @UseInterceptors(
    FileInterceptor('audioFile', {
      limits: {
        fileSize: 2 * 1024 * 1024 * 1024,
        fieldSize: 2 * 1024 * 1024 * 1024,
      },
    }),
  )
  async createSpeakingAudioReply(
    @UploadedFile() audioFile: UploadedAudioFile,
    @Body() body: Record<string, string>,
  ) {
    const result = await this.speakingService.createAudioReply(
      parseSpeakingAudio(audioFile?.buffer, body),
    );

    return { data: result };
  }

  @Post('summarize')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async summarize(
    @Body() dto: SpeakingSummarizeDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.speakingService.summarizeConversation(
      dto.history ?? [],
      req.user.id,
    );
    return { data: result };
  }

  @Post('translate')
  async translate(@Body() dto: SpeakingTranslateDto) {
    const result = await this.speakingService.translateToTraditionalChinese(
      dto.text,
    );
    return { data: result };
  }

  @Post('assistant/chat')
  async assistantChat(
    @Body() dto: SpeakingAssistantChatDto,
    @Req() req?: AuthenticatedRequest,
  ) {
    const result = await this.speakingService.chatAssistant(dto, req?.user?.id);
    return { data: result };
  }

  @Post('assistant/chat/stream')
  async assistantChatStream(
    @Body() dto: SpeakingAssistantChatDto,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const sendEvent = (event: string, data: unknown) => {
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const result = await this.speakingService.chatAssistantStream(
        dto,
        req?.user?.id,
        (event) => {
          if (event.type === 'text_delta') {
            sendEvent('assistant_delta', { delta: event.delta });
          } else if (event.type === 'tool_call') {
            sendEvent('tool_call', event);
          } else {
            sendEvent('tool_result', event);
          }
        },
      );
      sendEvent('result', { data: result });
      sendEvent('done', {});
    } catch (error) {
      const message = error instanceof Error ? error.message : 'AI 回覆失敗';
      sendEvent('error', { message });
    } finally {
      res.end();
    }
  }

  @Post('voice-preview')
  async previewVoice(@Body() dto: SpeakingVoicePreviewDto) {
    const result = await this.speakingService.previewVoice(dto.voice);
    return { data: result };
  }
}
