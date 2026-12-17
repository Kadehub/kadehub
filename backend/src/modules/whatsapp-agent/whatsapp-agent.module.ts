import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { EaDb } from '../email-agent/ea-db';
import { AnthropicGateway } from '../email-agent/ai.service';
import { CodModule } from '../cod/cod.module';
import { CodCapabilityGuard } from '../cod/cod-capabilities';
import { WaStore } from './wa-store';
import { WaJobs } from './wa-jobs';
import { WA_AI_GATEWAY, WaEngine } from './wa-engine.service';
import { WaAdminService } from './wa-admin.service';
import { WaOrdersService } from './wa-orders.service';
import { WaWorker } from './wa-worker.service';
import { WaDashboardController, WaSuperAdminController, WaSuperAdminGuard, WaWebhookController } from './wa.controller';
import { WaApprovalService } from './wa-approval.service';
import { WaNotifier } from './wa-notifier';
import { WaPlans } from './wa-plans';
import { EmailService } from '../../common/email.service';

/**
 * KadeHub COD WhatsApp AI assistant: each seller connects their own WhatsApp Business number (their own Meta app);
 * Claude answers customers from the seller's catalogue, fills a cart and collects delivery details, and every
 * order is approved by a person before it becomes a COD order. A KadeHub super admin approves each business's
 * number before it goes live. See docs/WHATSAPP_AGENT.md.
 */
@Module({
  imports: [CodModule],
  controllers: [WaWebhookController, WaDashboardController, WaSuperAdminController],
  providers: [
    { provide: EaDb, useFactory: (ds: DataSource) => new EaDb(ds), inject: [DataSource] },
    { provide: WA_AI_GATEWAY, useClass: AnthropicGateway },
    WaStore, WaJobs, WaEngine, WaAdminService, WaOrdersService, WaWorker, CodCapabilityGuard,
    EmailService, WaNotifier, WaPlans, WaApprovalService, WaSuperAdminGuard,
  ],
})
export class WhatsappAgentModule {}
