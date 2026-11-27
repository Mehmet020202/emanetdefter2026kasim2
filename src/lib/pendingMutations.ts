import { createClientMutationId } from './katipClient';

export interface PendingStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PendingMutationEntry {
  clientMutationId: string;
  digest: string;
  frozenIso: string;
  createdAtMs: number;
}

const STORAGE_PREFIX = 'katip_pending_mut_v1:';
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const memoryFallback = new Map<string, string>();

function getDefaultStorage(): PendingStorageLike {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // Ignore storage access errors in restricted frames/tests
  }
  return {
    getItem: (key) => memoryFallback.get(key) ?? null,
    setItem: (key, value) => {
      memoryFallback.set(key, value);
    },
    removeItem: (key) => {
      memoryFallback.delete(key);
    },
  };
}

export function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child !== undefined) {
        sorted[key] = canonicalizeValue(child);
      }
    }
    return sorted;
  }
  return value;
}

export function computeSyncPayloadDigest(payload: unknown): string {
  const canonical = JSON.stringify(canonicalizeValue(payload)) ?? 'null';
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const code = canonical.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${hex1}${hex2}_${canonical.length}`;
}

function readBucket(
  uid: string,
  storage: PendingStorageLike,
  nowMs = Date.now(),
): Record<string, PendingMutationEntry> {
  try {
    const raw = storage.getItem(`${STORAGE_PREFIX}${uid}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PendingMutationEntry>;
    if (!parsed || typeof parsed !== 'object') return {};
    const cleaned: Record<string, PendingMutationEntry> = {};
    for (const [scopeKey, entry] of Object.entries(parsed)) {
      if (
        entry &&
        typeof entry.clientMutationId === 'string' &&
        typeof entry.digest === 'string' &&
        typeof entry.frozenIso === 'string' &&
        typeof entry.createdAtMs === 'number' &&
        nowMs - entry.createdAtMs < PENDING_TTL_MS
      ) {
        cleaned[scopeKey] = entry;
      }
    }
    return cleaned;
  } catch {
    return {};
  }
}

function writeBucket(
  uid: string,
  bucket: Record<string, PendingMutationEntry>,
  storage: PendingStorageLike,
): void {
  try {
    if (Object.keys(bucket).length === 0) {
      storage.removeItem(`${STORAGE_PREFIX}${uid}`);
    } else {
      storage.setItem(`${STORAGE_PREFIX}${uid}`, JSON.stringify(bucket));
    }
  } catch {
    // Ignore quota / security errors gracefully
  }
}

export function acquirePendingMutation(params: {
  uid: string;
  scopeKey: string;
  prefix: string;
  deterministicInput: unknown;
  storage?: PendingStorageLike;
  nowMs?: number;
}): {
  clientMutationId: string;
  frozenIso: string;
  reused: boolean;
} {
  const storage = params.storage ?? getDefaultStorage();
  const nowMs = params.nowMs ?? Date.now();
  const digest = computeSyncPayloadDigest(params.deterministicInput);
  const bucket = readBucket(params.uid, storage, nowMs);
  const existing = bucket[params.scopeKey];

  if (existing && existing.digest === digest) {
    return {
      clientMutationId: existing.clientMutationId,
      frozenIso: existing.frozenIso,
      reused: true,
    };
  }

  const nextEntry: PendingMutationEntry = {
    clientMutationId: createClientMutationId(params.prefix),
    digest,
    frozenIso: new Date(nowMs).toISOString(),
    createdAtMs: nowMs,
  };
  bucket[params.scopeKey] = nextEntry;
  writeBucket(params.uid, bucket, storage);
  return {
    clientMutationId: nextEntry.clientMutationId,
    frozenIso: nextEntry.frozenIso,
    reused: false,
  };
}

export function clearPendingMutation(params: {
  uid: string;
  scopeKey: string;
  clientMutationId?: string;
  storage?: PendingStorageLike;
}): void {
  const storage = params.storage ?? getDefaultStorage();
  try {
    const raw = storage.getItem(`${STORAGE_PREFIX}${params.uid}`);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, PendingMutationEntry>;
    if (!parsed || typeof parsed !== 'object') return;
    const existing = parsed[params.scopeKey];
    if (!existing) return;
    if (params.clientMutationId && existing.clientMutationId !== params.clientMutationId) {
      return;
    }
    delete parsed[params.scopeKey];
    writeBucket(params.uid, parsed, storage);
  } catch {
    // Ignore parse/storage errors gracefully
  }
}

/**
 * Retains the pending clientMutationId when an uncertain / transient failure occurs
 * (network timeout, 503 Worker unreachable, 5xx, or 401/403 expired auth token),
 * while clearing it on completion or deterministic validation errors (400/404/409/422).
 */
export function shouldRetainPendingMutationOnError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return true;
  const maybeStatus = (err as { statusCode?: unknown }).statusCode;
  if (typeof maybeStatus !== 'number') {
    return true;
  }
  if (maybeStatus === 400 || maybeStatus === 404 || maybeStatus === 409 || maybeStatus === 422) {
    return false;
  }
  return true;
}
