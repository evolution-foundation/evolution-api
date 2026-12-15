import { PrismaRepository } from '@api/repository/repository.service';
import { WAMonitoringService } from '@api/services/monitor.service';
import { Integration } from '@api/types/wa.types';
import { Logger } from '@config/logger.config';
import axios from 'axios';

import { ChannelController, ChannelControllerInterface } from '../channel.controller';

export class MetaController extends ChannelController implements ChannelControllerInterface {
  private readonly logger = new Logger('MetaController');
  // An instance row may have no integration stored; the Meta channel still matches it by number.
  protected readonly channelIntegrations: (string | null)[] = [Integration.WHATSAPP_BUSINESS, null];

  constructor(prismaRepository: PrismaRepository, waMonitor: WAMonitoringService) {
    super(prismaRepository, waMonitor);
  }

  integrationEnabled: boolean;

  public async receiveWebhook(data: any) {
    if (data?.object === 'whatsapp_business_account') {
      // Answered at once: Meta redelivers the whole batch on a slow or non-2xx answer.
      this.receiveBatch(data).catch((error) =>
        this.logger.error(['WebhookService -> receiveWebhookMeta -> batch not processed', error?.toString()]),
      );
    }

    return {
      status: 'success',
    };
  }

  public async receiveBatch(data: any) {
    for (const entry of data.entry ?? []) {
      for (const change of entry.changes ?? []) {
        try {
          await this.receiveChange(data, entry, change);
        } catch (error) {
          this.logger.error(['WebhookService -> receiveWebhookMeta -> change not processed', error?.toString()]);
        }
      }
    }
  }

  private async receiveChange(data: any, entry: any, change: any) {
    if (change.field === 'message_template_status_update') {
      const template = await this.prismaRepository.template.findFirst({
        where: { templateId: `${change.value?.message_template_id}` },
      });

      if (!template) {
        console.log('template not found');
        return;
      }

      const { webhookUrl } = template;

      await axios.post(webhookUrl, change.value, {
        headers: {
          'Content-Type': 'application/json',
        },
      });
      return;
    }

    const numberId = change.value?.metadata?.phone_number_id;

    if (!numberId) {
      this.logger.error('WebhookService -> receiveWebhookMeta -> numberId not found');
      return;
    }

    const instance = await this.prismaRepository.instance.findFirst({
      where: { number: numberId, OR: this.channelIntegrations.map((integration) => ({ integration })) },
    });

    if (!instance) {
      this.logger.error('WebhookService -> receiveWebhookMeta -> instance not found');
      return;
    }

    const channel = this.waMonitor.waInstances[instance.name];
    if (!channel) {
      this.logger.error(`WebhookService -> receiveWebhookMeta -> instance ${instance.name} not loaded`);
      return;
    }

    await channel.connectToWhatsapp({ ...data, entry: [{ ...entry, changes: [change] }] });
  }
}
