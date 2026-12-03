import { KatipCoordinator, type ConfirmActionOutcome } from './coordinator';
import { getSafeKatipErrorMessage } from './errors';
import { FirebaseCoordinatorTokenProvider, parseServiceAccountJson } from './firebaseAuth';
import {
  GeminiClientError,
  parseKatipIntentWithGemini,
  transcribeKatipAudioWithGemini,
} from './geminiClient';
import {
  applyKatipConversationContext,
  enrichIntentFromUserMessage,
  evaluateKatipIntent,
  foldTurkishForSearch,
  inferCustomerQueryFromMessage,
  inferDeterministicKatipIntent,
  mergePendingDraftWithIntent,
  resolveCustomerMatches,
} from './katipCore';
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
import type {
  DurableObjectStateLike,
  KatipConversationContext,
  KatipPreviewResult,
  KatipSource,
  ParsedKatipIntent,
  PendingActionInput,
  StoredPendingAction,
} from './types';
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
const MAX_KATIP_MESSAGE_LENGTH = 4000;
const MESSAGE_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function normalizeSessionId(value: unknown, fallback = ''): string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value) ? value : fallback;
}

function foldControlText(value: string): string {
  return value
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .replace(/ş/g, 's')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isConfirmation(value: string): boolean {
  return /^(evet|onay|onayliyorum|onay ver|kaydet|olur)$/.test(foldControlText(value));
}

function isCancellation(value: string): boolean {
  return /^(hayir|vazgec|vazgectim|iptal|iptal et|etme)$/.test(foldControlText(value));
}

function isCustomerPhoneReply(value: string): boolean {
  const folded = foldControlText(value);
  return /^(evet|hayir|yok|olur|istemiyorum|gerek yok|ekleyelim|girmeyelim)$/.test(folded) ||
    /\b(telefon|numara|cep)\b/.test(folded) ||
    /^[+\d\s().-]{10,}$/.test(value.trim());
}

function isCustomerDuplicateReply(value: string): boolean {
  return /^(yeni kisi|farkli kisi|ayri kisi|yeni kisi olsun|farkli kisi olsun|ayni kisi|ayni kisi olsun|aynisi|mevcut kisi|mevcut kayit|var olan kayit)$/.test(foldControlText(value));
}

function isWaitingForCustomerPhone(context: KatipConversationContext | null | undefined): boolean {
  return context?.pendingDraft?.intent === 'mutate_customer_add' &&
    !(context.pendingDraft.newCustomer?.telefon || '').trim() &&
    context.pendingDraft.customerPhonePreference !== 'no' &&
    (!context.pendingDraft.customerDuplicateCheckAsked || Boolean(context.pendingDraft.customerDuplicatePreference));
}

function isWaitingForCustomerDuplicate(context: KatipConversationContext | null | undefined): boolean {
  return context?.pendingDraft?.intent === 'mutate_customer_add' &&
    context.pendingDraft.customerDuplicateCheckAsked === true &&
    !context.pendingDraft.customerDuplicatePreference;
}

function isReset(value: string): boolean {
  return /^(bastan baslayalim|yeni konusma|temizle|sifirla)$/.test(foldControlText(value));
}

function anonymizeRecentMessages(
  messages: string[] | undefined,
  customers: Array<{ ad: string; soyad: string }>,
): string[] | undefined {
  if (!messages) return undefined;
  const customerNames = customers
    .map((customer) => `${customer.ad} ${customer.soyad}`.trim())
    .filter((name) => name.length >= 4)
    .sort((a, b) => b.length - a.length);
  return messages.map((message) =>
    customerNames.reduce(
      (anonymized, name) =>
        anonymized.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[müşteri]'),
      message,
    ),
  );
}

function toKatipApiResponse(
  preview: KatipPreviewResult,
  conversationId: string,
  extraDetails: Record<string, unknown> = {},
): KatipApiResponse {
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
        conversationId,
        ...extraDetails,
      },
    };
  }

  if (preview.kind === 'clarification_needed') {
    return {
      ok: true,
      kind: 'clarification_needed',
      message: preview.message,
      details: { ...preview.details, conversationId, ...extraDetails },
    };
  }

  if (preview.kind === 'validation_error') {
    return {
      ok: false,
      kind: 'validation_error',
      message: preview.message,
      details: { conversationId, ...extraDetails },
    };
  }

  return {
    ok: true,
    kind: 'query_result',
    message: preview.message,
    details: {
      ...preview.details,
      statementPayload: preview.statementPayload,
      conversationId,
      ...extraDetails,
    },
  };
}

