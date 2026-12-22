import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Optional,
  Param,
  Post,
  Req,
  UploadedFiles,
  UnsupportedMediaTypeException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import {
  OcrCreateOssJobRequestSchema,
  OcrUploadGrantRequestSchema,
  type OcrCreateOssJobRequest,
  type OcrUploadGrantRequest,
} from '@maimai-score-hub/shared';
import type { Request } from 'express';
import sharp from 'sharp';

import { ExternalApiCompat } from '../../common/decorators/external-api-compat.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import { MetricsService } from '../../modules/observability/services/metrics.service';
import { OcrService } from '../../modules/ocr/services/ocr.service';

const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const OCR_UPLOAD_INTERCEPTOR = FilesInterceptor('images', MAX_IMAGES, {
  limits: { fileSize: MAX_IMAGE_BYTES, files: MAX_IMAGES },
  fileFilter: (_request, file, callback) => {
    const allowed = ALLOWED_IMAGE_TYPES.has(file.mimetype);
    callback(
      allowed
        ? null
        : new UnsupportedMediaTypeException(
            'Only JPEG, PNG and WebP images are accepted',
          ),
      allowed,
    );
  },
});

type AuthedRequest = Request & {
  user?: { sub?: string };
};

@Controller('me/ocr')
@UseGuards(AuthGuard)
export class MeOcrController {
  private readonly logger = new Logger(MeOcrController.name);

  constructor(
    private readonly ocr: OcrService,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  @Post('upload-grants')
  @HttpCode(200)
  async issueUploadGrants(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(OcrUploadGrantRequestSchema))
    body: OcrUploadGrantRequest,
  ) {
    const userId = req.user?.sub ?? 'unknown';
    return this.ocr.issueUploadGrants(userId, body);
  }

  @Post('jobs/from-oss')
  @HttpCode(202)
  async createJobFromOss(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(OcrCreateOssJobRequestSchema))
    body: OcrCreateOssJobRequest,
  ) {
    const userId = req.user?.sub ?? 'unknown';
    return this.ocr.createJobFromOss(userId, body);
  }

  @ExternalApiCompat({
    consumers: ['Node scripts'],
    notes: 'Multipart async OCR upload; keep 202 and job response compatible',
  })
  @Post('jobs')
  @HttpCode(202)
  @UseInterceptors(OCR_UPLOAD_INTERCEPTOR)
  async createJob(
    @Req() req: AuthedRequest,
    @UploadedFiles() files: Express.Multer.File[] | undefined,
  ) {
    const validated = await this.validateFiles(files);
    const userId = req.user?.sub ?? 'unknown';
    const startedAt = Date.now();
    try {
      return await this.ocr.createJob(userId, validated);
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const errorClass = error instanceof Error ? error.name : 'UnknownError';
      this.metrics?.recordJobTerminal({
        kind: 'ocr',
        type: 'recognize',
        status: 'failed',
        errorClass,
        durationSeconds: durationMs / 1000,
      });
      this.logger.log({
        event: 'ocr_recognition_usage',
        requestCount: 1,
        imageCount: validated.length,
        recognizedCount: 0,
        outcome: 'failed',
        userId,
        durationMs,
        errorClass,
      });
      throw error;
    }
  }

  @ExternalApiCompat({
    consumers: ['Node scripts'],
  })
  @Get('jobs/:jobId')
  async getJob(@Req() req: AuthedRequest, @Param('jobId') jobId: string) {
    const userId = req.user?.sub ?? 'unknown';
    return this.ocr.getJob(userId, jobId);
  }

  @ExternalApiCompat({
    consumers: ['Dart/Flutter App'],
    stability: 'legacy',
    notes:
      'Legacy synchronous multipart OCR endpoint actively used by Dart/Flutter clients; do not remove without migration notice',
  })
  @Post('recognize')
  @HttpCode(200)
  @UseInterceptors(OCR_UPLOAD_INTERCEPTOR)
  async recognize(
    @Req() req: AuthedRequest,
    @UploadedFiles() files: Express.Multer.File[] | undefined,
  ) {
    const validated = await this.validateFiles(files);
    const userId = req.user?.sub ?? 'unknown';
    const startedAt = Date.now();
    try {
      const result = await this.ocr.recognize(validated, userId);
      const durationMs = Date.now() - startedAt;
      this.metrics?.recordJobTerminal({
        kind: 'ocr',
        type: 'recognize',
        status: 'completed',
        durationSeconds: durationMs / 1000,
      });
      this.logger.log({
        event: 'ocr_recognition_usage',
        requestCount: 1,
        imageCount: validated.length,
        recognizedCount: result.results.filter((item) => item.status === 'ok')
          .length,
        outcome: 'success',
        userId,
        durationMs,
      });
      return result;
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const errorClass = error instanceof Error ? error.name : 'UnknownError';
      this.metrics?.recordJobTerminal({
        kind: 'ocr',
        type: 'recognize',
        status: 'failed',
        errorClass,
        durationSeconds: durationMs / 1000,
      });
      this.logger.log({
        event: 'ocr_recognition_usage',
        requestCount: 1,
        imageCount: validated.length,
        recognizedCount: 0,
        outcome: 'failed',
        userId,
        durationMs,
        errorClass,
      });
      throw error;
    }
  }

  private async validateFiles(
    files: Express.Multer.File[] | undefined,
  ): Promise<Express.Multer.File[]> {
    if (!files?.length) {
      throw new BadRequestException('At least one image is required');
    }
    await Promise.all(
      files.map(async (file) => {
        try {
          const metadata = await sharp(file.buffer, {
            limitInputPixels: 40_000_000,
          }).metadata();
          if (!metadata.width || !metadata.height) {
            throw new Error('missing dimensions');
          }
        } catch {
          throw new BadRequestException(
            `${file.originalname}: invalid image or pixel limit exceeded`,
          );
        }
      }),
    );
    return files;
  }
}
