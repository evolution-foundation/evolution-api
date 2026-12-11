type WebhookStatus = {
  id?: unknown;
  status?: unknown;
  message?: unknown;
  errors?: unknown;
};

type CloudApiStatusAction =
  | { type: 'delete'; id: string }
  | { type: 'update'; id: string; status: string; errors: unknown };

export function getCloudApiStatusAction(item: WebhookStatus | null | undefined): CloudApiStatusAction | undefined {
  if (typeof item?.id !== 'string' || !item.id) return;

  if (item.message === null && item.status === undefined) return { type: 'delete', id: item.id };
  if (typeof item.status === 'string' && item.status) {
    return { type: 'update', id: item.id, status: item.status, errors: item.errors };
  }
}

export function buildCloudApiStatusUpdate(
  action: CloudApiStatusAction | undefined,
  messageId: string | undefined,
  key: { remoteJid: string; fromMe: boolean },
  instanceId: string,
) {
  if (action?.type !== 'update' || messageId === undefined) return;

  const data = {
    messageId,
    keyId: action.id,
    remoteJid: key.remoteJid,
    fromMe: key.fromMe,
    participant: key.remoteJid,
    status: action.status.toUpperCase(),
    instanceId,
  };
  const event =
    data.status === 'FAILED' && Array.isArray(action.errors) ? { ...data, errors: [...action.errors] } : data;

  return { data, event };
}
