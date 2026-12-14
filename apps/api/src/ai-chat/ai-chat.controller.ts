import { Body, Controller, Logger, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AiChatService } from './ai-chat.service';
import { ChatMessageDto } from './dto/chat-message.dto';
import { SseWriter } from './streaming/sse';

@Controller('cases/:caseId/chat')
export class AiChatController {
  private readonly logger = new Logger(AiChatController.name);

  constructor(private readonly aiChatService: AiChatService) {}

  @Post()
  chat(@Param('caseId') caseId: string, @Body() dto: ChatMessageDto) {
    return this.aiChatService.chat(caseId, dto.message, dto.history);
  }

  /**
   * The same turn as `POST /chat`, streamed as server-sent events (see
   * ChatStreamEvent). A POST rather than Nest's GET-only `@Sse` because the
   * request carries the conversation history. Closing the connection — the
   * user pressing Stop, or leaving — aborts the provider request.
   */
  @Post('stream')
  async stream(
    @Param('caseId') caseId: string,
    @Body() dto: ChatMessageDto,
    @Res() res: Response,
  ): Promise<void> {
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const sse = new SseWriter(res);

    try {
      for await (const event of this.aiChatService.stream(
        caseId,
        dto.message,
        dto.history,
        abort.signal,
      )) {
        sse.send(event.type, event);
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        this.logger.error(`Chat stream failed for case ${caseId}`, err);
        sse.send('error', {
          type: 'error',
          message: 'The AI provider request failed. Please try again.',
        });
      }
    } finally {
      sse.close();
    }
  }
}
