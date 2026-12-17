import {
  BadRequestException, Body, CanActivate, Controller, Delete, ExecutionContext, ForbiddenException, Get, Headers, HttpCode, Injectable, Logger, Param,
  ParseIntPipe, Post, Put, Query,
  Req, Res, UnauthorizedException, UseGuards, UsePipes, ValidationPipe,
} from '@nestjs/common';
import { EaDb } from '../email-agent/ea-db';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min,
} from 'class-validator';
import { Request, Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ProductGuard, Product } from '../../common/guards/product.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { CodCap, CodCapabilityGuard } from '../cod/cod-capabilities';
import { parseWebhook, signatureValid } from './wa-cloud-api';
import { decryptWaSecret } from './wa-secrets';
import { WaStore, isLive } from './wa-store';
import { WaEngine } from './wa-engine.service';
import { WaAdminService } from './wa-admin.service';
import { WaOrdersService } from './wa-orders.service';
import { ApprovalFilter, WaApprovalService } from './wa-approval.service';
import { WA_ASSISTANT_TYPES, WA_MODELS, WaAssistantType } from '../../database/migrations-whatsapp-agent';
import { WA_AI_PLANS, WA_AI_TOPUP } from './wa-packages';

/** Meta's webhook. Public; every POST must be signed with the seller's own app secret. */
@Controller('whatsapp/webhook')
export class WaWebhookController {
  private readonly logger = new Logger(WaWebhookController.name);

  constructor(private store: WaStore, private engine: WaEngine) {}

  /** Registration handshake: echo the challenge when the verify token belongs to a seller (or the platform). */
  @Get()
  async verify(@Query('hub.mode') mode: string, @Query('hub.verify_token') token: string, @Query('hub.challenge') challenge: string, @Res() res: Response) {
    const platform = process.env.WHATSAPP_VERIFY_TOKEN;
    const known = mode === 'subscribe' && !!token && ((platform && token === platform) || (await this.store.verifyTokenKnown(token)));
    if (!known) return res.status(403).send('Forbidden');
    return res.status(200).type('text/plain').send(String(challenge ?? ''));
  }

  @Post()
  @HttpCode(200)
  async receive(@Req() req: Request & { rawBody?: Buffer }, @Headers('x-hub-signature-256') signature?: string) {
    const changes = parseWebhook(req.body);
    let accepted = 0;
    for (const change of changes) {
      const account = await this.store.accountByPhoneNumberId(change.phoneNumberId);
      // A number nobody connected: acknowledge so Meta stops retrying, store nothing
      if (!account) continue;
      const secret = decryptWaSecret(account.app_secret_enc) || process.env.WHATSAPP_APP_SECRET;
      if (!signatureValid(req.rawBody, signature, secret)) {
        this.logger.warn(`Rejected an unsigned or wrongly signed webhook for tenant ${account.tenant_id}`);
        throw new UnauthorizedException('Bad signature');
      }
      // Waiting for KadeHub's approval, rejected or suspended: acknowledge, store nothing
      if (!isLive(account)) continue;
      await this.engine.ingest(account, change);
      accepted++;
    }
    return { ok: true, accepted };
  }
}

/** ?account=<id>: which of the business's numbers; left out, the first one. */
function accountParam(raw?: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new BadRequestException('account must be a number id');
  return id;
}

class SettingsDto {
  @IsOptional() @IsString() @MaxLength(100) label?: string;
  @IsOptional() @IsIn([...WA_ASSISTANT_TYPES]) assistant_type?: WaAssistantType;
  @IsOptional() @IsBoolean() ai_enabled?: boolean;
  @IsOptional() @IsIn(['approve', 'auto']) reply_mode?: 'approve' | 'auto';
  @IsOptional() @IsString() @MaxLength(6000) business_notes?: string;
  @IsOptional() @IsString() @MaxLength(4000) ai_instructions?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(3) @IsIn(['si', 'en', 'ta'], { each: true }) languages?: string[];
  @IsOptional() @IsIn(['si', 'en', 'ta']) first_language?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(100000) delivery_charge?: number;
}

class ConnectDto {
  @IsString() @Matches(/^\d{5,30}$/, { message: 'Phone number ID is digits only' }) phone_number_id: string;
  @IsString() @Matches(/^\d{5,30}$/, { message: 'WhatsApp Business Account ID is digits only' }) waba_id: string;
  /** Empty keeps the saved one. */
  @IsString() @MaxLength(1000) access_token: string;
  @IsString() @MaxLength(200) app_secret: string;
}

class AddNumberDto {
  @IsOptional() @IsString() @MaxLength(100) label?: string;
  @IsIn([...WA_ASSISTANT_TYPES]) assistant_type: WaAssistantType;
}

class ReplyDto {
  @IsString() @IsNotEmpty() @MaxLength(4096) body: string;
}
class ApproveReplyDto {
  @IsOptional() @IsString() @MaxLength(4096) body?: string;
}
class HandlerDto {
  @IsIn(['ai', 'human']) handler: 'ai' | 'human';
}
class RejectDto {
  @IsString() @IsNotEmpty() @MaxLength(500) reason: string;
}

/** The seller's WhatsApp dashboard inside KadeHub COD. */
@Controller('cod/whatsapp')
@UseGuards(JwtAuthGuard, ProductGuard, CodCapabilityGuard)
@Product('cod')
@CodCap('whatsapp')
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
export class WaDashboardController {
  constructor(private admin: WaAdminService, private orders: WaOrdersService) {}

  @Get('overview') overview(@CurrentUser() u: any) { return this.admin.overview(u.tenant_id); }

