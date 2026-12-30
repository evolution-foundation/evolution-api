import { proto, WAPresence } from 'baileys';

export class Quoted {
  key: proto.IMessageKey;
  message: proto.IMessage;
}

export class LinkPreviewCard {
  title: string;
  description?: string;
  // picture of the card: a url or a base64 string (jpeg/png)
  thumbnailUrl?: string;
  thumbnailBase64?: string;
  // shown as the card's address; defaults to the first link in the text
  canonicalUrl?: string;
}

export class Options {
  delay?: number;
  presence?: WAPresence;
  quoted?: Quoted;
  linkPreview?: boolean | LinkPreviewCard;
  encoding?: boolean;
  mentionsEveryOne?: boolean;
  /** @deprecated use `mentionsEveryOne` instead. Kept for backward compatibility; will be removed in a future release. */
  everyOne?: boolean;
  mentioned?: string[];
  webhookUrl?: string;
  messageId?: string;
}

export class MediaMessage {
  mediatype: MediaType;
  mimetype?: string;
  caption?: string;
  // for document
  fileName?: string;
  // url or base64
  media: string;
  gifPlayback?: boolean | string;
  gifAttribution?: number | string;
}

export class StatusMessage {
  type: string;
  content: string;
  statusJidList?: string[];
  allContacts?: boolean;
  caption?: string;
  backgroundColor?: string;
  font?: number;
}

export class Metadata {
  number: string;
  delay?: number;
  quoted?: Quoted;
  linkPreview?: boolean | LinkPreviewCard;
  mentionsEveryOne?: boolean;
  /** @deprecated use `mentionsEveryOne` instead. Kept for backward compatibility; will be removed in a future release. */
  everyOne?: boolean;
  mentioned?: string[];
  encoding?: boolean;
  notConvertSticker?: boolean;
  messageId?: string;
}

export class SendTextDto extends Metadata {
  text: string;
}
export class SendPresence extends Metadata {
  text: string;
}

export class SendStatusDto extends Metadata {
  type: string;
  content: string;
  statusJidList?: string[];
  allContacts?: boolean;
  caption?: string;
  backgroundColor?: string;
  font?: number;
}

export class SendPollDto extends Metadata {
  name: string;
  selectableCount: number;
  values: string[];
  messageSecret?: Uint8Array;
}

export type MediaType = 'image' | 'document' | 'video' | 'audio' | 'ptv';

export class SendMediaDto extends Metadata {
  mediatype: MediaType;
  mimetype?: string;
  caption?: string;
  // for document
  fileName?: string;
  // url or base64
  media: string;
  gifPlayback?: boolean | string;
  gifAttribution?: number | string;
}

export class SendPtvDto extends Metadata {
  video: string;
}

export class SendStickerDto extends Metadata {
  sticker: string;
}

export class SendAudioDto extends Metadata {
  audio: string;
}

export type TypeButton = 'reply' | 'copy' | 'url' | 'call' | 'pix';

export type KeyType = 'phone' | 'email' | 'cpf' | 'cnpj' | 'random';

export class Button {
  type: TypeButton;
  displayText?: string;
  id?: string;
  url?: string;
  copyCode?: string;
  phoneNumber?: string;
  currency?: string;
  name?: string;
  keyType?: KeyType;
  key?: string;
}

export class SendButtonsDto extends Metadata {
  thumbnailUrl?: string;
  title: string;
  description?: string;
  footer?: string;
  buttons: Button[];
}

export class SendLocationDto extends Metadata {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}

class Row {
  title: string;
  description: string;
  rowId: string;
}
class Section {
  title: string;
  rows: Row[];
}
export class SendListDto extends Metadata {
  title: string;
  description?: string;
  footerText?: string;
  buttonText: string;
  sections: Section[];
}

export class ContactMessage {
  fullName: string;
  wuid: string;
  phoneNumber: string;
  organization?: string;
  email?: string;
  url?: string;
}

export class SendTemplateDto extends Metadata {
  name: string;
  language: string;
  components: any;
  webhookUrl?: string;
}
export class SendContactDto extends Metadata {
  contact: ContactMessage[];
}

export class SendPollVoteDto {
  key: proto.IMessageKey;
  options: string[];
  jidMode?: 'auto' | 'lid' | 'pn';
}

export class SendEventResponseDto {
  key: proto.IMessageKey;
  response: 'going' | 'maybe' | 'not_going';
  extraGuestCount?: number;
  jidMode?: 'auto' | 'lid' | 'pn';
}

export class SendReactionDto {
  key: proto.IMessageKey;
  reaction: string;
}

export class CarouselCard {
  title?: string;
  body: string;
  footer?: string;
  imageUrl?: string;
  buttons: Button[];
}

export class SendCarouselDto extends Metadata {
  body: string;
  cards: CarouselCard[];
}

export class SendProductDto extends Metadata {
  /** WhatsApp internal product id (from /business/getCatalog `id`) */
  productId: string;
  /** Business owner JID — `<phone>@s.whatsapp.net` of the catalog owner */
  businessOwnerJid: string;
  /** Product image — URL or base64 */
  productImage: string;
  /** Merchant-side retailer id (e.g. `BD3`). Optional. */
  retailerId?: string;
  /** Product title shown to recipients as a fallback. */
  title?: string;
  /** Product description shown as a fallback. */
  description?: string;
  /** ISO 4217 currency code (e.g. `ILS`, `USD`). Defaults to `USD`. */
  currencyCode?: string;
  /** Price × 1000 (e.g. 5500 ILS → `5500000`). */
  priceAmount1000?: number;
  /** Product landing URL. Optional. */
  url?: string;
  /** How many images the product has in the catalog. Defaults to 1. */
  productImageCount?: number;
  /** Optional caption sent alongside the product card. */
  caption?: string;
}
