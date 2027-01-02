import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  BindCabinetQrBodySchema,
  DivingFishTokenBodySchema,
  SetAccountPasswordBodySchema,
  UpdateProfileBodySchema,
  type BindCabinetQrBody,
  type DivingFishTokenBody,
  type SetAccountPasswordBody,
  type UpdateProfileBody,
} from '@maimai-score-hub/shared';
import type { Request, Response } from 'express';

import { AccountDeletionService } from '../../modules/users/services/account-deletion.service';
import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import { DisallowQqBotActorGuard } from '../../modules/auth/guards/disallow-qq-bot-actor.guard';
import { AuthSessionService } from '../../modules/auth/services/auth-session.service';
import { CabinetService } from '../../modules/users/services/cabinet.service';
import { UsersService } from '../../modules/users/services/users.service';
import { ExternalApiCompat } from '../../common/decorators/external-api-compat.decorator';
import {
  classifyQrScanErrorCode,
  formatSdgbUserError,
} from '../../common/errors/user-error-messages';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { getImportToken } from '../../common/prober/diving-fish/api';
import {
  isValidProberImportToken,
  ProberExportService,
} from '../../modules/prober-export/services/prober-export.service';
import type { ProberExportProvider } from '../../common/pg/schema';
import { QrLoginService } from '../../modules/auth/services/qr-login.service';
import { AutoUpdateV2EventsBus } from '../../modules/auto-update-v2/services/auto-update-v2-events.bus';
import { MetricsService } from '../../modules/observability/services/metrics.service';

type AuthedRequest = Request & { userId?: string };

function extractUserId(req: AuthedRequest): string | undefined {
  const typed = req as unknown as {
    user?: { sub?: unknown };
    userId?: unknown;
  };
  const candidate = typed.user?.sub ?? typed.userId;
  return typeof candidate === 'string' ? candidate : undefined;
}

function extractSessionId(req: AuthedRequest): string | undefined {
  const typed = req as unknown as { user?: { sid?: unknown } };
  return typeof typed.user?.sid === 'string' ? typed.user.sid : undefined;
}

function toSafeProfile(user: Record<string, unknown>) {
  const {
    divingFishImportToken,
    lxnsImportToken,
    cabinetUserId,
    passwordHash,
    ...rest
  } = user;
  return {
    ...rest,
    id: String(user._id ?? user.id),
    hasDivingFishImportToken: !!divingFishImportToken,
    hasLxnsImportToken: !!lxnsImportToken,
    hasCabinetUserId: cabinetUserId !== null && cabinetUserId !== undefined,
    hasPassword: !!passwordHash,
    autoUpdate: !!user.autoUpdate,
  };
}

@Controller('me')
@UseGuards(AuthGuard)
export class MeController {
  constructor(
    private readonly users: UsersService,
    private readonly cabinet: CabinetService,
    private readonly accountDeletion: AccountDeletionService,
    private readonly proberExports: ProberExportService,
    private readonly qrLogin: QrLoginService,
    private readonly authSessions: AuthSessionService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly au2EventsBus?: AutoUpdateV2EventsBus,
  ) {}

  @ExternalApiCompat({
    consumers: [
      'Airmai (iOS)',
      'rRanker-mobile/1.0',
      'Dart/Flutter App',
      'python-httpx Bot',
      'MaiScore-QQBot/1.0',
      'MarisaBot-maimai-sync/1.0',
    ],
    notes:
      'Airmai sends trailing slash; keep has* flags and profile fields backward-compatible',
  })
  @Get()
  async profile(@Req() req: AuthedRequest) {
    // AuthGuard populates req.user; also allow legacy req.userId
    const userId = extractUserId(req);
    if (!userId) {
      throw new BadRequestException('No user context');
    }
    const user = await this.users.getByIdWithPasswordHash(userId);
    // Never expose actual tokens, passwordHash, or raw cabinetUserId.
    return toSafeProfile(user as unknown as Record<string, unknown>);
  }

