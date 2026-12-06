import { wa } from '@api/types/wa.types';

export const status: Record<number, wa.StatusMessage> = {
  0: 'ERROR',
  1: 'PENDING',
  2: 'SERVER_ACK',
  3: 'DELIVERY_ACK',
  4: 'READ',
  5: 'PLAYED',
};

export function getMessageUpdateStatus(update: { status?: number | null }): wa.StatusMessage | undefined {
  return typeof update.status === 'number' ? status[update.status] : undefined;
}