  // Inbox
  @Get('chats') chats(@CurrentUser() u: any, @Query('filter') filter = 'all', @Query('q') q = '', @Query('account') account?: string) {
    return this.admin.chats(u.tenant_id, filter, q, accountParam(account));
  }
  @Get('chats/:id') chat(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number) { return this.admin.chat(u.tenant_id, id); }
  @Post('chats/:id/reply') reply(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number, @Body() b: ReplyDto) { return this.admin.staffReply(u, id, b.body); }
  @Post('chats/:id/handler') handler(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number, @Body() b: HandlerDto) { return this.admin.setHandler(u.tenant_id, id, b.handler); }
  @Post('chats/:id/resolve') resolve(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number) { return this.admin.resolveAttention(u.tenant_id, id); }
  @Post('messages/:id/approve') approveReply(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number, @Body() b: ApproveReplyDto) { return this.admin.approveReply(u, id, b.body); }
  @Post('messages/:id/discard') discard(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number) { return this.admin.discardReply(u.tenant_id, id); }
  @Post('messages/:id/retry') retry(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number) { return this.admin.retrySend(u.tenant_id, id); }

  // Order requests: approving creates a COD order, so it needs orders_create too
  @Get('orders') orderRequests(@CurrentUser() u: any, @Query('status') status = 'open') { return this.orders.list(u.tenant_id, status); }
  @Post('orders/:id/approve') @CodCap('orders_create') approveOrder(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number) { return this.orders.approve(u, id); }
  @Post('orders/:id/reject') @CodCap('orders_create') rejectOrder(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number, @Body() b: RejectDto) { return this.orders.reject(u, id, b.reason); }

  // Settings, connection and numbers: the owner only. ?account=<id> picks the number.
  @Get('settings') @CodCap('whatsapp_settings') settings(@CurrentUser() u: any, @Query('account') account?: string) {
    return this.admin.settings(u.tenant_id, accountParam(account));
  }
  @Put('settings') @CodCap('whatsapp_settings') saveSettings(@CurrentUser() u: any, @Body() b: SettingsDto, @Query('account') account?: string) {
    return this.admin.saveSettings(u.tenant_id, b, accountParam(account));
  }
  @Post('connect') @CodCap('whatsapp_settings') connect(@CurrentUser() u: any, @Body() b: ConnectDto, @Query('account') account?: string) {
    return this.admin.connect(u.tenant_id, b, accountParam(account));
  }
  @Post('disconnect') @CodCap('whatsapp_settings') disconnect(@CurrentUser() u: any, @Query('account') account?: string) {
    return this.admin.disconnect(u.tenant_id, accountParam(account));
  }
  @Post('numbers') @CodCap('whatsapp_settings') addNumber(@CurrentUser() u: any, @Body() b: AddNumberDto) { return this.admin.addNumber(u.tenant_id, b); }
  @Delete('numbers/:id') @CodCap('whatsapp_settings') removeNumber(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number) {
    return this.admin.removeNumber(u.tenant_id, id);
  }
}

/** Super admins only, re-checked against the database (a disabled or demoted admin's token stops working). */
@Injectable()
export class WaSuperAdminGuard implements CanActivate {
  constructor(private db: EaDb) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context.switchToHttp().getRequest();
    if (user?.role !== 'SUPER_ADMIN') throw new ForbiddenException('Super admin only');
    const [row] = await this.db.rows(`SELECT role, disabled_at FROM ${this.db.userTable} WHERE id = ?`, [user.sub]);
    if (!row || row.role !== 'SUPER_ADMIN' || row.disabled_at) throw new ForbiddenException('Super admin only');
    return true;
  }
}

/** The business's AI limits; only KadeHub sets them (KadeHub pays for Claude). */
class AiLimitsDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(10000) monthly_budget_usd?: number;
  @IsOptional() @IsIn(['low', 'medium', 'high']) effort?: 'low' | 'medium' | 'high';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) max_replies_per_hour?: number;
  @IsOptional() @IsIn([...WA_MODELS]) model?: string;
}
class NoteDto {
  @IsString() @IsNotEmpty() @MaxLength(500) note: string;
}
class GrantPackageDto {
  @IsIn([...WA_AI_PLANS.map(p => p.slug), WA_AI_TOPUP.slug]) slug: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(12) months?: number;
}

/** KadeHub's review queue: every WhatsApp number (a business can have several) is approved here before it goes live. :id is the number's id. */
@Controller('super-admin/whatsapp')
@UseGuards(JwtAuthGuard, WaSuperAdminGuard)
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
export class WaSuperAdminController {
  constructor(private approvals: WaApprovalService) {}

  @Get('requests') list(@Query('status') status = 'pending') {
    const filter: ApprovalFilter = (['pending', 'approved', 'rejected', 'suspended', 'all'] as const).includes(status as ApprovalFilter) ? (status as ApprovalFilter) : 'pending';
    return this.approvals.list(filter);
  }
  @Get('pending-count') pendingCount() { return this.approvals.pendingCount(); }
  @Post(':id/approve') approve(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number, @Body() b: AiLimitsDto) { return this.approvals.approve(u, id, b); }
  @Post(':id/reject') reject(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number, @Body() b: NoteDto) { return this.approvals.reject(u, id, b.note); }
  @Post(':id/suspend') suspend(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number, @Body() b: NoteDto) { return this.approvals.suspend(u, id, b.note); }
  @Post(':id/ai-limits') aiLimits(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number, @Body() b: AiLimitsDto) { return this.approvals.setAiLimits(u, id, b); }
  /** Give a number an AI package or extra replies paid outside the checkout (or as goodwill). */
  @Post(':id/ai-package') aiPackage(@CurrentUser() u: any, @Param('id', ParseIntPipe) id: number, @Body() b: GrantPackageDto) {
    return this.approvals.grantPackage(u, id, b.slug, b.months);
  }
}