function toActionResponse(
  outcome: ConfirmActionOutcome,
  actionId: string,
  conversationId: string,
  decision: 'confirm' | 'cancel',
): KatipApiResponse {
  const ok = outcome.ok;
  return {
    ok,
    kind: ok ? (decision === 'confirm' ? 'completed' : 'cancelled') : 'validation_error',
    message: outcome.message,
    actionId,
    details: {
      status: outcome.status,
      recordId: outcome.recordId,
      idempotentReplay: outcome.idempotentReplay,
      epoch: outcome.epoch,
      conversationId,
      decidedActionId: actionId,
      actionState: ok
        ? decision === 'confirm'
          ? 'completed'
          : 'cancelled'
        : outcome.status === 'barrier_blocked'
          ? 'pending'
          : 'failed',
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
  private readonly coordinatorCache = new Map<string, KatipCoordinator>();
  private readonly conversationQueues = new Map<string, Promise<void>>();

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

  private async withConversationLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const predecessor = this.conversationQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = predecessor.catch(() => undefined).then(() => current);
    this.conversationQueues.set(key, tail);
    await predecessor.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (this.conversationQueues.get(key) === tail) this.conversationQueues.delete(key);
    }
  }

  private getConversationContext(
    uid: string,
    source: KatipSource,
    conversationId: string,
  ): KatipConversationContext | null {
    return this.wal.getConversationContext(uid, source, conversationId);
  }

  private assertActionOwnership(
    action: StoredPendingAction,
    uid: string,
    source: KatipSource,
    conversationId: string,
  ): string | undefined {
    if (action.uid !== uid || action.source !== source || action.conversationId !== conversationId) {
      return 'Bu işlem bu kullanıcı oturumuna veya konuşmaya ait değil.';
    }
    return undefined;
  }

  private async evaluateKatipMessage(params: {
    uid: string;
    message: string;
    source: KatipSource;
    conversationId: string;
    actionId: string;
  }): Promise<{
    preview: KatipPreviewResult;
    intent: ParsedKatipIntent;
    activeCustomerId?: string;
    customerCandidateIds?: string[];
  }> {
    const coordinator = this.getCoordinator(params.uid);
    return coordinator.readWithBarrier(async (snapshot, _inLock, signal) => {
      const previousContext = this.getConversationContext(
        params.uid,
        params.source,
        params.conversationId,
      );
      const anonymizedDraft = previousContext?.pendingDraft
        ? {
            intent: previousContext.pendingDraft.intent,
            emanetIslemTipi: previousContext.pendingDraft.emanetIslemTipi,
            borcIslemTipi: previousContext.pendingDraft.borcIslemTipi,
            typeQuery: previousContext.pendingDraft.typeQuery,
            amount: previousContext.pendingDraft.amount,
            amountUnit: previousContext.pendingDraft.amountUnit,
            categoryFilter: previousContext.pendingDraft.categoryFilter,
          }
        : undefined;

      const deterministicIntent = inferDeterministicKatipIntent(params.message);
      const draftFollowUp =
        (isWaitingForCustomerPhone(previousContext) && isCustomerPhoneReply(params.message)) ||
        (isWaitingForCustomerDuplicate(previousContext) && isCustomerDuplicateReply(params.message));
      let rawParsedIntent: ParsedKatipIntent;
      if (deterministicIntent) {
        rawParsedIntent = deterministicIntent;
      } else if (draftFollowUp) {
        // The server-side pending draft supplies the customer. No Gemini round-trip is needed.
        rawParsedIntent = { intent: 'unknown' };
      } else {
        try {
          rawParsedIntent = await parseKatipIntentWithGemini({
            apiKey: this.env.GEMINI_API_KEY,
            model: this.env.GEMINI_MODEL,
            baseUrl: this.env.GEMINI_API_BASE_URL,
            userMessage: params.message,
            activeTypes: snapshot.emanetTypes.map((type) => ({
              isim: type.isim,
              takipSekli: type.takipSekli,
              sembol: type.sembol,
            })),
            pendingDraft: anonymizedDraft,
            recentUserMessages: anonymizeRecentMessages(
              previousContext?.recentUserMessages,
              snapshot.customers,
            ),
            signal,
          });
        } catch (err) {
          if (!(err instanceof GeminiClientError)) throw err;
          throw err;
        }
      }

      const mergedIntent = enrichIntentFromUserMessage(
        mergePendingDraftWithIntent(
          previousContext?.pendingDraft,
          rawParsedIntent,
          params.message,
          snapshot,
        ),
        params.message,
      );
      // Resolve explicit names from the raw message before applying prior context.
      // Otherwise a search result cannot become the active customer, and an omitted
      // model customerQuery could accidentally reuse the previous customer.
      const explicitlyResolvedIntent = !mergedIntent.customerQuery
        ? {
            ...mergedIntent,
            customerQuery: inferCustomerQueryFromMessage(snapshot.customers, params.message),
          }
        : mergedIntent;
      const contextual = applyKatipConversationContext({
        intent: explicitlyResolvedIntent,
        snapshot,
        previousActiveCustomerId: previousContext?.activeCustomerId,
      });
      let intentForPreview = contextual.intent;
      if (
        intentForPreview.intent === 'mutate_customer_add' &&
        intentForPreview.newCustomer?.ad &&
        intentForPreview.newCustomer?.soyad &&
        !intentForPreview.customerDuplicatePreference
      ) {
        const requestedName = foldTurkishForSearch(
          `${intentForPreview.newCustomer.ad} ${intentForPreview.newCustomer.soyad}`,
        );
        const closeExisting = resolveCustomerMatches(
          snapshot.customers,
          `${intentForPreview.newCustomer.ad} ${intentForPreview.newCustomer.soyad}`,
        ).some((customer) =>
          foldTurkishForSearch(`${customer.ad} ${customer.soyad}`) !== requestedName,
        );
        if (closeExisting) {
          intentForPreview = { ...intentForPreview, customerDuplicateCheckAsked: true };
        }
      }
      const preview = evaluateKatipIntent({
        intent: intentForPreview,
        snapshot,
        uid: params.uid,
        source: params.source,
        actionId: params.actionId,
        userMessage: params.message,
      });

      return {
        preview,
        intent: intentForPreview,
        activeCustomerId: contextual.activeCustomerId,
        customerCandidateIds: contextual.customerCandidateIds,
      };
    });
  }

  private async supersedePendingAction(params: {
    uid: string;
    source: KatipSource;
    conversationId: string;
    actionId: string;
  }): Promise<{ ok: true } | { ok: false; message: string }> {
    const action = this.wal.getPendingAction(params.actionId);
    if (!action || action.status === 'cancelled' || action.status === 'expired' || action.status === 'failed') {
      return { ok: true };
    }
    const ownershipError = this.assertActionOwnership(
      action,
      params.uid,
      params.source,
      params.conversationId,
    );
    if (ownershipError) return { ok: false, message: ownershipError };
    if (action.status === 'completed') {
      return { ok: false, message: 'Önceki işlem zaten tamamlanmış. Yeni işlem için komutu yeniden yazın.' };
    }
    const outcome = await this.getCoordinator(params.uid).cancelPendingAction(params.actionId);
    if (!outcome.ok && outcome.status !== 'expired' && outcome.status !== 'cancelled') {
      return { ok: false, message: outcome.message };
    }
    return { ok: true };
  }

  private async decidePendingAction(params: {
    uid: string;
    source: KatipSource;
    conversationId: string;
    actionId: string;
    decision: 'confirm' | 'cancel';
  }): Promise<KatipApiResponse> {
    const context = this.getConversationContext(params.uid, params.source, params.conversationId);
    const action = this.wal.getPendingAction(params.actionId);
    if (!action) {
      return {
        ok: false,
        kind: 'validation_error',
        message: 'İşlem bulunamadı veya onay süresi sona ermiş olabilir.',
        actionId: params.actionId,
        details: { conversationId: params.conversationId, status: 'rejected' },
      };
    }
    const ownershipError = this.assertActionOwnership(
      action,
      params.uid,
      params.source,
      params.conversationId,
    );
    if (ownershipError) {
      return {
        ok: false,
        kind: 'validation_error',
        message: ownershipError,
        actionId: params.actionId,
        details: { conversationId: params.conversationId, status: 'forbidden' },
      };
    }

    const isReplay =
      (params.decision === 'confirm' && action.status === 'completed') ||
      (params.decision === 'cancel' && action.status === 'cancelled');
    if (context?.pendingActionId !== params.actionId && !isReplay) {
      return {
        ok: false,
        kind: 'validation_error',
        message: 'Bu işlem artık bu konuşmanın aktif onayı değil.',
        actionId: params.actionId,
        details: { conversationId: params.conversationId, status: 'superseded' },
      };
    }

    const coordinator = this.getCoordinator(params.uid);
    const outcome =
      params.decision === 'confirm'
        ? await coordinator.confirmPendingAction(params.actionId)
        : await coordinator.cancelPendingAction(params.actionId);

    let activeCustomerId = context?.activeCustomerId;
    if (outcome.ok && params.decision === 'confirm' && action.operationType === 'customer-add') {
      activeCustomerId = outcome.recordId;
    }
    if (outcome.status !== 'barrier_blocked') {
      this.wal.saveConversationContext(params.uid, {
        source: params.source,
        conversationId: params.conversationId,
        activeCustomerId,
        customerCandidateIds: context?.customerCandidateIds,
        lastIntent: context?.lastIntent,
        lastResultKind: context?.lastResultKind,
        lastDateFilter: context?.lastDateFilter,
        recentUserMessages: context?.recentUserMessages,
        pendingDraft: undefined,
        pendingActionId: undefined,
      });
    }
    return toActionResponse(outcome, params.actionId, params.conversationId, params.decision);
  }

  private async resetConversation(params: {
    uid: string;
    source: KatipSource;
    conversationId: string;
  }): Promise<KatipApiResponse> {
    const context = this.getConversationContext(params.uid, params.source, params.conversationId);
    if (context?.pendingActionId) {
      const superseded = await this.supersedePendingAction({
        ...params,
        actionId: context.pendingActionId,
      });
      if (!superseded.ok) {
        return {
          ok: false,
          kind: 'validation_error',
          message: superseded.message,
          details: { conversationId: params.conversationId },
        };
      }
    }
    this.wal.saveConversationContext(params.uid, {
      source: params.source,
      conversationId: params.conversationId,
      recentUserMessages: [],
    });
    return {
      ok: true,
      kind: 'query_result',
      message: 'Konuşma bağlamını temizledim. Yeni bir komutla başlayabiliriz.',
      details: { conversationId: params.conversationId, reset: true },
    };
  }

  private async processKatipMessage(params: {
    uid: string;
    message: string;
    source: KatipSource;
    conversationId: string;
    actionId: string;
    clientMessageId?: string;
  }): Promise<KatipApiResponse> {
    const previousContext = this.getConversationContext(params.uid, params.source, params.conversationId);
    if (params.clientMessageId) {
      const receipt = this.wal.getMessageReceipt(
        params.uid,
        params.source,
        params.conversationId,
        params.clientMessageId,
      );
      if (receipt && Date.now() - receipt.updatedAt < MESSAGE_RECEIPT_TTL_MS) {
        if (receipt.message !== params.message) {
          return {
            ok: false,
            kind: 'validation_error',
            message: 'Aynı mesaj kimliği farklı bir komutla tekrar kullanılamaz.',
            details: { conversationId: params.conversationId, status: 'conflict' },
          };
        }
        try {
          return JSON.parse(receipt.responseJson) as KatipApiResponse;
        } catch {
          // A corrupt receipt must never block the user; process the message safely again.
        }
      }
    }

    let response: KatipApiResponse | undefined;
    const draftFollowUp =
      (isWaitingForCustomerPhone(previousContext) && isCustomerPhoneReply(params.message)) ||
      (isWaitingForCustomerDuplicate(previousContext) && isCustomerDuplicateReply(params.message));
    if (isReset(params.message)) {
      response = await this.resetConversation(params);
    } else if (isConfirmation(params.message) && !draftFollowUp) {
      if (previousContext?.pendingActionId) {
        response = await this.decidePendingAction({
          ...params,
          actionId: previousContext.pendingActionId,
          decision: 'confirm',
        });
      } else {
        response = {
          ok: true,
          kind: 'clarification_needed',
          message: previousContext?.pendingDraft
            ? 'İşlem henüz onay özetine hazır değil. Eksik bilgiyi tamamlayalım; onayınızı daha sonra alacağım.'
            : 'Şu anda onay bekleyen bir işlem yok.',
          details: { conversationId: params.conversationId },
        };
      }
    } else if (isCancellation(params.message) && !draftFollowUp) {
      if (previousContext?.pendingActionId) {
        response = await this.decidePendingAction({
          ...params,
          actionId: previousContext.pendingActionId,
          decision: 'cancel',
        });
      } else {
        this.wal.saveConversationContext(params.uid, {
          source: params.source,
          conversationId: params.conversationId,
          activeCustomerId: previousContext?.activeCustomerId,
          customerCandidateIds: previousContext?.customerCandidateIds,
          lastIntent: previousContext?.lastIntent,
          lastResultKind: previousContext?.lastResultKind,
          lastDateFilter: previousContext?.lastDateFilter,
          recentUserMessages: previousContext?.recentUserMessages,
          pendingDraft: undefined,
          pendingActionId: undefined,
        });
        response = {
          ok: true,
          kind: 'cancelled',
          message: previousContext?.pendingDraft
            ? 'Hazırlanan işlem taslağını iptal ettim.'
            : 'İptal edilecek bekleyen bir işlem yok.',
          details: { conversationId: params.conversationId, status: 'cancelled' },
        };
      }
    } else if (foldControlText(params.message) === 'devam et' && previousContext?.pendingActionId) {
      const action = this.wal.getPendingAction(previousContext.pendingActionId);
      const ownershipError = action
        ? this.assertActionOwnership(action, params.uid, params.source, params.conversationId)
        : 'İşlem bulunamadı.';
      response = {
        ok: !ownershipError,
        kind: ownershipError ? 'validation_error' : 'query_result',
        message: ownershipError
          ? ownershipError
          : `Onay bekleyen işlem: ${action?.summary || ''}\nKaydetmemi onaylıyor musunuz?`,
        actionId: ownershipError ? undefined : previousContext.pendingActionId,
        details: { conversationId: params.conversationId },
      };
    } else {
      const evaluated = await this.evaluateKatipMessage(params);
      const isDraftIntent = evaluated.intent.intent.startsWith('mutate_');
      const shouldSupersede =
        Boolean(previousContext?.pendingActionId) &&
        (evaluated.preview.kind === 'needs_confirmation' ||
          (isDraftIntent && evaluated.preview.kind !== 'query_result'));
      let supersededActionId: string | undefined;
      if (shouldSupersede && previousContext?.pendingActionId) {
        const superseded = await this.supersedePendingAction({
          uid: params.uid,
          source: params.source,
          conversationId: params.conversationId,
          actionId: previousContext.pendingActionId,
        });
        if (!superseded.ok) {
          response = {
            ok: false,
            kind: 'validation_error',
            message: superseded.message,
            details: { conversationId: params.conversationId, status: 'barrier_blocked' },
          };
        } else {
          supersededActionId = previousContext.pendingActionId;
        }
      }

      if (!response) {
        if (evaluated.preview.kind === 'needs_confirmation' && evaluated.preview.pendingAction) {
          const pendingAction: PendingActionInput = {
            ...evaluated.preview.pendingAction,
            conversationId: params.conversationId,
          };
          await this.getCoordinator(params.uid).registerPendingAction(pendingAction);
          this.wal.saveConversationContext(params.uid, {
            source: params.source,
            conversationId: params.conversationId,
            activeCustomerId: evaluated.activeCustomerId,
            customerCandidateIds:
              evaluated.customerCandidateIds ?? previousContext?.customerCandidateIds,
            lastIntent: evaluated.intent.intent,
            lastResultKind: evaluated.preview.kind,
            lastDateFilter: evaluated.intent.dateFilter ?? previousContext?.lastDateFilter,
            recentUserMessages: [
              ...(previousContext?.recentUserMessages || []),
              params.message,
            ].slice(-20),
            pendingDraft: undefined,
            pendingActionId: pendingAction.actionId,
          });
          response = toKatipApiResponse(
            { ...evaluated.preview, pendingAction },
            params.conversationId,
            supersededActionId ? { supersededActionId } : {},
          );
        } else {
          this.wal.saveConversationContext(params.uid, {
            source: params.source,
            conversationId: params.conversationId,
            activeCustomerId: evaluated.activeCustomerId,
            customerCandidateIds:
              evaluated.customerCandidateIds ?? previousContext?.customerCandidateIds,
            lastIntent: evaluated.intent.intent,
            lastResultKind: evaluated.preview.kind,
            lastDateFilter: evaluated.intent.dateFilter ?? previousContext?.lastDateFilter,
            recentUserMessages: [
              ...(previousContext?.recentUserMessages || []),
              params.message,
            ].slice(-20),
            pendingDraft:
              evaluated.preview.kind === 'clarification_needed' && isDraftIntent
                ? evaluated.intent
                : undefined,
            pendingActionId: supersededActionId ? undefined : previousContext?.pendingActionId,
          });
          response = toKatipApiResponse(
            evaluated.preview,
            params.conversationId,
            supersededActionId ? { supersededActionId } : {},
          );
        }
      }
    }

    if (!response) {
      throw new Error('KÂTİP mesaj işleme sonucu oluşturulamadı.');
    }

    if (params.clientMessageId) {
      this.wal.saveMessageReceipt({
        uid: params.uid,
        source: params.source,
        conversationId: params.conversationId,
        clientMessageId: params.clientMessageId,
        message: params.message,
        responseJson: JSON.stringify(response),
        updatedAt: Date.now(),
      });
    }
    return response;
  }

  public async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== 'POST') {
      return jsonResponse({ ok: false, message: 'Yalnızca POST desteklenir.' }, 405);
    }

    try {
      if (url.pathname === '/do/katip-message') {
        const body = (await request.json()) as {
          uid: string;
          message: string;
          conversationId?: string;
          clientMessageId?: string;
        };
        const res = await this.handleWebKatipMessage(body.uid, body.message, {
          conversationId: body.conversationId,
          clientMessageId: body.clientMessageId,
        });
        return jsonResponse(res, res.ok ? 200 : 400);
      }

      if (url.pathname === '/do/confirm' || url.pathname === '/do/cancel') {
        const body = (await request.json()) as {
          uid: string;
          actionId: string;
          conversationId?: string;
        };
        const uid = String(body.uid || '').trim();
        const actionId = String(body.actionId || '').trim();
        const conversationId = normalizeSessionId(body.conversationId, WEB_CONVERSATION_ID);
        if (!uid || !actionId) {
          return jsonResponse(
            { ok: false, kind: 'validation_error', message: 'Kullanıcı veya işlem kimliği eksik.' },
            400,
          );
        }
        const res = await this.withConversationLock(`${uid}:web:${conversationId}`, () =>
          this.decidePendingAction({
            uid,
            source: 'web',
            conversationId,
            actionId,
            decision: url.pathname === '/do/confirm' ? 'confirm' : 'cancel',
          }),
        );
        return jsonResponse(res, res.ok ? 200 : res.details?.status === 'forbidden' ? 403 : 409);
      }

      if (url.pathname === '/do/katip-reset') {
        const body = (await request.json()) as { uid: string; conversationId?: string };
        const uid = String(body.uid || '').trim();
        const conversationId = normalizeSessionId(body.conversationId, WEB_CONVERSATION_ID);
        if (!uid) return jsonResponse({ ok: false, message: 'Kullanıcı kimliği eksik.' }, 400);
        const res = await this.withConversationLock(`${uid}:web:${conversationId}`, () =>
          this.resetConversation({ uid, source: 'web', conversationId }),
        );
        return jsonResponse(res, res.ok ? 200 : 409);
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
        const body = (await request.json()) as { uid: string; update: TelegramUpdatePayload };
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

  private async handleWebKatipMessage(
    uid: string,
    rawMessage: string,
    options?: { conversationId?: string; clientMessageId?: string },
  ): Promise<KatipApiResponse> {
    const cleanUid = String(uid || '').trim();
    const message = String(rawMessage || '').trim();
    const conversationId = normalizeSessionId(options?.conversationId, WEB_CONVERSATION_ID);
    const clientMessageId = normalizeSessionId(options?.clientMessageId) || undefined;
    if (!cleanUid || !message) {
      return {
        ok: false,
        kind: 'validation_error',
        message: 'Lütfen KÂTİP için bir komut veya soru yazın.',
      };
    }
    if (message.length > MAX_KATIP_MESSAGE_LENGTH) {
      return {
        ok: false,
        kind: 'validation_error',
        message: `KÂTİP mesajı en fazla ${MAX_KATIP_MESSAGE_LENGTH} karakter olabilir.`,
      };
    }
    return this.withConversationLock(`${cleanUid}:web:${conversationId}`, () =>
      this.processKatipMessage({
        uid: cleanUid,
        message,
        source: 'web',
        conversationId,
        clientMessageId,
        actionId: generateActionId('web'),
      }),
    );
  }

  private async handleTelegramUpdate(uid: string, update: TelegramUpdatePayload) {
    const actor = extractTelegramActor(update);
    if (actor.kind === 'unsupported' || !actor.chatId) {
      return { status: 'completed', message: 'Desteklenmeyen güncelleme tipi yoksayıldı.' };
    }
    return this.withConversationLock(`${uid}:telegram:${actor.chatId}`, () =>
      this.handleTelegramUpdateLocked(uid, update, actor),
    );
  }

  private async handleTelegramUpdateLocked(
    uid: string,
    update: TelegramUpdatePayload,
    actor: ReturnType<typeof extractTelegramActor> & { chatId: string },
  ) {
    const coordinator = this.getCoordinator(uid);
    const botToken = this.env.TELEGRAM_BOT_TOKEN || '';
    const tgBaseUrl = this.env.TELEGRAM_API_BASE_URL;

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

          const response = await this.decidePendingAction({
            uid,
            source: 'telegram',
            conversationId: actor.chatId,
            actionId,
            decision: isConfirm ? 'confirm' : 'cancel',
          });
          const outcome: ConfirmActionOutcome = {
            ok: response.ok,
            status: (response.details?.status || 'rejected') as ConfirmActionOutcome['status'],
            message: response.message,
            recordId:
              typeof response.details?.recordId === 'string' ? response.details.recordId : undefined,
            idempotentReplay: response.details?.idempotentReplay === true,
            epoch: typeof response.details?.epoch === 'number' ? response.details.epoch : undefined,
          };

          if (actor.callbackQueryId) {
            await answerTelegramCallbackQuery({
              botToken,
              baseUrl: tgBaseUrl,
              callbackQueryId: actor.callbackQueryId,
              text: outcome.ok ? 'İşlem işlendi.' : 'İşlem reddedildi.',
            });
          }
          if (botToken) {
            await sendTelegramMessage({
              botToken,
              baseUrl: tgBaseUrl,
              chatId: actor.chatId,
              text: `${outcome.ok ? '✅' : '⚠️'} ${outcome.message}`,
            });
          }
          return outcome;
        },
      });
    }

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
            text = (
              await transcribeKatipAudioWithGemini({
                apiKey: this.env.GEMINI_API_KEY,
                model: this.env.GEMINI_MODEL,
                baseUrl: this.env.GEMINI_API_BASE_URL,
                audioBase64: downloaded.audioBase64,
                mimeType: downloaded.mimeType,
              })
            ).trim();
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
        }

        if (!text) return 'Boş mesaj yoksayıldı.';
        if (text === '/start' || text === '/yardim' || text === '/help') {
          const helpText = [
            'Merhaba! Ben KÂTİP (Emanet Defteri Asistanı).',
            'Defterde yapabileceklerim:',
            '• Müşteri bulma, ekleme, iletişim bilgisi güncelleme ve detaylarını gösterme',
            '• Emanet/borç/net bakiye, müşteri hareketleri, ekstre ve dönem raporları',
            '• Onayınızla emanet bırakma/iade, borç ekleme/ödeme; kayıt ve tür güncelleme/silme',
            '• Tema ve yedekleme tercihlerini görme/değiştirme; çöp kutusunu yönetme',
            '• En yüksek emanet/borç sıralaması, müşteri karşılaştırması, eksik iletişim ve hareketsiz müşteri analizi',
            'Daha iyi anlamam için düzeltme yapabilir veya önceki mesajınıza "onun", "aynısı" diyerek devam edebilirsiniz.',
            'Örnekler:',
            '• "Ahmet Yılmaz bakiyesi ne?"',
            '• "Ahmet Yılmaz şu anda hangi emanetlere sahip?"',
            '• "Ahmet Yılmaz son 5 hareketini göster"',
            '• "Ahmet Yılmaz 10 gram has altın emanet ekle"',
            '• "Ahmet Yılmaz 5 gram has altın emanet iade et"',
            '• "Bugün hangi işlemler yapıldı?"',
            '• "Bu ay en çok borcu olan ilk 5 müşteriyi bul"',
            '• "Ahmet Yılmaz ile Mehmet Kaya’yı karşılaştır"',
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

        const response = await this.processKatipMessage({
          uid,
          message: text,
          source: 'telegram',
          conversationId: actor.chatId,
          actionId: generateActionId(`tg_${actor.updateId}`),
        });
        const transcriptBanner = fromVoice ? `🎙️ Algılanan komut: "${text}"\n\n` : '';
        if (botToken) {
          if (response.kind === 'needs_confirmation' && response.actionId) {
            await sendTelegramMessage({
              botToken,
              baseUrl: tgBaseUrl,
              chatId: actor.chatId,
              text: `${transcriptBanner}${response.message}`,
              inlineKeyboard: [
                [
                  {
                    text: '✅ Onayla',
                    callback_data: `katip_confirm:${response.actionId}`,
                  },
                  {
                    text: '❌ İptal Et',
                    callback_data: `katip_cancel:${response.actionId}`,
                  },
                ],
              ],
            });
          } else {
            const statement = response.details?.statementPayload;
            const message =
              statement && typeof statement === 'object'
                ? formatStatementForTelegram(statement as never)
                : response.message;
            await sendTelegramMessage({
              botToken,
              baseUrl: tgBaseUrl,
              chatId: actor.chatId,
              text: `${transcriptBanner}${message}`,
            });
          }
        }
        return `${transcriptBanner}${response.message}`;
      },
    });
  }
}
