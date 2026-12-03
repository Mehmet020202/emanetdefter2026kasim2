import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KatipCoordinator } from '../coordinator';
import { KatipCoordinatorDO, type WorkerEnv } from '../durableObject';
import { base64UrlEncodeJson } from '../firebaseAuth';
import type { KatipApiResponse } from '../ledgerContract';
import { MockRtdbAdapter } from '../rtdbRuleSimulator';
import type {
  DurableObjectStateLike,
  LedgerSnapshot,
  ParsedKatipIntent,
  SqlCursorLike,
  SqlStorageLike,
  WalEntry,
} from '../types';
import { SqliteWalStore } from '../walStore';

const OWNER_UID = 'owner_uid';
const MAIN_CONVERSATION = 'conv_main';

function createNodeSqliteAdapter(db: DatabaseSync): SqlStorageLike {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursorLike<T> {
      const normalized = query.trim().toUpperCase();
      if (normalized.startsWith('SELECT')) {
        const rows = db
          .prepare(query)
          .all(...(bindings as Array<string | number | null>)) as T[];
        return {
          toArray: () => rows,
          one: () => (rows.length > 0 ? rows[0] : null),
        };
      }
      if (bindings.length === 0) {
        db.exec(query);
        return { toArray: () => [], one: () => null };
      }
      db.prepare(query).run(...(bindings as Array<string | number | null>));
      return { toArray: () => [], one: () => null };
    },
  };
}

function coordinatorToken(uid: string): string {
  const header = base64UrlEncodeJson({ alg: 'RS256', typ: 'JWT' });
  const payload = base64UrlEncodeJson({ sub: uid, uid, katipCoordinator: true });
  return `${header}.${payload}.test_signature`;
}

function createSnapshot(): LedgerSnapshot {
  const now = new Date().toISOString();
  return {
    customers: [
      {
        id: 'c_ahmet',
        ad: 'Ahmet',
        soyad: 'Altığ',
        telefon: '05550000001',
        email: '',
        adres: '',
        not: '',
        sira: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'c_ziya',
        ad: 'Ziya',
        soyad: 'Bozkurt',
        telefon: '05550000002',
        email: '',
        adres: '',
        not: '',
        sira: 2,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'c_mehmet',
        ad: 'Mehmet',
        soyad: 'Kaya',
        telefon: '',
        email: '',
        adres: '',
        not: '',
        sira: 3,
        createdAt: now,
        updatedAt: now,
      },
    ],
    emanetTypes: [
      {
        id: 't_has',
        isim: 'Has Altın',
        takipSekli: 'gram',
        sembol: 'Au',
        renk: '#B38B3F',
        aciklama: '',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 't_22',
        isim: '22 Ayar Bilezik',
        takipSekli: 'gram',
        sembol: '22K',
        renk: '#B38B3F',
        aciklama: '',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 't_tl',
        isim: 'Türk Lirası',
        takipSekli: 'TL',
        sembol: '₺',
        renk: '#2F6F4E',
        aciklama: '',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 't_coin',
        isim: 'Cumhuriyet Altını',
        takipSekli: 'adet',
        sembol: 'CA',
        renk: '#B38B3F',
        aciklama: '',
        createdAt: now,
        updatedAt: now,
      },
    ],
    emanets: [
      {
        id: 'e_ahmet_has',
        musteriId: 'c_ahmet',
        turId: 't_has',
        islemTipi: 'emanet-birak',
        miktar: 20,
        aciklama: 'Opening deposit',
        tarih: now,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'e_ziya_22',
        musteriId: 'c_ziya',
        turId: 't_22',
        islemTipi: 'emanet-birak',
        miktar: 10,
        aciklama: 'Opening deposit',
        tarih: now,
        createdAt: now,
        updatedAt: now,
      },
    ],
    debts: [
      {
        id: 'd_ahmet',
        musteriId: 'c_ahmet',
        turId: 't_tl',
        islemTipi: 'borc-ver',
        miktar: 1500,
        aciklama: 'Opening debt',
        tarih: now,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'd_ahmet_payment',
        musteriId: 'c_ahmet',
        turId: 't_tl',
        islemTipi: 'borc-ode',
        miktar: 500,
        aciklama: 'Opening payment',
        tarih: now,
        createdAt: now,
        updatedAt: now,
      },
    ],
    trash: [],
  };
}

