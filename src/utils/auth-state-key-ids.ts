import { SignalDataTypeMap } from 'baileys';

// Every `sender-key-memory-<id>` entry also starts with `sender-key-`.
const LONGER_TYPES: Partial<Record<keyof SignalDataTypeMap, string[]>> = {
  'sender-key': ['sender-key-memory'],
};

/** Ids of `type` among auth store entries named `${type}-${id}`. */
export function idsOfType(type: keyof SignalDataTypeMap, names: string[]): string[] {
  const prefix = `${type}-`;
  const others = (LONGER_TYPES[type] ?? []).map((other) => `${other}-`);

  return names
    .filter((name) => name.startsWith(prefix) && !others.some((other) => name.startsWith(other)))
    .map((name) => name.slice(prefix.length));
}

/**
 * Reverses the file name escaping (`/` → `__`, `:` → `-`) for the only types whose ids have
 * those characters: sender keys (`<group>::<address>`) and app state sync keys (base64).
 */
export function decodeFileId(type: keyof SignalDataTypeMap, id: string): string {
  if (type === 'sender-key') return id.replace(/--/g, '::');
  if (type === 'app-state-sync-key') return id.replace(/__/g, '/');
  return id;
}
