import type { InstanceConnectionStatus } from '@prisma/client';

export function shouldPersistConnectionStatus(
  persisted: InstanceConnectionStatus | undefined,
  next: InstanceConnectionStatus,
  eventOrder: number,
  latestEventOrder: number,
): boolean {
  return eventOrder === latestEventOrder && next !== persisted;
}
