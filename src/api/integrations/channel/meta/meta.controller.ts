import { PrismaRepository } from '@api/repository/repository.service';
import { WAMonitoringService } from '@api/services/monitor.service';
import { Integration } from '@api/types/wa.types';
import { Logger } from '@config/logger.config';
import axios from 'axios';

import { ChannelController, ChannelControllerInterface } from '../channel.controller';

export class MetaController extends ChannelController implements ChannelControllerInterface {
  private readonly logger = new Logger('MetaController');

  constructor(prismaRepository: PrismaRepository, waMonitor: WAMonitoringService) {
    super(prismaRepository, waMonitor);
  }

  integrationEnabled: boolean;

  // Account webhooks that can mean Meta changed what a number may do: disabled, restricted, banned, flagged...
  private static readonly ACCOUNT_FIELDS = new Set([
    'account_update',
    'account_alerts',
    'account_review_update',
    'phone_number_quality_update',
  ]);

  /**
   * After one of those webhooks, ask Meta about the Cloud API numbers of that WhatsApp Business Account now, instead of
   * at the next check. checkNumberStatus() asks Meta at most once a minute per number, which also bounds what a forged
   * webhook can cause, since this endpoint does not verify Meta's signature.
   */
  private async checkAccountNumbers(businessId: string, field: string) {
    if (!businessId || !MetaController.ACCOUNT_FIELDS.has(field)) {
      return;
    }

    let instances: { name: string }[];
    try {
      instances = await this.prismaRepository.instance.findMany({
        where: { businessId: String(businessId), integration: Integration.WHATSAPP_BUSINESS },
        select: { name: true },
      });
    } catch (error) {
      this.logger.warn(`Could not find the numbers of account ${businessId} after ${field}: ${error}`);
      return;
    }

    // One failed check does not stop the checks of the account's other numbers.
    for (const { name } of instances) {
      const instance = this.waMonitor.waInstances[name];
      if (typeof instance?.checkNumberStatus === 'function') {
        await instance
          .checkNumberStatus()
          .catch((error) => this.logger.warn(`Meta check of ${name} after ${field} failed: ${error}`));
      }
    }
  }

  public async receiveWebhook(data: any) {
    if (data.object === 'whatsapp_business_account') {
      if (data.entry[0]?.changes[0]?.field === 'message_template_status_update') {
        const template = await this.prismaRepository.template.findFirst({
          where: { templateId: `${data.entry[0].changes[0].value.message_template_id}` },
        });

        if (!template) {
          console.log('template not found');
          return;
        }

        const { webhookUrl } = template;

        await axios.post(webhookUrl, data.entry[0].changes[0].value, {
          headers: {
            'Content-Type': 'application/json',
          },
        });
        return;
      }

      data.entry?.forEach(async (entry: any) => {
        // Account webhooks (account_update, account_alerts, phone_number_quality_update...) belong to the WABA, not to
        // a phone number, and carry no metadata: reading it unguarded threw inside this callback, which nothing awaits,
        // so each one ended as an unhandled rejection.
        const change = entry?.changes?.[0];
        const numberId = change?.value?.metadata?.phone_number_id;

        if (!numberId) {
          if (change?.field && change.field !== 'messages') {
            // The field comes from an unauthenticated request: quoted, so it cannot add lines to the log.
            this.logger.verbose(
              `WebhookService -> receiveWebhookMeta -> ${JSON.stringify(String(change.field))} has no phone number`,
            );
            await this.checkAccountNumbers(entry?.id, change.field);
            return {
              status: 'success',
            };
          }

          this.logger.error('WebhookService -> receiveWebhookMeta -> numberId not found');
          return {
            status: 'success',
          };
        }

        const instance = await this.prismaRepository.instance.findFirst({
          where: { number: numberId },
        });

        if (!instance) {
          this.logger.error('WebhookService -> receiveWebhookMeta -> instance not found');
          return {
            status: 'success',
          };
        }

        await this.waMonitor.waInstances[instance.name].connectToWhatsapp(data);

        return {
          status: 'success',
        };
      });
    }

    return {
      status: 'success',
    };
  }
}