interface GeminiRequestBody {
  contents?: Array<{ parts?: Array<{ text?: string }> }>;
  systemInstruction?: { parts?: Array<{ text?: string }> };
}

interface RuntimeHarness {
  db: DatabaseSync;
  wal: SqliteWalStore;
  rtdb: MockRtdbAdapter;
  coordinator: KatipCoordinatorDO;
  geminiRequests: GeminiRequestBody[];
  setIntent(message: string, intent: ParsedKatipIntent): void;
  addUser(uid: string, snapshot: LedgerSnapshot): void;
  send(
    message: string,
    options?: {
      uid?: string;
      conversationId?: string;
      clientMessageId?: string;
    },
  ): Promise<{ status: number; body: KatipApiResponse }>;
  decide(
    path: '/do/confirm' | '/do/cancel',
    actionId: string,
    options?: { uid?: string; conversationId?: string },
  ): Promise<{ status: number; body: KatipApiResponse }>;
  reset(conversationId?: string): Promise<{ status: number; body: KatipApiResponse }>;
  telegramText(updateId: number, text: string): Promise<{ status: number; body: { status: string; message: string } }>;
  close(): void;
}

const openDatabases: DatabaseSync[] = [];

async function createRuntimeHarness(snapshot = createSnapshot()): Promise<RuntimeHarness> {
  const db = new DatabaseSync(':memory:');
  openDatabases.push(db);
  const wal = new SqliteWalStore(createNodeSqliteAdapter(db));
  wal.initSchema();
  const rtdb = new MockRtdbAdapter();
  rtdb.seedUser(OWNER_UID, snapshot);

  const state: DurableObjectStateLike = {
    id: { toString: () => 'test-coordinator' },
    storage: { sql: createNodeSqliteAdapter(db) },
    blockConcurrencyWhile: async <T>(callback: () => Promise<T>): Promise<T> => callback(),
  };
  const env: WorkerEnv = {
    KATIP_COORDINATOR: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response('{}') }),
    },
    FIREBASE_PROJECT_ID: 'test-project',
    FIREBASE_DATABASE_URL: 'https://database.test',
    FIREBASE_WEB_API_KEY: 'test-web-key',
    FIREBASE_SERVICE_ACCOUNT_JSON: '{}',
    GEMINI_API_KEY: 'test-gemini-key',
    GEMINI_MODEL: 'gemini-test',
    GEMINI_API_BASE_URL: 'https://gemini.test/v1beta',
  };
  const coordinator = new KatipCoordinatorDO(state, env);
  const coordinatorCache = (
    coordinator as unknown as { coordinatorCache: Map<string, KatipCoordinator> }
  ).coordinatorCache;

  const addCoordinator = (uid: string): void => {
    coordinatorCache.set(
      uid,
      new KatipCoordinator({
        uid,
        wal,
        rtdb,
        getAuthToken: async () => coordinatorToken(uid),
      }),
    );
  };
  addCoordinator(OWNER_UID);

  const intents = new Map<string, ParsedKatipIntent>();
  const geminiRequests: GeminiRequestBody[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (!url.startsWith('https://gemini.test/')) {
        throw new Error(`Unexpected outbound fetch: ${url}`);
      }
      const request = JSON.parse(String(init?.body || '{}')) as GeminiRequestBody;
      geminiRequests.push(request);
      const current = request.contents?.[request.contents.length - 1];
      const message = current?.parts?.[0]?.text || '';
      const intent = intents.get(message) ?? { intent: 'unknown' };
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(intent) }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }),
  );

  const post = async (
    path: string,
    payload: Record<string, unknown>,
  ): Promise<{ status: number; body: KatipApiResponse }> => {
    const response = await coordinator.fetch(
      new Request(`https://coordinator.test${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    );
    return { status: response.status, body: (await response.json()) as KatipApiResponse };
  };

  return {
    db,
    wal,
    rtdb,
    coordinator,
    geminiRequests,
    setIntent: (message, intent) => intents.set(message, intent),
    addUser: (uid, userSnapshot) => {
      rtdb.seedUser(uid, userSnapshot);
      addCoordinator(uid);
    },
    send: (message, options) =>
      post('/do/katip-message', {
        uid: options?.uid ?? OWNER_UID,
        message,
        conversationId: options?.conversationId ?? MAIN_CONVERSATION,
        clientMessageId: options?.clientMessageId,
      }),
    decide: (path, actionId, options) =>
      post(path, {
        uid: options?.uid ?? OWNER_UID,
        actionId,
        conversationId: options?.conversationId ?? MAIN_CONVERSATION,
      }),
    reset: (conversationId = MAIN_CONVERSATION) =>
      post('/do/katip-reset', { uid: OWNER_UID, conversationId }),
    telegramText: async (updateId, text) => {
      const response = await coordinator.fetch(
        new Request('https://coordinator.test/do/telegram-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uid: OWNER_UID,
            update: {
              update_id: updateId,
              message: {
                message_id: updateId,
                from: { id: 777888 },
                chat: { id: 777888 },
                text,
              },
            },
          }),
        }),
      );
      return {
        status: response.status,
        body: (await response.json()) as { status: string; message: string },
      };
    },
    close: () => db.close(),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const db of openDatabases.splice(0)) {
    try {
      db.close();
    } catch {
      // A failed harness may already have closed its database.
    }
  }
});

describe('KÂTİP conversational runtime', () => {
  it('runs the exact Ahmet search/open/debt/deposit/cancel/Ziya flow without mixing customers', async () => {
    const harness = await createRuntimeHarness();
    harness.setIntent('Peki ona 5 gram has altın emanet aldım.', {
      intent: 'mutate_emanet',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Has Altın',
      amount: 5,
      amountUnit: 'gram',
    });
    // Deliberately omit customerQuery: the server must resolve Ziya from the raw message.
    harness.setIntent("Ziya Bozkurt'a 10 gram 22 ayar bilezik emanet aldım.", {
      intent: 'mutate_emanet',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: '22 Ayar Bilezik',
      amount: 10,
      amountUnit: 'gram',
    });

    const search = await harness.send('Ahmet müşterisini ara.');
    expect(search.status).toBe(200);
    expect(search.body.message).toContain('Ahmet Altığ');
    expect(harness.wal.getConversationContext(OWNER_UID, 'web', MAIN_CONVERSATION)?.activeCustomerId).toBe(
      'c_ahmet',
    );

    const open = await harness.send('Aç.');
    expect(open.body.message).toContain('Ahmet Altığ müşteri detaylarını açtım');
    expect(open.body.details?.navigateTo).toBe('/musteriler/c_ahmet');

    const debt = await harness.send('Ne kadar borcu var?');
    expect(debt.body.message).toContain('Ahmet Altığ');
    expect(debt.body.message).toContain('1.000,00 TL');

    const emanetCountBefore = Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).emanets).length;
    const ahmetDeposit = await harness.send('Peki ona 5 gram has altın emanet aldım.');
    expect(ahmetDeposit.body.kind).toBe('needs_confirmation');
    expect(ahmetDeposit.body.summary).toContain('Ahmet Altığ');
    expect(ahmetDeposit.body.summary).toContain('5,00 gram');
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).emanets)).toHaveLength(emanetCountBefore);

    const cancelled = await harness.send('Hayır.');
    expect(cancelled.body.kind).toBe('cancelled');
    expect(cancelled.body.details?.actionState).toBe('cancelled');
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).emanets)).toHaveLength(emanetCountBefore);

    const ziyaDeposit = await harness.send("Ziya Bozkurt'a 10 gram 22 ayar bilezik emanet aldım.");
    expect(ziyaDeposit.body.kind).toBe('needs_confirmation');
    expect(ziyaDeposit.body.summary).toContain('Ziya Bozkurt');
    expect(ziyaDeposit.body.summary).toContain('10,00 gram');
    expect(ziyaDeposit.body.summary).not.toContain('Ahmet Altığ');
    const context = harness.wal.getConversationContext(OWNER_UID, 'web', MAIN_CONVERSATION);
    expect(context?.activeCustomerId).toBe('c_ziya');
    expect(harness.wal.getPendingAction(ziyaDeposit.body.actionId!)?.musteriId).toBe('c_ziya');
  });

  it('keeps follow-up queries on the active customer and honors a new explicit customer', async () => {
    const harness = await createRuntimeHarness();
    await harness.send('Ahmet müşterisini ara.');

    const emanet = await harness.send('Peki emaneti?');
    expect(emanet.body.message).toContain('Ahmet Altığ');
    expect(emanet.body.message).toContain('20,00 gram');

    const transactions = await harness.send('Son işlemleri de göster.');
    expect(transactions.body.message).toContain('Ahmet Altığ Son İşlemleri');

    harness.setIntent("Ziya Bozkurt'a 3 gram has altın emanet aldım.", {
      intent: 'mutate_emanet',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Has Altın',
      amount: 3,
      amountUnit: 'gram',
    });
    const switched = await harness.send("Ziya Bozkurt'a 3 gram has altın emanet aldım.");
    expect(switched.body.summary).toContain('Ziya Bozkurt');
    expect(switched.body.summary).not.toContain('Ahmet Altığ');

    const ziyaEmanet = await harness.send('Peki emaneti?');
    expect(ziyaEmanet.body.message).toContain('Ziya Bozkurt');
    expect(ziyaEmanet.body.message).toContain('10,00 gram');
  });

  it('creates a customer only after explicit confirmation and makes the new customer active', async () => {
    const harness = await createRuntimeHarness();
    harness.setIntent('Ayşe Demir adına yeni müşteri oluştur, telefon 05550000003.', {
      intent: 'mutate_customer_add',
      newCustomer: { ad: 'Ayşe', soyad: 'Demir', telefon: '05550000003' },
    });

    const preview = await harness.send('Ayşe Demir adına yeni müşteri oluştur, telefon 05550000003.');
    expect(preview.body.kind).toBe('needs_confirmation');
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).customers)).toHaveLength(3);

    const confirmed = await harness.send('Evet.');
    expect(confirmed.body.kind).toBe('completed');
    const store = harness.rtdb.getRawUserStore(OWNER_UID);
    expect(Object.keys(store.customers)).toHaveLength(4);
    const created = Object.values(store.customers).find((customer) => customer.ad === 'Ayşe');
    expect(created?.soyad).toBe('Demir');
    expect(harness.wal.getConversationContext(OWNER_UID, 'web', MAIN_CONVERSATION)?.activeCustomerId).toBe(
      created?.id,
    );
  });

  it('keeps “hayır” as the optional-phone answer and handles the short flow without Gemini latency', async () => {
    const harness = await createRuntimeHarness();
    const initial = await harness.send('Yeni müşteri olmuştur Ahmet Sazan.');
    expect(initial.body.kind).toBe('clarification_needed');
    expect(initial.body.message).toContain('telefon numarasını da eklemek ister misiniz');
    expect(harness.geminiRequests).toHaveLength(0);

    const noPhone = await harness.send('Hayır.');
    expect(noPhone.body.kind).toBe('needs_confirmation');
    expect(noPhone.body.summary).toContain('Ahmet Sazan');
    expect(harness.geminiRequests).toHaveLength(0);

    const saved = await harness.send('Evet.');
    expect(saved.body.kind).toBe('completed');
    const created = Object.values(harness.rtdb.getRawUserStore(OWNER_UID).customers)
      .find((customer) => customer.ad === 'Ahmet' && customer.soyad === 'Sazan');
    expect(created).toBeDefined();
    expect(created?.telefon).toBe('');
    expect(harness.geminiRequests).toHaveLength(0);
  });

  it('checks a near-duplicate customer name before offering a new-customer confirmation', async () => {
    const harness = await createRuntimeHarness();
    const message = 'Yeni müşteri olmuştur Ahmet Altig.';
    const duplicateCheck = await harness.send(message);
    expect(duplicateCheck.body.kind).toBe('clarification_needed');
    expect(duplicateCheck.body.message).toContain('Ahmet Altığ');
    expect(harness.geminiRequests).toHaveLength(0);
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).customers)).toHaveLength(3);

    const differentPerson = await harness.send('Yeni kişi.');
    expect(differentPerson.body.kind).toBe('clarification_needed');
    expect(differentPerson.body.message).toContain('telefon numarasını da eklemek ister misiniz');
    expect(harness.geminiRequests).toHaveLength(0);

    const noPhone = await harness.send('Hayır.');
    expect(noPhone.body.kind).toBe('needs_confirmation');
    expect(noPhone.body.summary).toContain('Ahmet Altig');
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).customers)).toHaveLength(3);
  });

  it('prepares and confirms an emanet deposit with kilogram-to-gram normalization', async () => {
    const harness = await createRuntimeHarness();
    harness.setIntent("Ahmet'e 1 kilogram has altın emanet ekle.", {
      intent: 'mutate_emanet',
      customerQuery: 'Ahmet Altığ',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Has Altın',
      amount: 1,
      amountUnit: 'kilogram',
    });

    const preview = await harness.send("Ahmet'e 1 kilogram has altın emanet ekle.");
    expect(preview.body.kind).toBe('needs_confirmation');
    expect(preview.body.summary).toContain('1.000,00 gram');
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).emanets)).toHaveLength(2);

    const confirmed = await harness.send('Onaylıyorum.');
    expect(confirmed.body.kind).toBe('completed');
    const records = Object.values(harness.rtdb.getRawUserStore(OWNER_UID).emanets);
    const created = records.find((record) => record.id === confirmed.body.details?.recordId);
    expect(created).toMatchObject({ musteriId: 'c_ahmet', turId: 't_has', miktar: 1000 });
  });

  it('prepares and confirms an emanet return against the trusted live balance', async () => {
    const harness = await createRuntimeHarness();
    harness.setIntent("Ahmet'in 5 gram has altın emanetini geri verdim.", {
      intent: 'mutate_emanet',
      customerQuery: 'Ahmet Altığ',
      emanetIslemTipi: 'emanet-al',
      typeQuery: 'Has Altın',
      amount: 5,
      amountUnit: 'gram',
    });

    const preview = await harness.send("Ahmet'in 5 gram has altın emanetini geri verdim.");
    expect(preview.body.kind).toBe('needs_confirmation');
    expect(preview.body.summary).toContain('Emanet iadesi');
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).emanets)).toHaveLength(2);

    expect((await harness.send('Evet.')).body.kind).toBe('completed');
    const balance = await harness.send('Peki emaneti?');
    expect(balance.body.message).toContain('15,00 gram');
  });

  it('handles debt creation and collection as separate confirmed financial operations', async () => {
    const harness = await createRuntimeHarness();
    harness.setIntent("Ahmet'e 5000 TL borç verdim.", {
      intent: 'mutate_debt',
      customerQuery: 'Ahmet Altığ',
      borcIslemTipi: 'borc-ver',
      typeQuery: 'Türk Lirası',
      amount: 5000,
      amountUnit: 'TL',
    });
    harness.setIntent('Ahmet 500 lira borcunu ödedi.', {
      intent: 'mutate_debt',
      customerQuery: 'Ahmet Altığ',
      borcIslemTipi: 'borc-ode',
      typeQuery: 'Türk Lirası',
      amount: 500,
      amountUnit: 'TL',
    });

    const debtPreview = await harness.send("Ahmet'e 5000 TL borç verdim.");
    expect(debtPreview.body.kind).toBe('needs_confirmation');
    expect(debtPreview.body.summary).toContain('Borç verme');
    expect((await harness.send('Evet.')).body.kind).toBe('completed');
    expect((await harness.send('Ne kadar borcu var?')).body.message).toContain('6.000,00 TL');

    const paymentPreview = await harness.send('Ahmet 500 lira borcunu ödedi.');
    expect(paymentPreview.body.kind).toBe('needs_confirmation');
    expect(paymentPreview.body.summary).toContain('Borç ödeme');
    expect((await harness.send('Evet.')).body.kind).toBe('completed');
    expect((await harness.send('Ne kadar borcu var?')).body.message).toContain('5.500,00 TL');
  });

  it('answers customer count and general report queries from application data', async () => {
    const harness = await createRuntimeHarness();
    const count = await harness.send('Toplam kaç müşterim var?');
    expect(count.body.message).toContain('Toplam 3 müşteriniz');
    expect(count.body.details?.count).toBe(3);

    const report = await harness.send('Bana genel bir durum raporu hazırla.');
    expect(report.body.kind).toBe('query_result');
    expect(report.body.message).toContain('3 müşteri');
    expect(report.body.message).toContain('Has Altın');
    expect(report.body.message).toContain('20,00 gram');
    expect(report.body.message).toContain('1.000,00 TL');
  });

  it('asks only for a missing amount and retains the customer and product in the draft', async () => {
    const harness = await createRuntimeHarness();
    harness.setIntent("Ziya'ya has altın emanet aldım.", {
      intent: 'mutate_emanet',
      customerQuery: 'Ziya Bozkurt',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Has Altın',
    });
    harness.setIntent('5', { intent: 'unknown' });

    const missingAmount = await harness.send("Ziya'ya has altın emanet aldım.");
    expect(missingAmount.body.kind).toBe('clarification_needed');
    expect(missingAmount.body.message).toContain('miktarını');
    expect(missingAmount.body.message).not.toContain('Hangi emanet');

    const completedDraft = await harness.send('5');
    expect(completedDraft.body.kind).toBe('needs_confirmation');
    expect(completedDraft.body.summary).toContain('Ziya Bozkurt');
    expect(completedDraft.body.summary).toContain('Has Altın');
    expect(completedDraft.body.summary).toContain('5,00 gram');
  });

  it('asks only for a missing product and accepts a short product reply', async () => {
    const harness = await createRuntimeHarness();
    harness.setIntent("Ziya Bozkurt'a 5 gram emanet aldım.", {
      intent: 'mutate_emanet',
      customerQuery: 'Ziya Bozkurt',
      emanetIslemTipi: 'emanet-birak',
      amount: 5,
      amountUnit: 'gram',
    });
    harness.setIntent('22 ayar bilezik.', { intent: 'unknown', typeQuery: '22 Ayar Bilezik' });

    const missingType = await harness.send("Ziya Bozkurt'a 5 gram emanet aldım.");
    expect(missingType.body.kind).toBe('clarification_needed');
    expect(missingType.body.message).toContain('Hangi emanet/altın türünü');

    const completedDraft = await harness.send('22 ayar bilezik.');
    expect(completedDraft.body.kind).toBe('needs_confirmation');
    expect(completedDraft.body.summary).toContain('Ziya Bozkurt');
    expect(completedDraft.body.summary).toContain('22 Ayar Bilezik');
    expect(completedDraft.body.summary).toContain('5,00 gram');
  });

  it('handles short open/show/continue/cancel replies without accidental writes', async () => {
    const harness = await createRuntimeHarness();
    await harness.send('Ahmet müşterisini ara.');
    const show = await harness.send('Göster.');
    expect(show.body.message).toContain('Ahmet Altığ (#1) Müşteri Bilgileri');
    expect(show.body.details?.openCustomerDetails).toBe(false);

    harness.setIntent("Ahmet'e 2 gram has altın emanet aldım.", {
      intent: 'mutate_emanet',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Has Altın',
      amount: 2,
      amountUnit: 'gram',
    });
    const preview = await harness.send("Ahmet'e 2 gram has altın emanet aldım.");
    const continueReply = await harness.send('Devam et.');
    expect(continueReply.body.actionId).toBe(preview.body.actionId);
    expect(continueReply.body.message).toContain('Onay bekleyen işlem');

    const cancelled = await harness.send('Vazgeç.');
    expect(cancelled.body.kind).toBe('cancelled');
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).emanets)).toHaveLength(2);
    expect((await harness.send('Evet.')).body.message).toContain('onay bekleyen bir işlem yok');
  });

  it('understands Turkish apostrophe and typo variants for the same balance query', async () => {
    const harness = await createRuntimeHarness();
    for (const message of ['ahmetin borcu ne', "ahmet'in borcu nedir", 'ahmet bana ne kadar borçlu']) {
      const response = await harness.send(message);
      expect(response.status, message).toBe(200);
      expect(response.body.message, message).toContain('Ahmet Altığ');
      expect(response.body.message, message).toContain('1.000,00 TL');
    }
  });

  it('replays an identical client message, rejects ID reuse, and never writes twice', async () => {
    const harness = await createRuntimeHarness();
    const message = "Ahmet'e 4 gram has altın emanet aldım.";
    harness.setIntent(message, {
      intent: 'mutate_emanet',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Has Altın',
      amount: 4,
      amountUnit: 'gram',
    });

    const first = await harness.send(message, { clientMessageId: 'stable_deposit_message' });
    const replay = await harness.send(message, { clientMessageId: 'stable_deposit_message' });
    expect(replay.body).toEqual(first.body);
    expect(replay.body.actionId).toBe(first.body.actionId);

    const conflict = await harness.send('Başka bir komut', { clientMessageId: 'stable_deposit_message' });
    expect(conflict.body.ok).toBe(false);
    expect(conflict.body.details?.status).toBe('conflict');

    expect((await harness.send('Evet.')).body.kind).toBe('completed');
    const staleReplay = await harness.send(message, { clientMessageId: 'stable_deposit_message' });
    expect(staleReplay.body).toEqual(first.body);
    const created = Object.values(harness.rtdb.getRawUserStore(OWNER_UID).emanets).filter(
      (record) => record.musteriId === 'c_ahmet' && record.miktar === 4,
    );
    expect(created).toHaveLength(1);
  });

  it('keeps the exact pending action available after a temporary uncertain-write barrier', async () => {
    const harness = await createRuntimeHarness();
    const message = "Ahmet'e 4 gram has altın emanet aldım.";
    harness.setIntent(message, {
      intent: 'mutate_emanet',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Has Altın',
      amount: 4,
      amountUnit: 'gram',
    });
    const preview = await harness.send(message);
    const actionId = preview.body.actionId!;
    const now = Date.now();
    const uncertainEntry: WalEntry = {
      actionId: 'stuck_runtime_action',
      uid: OWNER_UID,
      musteriId: 'c_ahmet',
      epoch: harness.wal.getCurrentFencingEpoch() + 1,
      operationType: 'emanet-birak',
      targetCollection: 'emanets',
      deterministicRecordId: 'katip_stuck_runtime_action',
      payloadJson: '{}',
      status: 'UNCERTAIN_RECONCILING',
      createdAt: now - 1_000,
      updatedAt: now - 1_000,
    };
    harness.wal.upsertWalEntry(uncertainEntry);
    harness.rtdb.revokeFailMode = true;

    const blocked = await harness.send('Evet.');
    expect(blocked.body.ok).toBe(false);
    expect(blocked.body.details?.status).toBe('barrier_blocked');
    expect(blocked.body.details?.actionState).toBe('pending');
    expect(blocked.body.actionId).toBe(actionId);
    expect(harness.wal.getConversationContext(OWNER_UID, 'web', MAIN_CONVERSATION)?.pendingActionId).toBe(
      actionId,
    );
    expect(harness.wal.getPendingAction(actionId)?.status).toBe('pending');
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).emanets)).toHaveLength(2);

    harness.rtdb.revokeFailMode = false;
    const retried = await harness.send('Evet.');
    expect(retried.body.kind).toBe('completed');
    expect(retried.body.actionId).toBe(actionId);
    expect(harness.wal.getWalEntry('stuck_runtime_action')?.status).toBe('ABORTED_REVOKED');
    expect(harness.wal.getConversationContext(OWNER_UID, 'web', MAIN_CONVERSATION)?.pendingActionId).toBeUndefined();
    const created = Object.values(harness.rtdb.getRawUserStore(OWNER_UID).emanets).filter(
      (record) => record.musteriId === 'c_ahmet' && record.miktar === 4,
    );
    expect(created).toHaveLength(1);
  });

  it('rejects confirmation attempts from another user or conversation', async () => {
    const harness = await createRuntimeHarness();
    harness.setIntent("Ahmet'e 4 gram has altın emanet aldım.", {
      intent: 'mutate_emanet',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Has Altın',
      amount: 4,
      amountUnit: 'gram',
    });
    const preview = await harness.send("Ahmet'e 4 gram has altın emanet aldım.");

    const otherUser = await harness.decide('/do/confirm', preview.body.actionId!, { uid: 'attacker_uid' });
    expect(otherUser.status).toBe(403);
    expect(otherUser.body.details?.status).toBe('forbidden');

    const otherConversation = await harness.decide('/do/confirm', preview.body.actionId!, {
      conversationId: 'conv_other',
    });
    expect(otherConversation.status).toBe(403);
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).emanets)).toHaveLength(2);
  });

  it('isolates conversation, user, and Telegram source contexts', async () => {
    const harness = await createRuntimeHarness();
    const otherSnapshot = createSnapshot();
    otherSnapshot.customers = otherSnapshot.customers.filter((customer) => customer.id === 'c_ziya');
    otherSnapshot.emanets = otherSnapshot.emanets.filter((record) => record.musteriId === 'c_ziya');
    otherSnapshot.debts = [];
    harness.addUser('other_uid', otherSnapshot);

    await harness.send('Ahmet müşterisini ara.');
    const isolatedConversation = await harness.send('Ne kadar borcu var?', {
      conversationId: 'conv_isolated',
    });
    expect(isolatedConversation.body.message).toContain('müşterinin adını');
    expect(isolatedConversation.body.message).not.toContain('Ahmet Altığ');

    const isolatedUser = await harness.send('Ne kadar borcu var?', { uid: 'other_uid' });
    expect(isolatedUser.body.message).toContain('müşterinin adını');
    expect(isolatedUser.body.message).not.toContain('Ahmet Altığ');

    const telegram = await harness.telegramText(91001, 'Ne kadar borcu var?');
    expect(telegram.status).toBe(200);
    expect(telegram.body.message).toContain('müşterinin adını');
    expect(telegram.body.message).not.toContain('Ahmet Altığ');
  });

  it('resets server-side context and cancels a pending action without writing', async () => {
    const harness = await createRuntimeHarness();
    harness.setIntent("Ahmet'e 4 gram has altın emanet aldım.", {
      intent: 'mutate_emanet',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Has Altın',
      amount: 4,
      amountUnit: 'gram',
    });
    const preview = await harness.send("Ahmet'e 4 gram has altın emanet aldım.");

    const reset = await harness.send('Baştan başlayalım.');
    expect(reset.body.details?.reset).toBe(true);
    expect(harness.wal.getPendingAction(preview.body.actionId!)?.status).toBe('cancelled');
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).emanets)).toHaveLength(2);

    const followUp = await harness.send('Ne kadar borcu var?');
    expect(followUp.body.message).toContain('müşterinin adını');
    expect(followUp.body.message).not.toContain('Ahmet Altığ');
  });

  it('does not invent unknown products and validates tracking units', async () => {
    const harness = await createRuntimeHarness();
    harness.setIntent("Ahmet'e 5 gram platinyum bilezik emanet aldım.", {
      intent: 'mutate_emanet',
      customerQuery: 'Ahmet Altığ',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Platinyum Bilezik',
      amount: 5,
      amountUnit: 'gram',
    });
    const unknown = await harness.send("Ahmet'e 5 gram platinyum bilezik emanet aldım.");
    expect(unknown.body.kind).toBe('clarification_needed');
    expect(unknown.body.message).toContain('eşleşen bir tür bulunamadı');
    expect(Object.keys(harness.rtdb.getRawUserStore(OWNER_UID).emanetTypes)).toHaveLength(4);
    expect(unknown.body.actionId).toBeUndefined();

    harness.setIntent("Ahmet'e 5 adet has altın emanet aldım.", {
      intent: 'mutate_emanet',
      customerQuery: 'Ahmet Altığ',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Has Altın',
      amount: 5,
      amountUnit: 'adet',
    });
    const wrongUnit = await harness.send("Ahmet'e 5 adet has altın emanet aldım.");
    expect(wrongUnit.body.kind).toBe('validation_error');
    expect(wrongUnit.body.message).toContain('gram veya kilogram');
  });

  it('accepts adet-tracked products without converting them to grams', async () => {
    const harness = await createRuntimeHarness();
    const message = "Mehmet'e 2 adet Cumhuriyet altını emanet aldım.";
    harness.setIntent(message, {
      intent: 'mutate_emanet',
      customerQuery: 'Mehmet Kaya',
      emanetIslemTipi: 'emanet-birak',
      typeQuery: 'Cumhuriyet Altını',
      amount: 2,
      amountUnit: 'adet',
    });
    const preview = await harness.send(message);
    expect(preview.body.summary).toContain('2 adet');
    expect(preview.body.summary).not.toContain('gram');
    expect((await harness.send('Evet.')).body.kind).toBe('completed');
  });
});