  @ExternalApiCompat({
    consumers: ['Airmai (iOS)', 'Dart/Flutter App', 'python-httpx Bot'],
    notes:
      'Airmai sends trailing slash; keep divingFishImportToken/lxnsImportToken/autoUpdate optional fields',
  })
  @Patch()
  async updateProfile(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(UpdateProfileBodySchema))
    body: UpdateProfileBody,
  ) {
    return this.applyProfileUpdate(req, body);
  }

  @Put()
  async updateProfilePut(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(UpdateProfileBodySchema))
    body: UpdateProfileBody,
  ) {
    return this.applyProfileUpdate(req, body);
  }

  private async applyProfileUpdate(
    req: AuthedRequest,
    body: UpdateProfileBody,
  ) {
    const userId = extractUserId(req);
    if (!userId) {
      throw new BadRequestException('No user context');
    }

    const updateInput: Record<string, unknown> = {};

    const normalizeImportToken = (
      raw: string | null | undefined,
    ): string | null => {
      if (raw === null) {
        return null;
      }
      const trimmed = (raw ?? '').trim();
      if (!trimmed) {
        return null;
      }
      if (!isValidProberImportToken(trimmed)) {
        throw new BadRequestException(
          '导入 Token 格式无效，仅支持纯 ASCII 字符',
        );
      }
      return trimmed;
    };

    if (body.divingFishImportToken !== undefined) {
      updateInput.divingFishImportToken = normalizeImportToken(
        body.divingFishImportToken,
      );
    }
    if (body.lxnsImportToken !== undefined) {
      updateInput.lxnsImportToken = normalizeImportToken(body.lxnsImportToken);
    }
    if (body.autoUpdate !== undefined) {
      if (body.autoUpdate) {
        const user = await this.users.getById(userId);
        if (user.cabinetUserId === null || user.cabinetUserId === undefined) {
          throw new BadRequestException('请先绑定二维码再开启自动更新');
        }
      }
      updateInput.autoUpdate = body.autoUpdate;
    }

    await this.users.update(userId, updateInput);
    const updated = await this.users.getByIdWithPasswordHash(userId);
    const resetProviders: ProberExportProvider[] = [];
    if (body.divingFishImportToken !== undefined) {
      resetProviders.push('divingFish');
    }
    if (body.lxnsImportToken !== undefined) {
      resetProviders.push('lxns');
    }
    if (resetProviders.length) {
      await this.proberExports.updateProviderConfiguration({
        friendCode: updated.friendCode,
        ownerUserId: userId,
        resetProviders,
      });
    }
    if (body.autoUpdate !== undefined) {
      void this.au2EventsBus?.publishRosterSync({
        friendCode: updated.friendCode,
        autoUpdate: Boolean(body.autoUpdate),
        atMs: Date.now(),
      });
    }
    return toSafeProfile(updated as unknown as Record<string, unknown>);
  }

  @Put('password')
  @UseGuards(DisallowQqBotActorGuard)
  @HttpCode(200)
  async setPassword(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(SetAccountPasswordBodySchema))
    body: SetAccountPasswordBody,
  ) {
    const userId = extractUserId(req);
    if (!userId) {
      throw new BadRequestException('No user context');
    }

    const updated = await this.users.setAccountPassword(userId, body);
    if (body.newPassword !== undefined) {
      await this.authSessions.revokeOtherSessions(
        userId,
        extractSessionId(req),
      );
    }
    return toSafeProfile(updated as unknown as Record<string, unknown>);
  }

  /**
   * 通过水鱼账户的用户名和密码获取 import token
   * 注意：用户名和密码仅用于一次性获取 token，不会被保存
   * 如果用户已有 import token 则直接返回，不会生成新的
   */
  @Post('prober-tokens/diving-fish')
  @UseGuards(DisallowQqBotActorGuard)
  async getDivingFishToken(
    @Body(new ZodValidationPipe(DivingFishTokenBodySchema))
    body: DivingFishTokenBody,
  ) {
    try {
      return await getImportToken(body.username, body.password);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : '获取 token 失败';
      throw new BadRequestException(message);
    }
  }

  /**
   * Bind a maimai cabinet (sdgb) userId to the current account by scanning
   * the player's physical-card QR. Accepts EITHER:
   *   - JSON  body { qrCode: "SGWCMAID..." }
   *   - multipart/form-data field `image` (PNG/JPG)
   */
  @ExternalApiCompat({
    consumers: ['python-httpx Bot'],
    notes:
      'Accepts JSON { qrCode } or multipart image; keep 201/202/409 semantics',
  })
  @Put('cabinet')
  @HttpCode(201)
  @UseInterceptors(FileInterceptor('image'))
  async bindCabinet(
    @Req() req: AuthedRequest,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() rawBody: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const userId = extractUserId(req);
    if (!userId) {
      throw new BadRequestException('No user context');
    }

    const qrCode = await this.resolveBindQrCode(file, rawBody);

    const user = await this.users.getById(userId);
    if (
      (user as { cabinetUserId?: number | null }).cabinetUserId !== null &&
      (user as { cabinetUserId?: number | null }).cabinetUserId !== undefined
    ) {
      this.metrics?.recordCabinetBind('failed', 'already_bound');
      throw new BadRequestException('该账号已绑定二维码，无法重复绑定');
    }
    let result: Awaited<ReturnType<CabinetService['bindByQr']>>;
    try {
      result = await this.cabinet.bindByQr(user.friendCode, qrCode, userId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.metrics?.recordCabinetBind(
        'failed',
        classifyQrScanErrorCode(message, 'bind_error'),
      );
      throw new BadRequestException(
        formatSdgbUserError(
          null,
          message,
          '二维码绑定失败，请重新获取二维码后重试',
        ),
      );
    }

    if (!result.ok && 'pending' in result) {
      response.status(202);
      return {
        ok: false as const,
        pending: true as const,
        attemptId: result.attemptId,
      };
    }

    if (!result.ok) {
      this.metrics?.recordCabinetBind('failed', 'user_id_mismatch');
      throw new ConflictException({
        error: 'user id not match',
        verification: result.verification,
        matchedRows: result.matchedRows,
        requiredRows: result.requiredRows,
      });
    }

    await this.users.update(userId, { cabinetUserId: result.cabinetUserId });
    this.metrics?.recordCabinetBind('success');
    return { ok: true as const };
  }

  private async resolveBindQrCode(
    file: Express.Multer.File | undefined,
    rawBody: unknown,
  ): Promise<string> {
    let qrFromBody: string | undefined;
    if (!file) {
      const parsed: BindCabinetQrBody = BindCabinetQrBodySchema.parse(
        rawBody ?? {},
      );
      qrFromBody = parsed.qrCode ?? undefined;
    } else {
      const maybe = (rawBody as { qrCode?: unknown } | undefined)?.qrCode;
      if (typeof maybe === 'string' && maybe.length > 0) {
        qrFromBody = maybe;
      }
    }

    let qrCode = qrFromBody;
    if (!qrCode && file) {
      qrCode = (await this.cabinet.decodeQrImage(file.buffer)) ?? undefined;
      if (!qrCode) {
        this.metrics?.recordCabinetBind('failed', 'qr_decode_failed');
        throw new BadRequestException('图片中未识别出二维码');
      }
    }
    if (!qrCode) {
      this.metrics?.recordCabinetBind('failed', 'missing_qr');
      throw new BadRequestException('请粘贴二维码内容或上传二维码图片');
    }
    return qrCode;
  }

  @Get('cabinet/attempts/:attemptId')
  async pollCabinetBinding(
    @Req() req: AuthedRequest,
    @Param('attemptId') attemptId: string,
  ) {
    const userId = extractUserId(req);
    if (!userId) {
      throw new BadRequestException('No user context');
    }
    try {
      return await this.qrLogin.pollCabinetBindingAttempt(attemptId, userId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'attempt not found') {
        throw new NotFoundException({ error: '本次扫码已过期，请重新扫码' });
      }
      throw new BadRequestException(
        formatSdgbUserError(
          null,
          message,
          '二维码绑定失败，请重新获取二维码后重试',
        ),
      );
    }
  }

  /**
   * Unbind the cabinet (sdgb) userId from the current account. Also
   * turns auto-update off (it can't fire without cabinetUserId).
   */
  @Delete('cabinet')
  @UseGuards(DisallowQqBotActorGuard)
  @HttpCode(200)
  async unbindCabinet(@Req() req: AuthedRequest) {
    const userId = extractUserId(req);
    if (!userId) {
      throw new BadRequestException('No user context');
    }
    const user = await this.users.getById(userId);
    if (user.cabinetUserId === null || user.cabinetUserId === undefined) {
      throw new BadRequestException('当前账号未绑定二维码');
    }
    await this.users.update(userId, {
      cabinetUserId: null,
      autoUpdate: false,
    });
    return { ok: true as const };
  }

  @Delete()
  @UseGuards(DisallowQqBotActorGuard)
  @HttpCode(200)
  async deleteMyAccount(@Req() req: AuthedRequest) {
    const userId = extractUserId(req);
    if (!userId) {
      throw new BadRequestException('No user context');
    }
    return this.accountDeletion.deleteAccount(userId);
  }
}
