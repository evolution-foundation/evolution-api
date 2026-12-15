import { InstanceDto } from '@api/dto/instance.dto';
import {
  SendAudioDto,
  SendButtonsDto,
  SendCarouselDto,
  SendContactDto,
  SendEventResponseDto,
  SendListDto,
  SendLocationDto,
  SendMediaDto,
  SendPollDto,
  SendPollVoteDto,
  SendProductDto,
  SendPtvDto,
  SendReactionDto,
  SendStatusDto,
  SendStickerDto,
  SendTemplateDto,
  SendTextDto,
} from '@api/dto/sendMessage.dto';
import { WAMonitoringService } from '@api/services/monitor.service';
import { Integration } from '@api/types/wa.types';
import { BadRequestException, InternalServerErrorException } from '@exceptions';
import { isBase64, isURL } from 'class-validator';
import emojiRegex from 'emoji-regex';

import { isMissingCloudApiSendResponse, validateCloudApiSendResult } from './cloudApiSendResult';

const regex = emojiRegex();

function isEmoji(str: string) {
  if (str === '') return true;

  const match = str.match(regex);
  return match?.length === 1 && match[0] === str;
}

export class SendMessageController {
  constructor(private readonly waMonitor: WAMonitoringService) {}

  private async send(instanceName: string, execute: (instance: any) => Promise<any>) {
    const instance = this.waMonitor.waInstances[instanceName];
    if (instance.integration !== Integration.WHATSAPP_BUSINESS) {
      return execute(instance);
    }

    const result = await execute(instance).catch((error) => {
      // The send service wraps an absent provider response in a BadRequestException.
      if (isMissingCloudApiSendResponse(error)) return undefined;
      throw error;
    });

    return validateCloudApiSendResult(result, (status, detail) => {
      if (status === 400) throw new BadRequestException(detail);
      throw new InternalServerErrorException(detail);
    });
  }

  public async sendTemplate({ instanceName }: InstanceDto, data: SendTemplateDto) {
    return this.send(instanceName, (instance) => instance.templateMessage(data));
  }

  public async sendText({ instanceName }: InstanceDto, data: SendTextDto) {
    return this.send(instanceName, (instance) => instance.textMessage(data));
  }

  public async sendMedia({ instanceName }: InstanceDto, data: SendMediaDto, file?: any) {
    if (isBase64(data?.media) && !data?.fileName && data?.mediatype === 'document') {
      throw new BadRequestException('For base64 the file name must be informed.');
    }

    if (file || isURL(data?.media) || isBase64(data?.media)) {
      return this.send(instanceName, (instance) => instance.mediaMessage(data, file));
    }
    throw new BadRequestException('Owned media must be a url or base64');
  }

  public async sendPtv({ instanceName }: InstanceDto, data: SendPtvDto, file?: any) {
    if (file || isURL(data?.video) || isBase64(data?.video)) {
      return this.send(instanceName, (instance) => instance.ptvMessage(data, file));
    }
    throw new BadRequestException('Owned media must be a url or base64');
  }

  public async sendSticker({ instanceName }: InstanceDto, data: SendStickerDto, file?: any) {
    if (file || isURL(data.sticker) || isBase64(data.sticker)) {
      return this.send(instanceName, (instance) => instance.mediaSticker(data, file));
    }
    throw new BadRequestException('Owned media must be a url or base64');
  }

  public async sendWhatsAppAudio({ instanceName }: InstanceDto, data: SendAudioDto, file?: any) {
    if (file?.buffer || isURL(data.audio) || isBase64(data.audio)) {
      // Si file existe y tiene buffer, o si es una URL o Base64, continúa
      return this.send(instanceName, (instance) => instance.audioWhatsapp(data, file));
    } else {
      console.error('El archivo no tiene buffer o el audio no es una URL o Base64 válida');
      throw new BadRequestException('Owned media must be a url, base64, or valid file with buffer');
    }
  }

  public async sendButtons({ instanceName }: InstanceDto, data: SendButtonsDto) {
    return this.send(instanceName, (instance) => instance.buttonMessage(data));
  }

  public async sendLocation({ instanceName }: InstanceDto, data: SendLocationDto) {
    return this.send(instanceName, (instance) => instance.locationMessage(data));
  }

  public async sendList({ instanceName }: InstanceDto, data: SendListDto) {
    return this.send(instanceName, (instance) => instance.listMessage(data));
  }

  public async sendCarousel({ instanceName }: InstanceDto, data: SendCarouselDto) {
    return this.send(instanceName, (instance) => instance.carouselMessage(data));
  }

  public async sendContact({ instanceName }: InstanceDto, data: SendContactDto) {
    return this.send(instanceName, (instance) => instance.contactMessage(data));
  }

  public async sendPollVote({ instanceName }: InstanceDto, data: SendPollVoteDto) {
    return await this.waMonitor.waInstances[instanceName].pollVoteMessage(data);
  }

  public async sendEventResponse({ instanceName }: InstanceDto, data: SendEventResponseDto) {
    return await this.waMonitor.waInstances[instanceName].eventResponseMessage(data);
  }

  public async sendReaction({ instanceName }: InstanceDto, data: SendReactionDto) {
    if (!isEmoji(data.reaction)) {
      throw new BadRequestException('Reaction must be a single emoji or empty string');
    }
    return this.send(instanceName, (instance) => instance.reactionMessage(data));
  }

  public async sendPoll({ instanceName }: InstanceDto, data: SendPollDto) {
    return this.send(instanceName, (instance) => instance.pollMessage(data));
  }

  public async sendProduct({ instanceName }: InstanceDto, data: SendProductDto) {
    if (!isURL(data?.productImage) && !isBase64(data?.productImage)) {
      throw new BadRequestException('productImage must be a URL or base64 string');
    }
    return await this.waMonitor.waInstances[instanceName].productMessage(data);
  }

  public async sendStatus({ instanceName }: InstanceDto, data: SendStatusDto, file?: any) {
    return this.send(instanceName, (instance) => instance.statusMessage(data, file));
  }
}
