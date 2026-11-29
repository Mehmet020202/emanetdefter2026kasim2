import { describe, expect, it } from 'vitest';
import { KatipCoordinator } from '../coordinator';
import {
  getSafeKatipErrorMessage,
  KATIP_CONFIGURATION_ERROR_MESSAGE,
  KatipPublicError,
} from '../errors';
import { AuthVerificationError } from '../firebaseAuth';
import { GeminiClientError } from '../geminiClient';
import { FirebaseRtdbRestClient, RtdbRestError } from '../rtdbRestClient';
import { MockRtdbAdapter } from '../rtdbRuleSimulator';
import {
  answerTelegramCallbackQuery,
  downloadTelegramFile,
  sendTelegramMessage,
  TelegramClientError,
} from '../telegramHandler';
import type { LedgerSnapshot } from '../types';
import { InMemoryWalStore } from '../walStore';

describe('KÂTİP public error boundaries', () => {
  it('keeps explicitly public messages and hides unknown internal details', () => {
    const secret = 'INTERNAL_SECRET_UPSTREAM_DETAIL';
    expect(getSafeKatipErrorMessage(new Error(secret))).not.toContain(secret);
    expect(getSafeKatipErrorMessage(new Error(secret), 'Güvenli yedek mesaj.')).toBe(
      'Güvenli yedek mesaj.',
    );
    expect(getSafeKatipErrorMessage(new KatipPublicError('Güvenli doğrulama mesajı.'))).toBe(
      'Güvenli doğrulama mesajı.',
    );
    expect(getSafeKatipErrorMessage(new GeminiClientError('Gemini geçici olarak yoğun.', 429))).toBe(
      'Gemini geçici olarak yoğun.',
    );
    expect(getSafeKatipErrorMessage(new AuthVerificationError(secret, 500))).toBe(
      KATIP_CONFIGURATION_ERROR_MESSAGE,
    );
  });

  it('does not expose Firebase response bodies or user paths', async () => {
    const secret = 'FIREBASE_UPSTREAM_SECRET';
    const client = new FirebaseRtdbRestClient(
      'https://example-default-rtdb.firebasedatabase.app',
      async () =>
        new Response(JSON.stringify({ error: secret }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    const error = await client.fetchSnapshot('private-uid', 'private-token').catch((err) => err);
    expect(error).toBeInstanceOf(RtdbRestError);
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toContain('private-uid');
    expect(error.message).not.toContain('private-token');
  });

  it('does not expose Telegram response bodies', async () => {
    const secret = 'TELEGRAM_UPSTREAM_SECRET';
    const fetchFn = async () =>
      new Response(JSON.stringify({ description: secret }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });

    await expect(
      sendTelegramMessage({
        botToken: 'bot-token',
        chatId: 'chat-id',
        text: 'test',
        fetchFn,
      }),
    ).rejects.toMatchObject({
      name: 'TelegramClientError',
      message: expect.not.stringContaining(secret),
    });
    await expect(
      answerTelegramCallbackQuery({
        botToken: 'bot-token',
        callbackQueryId: 'callback-id',
        fetchFn,
      }),
    ).rejects.toBeInstanceOf(TelegramClientError);
    await expect(
      downloadTelegramFile({
        botToken: 'bot-token',
        fileId: 'file-id',
        fetchFn,
      }),
    ).rejects.toMatchObject({ message: expect.not.stringContaining(secret) });
  });

  it('returns a safe ledger result while retaining post-WAL diagnostics only internally', async () => {
    const secret = 'COORDINATOR_INTERNAL_SECRET';
    const now = '2026-11-29T10:00:00.000Z';
    const snapshot: LedgerSnapshot = {
      customers: [
        {
          id: 'c1',
          ad: 'Ahmet',
          soyad: 'Yılmaz',
          telefon: '',
          email: '',
          adres: '',
          not: '',
          sira: 1,
          createdAt: now,
          updatedAt: now,
        },
      ],
      emanetTypes: [
        {
          id: 't1',
          isim: 'Has Altın',
          takipSekli: 'gram',
          sembol: 'Au',
          renk: '#B38B3F',
          aciklama: '',
          createdAt: now,
          updatedAt: now,
        },
      ],
      emanets: [],
      debts: [],
      trash: [],
    };
    const rtdb = new MockRtdbAdapter();
    rtdb.seedUser('u1', snapshot);
    const wal = new InMemoryWalStore();
    const coordinator = new KatipCoordinator({
      uid: 'u1',
      wal,
      rtdb,
      getAuthToken: async () => 'coordinator-token',
      hooks: {
        onBeforeFinancialPut: () => {
          throw new Error(secret);
        },
      },
    });

    const result = await coordinator.executeLedgerCommand({
      kind: 'emanet_save',
      clientMutationId: 'safe_error_boundary',
      mode: 'create',
      record: {
        musteriId: 'c1',
        turId: 't1',
        islemTipi: 'emanet-birak',
        miktar: 1,
      },
    });
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain(secret);
    expect(wal.getWalEntry('ledger_safe_error_boundary')?.errorMessage).toContain(secret);
  });
});
