import { formatDate, formatMiktarWithBirim, formatNetBakiye } from '../../src/lib/calculations.js';
import type { FetchLike } from './rtdbRestClient';
import type { CustomerStatementData } from './types';

export const DEFAULT_TELEGRAM_API_BASE_URL = 'https://api.telegram.org';

export async function registerTelegramWebhook(params: {
  botToken: string;
  webhookSecret: string;
  webhookUrl: string;
  baseUrl?: string;
  fetchFn?: FetchLike;
}): Promise<void> {
  const token = params.botToken.trim();
  const secret = params.webhookSecret.trim();
  const webhookUrl = params.webhookUrl.trim();
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN yapılandırılmamış.');
  if (!secret) throw new Error('TELEGRAM_WEBHOOK_SECRET yapılandırılmamış.');
  if (!/^https:\/\//i.test(webhookUrl)) throw new Error('Telegram webhook adresi HTTPS olmalıdır.');

  const baseUrl = (params.baseUrl || DEFAULT_TELEGRAM_API_BASE_URL).trim().replace(/\/+$/g, '');
  const fetchFn = params.fetchFn ?? fetch;
  const response = await fetchFn(`${baseUrl}/bot${token}/setWebhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: webhookUrl,
      secret_token: secret,
      allowed_updates: ['message', 'callback_query'],
    }),
  });
  if (!response.ok) {
    throw new TelegramClientError(`Telegram webhook kaydedilemedi (HTTP ${response.status}).`, response.status);
  }

  const payload = (await response.json().catch(() => null)) as { ok?: unknown } | null;
  if (payload?.ok !== true) {
    throw new TelegramClientError('Telegram webhook kaydını onaylamadı. Bot tokenını kontrol edin.');
  }
}

export class TelegramClientError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = 'TelegramClientError';
    this.statusCode = statusCode;
  }
}

export interface TelegramUserLike {
  id: number | string;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChatLike {
  id: number | string;
  type?: string;
}

export interface TelegramMessageLike {
  message_id: number;
  from?: TelegramUserLike;
  chat: TelegramChatLike;
  text?: string;
  voice?: {
    file_id: string;
    duration?: number;
    mime_type?: string;
  };
  audio?: {
    file_id: string;
    duration?: number;
    mime_type?: string;
  };
}

export interface TelegramCallbackQueryLike {
  id: string;
  from: TelegramUserLike;
  message?: TelegramMessageLike;
  data?: string;
}

export interface TelegramUpdatePayload {
  update_id: number;
  message?: TelegramMessageLike;
  callback_query?: TelegramCallbackQueryLike;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export function parseAllowedTelegramIds(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Constant-time verification of `X-Telegram-Bot-Api-Secret-Token` using SHA-256 digests
 * so comparison time never leaks secret length or prefix bytes.
 */
export async function verifyTelegramWebhookSecret(
  providedHeader: string | null,
  expectedSecret: string | undefined,
): Promise<boolean> {
  const expected = (expectedSecret || '').trim();
  const provided = (providedHeader || '').trim();
  if (!expected || !provided) return false;

  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

export function extractTelegramActor(update: TelegramUpdatePayload): {
  updateId: number;
  kind: 'message' | 'callback_query' | 'unsupported';
  fromId: string;
  chatId: string;
  text?: string;
  hasVoiceOrAudio: boolean;
  voiceFileId?: string;
  voiceMimeType?: string;
  callbackQueryId?: string;
  callbackData?: string;
} {
  if (update.callback_query) {
    const cb = update.callback_query;
    return {
      updateId: update.update_id,
      kind: 'callback_query',
      fromId: String(cb.from?.id ?? ''),
      chatId: String(cb.message?.chat?.id ?? cb.from?.id ?? ''),
      hasVoiceOrAudio: false,
      callbackQueryId: cb.id,
      callbackData: cb.data || '',
    };
  }

  if (update.message) {
    const msg = update.message;
    const media = msg.voice || msg.audio;
    const defaultMime = msg.voice ? 'audio/ogg' : 'audio/mpeg';
    return {
      updateId: update.update_id,
      kind: 'message',
      fromId: String(msg.from?.id ?? ''),
      chatId: String(msg.chat?.id ?? ''),
      text: typeof msg.text === 'string' ? msg.text.trim() : undefined,
      hasVoiceOrAudio: Boolean(media?.file_id),
      voiceFileId: media?.file_id,
      voiceMimeType: media?.mime_type || (media ? defaultMime : undefined),
    };
  }

  return {
    updateId: update.update_id,
    kind: 'unsupported',
    fromId: '',
    chatId: '',
    hasVoiceOrAudio: false,
  };
}

export function formatStatementForTelegram(stmt: CustomerStatementData): string {
  const fullName = `${stmt.customer.ad} ${stmt.customer.soyad}`.trim();
  const lines: string[] = [`📄 ${fullName} — Hesap Ekstresi`];

  if (stmt.balancesByType.length === 0) {
    lines.push('• Güncel bakiye: Dengede (0)');
  } else {
    lines.push('Güncel Bakiyeler:');
    for (const b of stmt.balancesByType) {
      lines.push(
        `• ${b.turIsmi}: Emanet ${formatMiktarWithBirim(b.emanet, b.takipSekli)} | Borç ${formatMiktarWithBirim(b.borc, b.takipSekli)} | Net ${formatNetBakiye(b.net, {
          takipSekli: b.takipSekli,
        })}`,
      );
    }
  }

  if (stmt.rows.length > 0) {
    lines.push('');
    lines.push(`Son Hareketler (${stmt.rows.length} işlem):`);
    for (const row of stmt.rows.slice(0, 15)) {
      lines.push(
        `• ${formatDate(row.tarih)} | ${row.islemTipi} | ${formatMiktarWithBirim(row.miktar, row.takipSekli)} ${row.turIsmi}`,
      );
    }
    if (stmt.rows.length > 15) {
      lines.push(`... ve ${stmt.rows.length - 15} hareket daha (tam ekstre web uygulamasında).`);
    }
  }

  const joined = lines.join('\n');
  return joined.length > 3900 ? `${joined.slice(0, 3850)}\n... (kısaltıldı)` : joined;
}

export async function sendTelegramMessage(params: {
  botToken: string;
  baseUrl?: string;
  chatId: string;
  text: string;
  inlineKeyboard?: InlineKeyboardButton[][];
  fetchFn?: FetchLike;
  signal?: AbortSignal;
}): Promise<void> {
  const token = params.botToken.trim();
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN yapılandırılmamış.');
  }
  const baseUrl = (params.baseUrl || DEFAULT_TELEGRAM_API_BASE_URL).trim().replace(/\/+$/g, '');
  const fetchFn = params.fetchFn ?? fetch;

  const body: Record<string, unknown> = {
    chat_id: params.chatId,
    text: params.text.slice(0, 4096),
  };

  if (params.inlineKeyboard && params.inlineKeyboard.length > 0) {
    body.reply_markup = {
      inline_keyboard: params.inlineKeyboard,
    };
  }

  const response = await fetchFn(`${baseUrl}/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: params.signal,
  });

  if (!response.ok) {
    throw new TelegramClientError(
      `Telegram mesajı gönderilemedi (HTTP ${response.status}). Lütfen daha sonra tekrar deneyin.`,
      response.status,
    );
  }
}

