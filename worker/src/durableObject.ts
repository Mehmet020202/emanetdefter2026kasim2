import { KatipCoordinator } from './coordinator';
import { getSafeKatipErrorMessage } from './errors';
import { FirebaseCoordinatorTokenProvider, parseServiceAccountJson } from './firebaseAuth';
import { parseKatipIntentWithGemini, transcribeKatipAudioWithGemini } from './geminiClient';
import { applyKatipConversationContext, evaluateKatipIntent } from './katipCore';
import type { KatipApiResponse, LedgerCommand, LedgerCommandResult } from './ledgerContract';
import { FirebaseRtdbRestClient } from './rtdbRestClient';
import {
  answerTelegramCallbackQuery,
  downloadTelegramFile,
  extractTelegramActor,
  formatStatementForTelegram,
  sendTelegramMessage,
  type TelegramUpdatePayload,
} from './telegramHandler';
import type { DurableObjectStateLike, KatipPreviewResult, KatipSource } from './types';
import { SqliteWalStore } from './walStore';

export interface DurableObjectStubLike {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

export interface WorkerEnv {
  KATIP_COORDINATOR: DurableObjectNamespaceLike;
  FIREBASE_PROJECT_ID: string;
  FIREBASE_DATABASE_URL: string;
  FIREBASE_WEB_API_KEY: string;
  FIREBASE_SERVICE_ACCOUNT_JSON: string;
  GEMINI_API_KEY: string;
  GEMINI_MODEL?: string;
  ALLOWED_WEB_ORIGINS?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  ALLOWED_TELEGRAM_USER_IDS?: string;
  TELEGRAM_FIREBASE_UID?: string;
  // Optional test/emulator overrides (default to official Google / Telegram endpoints)
  IDENTITY_TOOLKIT_BASE_URL?: string;
  GOOGLE_JWKS_URL?: string;
  GEMINI_API_BASE_URL?: string;
  TELEGRAM_API_BASE_URL?: string;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function generateActionId(prefix: string): string {
  const rawUuid =
    typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rawUuid.slice(0, 20)}`;
}

const WEB_CONVERSATION_ID = 'default';

function toKatipApiResponse(preview: KatipPreviewResult): KatipApiResponse {
  if (preview.kind === 'needs_confirmation' && preview.pendingAction) {
    return {
      ok: true,
      kind: 'needs_confirmation',
      message: preview.message,
      actionId: preview.pendingAction.actionId,
      summary: preview.pendingAction.summary,
      details: {
        operationType: preview.pendingAction.operationType,
        expiresAt: preview.pendingAction.expiresAt,
      },
    };
  }

  if (preview.kind === 'clarification_needed') {
    return {
      ok: true,
      kind: 'clarification_needed',
      message: preview.message,
      details: preview.details,
    };
  }

  if (preview.kind === 'validation_error') {
    return {
      ok: false,
      kind: 'validation_error',
      message: preview.message,
    };
  }

  return {
    ok: true,
    kind: 'query_result',
    message: preview.message,
    details: {
      ...preview.details,
      statementPayload: preview.statementPayload,
    },
  };
}

/**
 * Per-user SQLite-backed Cloudflare Durable Object acting as the single serialized
 * financial coordinator for Web manual ledger commands, Web KÂTİP, and Telegram Bot.
 */
export class KatipCoordinatorDO {
  private readonly state: DurableObjectStateLike;
  private readonly env: WorkerEnv;
  private readonly wal: SqliteWalStore;
  private tokenProvider: FirebaseCoordinatorTokenProvider | null = null;
  private rtdbClient: FirebaseRtdbRestClient | null = null;
  private coordinatorCache = new Map<string, KatipCoordinator>();

  constructor(state: DurableObjectStateLike, env: WorkerEnv) {
    this.state = state;
    this.env = env;
    if (!state.storage.sql) {
      throw new Error('KatipCoordinatorDO için SQLite depolaması (ctx.storage.sql) zorunludur.');
    }
    this.wal = new SqliteWalStore(state.storage.sql);
    void state.blockConcurrencyWhile(async () => {
      this.wal.initSchema();
    });
  }

  private getTokenProvider(): FirebaseCoordinatorTokenProvider {
    if (!this.tokenProvider) {
      const sa = parseServiceAccountJson(this.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      this.tokenProvider = new FirebaseCoordinatorTokenProvider({
        serviceAccount: sa,
        firebaseWebApiKey: this.env.FIREBASE_WEB_API_KEY,
        identityToolkitBaseUrl: this.env.IDENTITY_TOOLKIT_BASE_URL,
      });
    }
    return this.tokenProvider;
  }

  private getRtdbClient(): FirebaseRtdbRestClient {
    if (!this.rtdbClient) {
      this.rtdbClient = new FirebaseRtdbRestClient(this.env.FIREBASE_DATABASE_URL);
    }
    return this.rtdbClient;
  }

  private getCoordinator(uid: string): KatipCoordinator {
    const cleanUid = uid.trim();
    const existing = this.coordinatorCache.get(cleanUid);
    if (existing) return existing;

    const tokenProvider = this.getTokenProvider();
    const coordinator = new KatipCoordinator({
      uid: cleanUid,
      wal: this.wal,
      rtdb: this.getRtdbClient(),
      getAuthToken: (targetUid, signal) =>
        tokenProvider.getCoordinatorIdToken(targetUid, Date.now(), signal),
    });
    this.coordinatorCache.set(cleanUid, coordinator);
    return coordinator;
  }

  private async evaluateKatipMessage(params: {
    uid: string;
    message: string;
    source: KatipSource;
    conversationId: string;
    actionId: string;
  }): Promise<KatipPreviewResult> {
    const coordinator = this.getCoordinator(params.uid);
    return coordinator.readWithBarrier(async (snapshot, inLock, signal) => {
      const previousContext = this.wal.getConversationContext(
        params.uid,
        params.source,
        params.conversationId,
      );
      const parsedIntent = await parseKatipIntentWithGemini({
        apiKey: this.env.GEMINI_API_KEY,
        model: this.env.GEMINI_MODEL,
        baseUrl: this.env.GEMINI_API_BASE_URL,
        userMessage: params.message,
        activeTypes: snapshot.emanetTypes.map((t) => ({
          isim: t.isim,
          takipSekli: t.takipSekli,
          sembol: t.sembol,
        })),
        signal,
      });
      const contextual = applyKatipConversationContext({
        intent: parsedIntent,
        snapshot,
        previousActiveCustomerId: previousContext?.activeCustomerId,
      });
      const preview = evaluateKatipIntent({
        intent: contextual.intent,
        snapshot,
        uid: params.uid,
        source: params.source,
        actionId: params.actionId,
      });

      this.wal.saveConversationContext(params.uid, {
        source: params.source,
        conversationId: params.conversationId,
        activeCustomerId: contextual.activeCustomerId,
        lastIntent: parsedIntent.intent,
      });

      if (preview.kind === 'needs_confirmation' && preview.pendingAction) {
        inLock.registerPendingAction(preview.pendingAction);
      }
      return preview;
    });
  }

  public async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== 'POST') {
      return jsonResponse({ ok: false, message: 'Yalnızca POST desteklenir.' }, 405);
    }

    try {
      if (url.pathname === '/do/katip-message') {
        const body = (await request.json()) as { uid: string; message: string };
        const res = await this.handleWebKatipMessage(body.uid, body.message);
        return jsonResponse(res, res.ok ? 200 : 400);
      }

      if (url.pathname === '/do/confirm') {
        const body = (await request.json()) as { uid: string; actionId: string };
        const coordinator = this.getCoordinator(body.uid);
        const outcome = await coordinator.confirmPendingAction(body.actionId);
        const res: KatipApiResponse = {
          ok: outcome.ok,
          kind: outcome.ok ? 'completed' : 'validation_error',
          message: outcome.message,
          actionId: body.actionId,
          details: {
            status: outcome.status,
            recordId: outcome.recordId,
            idempotentReplay: outcome.idempotentReplay,
            epoch: outcome.epoch,
          },
        };
        return jsonResponse(res, outcome.ok ? 200 : 409);
      }

      if (url.pathname === '/do/cancel') {
        const body = (await request.json()) as { uid: string; actionId: string };
        const coordinator = this.getCoordinator(body.uid);
        const outcome = await coordinator.cancelPendingAction(body.actionId);
        const res: KatipApiResponse = {
          ok: outcome.ok,
          kind: outcome.ok ? 'cancelled' : 'validation_error',
          message: outcome.message,
          actionId: body.actionId,
          details: { status: outcome.status, idempotentReplay: outcome.idempotentReplay },
        };
        return jsonResponse(res, outcome.ok ? 200 : 400);
      }

      if (url.pathname === '/do/ledger-command') {
        const body = (await request.json()) as { uid: string; command: LedgerCommand };
        const coordinator = this.getCoordinator(body.uid);
        const result: LedgerCommandResult = await coordinator.executeLedgerCommand(body.command);
        return jsonResponse(
          result,
          result.ok ? 200 : result.status === 'barrier_blocked' ? 503 : result.conflict ? 409 : 400,
        );
      }

      if (url.pathname === '/do/telegram-update') {
        const body = (await request.json()) as {
          uid: string;
          update: TelegramUpdatePayload;
        };
        const outcome = await this.handleTelegramUpdate(body.uid, body.update);
        return jsonResponse(outcome, 200);
      }

      return jsonResponse({ ok: false, message: 'Bilinmeyen DO uç noktası.' }, 404);
    } catch (err) {
      console.error(
        '[KatipCoordinatorDO] Request error:',
        err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      );
      const message = getSafeKatipErrorMessage(err, 'KÂTİP işlemi şu anda tamamlanamadı. Lütfen tekrar deneyin.');
      return jsonResponse({ ok: false, kind: 'error', message }, 500);
    }
  }

  private async handleWebKatipMessage(uid: string, rawMessage: string): Promise<KatipApiResponse> {
    const message = (rawMessage || '').trim();
    if (!message) {
      return {
        ok: false,
        kind: 'validation_error',
        message: 'Lütfen KÂTİP için bir komut veya soru yazın.',
      };
    }

    const actionId = generateActionId('web');
    const preview = await this.evaluateKatipMessage({
      uid,
      message,
      source: 'web',
      conversationId: WEB_CONVERSATION_ID,
      actionId,
    });
    return toKatipApiResponse(preview);
  }

  private async handleTelegramUpdate(uid: string, update: TelegramUpdatePayload) {
    const coordinator = this.getCoordinator(uid);
    const actor = extractTelegramActor(update);
    const botToken = this.env.TELEGRAM_BOT_TOKEN || '';
    const tgBaseUrl = this.env.TELEGRAM_API_BASE_URL;

    if (actor.kind === 'unsupported' || !actor.chatId) {
      return { status: 'completed', message: 'Desteklenmeyen güncelleme tipi yoksayıldı.' };
    }

    if (actor.kind === 'callback_query') {
      const data = actor.callbackData || '';
      const isConfirm = data.startsWith('katip_confirm:');
      const isCancel = data.startsWith('katip_cancel:');
      const actionId = isConfirm
        ? data.slice('katip_confirm:'.length).trim()
        : isCancel
          ? data.slice('katip_cancel:'.length).trim()
          : '';

      return coordinator.processTelegramUpdate({
        updateId: actor.updateId,
        fromId: actor.fromId,
        chatId: actor.chatId,
        linkedActionId: actionId || undefined,
        handler: async () => {
          if (!actionId) {
            if (actor.callbackQueryId) {
              await answerTelegramCallbackQuery({
                botToken,
                baseUrl: tgBaseUrl,
                callbackQueryId: actor.callbackQueryId,
                text: 'Geçersiz işlem komutu.',
              });
            }
            return 'Geçersiz callback verisi.';
          }

          const outcome = isConfirm
            ? await coordinator.confirmPendingAction(actionId)
            : await coordinator.cancelPendingAction(actionId);

          if (actor.callbackQueryId) {
            await answerTelegramCallbackQuery({
              botToken,
              baseUrl: tgBaseUrl,
              callbackQueryId: actor.callbackQueryId,
              text: outcome.ok ? 'İşlem işlendi.' : 'İşlem reddedildi.',
            });
          }

          if (botToken) {
            const prefix = outcome.ok ? '✅' : '⚠️';
            await sendTelegramMessage({
              botToken,
              baseUrl: tgBaseUrl,
              chatId: actor.chatId,
              text: `${prefix} ${outcome.message}`,
            });
          }

          return outcome;
        },
      });
    }

    // Text or Voice/Audio Telegram message
    return coordinator.processTelegramUpdate({
      updateId: actor.updateId,
      fromId: actor.fromId,
      chatId: actor.chatId,
      handler: async () => {
        let text = (actor.text || '').trim();
        let fromVoice = false;

        if (actor.hasVoiceOrAudio && !text) {
          if (!botToken || !actor.voiceFileId) {
            const voiceError =
              'Sesli mesaj dosyası indirilemedi. Lütfen bot yapılandırmasını kontrol edin veya yazılı komut gönderin.';
            if (botToken) {
              await sendTelegramMessage({
                botToken,
                baseUrl: tgBaseUrl,
                chatId: actor.chatId,
                text: voiceError,
              });
            }
            return voiceError;
          }

          try {
            const downloaded = await downloadTelegramFile({
              botToken,
              baseUrl: tgBaseUrl,
              fileId: actor.voiceFileId,
              fallbackMimeType: actor.voiceMimeType,
            });
            const transcript = await transcribeKatipAudioWithGemini({
              apiKey: this.env.GEMINI_API_KEY,
              model: this.env.GEMINI_MODEL,
              baseUrl: this.env.GEMINI_API_BASE_URL,
              audioBase64: downloaded.audioBase64,
              mimeType: downloaded.mimeType,
            });
            text = transcript.trim();
            fromVoice = true;
          } catch (err) {
            const detail = getSafeKatipErrorMessage(
              err,
              'Sesli mesaj çözümlenemedi. Lütfen tekrar deneyin veya yazılı komut gönderin.',
            );
            const failMsg = `⚠️ Sesli mesaj çözümlenemedi: ${detail} Lütfen tekrar deneyin veya yazılı komut gönderin.`;
            if (botToken) {
              await sendTelegramMessage({
                botToken,
                baseUrl: tgBaseUrl,
                chatId: actor.chatId,
                text: failMsg,
              });
            }
            return failMsg;
          }

          if (!text) {
            const emptyVoiceMsg =
              '⚠️ Ses kaydında anlaşılır bir Türkçe komut algılanamadı. Lütfen tekrar deneyin veya yazılı komut gönderin.';
            if (botToken) {
              await sendTelegramMessage({
                botToken,
                baseUrl: tgBaseUrl,
                chatId: actor.chatId,
                text: emptyVoiceMsg,
              });
            }
            return emptyVoiceMsg;
          }
        }

        if (!text) {
          return 'Boş mesaj yoksayıldı.';
        }

        if (text === '/start' || text === '/yardim' || text === '/help') {
          const helpText = [
            'Merhaba! Ben KÂTİP (Emanet Defteri Asistanı).',
            'Örnek komutlar:',
            '• "Ahmet Yılmaz bakiyesi ne?"',
            '• "Ahmet Yılmaz 10 gram has altın emanet ekle"',
            '• "Ahmet Yılmaz 5 gram has altın emanet iade et"',
            '• "Bugün hangi işlemler yapıldı?"',
            '• "Ahmet Yılmaz hesap ekstresi hazırla"',
          ].join('\n');
          if (botToken) {
            await sendTelegramMessage({
              botToken,
              baseUrl: tgBaseUrl,
              chatId: actor.chatId,
              text: helpText,
            });
          }
          return helpText;
        }

        const actionId = generateActionId(`tg_${actor.updateId}`);
        const preview = await this.evaluateKatipMessage({
          uid,
          message: text,
          source: 'telegram',
          conversationId: actor.chatId,
          actionId,
        });

        const transcriptBanner = fromVoice ? `🎙️ Algılanan komut: "${text}"\n\n` : '';
        if (botToken) {
          if (preview.kind === 'needs_confirmation' && preview.pendingAction) {
            await sendTelegramMessage({
              botToken,
              baseUrl: tgBaseUrl,
              chatId: actor.chatId,
              text: `${transcriptBanner}${preview.message}`,
              inlineKeyboard: [
                [
                  {
                    text: '✅ Onayla',
                    callback_data: `katip_confirm:${preview.pendingAction.actionId}`,
                  },
                  {
                    text: '❌ İptal Et',
                    callback_data: `katip_cancel:${preview.pendingAction.actionId}`,
                  },
                ],
              ],
            });
          } else if (preview.statementPayload) {
            await sendTelegramMessage({
              botToken,
              baseUrl: tgBaseUrl,
              chatId: actor.chatId,
              text: `${transcriptBanner}${formatStatementForTelegram(preview.statementPayload)}`,
            });
          } else {
            await sendTelegramMessage({
              botToken,
              baseUrl: tgBaseUrl,
              chatId: actor.chatId,
              text: `${transcriptBanner}${preview.message}`,
            });
          }
        }

        return `${transcriptBanner}${preview.message}`;
      },
    });
  }
}
