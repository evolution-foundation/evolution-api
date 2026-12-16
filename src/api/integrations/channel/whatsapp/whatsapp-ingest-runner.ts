import { createHash } from 'node:crypto';

import { Logger } from '@config/logger.config';
import { KeyedSerialRunner } from '@utils/keyed-serial-runner';

const logger = new Logger('WhatsappIngest');

function envMs(name: string, fallback: number, min: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? (value === 0 ? 0 : Math.max(min, value)) : fallback;
}

/** Per-task limit of a chat lane (0 = no limit). */
export const WHATSAPP_INGEST_TASK_TIMEOUT_MS = envMs('WHATSAPP_INGEST_TASK_TIMEOUT_MS', 120_000, 1_000);
/** How long a lane task waits for its Chatwoot delivery before it writes the native row without Chatwoot ids. */
export const WHATSAPP_INGEST_CHATWOOT_WAIT_MS = envMs('WHATSAPP_INGEST_CHATWOOT_WAIT_MS', 60_000, 1_000);
/** Upper bound of one WhatsApp media download (decrypt included). */
export const WHATSAPP_MEDIA_DOWNLOAD_TIMEOUT_MS = envMs('WHATSAPP_MEDIA_DOWNLOAD_TIMEOUT_MS', 180_000, 1_000);
export const WHATSAPP_MEDIA_DOWNLOAD_TIMED_OUT = 'WhatsappMediaDownloadTimedOut';
/** A lane whose current task is older than this is reported as stalled. */
export const WHATSAPP_INGEST_STALL_REPORT_MS = envMs('WHATSAPP_INGEST_STALL_REPORT_MS', 60_000, 1_000);

// Lane keys are `${instanceId}|${remoteJid}`: logs carry the instance id and a
// short hash of the chat, never the JID itself.
export function ingestLaneLogFields(key: string): { instanceId: string; chatHash: string } {
  const split = key.indexOf('|');
  const instanceId = split >= 0 ? key.slice(0, split) : '';
  const chat = split >= 0 ? key.slice(split + 1) : key;
  return { instanceId, chatHash: createHash('sha256').update(chat).digest('hex').slice(0, 12) };
}

/** Per-chat lanes for post-admission ingest work, shared by every Baileys instance. */
export const whatsappIngestRunner = new KeyedSerialRunner({
  timeoutMs: WHATSAPP_INGEST_TASK_TIMEOUT_MS,
  onError: (_key, error) =>
    logger.error(
      JSON.stringify({
        event: 'whatsapp_ingest_task_failed',
        errorClass: error instanceof Error ? error.name : 'Error',
      }),
    ),
  onTimeout: ({ key, stage, elapsedMs }) =>
    logger.error(
      JSON.stringify({ event: 'whatsapp_ingest_task_timeout', ...ingestLaneLogFields(key), stage, elapsedMs }),
    ),
  onLateSettle: ({ key, stage, elapsedMs, failed }) =>
    logger.warn(
      JSON.stringify({ event: 'whatsapp_ingest_task_late', ...ingestLaneLogFields(key), stage, elapsedMs, failed }),
    ),
});

/** How long one read update of a chat may hold the next one back. */
const OWNER_READ_TIMEOUT_MS = 30_000;

/**
 * Multi-row read updates of "Message", one at a time per chat. Two of them at once
 * lock the same rows in different orders and deadlock (40P01). Separate from the
 * ingest lanes: a read must not wait for a slow message.
 */
export const ownerReadRunner = new KeyedSerialRunner({
  timeoutMs: OWNER_READ_TIMEOUT_MS,
  onError: (key, error) =>
    logger.error(
      JSON.stringify({
        event: 'whatsapp_owner_read_update_failed',
        ...ingestLaneLogFields(key),
        errorClass: error instanceof Error ? error.name : 'Error',
      }),
    ),
  onTimeout: ({ key, elapsedMs }) =>
    logger.error(
      JSON.stringify({ event: 'whatsapp_owner_read_update_timeout', ...ingestLaneLogFields(key), elapsedMs }),
    ),
});

export function reportStalledIngestLanes(runner = whatsappIngestRunner, minAgeMs = WHATSAPP_INGEST_STALL_REPORT_MS) {
  const stalls = runner.stalled(minAgeMs);
  if (!stalls.length) return 0;
  // One line per instance: its oldest running task, and how many lanes are stalled.
  const perInstance = new Map<string, { oldest: (typeof stalls)[number]; lanes: number; queued: number }>();
  for (const stall of stalls) {
    const { instanceId } = ingestLaneLogFields(stall.key);
    const seen = perInstance.get(instanceId);
    if (seen) {
      seen.lanes++;
      seen.queued += stall.queued;
    } else perInstance.set(instanceId, { oldest: stall, lanes: 1, queued: stall.queued });
  }
  for (const [instanceId, { oldest, lanes, queued }] of perInstance)
    logger.warn(
      JSON.stringify({
        event: 'whatsapp_ingest_lane_stalled',
        instanceId,
        chatHash: ingestLaneLogFields(oldest.key).chatHash,
        stage: oldest.stage,
        oldestAgeMs: oldest.ageMs,
        stalledLanes: lanes,
        queuedTasks: queued,
      }),
    );
  return perInstance.size;
}

let stallTimer: NodeJS.Timeout | null = null;
/** Starts the periodic `whatsapp_ingest_lane_stalled` report (idempotent). */
export function startIngestLaneStallReport(intervalMs = WHATSAPP_INGEST_STALL_REPORT_MS) {
  if (stallTimer || !(intervalMs > 0)) return;
  stallTimer = setInterval(() => {
    try {
      reportStalledIngestLanes();
    } catch {
      // Diagnostics only.
    }
  }, intervalMs);
  stallTimer.unref?.();
}