export async function answerTelegramCallbackQuery(params: {
  botToken: string;
  baseUrl?: string;
  callbackQueryId: string;
  text?: string;
  fetchFn?: FetchLike;
  signal?: AbortSignal;
}): Promise<void> {
  const token = params.botToken.trim();
  if (!token) return;
  const baseUrl = (params.baseUrl || DEFAULT_TELEGRAM_API_BASE_URL).trim().replace(/\/+$/g, '');
  const fetchFn = params.fetchFn ?? fetch;

  const response = await fetchFn(`${baseUrl}/bot${token}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      callback_query_id: params.callbackQueryId,
      text: params.text ? params.text.slice(0, 180) : undefined,
    }),
    signal: params.signal,
  });
  if (!response.ok) {
    throw new TelegramClientError(
      `Telegram işlem yanıtı gönderilemedi (HTTP ${response.status}).`,
      response.status,
    );
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export async function downloadTelegramFile(params: {
  botToken: string;
  baseUrl?: string;
  fileId: string;
  fallbackMimeType?: string;
  maxBytes?: number;
  fetchFn?: FetchLike;
  signal?: AbortSignal;
}): Promise<{ audioBase64: string; mimeType: string; sizeBytes: number }> {
  const token = params.botToken.trim();
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN yapılandırılmamış.');
  }
  const cleanFileId = (params.fileId || '').trim();
  if (!cleanFileId) {
    throw new Error('Telegram ses dosya kimliği (file_id) bulunamadı.');
  }
  const baseUrl = (params.baseUrl || DEFAULT_TELEGRAM_API_BASE_URL).trim().replace(/\/+$/g, '');
  const fetchFn = params.fetchFn ?? fetch;
  const maxBytes = params.maxBytes ?? 5 * 1024 * 1024;

  const metaRes = await fetchFn(
    `${baseUrl}/bot${token}/getFile?file_id=${encodeURIComponent(cleanFileId)}`,
    { method: 'GET', signal: params.signal },
  );
  if (!metaRes.ok) {
    throw new TelegramClientError(
      `Telegram ses dosyası bilgisi alınamadı (HTTP ${metaRes.status}).`,
      metaRes.status,
    );
  }
  let metaJson: {
    ok?: boolean;
    result?: { file_path?: string; file_size?: number };
  };
  try {
    metaJson = (await metaRes.json()) as {
      ok?: boolean;
      result?: { file_path?: string; file_size?: number };
    };
  } catch {
    throw new TelegramClientError('Telegram ses dosyası bilgisi okunamadı.');
  }
  const filePath = metaJson.result?.file_path;
  if (!metaJson.ok || !filePath) {
    throw new Error('Telegram ses dosyası yolu (file_path) geçersiz.');
  }
  if (typeof metaJson.result?.file_size === 'number' && metaJson.result.file_size > maxBytes) {
    throw new Error('Ses dosyası boyutu sınırı (5 MB) aşıyor.');
  }

  const cleanPath = filePath.replace(/^\/+/g, '');
  const fileRes = await fetchFn(`${baseUrl}/file/bot${token}/${cleanPath}`, {
    method: 'GET',
    signal: params.signal,
  });
  if (!fileRes.ok) {
    throw new TelegramClientError(
      `Telegram ses dosyası indirilemedi (HTTP ${fileRes.status}).`,
      fileRes.status,
    );
  }

  const buffer = await fileRes.arrayBuffer();
  if (buffer.byteLength === 0) {
    throw new Error('İndirilen ses dosyası boş.');
  }
  if (buffer.byteLength > maxBytes) {
    throw new Error('Ses dosyası boyutu sınırı (5 MB) aşıyor.');
  }

  const headerMime = fileRes.headers.get('content-type')?.split(';')[0]?.trim();
  const mimeType =
    headerMime && headerMime.startsWith('audio/')
      ? headerMime
      : params.fallbackMimeType || 'audio/ogg';

  return {
    audioBase64: bytesToBase64(new Uint8Array(buffer)),
    mimeType,
    sizeBytes: buffer.byteLength,
  };
}
