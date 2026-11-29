import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { KatipCoordinator } from '../../../worker/src/coordinator';
import { AuthVerificationError, resolveVerifiedUid } from '../../../worker/src/firebaseAuth';
import { evaluateKatipIntent } from '../../../worker/src/katipCore';
import type { KatipApiResponse, LedgerCommand } from '../../../worker/src/ledgerContract';
import type {
  Customer,
  DebtRecord,
  EmanetRecord,
  EmanetType,
  LedgerSnapshot,
  ParsedKatipIntent,
  RtdbAdapter,
  SqlCursorLike,
  SqlStorageLike,
  TrashRecord,
} from '../../../worker/src/types';
import { SqliteWalStore } from '../../../worker/src/walStore';
import { calculateMusteriBakiye } from '../calculations';
import {
  cancelKatipAction,
  confirmKatipAction,
  createClientMutationId,
  executeLedgerCommand,
  getLedgerEndpointForCommand,
  KatipClientError,
  resolveKatipCancellationState,
  sendKatipMessage,
  type KatipClientOptions,
} from '../katipClient';
import {
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  mapSpeechErrorToTurkish,
  speakTurkishText,
  startTurkishVoiceRecognition,
  type BrowserSpeechRecognitionErrorEvent,
  type BrowserSpeechRecognitionInstance,
  type BrowserSpeechRecognitionResultEvent,
} from '../katipSpeech';
import {
  acquirePendingMutation,
  clearPendingMutation,
  shouldRetainPendingMutationOnError,
  type PendingStorageLike,
} from '../pendingMutations';

function createNodeSqliteAdapter(db: DatabaseSync): SqlStorageLike {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursorLike<T> {
      const trimmed = query.trim().toUpperCase();
      if (trimmed.startsWith('SELECT')) {
        const stmt = db.prepare(query);
        const rows = stmt.all(...(bindings as Array<string | number | null>)) as T[];
        return {
          toArray: () => rows,
          one: () => (rows.length > 0 ? rows[0] : null),
        };
      }
      if (bindings.length === 0) {
        db.exec(query);
        return { toArray: () => [], one: () => null };
      }
      const stmt = db.prepare(query);
      stmt.run(...(bindings as Array<string | number | null>));
      return { toArray: () => [], one: () => null };
    },
  };
}

class Stage3InProcessRtdb implements RtdbAdapter {
  public readonly state = {
    customers: {
      c_ahmet: {
        id: 'c_ahmet',
        ad: 'Ahmet',
        soyad: 'Yılmaz',
        telefon: '05551112233',
        email: '',
        adres: '',
        not: '',
        sira: 1,
        createdAt: '2026-01-01T09:00:00.000Z',
        updatedAt: '2026-01-01T09:00:00.000Z',
      },
    } as Record<string, Record<string, unknown>>,
    emanets: {} as Record<string, Record<string, unknown>>,
    debts: {
      d_init: {
        id: 'd_init',
        musteriId: 'c_ahmet',
        turId: 't_has',
        islemTipi: 'borc-ver',
        miktar: 12,
        aciklama: 'Açılış borcu',
        tarih: '2026-01-02T10:00:00.000Z',
        createdAt: '2026-01-02T10:00:00.000Z',
        updatedAt: '2026-01-02T10:00:00.000Z',
      },
    } as Record<string, Record<string, unknown>>,
    emanetTypes: {
      t_has: {
        id: 't_has',
        isim: 'Has Altın',
        takipSekli: 'gram',
        sembol: 'Au',
        renk: '#B38B3F',
        aciklama: '',
        createdAt: '2026-01-01T09:00:00.000Z',
        updatedAt: '2026-01-01T09:00:00.000Z',
      },
    } as Record<string, Record<string, unknown>>,
    trash: {} as Record<string, Record<string, unknown>>,
    settings: {
      theme: 'light',
      autoBackup: false,
      backupFrequency: 'weekly',
    } as Record<string, unknown>,
    katipRevoked: {} as Record<string, boolean>,
    katipLogs: {} as Record<string, Record<string, unknown>>,
    katipMutations: {} as Record<string, Record<string, unknown>>,
  };

  async fetchSnapshot(): Promise<LedgerSnapshot> {
    return {
      customers: Object.values(this.state.customers) as unknown as Customer[],
      emanets: Object.values(this.state.emanets) as unknown as EmanetRecord[],
      debts: Object.values(this.state.debts) as unknown as DebtRecord[],
      emanetTypes: Object.values(this.state.emanetTypes) as unknown as EmanetType[],
      trash: Object.values(this.state.trash) as unknown as TrashRecord[],
    };
  }

  async getRecord<T = Record<string, unknown>>(_uid: string, collection: string, recordId: string) {
    const col = (this.state as Record<string, Record<string, unknown>>)[collection];
    return col && col[recordId] ? (col[recordId] as T) : null;
  }

  async putRecord(_uid: string, collection: string, recordId: string, data: unknown) {
    if (this.state.katipRevoked[recordId]) {
      throw new Error('403 Permission denied');
    }
    const col = (this.state as Record<string, Record<string, unknown>>)[collection];
    col[recordId] = data as Record<string, unknown>;
  }

  async patchUserPaths(_uid: string, updates: Record<string, unknown>) {
    for (const pathKey of Object.keys(updates)) {
      const [colName, recId] = pathKey.split('/');
      if (colName !== 'katipRevoked' && colName !== 'katipLogs' && recId && this.state.katipRevoked[recId]) {
        throw new Error(`403 Permission denied (${recId} revoked)`);
      }
    }
    for (const [pathKey, val] of Object.entries(updates)) {
      const [colName, recId] = pathKey.split('/');
      const col = (this.state as Record<string, Record<string, unknown>>)[colName];
      if (!col || !recId) continue;
      if (val === null) delete col[recId];
      else col[recId] = val as Record<string, unknown>;
    }
  }

  async revokeRecordId(_uid: string, recordId: string) {
    this.state.katipRevoked[recordId] = true;
  }

  async writeAuditLog(_uid: string, actionId: string, logEntry: Record<string, unknown>) {
    this.state.katipLogs[actionId] = logEntry;
  }
}

/**
 * Simulates the real HTTP Worker routing (`/api/ledger/*` & `/api/katip/*`) backed by
 * `KatipCoordinator` + disk `SqliteWalStore` so `katipClient.ts` executes real JSON HTTP
 * serialization, Bearer token checking, and no-client-UID enforcement end-to-end.
 */
function createStage3WorkerHarness(dbPath: string, expectedToken = 'valid-firebase-id-token') {
  const db = new DatabaseSync(dbPath);
  const wal = new SqliteWalStore(createNodeSqliteAdapter(db));
  const rtdb = new Stage3InProcessRtdb();
  const coordinator = new KatipCoordinator({
    uid: 'uid_stage3_test',
    wal,
    rtdb,
    getAuthToken: async () => 'coord-rtdb-token',
  });

  const capturedRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> =
    [];
  let actionSeq = 0;

  const parseDeterministicTurkishTestIntent = (message: string): ParsedKatipIntent => {
    const lower = message.toLocaleLowerCase('tr-TR');
    if (lower.includes('müşteri ara') || lower.includes('müşterileri listele')) {
      const q = lower.includes('ahmet') ? 'Ahmet' : '';
      return { intent: 'query_customer_search', customerQuery: q };
    }
    if (lower.includes('müşteri bilgileri') || lower.includes('telefon numarası ne')) {
      return { intent: 'query_customer_details', customerQuery: 'Ahmet Yılmaz' };
    }
    if (lower.includes('yeni müşteri ekle') && lower.includes('ziya bozkurt')) {
      return {
        intent: 'mutate_customer_add',
        newCustomer: { ad: 'Ziya Bozkurt', telefon: '05553334455', not: 'VIP' },
      };
    }
    if (lower.includes('telefonunu güncelle')) {
      return {
        intent: 'mutate_customer_update',
        customerQuery: 'Ahmet Yılmaz',
        updatedCustomer: { telefon: '05558887766', not: 'Güncel not' },
      };
    }
    if (lower.includes('altın türlerini listele') || lower.includes('tür listesi')) {
      return { intent: 'query_type_info' };
    }
    if (lower.includes('has altın türü hakkında')) {
      return { intent: 'query_type_info', typeQuery: 'Has Altın' };
    }
    if (lower.includes('türünü düzenle') || lower.includes('tür güncelle')) {
      return {
        intent: 'mutate_type_update',
        typeQuery: 'Has Altın',
        updatedType: { isim: '24 Ayar Has Altın', aciklama: 'Standart 995' },
      };
    }
    if (lower.includes('emanet raporu')) {
      return { intent: 'query_emanet_report', dateFilter: { preset: 'all' } };
    }
    if (lower.includes('borç raporu')) {
      return { intent: 'query_debt_report', dateFilter: { preset: 'all' } };
    }
    if (lower.includes('genel bakiye raporu')) {
      return { intent: 'query_general_balance_report' };
    }
    if (lower.includes('müşteri raporu')) {
      return { intent: 'query_customer_report', customerQuery: 'Ahmet Yılmaz' };
    }
    if (lower.includes('toplam borcunu') || lower.includes('bakiyesi')) {
      return { intent: 'query_customer_balance', customerQuery: 'Ahmet' };
    }
    if (lower.includes('25 gram') && lower.includes('emanet ekle')) {
      return {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: 'has altın',
        emanetIslemTipi: 'emanet-birak',
        amount: 25,
      };
    }
    if (lower.includes('10 gram') && lower.includes('iade')) {
      return {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: 'has altın',
        emanetIslemTipi: 'emanet-al',
        amount: 10,
      };
    }
    if (lower.includes('yeni altın türü oluştur') || lower.includes('trabzon hasır')) {
      return {
        intent: 'mutate_type_add',
        newType: {
          isim: '22 Ayar Trabzon Hasır',
          takipSekli: 'gram',
          sembol: 'Au22',
        },
      };
    }
    if (lower.includes('ekstre')) {
      return { intent: 'statement_request', customerQuery: 'Ahmet' };
    }
    return { intent: 'query_date_transactions', dateFilter: { preset: 'today' } };
  };

  const routeMap = new Map<string, LedgerCommand['kind']>([
    ['/api/ledger/customer/save', 'customer_save'],
    ['/api/ledger/customer/delete', 'customer_delete'],
    ['/api/ledger/emanet/save', 'emanet_save'],
    ['/api/ledger/emanet/delete', 'emanet_delete'],
    ['/api/ledger/debt/save', 'debt_save'],
    ['/api/ledger/debt/delete', 'debt_delete'],
    ['/api/ledger/type/save', 'type_save'],
    ['/api/ledger/type/delete', 'type_delete'],
    ['/api/ledger/trash/restore', 'trash_restore'],
    ['/api/ledger/trash/delete-permanent', 'trash_delete_permanent'],
    ['/api/ledger/trash/empty', 'trash_empty'],
    ['/api/ledger/settings/save', 'settings_save'],
    ['/api/ledger/backup/import', 'backup_import'],
  ]);

  const fetchFn: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const url = new URL(urlStr);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    capturedRequests.push({ url: url.pathname, headers, body });

    const auth = headers.get('Authorization') || '';
    if (auth !== `Bearer ${expectedToken}`) {
      return new Response(
        JSON.stringify({ ok: false, kind: 'error', message: 'Yetkisiz oturum (401).' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (typeof body.uid === 'string' && body.uid !== 'uid_stage3_test') {
      try {
        resolveVerifiedUid({
          channel: 'web',
          verifiedWebTokenUid: 'uid_stage3_test',
          untrustedClientBodyUid: body.uid,
        });
      } catch (err) {
        const status = err instanceof AuthVerificationError ? err.statusCode : 403;
        return new Response(
          JSON.stringify({ ok: false, message: err instanceof Error ? err.message : '403' }),
          { status, headers: { 'Content-Type': 'application/json' } },
        );
      }
    }

    if (routeMap.has(url.pathname)) {
      const kind = routeMap.get(url.pathname)!;
      const command = { kind, ...body } as unknown as LedgerCommand;
      const res = await coordinator.executeLedgerCommand(command);
      return new Response(JSON.stringify(res), {
        status: res.ok ? 200 : 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/api/katip/message') {
      const response: KatipApiResponse = await coordinator.readWithBarrier((snapshot, inLock) => {
        const intent = parseDeterministicTurkishTestIntent(String(body.message || ''));
        const actionId = `web_act_${++actionSeq}`;
        const preview = evaluateKatipIntent({
          intent,
          snapshot,
          uid: 'uid_stage3_test',
          source: 'web',
          actionId,
        });
        if (preview.kind === 'needs_confirmation' && preview.pendingAction) {
          inLock.registerPendingAction(preview.pendingAction);
          return {
            ok: true,
            kind: 'needs_confirmation',
            message: preview.message,
            actionId: preview.pendingAction.actionId,
            summary: preview.pendingAction.summary,
          };
        }
        if (preview.kind === 'clarification_needed') {
          return { ok: true, kind: 'clarification_needed', message: preview.message };
        }
        if (preview.kind === 'validation_error') {
          return { ok: false, kind: 'validation_error', message: preview.message };
        }
        return {
          ok: true,
          kind: 'query_result',
          message: preview.message,
          details: { ...preview.details, statementPayload: preview.statementPayload },
        };
      });
      return new Response(JSON.stringify(response), {
        status: response.ok ? 200 : 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/api/katip/confirm') {
      const actionId = String(body.actionId || '');
      const outcome = await coordinator.confirmPendingAction(actionId);
      const response: KatipApiResponse = {
        ok: outcome.ok,
        kind: outcome.ok ? 'completed' : 'validation_error',
        message: outcome.message,
        actionId,
        details: {
          status: outcome.status,
          recordId: outcome.recordId,
          idempotentReplay: outcome.idempotentReplay,
          epoch: outcome.epoch,
        },
      };
      return new Response(JSON.stringify(response), {
        status: outcome.ok ? 200 : 409,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/api/katip/cancel') {
      const actionId = String(body.actionId || '');
      const outcome = await coordinator.cancelPendingAction(actionId);
      const response: KatipApiResponse = {
        ok: outcome.ok,
        kind: outcome.ok ? 'cancelled' : 'validation_error',
        message: outcome.message,
        actionId,
        details: { status: outcome.status, idempotentReplay: outcome.idempotentReplay },
      };
      return new Response(JSON.stringify(response), {
        status: outcome.ok ? 200 : 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: false, message: 'Bulunamadı' }), { status: 404 });
  };

  const clientOptions: KatipClientOptions = {
    baseUrl: 'https://katip-stage3.local',
    getIdToken: async () => expectedToken,
    fetchFn,
  };

  return {
    db,
    rtdb,
    coordinator,
    capturedRequests,
    clientOptions,
    close: () => {
      db.close();
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    },
  };
}

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop()!;
    if (fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
  }
});

describe('AŞAMA 3 — Web Manuel İşlemler (/api/ledger/*), KÂTİP Asistan ve Sesli Komutlar', () => {
  it('Tüm 13 manuel defter komutu katipClient üzerinden SQLite WAL + Coordinator ile çalışır ve sahte UID göndermez', async () => {
    const dbPath = path.join(os.tmpdir(), `katip_s3_all_${Date.now()}_${Math.random()}.sqlite`);
    cleanupPaths.push(dbPath);
    const harness = createStage3WorkerHarness(dbPath);

    try {
      // 1. Müşteri ekleme ve güncelleme
      const cSave = await executeLedgerCommand<{ id: string }>(
        {
          kind: 'customer_save',
          clientMutationId: 'm_cust_add',
          mode: 'create',
          customer: { ad: 'Mehmet', soyad: 'Kaya', telefon: '05550001122' },
        },
        harness.clientOptions,
      );
      expect(cSave.ok).toBe(true);
      const mehmetId = cSave.recordId!;
      expect(harness.rtdb.state.customers[mehmetId]).toBeDefined();

      await executeLedgerCommand(
        {
          kind: 'customer_save',
          clientMutationId: 'm_cust_upd',
          mode: 'update',
          customer: { id: mehmetId, ad: 'Mehmet', soyad: 'Kaya', telefon: '05559990000' },
        },
        harness.clientOptions,
      );
      expect(harness.rtdb.state.customers[mehmetId].telefon).toBe('05559990000');

      // 2. Altın türü ekleme ve güncelleme
      const tSave = await executeLedgerCommand<{ id: string }>(
        {
          kind: 'type_save',
          clientMutationId: 'm_type_add',
          mode: 'create',
          emanetType: { isim: 'Çeyrek Altın', takipSekli: 'adet', sembol: '🪙', renk: '#C9A45C' },
        },
        harness.clientOptions,
      );
      expect(tSave.ok).toBe(true);
      const ceyrekId = tSave.recordId!;

      await executeLedgerCommand(
        {
          kind: 'type_save',
          clientMutationId: 'm_type_upd',
          mode: 'update',
          emanetType: {
            id: ceyrekId,
            isim: 'Yeni Çeyrek Altın',
            takipSekli: 'adet',
            sembol: '🪙',
            renk: '#C9A45C',
          },
        },
        harness.clientOptions,
      );
      expect(harness.rtdb.state.emanetTypes[ceyrekId].isim).toBe('Yeni Çeyrek Altın');

      // 3. Emanet ekleme, iade, düzenleme ve fazla iade reddi
      const eAdd = await executeLedgerCommand(
        {
          kind: 'emanet_save',
          clientMutationId: 'm_eman_add',
          mode: 'create',
          record: {
            musteriId: mehmetId,
            turId: ceyrekId,
            islemTipi: 'emanet-birak',
            miktar: 10,
            aciklama: 'Emanet bırakıldı',
          },
        },
        harness.clientOptions,
      );
      expect(eAdd.ok).toBe(true);

      const eRet = await executeLedgerCommand(
        {
          kind: 'emanet_save',
          clientMutationId: 'm_eman_ret',
          mode: 'create',
          record: {
            musteriId: mehmetId,
            turId: ceyrekId,
            islemTipi: 'emanet-al',
            miktar: 4,
            aciklama: 'Kısmi iade',
          },
        },
        harness.clientOptions,
      );
      expect(eRet.ok).toBe(true);

      await expect(
        executeLedgerCommand(
          {
            kind: 'emanet_save',
            clientMutationId: 'm_eman_over',
            mode: 'create',
            record: {
              musteriId: mehmetId,
              turId: ceyrekId,
              islemTipi: 'emanet-al',
              miktar: 7, // only 6 remaining
            },
          },
          harness.clientOptions,
        ),
      ).rejects.toThrow(/fazla olamaz/i);

      await executeLedgerCommand(
        {
          kind: 'emanet_save',
          clientMutationId: 'm_eman_upd',
          mode: 'update',
          record: {
            id: eRet.recordId!,
            musteriId: mehmetId,
            turId: ceyrekId,
            islemTipi: 'emanet-al',
            miktar: 5,
            aciklama: 'Düzeltilmiş iade',
          },
        },
        harness.clientOptions,
      );
      expect(harness.rtdb.state.emanets[eRet.recordId!].miktar).toBe(5);

      // 4. Borç ekleme, ödeme, düzenleme ve fazla ödeme reddi
      const dAdd = await executeLedgerCommand(
        {
          kind: 'debt_save',
          clientMutationId: 'm_debt_add',
          mode: 'create',
          record: {
            musteriId: mehmetId,
            turId: ceyrekId,
            islemTipi: 'borc-ver',
            miktar: 8,
          },
        },
        harness.clientOptions,
      );
      const dPay = await executeLedgerCommand(
        {
          kind: 'debt_save',
          clientMutationId: 'm_debt_pay',
          mode: 'create',
          record: {
            musteriId: mehmetId,
            turId: ceyrekId,
            islemTipi: 'borc-ode',
            miktar: 3,
          },
        },
        harness.clientOptions,
      );
      expect(dAdd.ok && dPay.ok).toBe(true);

      await expect(
        executeLedgerCommand(
          {
            kind: 'debt_save',
            clientMutationId: 'm_debt_over',
            mode: 'create',
            record: {
              musteriId: mehmetId,
              turId: ceyrekId,
              islemTipi: 'borc-ode',
              miktar: 6, // only 5 remaining
            },
          },
          harness.clientOptions,
        ),
      ).rejects.toThrow(/aşamaz/i);

      // Verify calculations consistency (emanet = 5, borc = 5 -> net = 0)
      const bakiye = calculateMusteriBakiye(
        Object.values(harness.rtdb.state.emanets) as never[],
        Object.values(harness.rtdb.state.debts) as never[],
        mehmetId,
      );
      expect(bakiye.emanet[ceyrekId]).toBe(5);
      expect(bakiye.borc[ceyrekId]).toBe(5);
      expect(bakiye.net[ceyrekId]).toBe(0);

      // 5. Kayıt silme -> çöp kutusu -> geri yükleme -> kalıcı silme -> çöp kutusunu boşaltma
      await executeLedgerCommand(
        { kind: 'customer_delete', clientMutationId: 'm_c_del', customerId: mehmetId },
        harness.clientOptions,
      );
      expect(harness.rtdb.state.customers[mehmetId]).toBeUndefined();

      const customerTrashEntry = Object.values(harness.rtdb.state.trash).find(
        (t) => t.type === 'customer' && t.originalId === mehmetId,
      );
      expect(customerTrashEntry).toBeDefined();

      const restoreRes = await executeLedgerCommand<{ restoredEmanets: number; restoredDebts: number }>(
        {
          kind: 'trash_restore',
          clientMutationId: 'm_restore_c',
          trashId: String(customerTrashEntry!.id),
        },
        harness.clientOptions,
      );
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.data?.restoredEmanets).toBe(2);
      expect(restoreRes.data?.restoredDebts).toBe(2);
      expect(harness.rtdb.state.customers[mehmetId]).toBeDefined();

      // Şimdi emanet ve borç kayıtlarını tekil silerek çöp kutusunda kalıcı silme + boşaltma testini yap
      await executeLedgerCommand(
        { kind: 'emanet_delete', clientMutationId: 'm_e_del', recordId: eRet.recordId! },
        harness.clientOptions,
      );
      await executeLedgerCommand(
        { kind: 'debt_delete', clientMutationId: 'm_d_del', recordId: dPay.recordId! },
        harness.clientOptions,
      );

      const remainingTrashIds = Object.keys(harness.rtdb.state.trash);
      expect(remainingTrashIds.length).toBeGreaterThanOrEqual(2);
      await executeLedgerCommand(
        {
          kind: 'trash_delete_permanent',
          clientMutationId: 'm_perm_del',
          trashIds: [remainingTrashIds[0]],
        },
        harness.clientOptions,
      );
      expect(harness.rtdb.state.trash[remainingTrashIds[0]]).toBeUndefined();

      await executeLedgerCommand(
        { kind: 'trash_empty', clientMutationId: 'm_trash_empty' },
        harness.clientOptions,
      );
      expect(Object.keys(harness.rtdb.state.trash)).toHaveLength(0);

      // 6. Tür silme, Ayarlar ve Yedek Geri Yükleme
      await executeLedgerCommand(
        { kind: 'type_delete', clientMutationId: 'm_t_del', typeId: ceyrekId },
        harness.clientOptions,
      );
      expect(harness.rtdb.state.emanetTypes[ceyrekId]).toBeUndefined();

      await executeLedgerCommand(
        {
          kind: 'settings_save',
          clientMutationId: 'm_set',
          settings: { theme: 'dark', autoBackup: true },
        },
        harness.clientOptions,
      );
      expect(harness.rtdb.state.settings.theme).toBe('dark');

      await executeLedgerCommand(
        {
          kind: 'backup_import',
          clientMutationId: 'm_bak',
          payload: {
            customers: { c_ahmet: harness.rtdb.state.customers.c_ahmet as never },
            emanets: {},
            debts: {},
            emanetTypes: { t_has: harness.rtdb.state.emanetTypes.t_has as never },
            settings: { theme: 'light', autoBackup: false, backupFrequency: 'monthly' },
          },
        },
        harness.clientOptions,
      );
      expect(Object.keys(harness.rtdb.state.customers)).toEqual(['c_ahmet']);

      // Verify zero requests carried client UID and every route matched /api/ledger/*
      for (const req of harness.capturedRequests) {
        expect(req.body.uid).toBeUndefined();
        expect(req.headers.get('Authorization')).toBe('Bearer valid-firebase-id-token');
      }
      expect(getLedgerEndpointForCommand('backup_import')).toBe('/api/ledger/backup/import');
    } finally {
      harness.close();
    }
  });

  it('Web manuel iade ve KÂTİP iade eşzamanlı çalıştığında ortak SQLite DO kuyruğu çifte harcamayı engeller; yetkisiz istek reddedilir', async () => {
    const dbPath = path.join(os.tmpdir(), `katip_s3_conc_${Date.now()}_${Math.random()}.sqlite`);
    cleanupPaths.push(dbPath);
    const harness = createStage3WorkerHarness(dbPath);

    try {
      // Seed 15g Has Altın emanet for Ahmet
      await executeLedgerCommand(
        {
          kind: 'emanet_save',
          clientMutationId: 'seed_15g',
          mode: 'create',
          record: {
            musteriId: 'c_ahmet',
            turId: 't_has',
            islemTipi: 'emanet-birak',
            miktar: 15,
          },
        },
        harness.clientOptions,
      );

      // Prepare KÂTİP 10g return confirmation
      const msgRes = await sendKatipMessage(
        "Ahmet'in 10 gram has altın emanetini iade al.",
        harness.clientOptions,
      );
      expect(msgRes.kind).toBe('needs_confirmation');
      expect(msgRes.actionId).toBeDefined();

      // Fire manual 10g return AND KÂTİP 10g confirmation concurrently!
      const [manualOutcome, katipOutcome] = await Promise.allSettled([
        executeLedgerCommand(
          {
            kind: 'emanet_save',
            clientMutationId: 'conc_manual_10g',
            mode: 'create',
            record: {
              musteriId: 'c_ahmet',
              turId: 't_has',
              islemTipi: 'emanet-al',
              miktar: 10,
            },
          },
          harness.clientOptions,
        ),
        confirmKatipAction(msgRes.actionId!, harness.clientOptions),
      ]);

      // Strictly ONE of manual or KÂTİP may succeed; the second MUST fail against remaining 5g balance!
      const manualSucceeded = manualOutcome.status === 'fulfilled' && manualOutcome.value.ok;
      const katipSucceeded = katipOutcome.status === 'fulfilled' && katipOutcome.value.ok;
      expect([manualSucceeded, katipSucceeded].filter(Boolean)).toHaveLength(1);
      if (manualOutcome.status === 'rejected') {
        expect(String(manualOutcome.reason)).toMatch(/fazla olamaz/i);
      }
      if (katipOutcome.status === 'fulfilled' && !katipOutcome.value.ok) {
        expect(katipOutcome.value.message).toMatch(/fazla olamaz/i);
      }

      const bakiye = calculateMusteriBakiye(
        Object.values(harness.rtdb.state.emanets) as never[],
        Object.values(harness.rtdb.state.debts) as never[],
        'c_ahmet',
      );
      expect(bakiye.emanet.t_has).toBe(5);

      // Duplicate replay of whichever mutation won produces idempotentReplay without modifying balance
      if (manualSucceeded) {
        const replay = await executeLedgerCommand(
          {
            kind: 'emanet_save',
            clientMutationId: 'conc_manual_10g',
            mode: 'create',
            record: {
              musteriId: 'c_ahmet',
              turId: 't_has',
              islemTipi: 'emanet-al',
              miktar: 10,
            },
          },
          harness.clientOptions,
        );
        expect(replay.idempotentReplay).toBe(true);
      } else {
        const replayConfirm = await confirmKatipAction(msgRes.actionId!, harness.clientOptions);
        expect(replayConfirm.ok).toBe(true);
        expect(replayConfirm.details?.idempotentReplay).toBe(true);
      }
      expect(
        calculateMusteriBakiye(
          Object.values(harness.rtdb.state.emanets) as never[],
          [],
          'c_ahmet',
        ).emanet.t_has,
      ).toBe(5);

      // Unauthorized token -> KatipClientError(401)
      await expect(
        sendKatipMessage("Ahmet'in toplam borcunu göster.", {
          ...harness.clientOptions,
          getIdToken: async () => 'tampered-bad-token',
        }),
      ).rejects.toBeInstanceOf(KatipClientError);
    } finally {
      harness.close();
    }
  });

  it('Yazılı ve sesli KÂTİP komutları aynı doğrulama/onay hattından geçer ve örnek 5 komutu uygular', async () => {
    const dbPath = path.join(os.tmpdir(), `katip_s3_voice_${Date.now()}_${Math.random()}.sqlite`);
    cleanupPaths.push(dbPath);
    const harness = createStage3WorkerHarness(dbPath);

    try {
      // 1. Örnek komut: "Ahmet'in toplam borcunu göster."
      const debtQuery = await sendKatipMessage(
        "Ahmet'in toplam borcunu göster.",
        harness.clientOptions,
      );
      expect(debtQuery.ok).toBe(true);
      expect(debtQuery.kind).toBe('query_result');
      expect(debtQuery.message).toContain('Borç 12,00 gram');

      // 2. Sesli STT simülasyonu ile 25g emanet ekle: onay öncesi RTDB'ye yazılmamalı!
      let recognizedText = '';
      class MockTurkishSpeechRecognition implements BrowserSpeechRecognitionInstance {
        lang = '';
        continuous = false;
        interimResults = false;
        onresult: ((e: BrowserSpeechRecognitionResultEvent) => void) | null = null;
        onerror: ((e: BrowserSpeechRecognitionErrorEvent) => void) | null = null;
        onend: (() => void) | null = null;
        start() {
          this.onresult?.({
            resultIndex: 0,
            results: [{ isFinal: true, 0: { transcript: "Ahmet'e 25 gram has altın emanet ekle." } }],
          });
          this.onend?.();
        }
        stop() {}
      }

      await new Promise<void>((resolve, reject) => {
        startTurkishVoiceRecognition(
          {
            onFinal: (text) => {
              recognizedText = text;
              resolve();
            },
            onError: (err) => reject(new Error(err)),
          },
          MockTurkishSpeechRecognition,
        );
      });

      const voicePreview = await sendKatipMessage(recognizedText, harness.clientOptions);
      expect(voicePreview.kind).toBe('needs_confirmation');
      expect(Object.keys(harness.rtdb.state.emanets)).toHaveLength(0); // Nothing written yet!

      const voiceConfirmed = await confirmKatipAction(voicePreview.actionId!, harness.clientOptions);
      expect(voiceConfirmed.ok).toBe(true);
      expect(Object.keys(harness.rtdb.state.emanets)).toHaveLength(1);

      // 3. Örnek komut: "Ahmet'in 10 gram has altın emanetini iade al." (önce iptal testi, sonra onay testi)
      const cancelPreview = await sendKatipMessage(
        "Ahmet'in 10 gram has altın emanetini iade al.",
        harness.clientOptions,
      );
      expect(cancelPreview.kind).toBe('needs_confirmation');
      const cancelled = await cancelKatipAction(cancelPreview.actionId!, harness.clientOptions);
      expect(cancelled.ok).toBe(true);
      expect(cancelled.kind).toBe('cancelled');
      expect(Object.keys(harness.rtdb.state.emanets)).toHaveLength(1);

      const retPreview = await sendKatipMessage(
        "Ahmet'in 10 gram has altın emanetini iade al.",
        harness.clientOptions,
      );
      const retConfirm = await confirmKatipAction(retPreview.actionId!, harness.clientOptions);
      expect(retConfirm.ok).toBe(true);
      expect(
        calculateMusteriBakiye(
          Object.values(harness.rtdb.state.emanets) as never[],
          [],
          'c_ahmet',
        ).emanet.t_has,
      ).toBe(15);

      // 4. Örnek komut: "Yeni altın türü oluştur, 22 ayar Trabzon hasır."
      const typePreview = await sendKatipMessage(
        'Yeni altın türü oluştur, 22 ayar Trabzon hasır.',
        harness.clientOptions,
      );
      expect(typePreview.ok).toBe(true);
      expect(typePreview.kind).toBe('needs_confirmation');
      expect(typePreview.summary).toContain('22 Ayar Trabzon Hasır');

      const typeConfirm = await confirmKatipAction(typePreview.actionId!, harness.clientOptions);
      expect(typeConfirm.ok).toBe(true);
      const createdType = Object.values(harness.rtdb.state.emanetTypes).find(
        (t) => t.isim === '22 Ayar Trabzon Hasır',
      );
      expect(createdType).toBeDefined();
      expect(createdType?.takipSekli).toBe('gram');

      // Duplicate creation blocked cleanly
      const dupType = await sendKatipMessage(
        'Yeni altın türü oluştur, 22 ayar Trabzon hasır.',
        harness.clientOptions,
      );
      expect(dupType.ok).toBe(false);
      expect(dupType.kind).toBe('validation_error');

      // 5. Örnek komut: hesap ekstresi / gün özeti
      const stmt = await sendKatipMessage(
        'Ahmet Yılmaz hesap ekstresi hazırla',
        harness.clientOptions,
      );
      expect(stmt.ok).toBe(true);
      expect(stmt.kind).toBe('query_result');
      expect(stmt.details?.statementPayload?.rows.length).toBe(3); // 1 debt + 2 emanets
    } finally {
      harness.close();
    }
  });

  it('Yeni Aşama 3 müşteri/tür güncelleme, arama, detay, emanet/borç/genel bakiye raporları onay ve bütünlük kurallarına uyar', async () => {
    const dbPath = path.join(os.tmpdir(), `katip_s3_ext_${Date.now()}_${Math.random()}.sqlite`);
    cleanupPaths.push(dbPath);
    const harness = createStage3WorkerHarness(dbPath);

    try {
      // 1. Müşteri arama ve detay sorgulama
      const searchRes = await sendKatipMessage('Müşteri ara Ahmet', harness.clientOptions);
      expect(searchRes.ok).toBe(true);
      expect(searchRes.kind).toBe('query_result');
      expect(searchRes.message).toContain('Ahmet Yılmaz');

      const detailsRes = await sendKatipMessage(
        'Ahmet Yılmaz müşteri bilgileri ve telefon numarası ne',
        harness.clientOptions,
      );
      expect(detailsRes.ok).toBe(true);
      expect(detailsRes.message).toContain('05551112233');

      // 2. Tek string ad-soyad ile yeni müşteri ekleme ("Ziya Bozkurt") + onay şartı
      const addPreview = await sendKatipMessage(
        'Yeni müşteri ekle Ziya Bozkurt telefon 05553334455',
        harness.clientOptions,
      );
      expect(addPreview.kind).toBe('needs_confirmation');
      expect(addPreview.summary).toContain('Ziya Bozkurt');
      const ziyaCountBefore = Object.keys(harness.rtdb.state.customers).length;
      expect(ziyaCountBefore).toBe(1);

      const addConfirm = await confirmKatipAction(addPreview.actionId!, harness.clientOptions);
      expect(addConfirm.ok).toBe(true);
      const ziya = Object.values(harness.rtdb.state.customers).find(
        (c) => c.ad === 'Ziya' && c.soyad === 'Bozkurt',
      );
      expect(ziya).toBeDefined();
      expect(ziya?.sira).toBe(2);

      // 3. Müşteri bilgisi güncelleme (sira & createdAt korunur, mevcut kayıt ID'si katipRevoked'a düşmez)
      const updPreview = await sendKatipMessage(
        "Ahmet Yılmaz'ın telefonunu güncelle 05558887766",
        harness.clientOptions,
      );
      expect(updPreview.kind).toBe('needs_confirmation');
      expect(harness.rtdb.state.customers.c_ahmet.telefon).toBe('05551112233');

      const updConfirm = await confirmKatipAction(updPreview.actionId!, harness.clientOptions);
      expect(updConfirm.ok).toBe(true);
      expect(harness.rtdb.state.customers.c_ahmet.telefon).toBe('05558887766');
      expect(harness.rtdb.state.customers.c_ahmet.not).toBe('Güncel not');
      expect(harness.rtdb.state.customers.c_ahmet.sira).toBe(1);
      expect(harness.rtdb.state.customers.c_ahmet.createdAt).toBe('2026-01-01T09:00:00.000Z');
      expect(harness.rtdb.state.katipRevoked.c_ahmet).toBeUndefined();

      // 4. Altın türü listeleme, detay bilgisi ve düzenleme
      const typesRes = await sendKatipMessage('Altın türlerini listele', harness.clientOptions);
      expect(typesRes.ok).toBe(true);
      expect(typesRes.message).toContain('Has Altın');

      const typeInfoRes = await sendKatipMessage(
        'Has Altın türü hakkında bilgi ver',
        harness.clientOptions,
      );
      expect(typeInfoRes.ok).toBe(true);
      expect(typeInfoRes.message).toContain('Toplam Borç: 12,00 gram');

      const typeUpdPreview = await sendKatipMessage(
        'Has Altın türünü düzenle 24 Ayar Has Altın yap',
        harness.clientOptions,
      );
      expect(typeUpdPreview.kind).toBe('needs_confirmation');
      const typeUpdConfirm = await confirmKatipAction(
        typeUpdPreview.actionId!,
        harness.clientOptions,
      );
      expect(typeUpdConfirm.ok).toBe(true);
      expect(harness.rtdb.state.emanetTypes.t_has.isim).toBe('24 Ayar Has Altın');
      expect(harness.rtdb.state.emanetTypes.t_has.aciklama).toBe('Standart 995');

      // 5. Emanet, Borç, Müşteri Bazlı ve Genel Bakiye Raporları
      const addEmanet = await sendKatipMessage(
        "Ahmet'e 25 gram has altın emanet ekle",
        harness.clientOptions,
      );
      await confirmKatipAction(addEmanet.actionId!, harness.clientOptions);

      const emanetReport = await sendKatipMessage('Emanet raporu ver', harness.clientOptions);
      expect(emanetReport.ok).toBe(true);
      expect(emanetReport.message).toContain('Giriş 25,00 gram');

      const debtReport = await sendKatipMessage('Borç raporu ver', harness.clientOptions);
      expect(debtReport.ok).toBe(true);
      expect(debtReport.message).toContain('Verilen 12,00 gram');

      const generalReport = await sendKatipMessage(
        'Genel bakiye raporu göster',
        harness.clientOptions,
      );
      expect(generalReport.ok).toBe(true);
      expect(generalReport.message).toContain('Genel Bakiye Raporu');
      expect(generalReport.message).toContain('Emanet 25,00 gram');

      const custReport = await sendKatipMessage('Ahmet müşteri raporu ver', harness.clientOptions);
      expect(custReport.ok).toBe(true);
      expect(custReport.details?.statementPayload?.balancesByType.length).toBe(1);
    } finally {
      harness.close();
    }
  });

  it('Eksik bilgi, belirsiz müşteri/tür ve geçersiz miktar durumlarında netleştirme veya doğrulama hatası döndürür', async () => {
    const snap = await new Stage3InProcessRtdb().fetchSnapshot();
    snap.customers.push({
      id: 'c_ahmet2',
      ad: 'Ahmet',
      soyad: 'Demir',
      telefon: '',
      email: '',
      adres: '',
      not: '',
      sira: 2,
      createdAt: '2026-01-01T10:00:00.000Z',
      updatedAt: '2026-01-01T10:00:00.000Z',
    });

    const missingCustomer = evaluateKatipIntent({
      intent: { intent: 'mutate_emanet', amount: 10, typeQuery: 'Has Altın' },
      snapshot: snap,
      uid: 'u1',
      source: 'web',
      actionId: 'a1',
    });
    expect(missingCustomer.kind).toBe('clarification_needed');

    const ambiguousCustomer = evaluateKatipIntent({
      intent: { intent: 'query_customer_balance', customerQuery: 'Ahmet' },
      snapshot: snap,
      uid: 'u1',
      source: 'web',
      actionId: 'a2',
    });
    expect(ambiguousCustomer.kind).toBe('clarification_needed');
    expect(ambiguousCustomer.message).toContain('Ahmet Yılmaz');
    expect(ambiguousCustomer.message).toContain('Ahmet Demir');

    const missingAmount = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet Yılmaz',
        typeQuery: 'Has Altın',
        emanetIslemTipi: 'emanet-birak',
      },
      snapshot: snap,
      uid: 'u1',
      source: 'web',
      actionId: 'a3',
    });
    expect(missingAmount.kind).toBe('clarification_needed');
    expect(missingAmount.message).toMatch(/miktar/i);

    const invalidZeroAmount = evaluateKatipIntent({
      intent: {
        intent: 'mutate_debt',
        customerQuery: 'Ahmet Yılmaz',
        typeQuery: 'Has Altın',
        borcIslemTipi: 'borc-ver',
        amount: 0,
      },
      snapshot: snap,
      uid: 'u1',
      source: 'web',
      actionId: 'a4',
    });
    expect(invalidZeroAmount.kind).toBe('validation_error');

    const missingType = evaluateKatipIntent({
      intent: {
        intent: 'mutate_debt',
        customerQuery: 'Ahmet Yılmaz',
        borcIslemTipi: 'borc-ver',
        amount: 5,
      },
      snapshot: snap,
      uid: 'u1',
      source: 'web',
      actionId: 'a5',
    });
    expect(missingType.kind).toBe('clarification_needed');
    expect(missingType.message).toContain('Has Altın');
  });

  it('İstemci ağ, yetki ve sunucu hatalarında iç hata ayrıntılarını sızdırmaz ve iptal durumunu doğru yansıtır', async () => {
    const internalDetail = 'INTERNAL_SECRET_AND_UPSTREAM_BODY';
    const baseOptions: KatipClientOptions = {
      baseUrl: 'https://katip-errors.local',
      getIdToken: async () => 'valid-token',
    };

    await expect(
      sendKatipMessage('Ahmet bakiyesi', {
        ...baseOptions,
        fetchFn: async () => {
          throw new Error(internalDetail);
        },
      }),
    ).rejects.toMatchObject({
      name: 'KatipClientError',
      statusCode: 503,
      message: expect.not.stringContaining(internalDetail),
    });

    await expect(
      confirmKatipAction('act_1', {
        ...baseOptions,
        fetchFn: async () =>
          new Response(JSON.stringify({ ok: false, message: internalDetail }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          }),
      }),
    ).rejects.toMatchObject({
      statusCode: 500,
      message: expect.not.stringContaining(internalDetail),
    });

    await expect(
      cancelKatipAction('act_1', {
        ...baseOptions,
        fetchFn: async () => new Response('not-json', { status: 200 }),
      }),
    ).rejects.toMatchObject({
      statusCode: 200,
      message: expect.not.stringContaining('not-json'),
    });

    await expect(
      sendKatipMessage('Ahmet bakiyesi', {
        ...baseOptions,
        fetchFn: async () =>
          new Response(JSON.stringify({ ok: false, message: internalDetail }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          }),
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      message: expect.not.stringContaining(internalDetail),
    });

    await expect(
      sendKatipMessage('Ahmet bakiyesi', {
        ...baseOptions,
        getIdToken: async () => {
          throw new Error(internalDetail);
        },
      }),
    ).rejects.toMatchObject({
      statusCode: 401,
      message: expect.not.stringContaining(internalDetail),
    });

    expect(
      resolveKatipCancellationState({
        ok: true,
        kind: 'cancelled',
        message: 'İptal edildi.',
      }),
    ).toBe('cancelled');
    expect(
      resolveKatipCancellationState({
        ok: false,
        kind: 'validation_error',
        message: 'Bu işlem zaten tamamlandı.',
        details: { status: 'completed' },
      }),
    ).toBe('completed');
    expect(
      resolveKatipCancellationState({
        ok: false,
        kind: 'validation_error',
        message: 'İptal edilecek işlem bulunamadı.',
      }),
    ).toBe('failed');
  });

  it('VITE_KATIP_WORKER_URL eksik olduğunda tüm yazmalar fail-closed reddedilir ve DataContext doğrudan Firebase yazma fallback içermez', async () => {
    await expect(
      executeLedgerCommand(
        { kind: 'trash_empty', clientMutationId: 'm_fail_closed' },
        { baseUrl: '', getIdToken: async () => 'tok' },
      ),
    ).rejects.toMatchObject({ name: 'KatipClientError', statusCode: 503 });

    await expect(
      sendKatipMessage('Bugünkü işlemler', { baseUrl: '', getIdToken: async () => 'tok' }),
    ).rejects.toMatchObject({ name: 'KatipClientError', statusCode: 503 });

    await expect(
      confirmKatipAction('act_1', { baseUrl: '', getIdToken: async () => 'tok' }),
    ).rejects.toMatchObject({ name: 'KatipClientError', statusCode: 503 });

    await expect(
      cancelKatipAction('act_1', { baseUrl: '', getIdToken: async () => 'tok' }),
    ).rejects.toMatchObject({ name: 'KatipClientError', statusCode: 503 });

    const dataContextPath = path.resolve(process.cwd(), 'src/contexts/DataContext.tsx');
    const dataContextSource = fs.readFileSync(dataContextPath, 'utf8');
    expect(dataContextSource).not.toMatch(/from\s+['"]\.\.\/lib\/database['"]/);
    expect(dataContextSource).toMatch(/executeLedgerCommand/);
    expect(dataContextSource).toMatch(/isWorkerCoordinatorEnabled/);
  });

  it('Tarayıcı ses API desteği olmadığında katipSpeech güvenli Türkçe fallback davranışı sunar', () => {
    expect(isSpeechRecognitionSupported({})).toBe(false);
    expect(isSpeechSynthesisSupported({})).toBe(false);
    expect(() =>
      startTurkishVoiceRecognition(
        {
          onFinal: () => {},
          onError: () => {},
        },
        null,
      ),
    ).toThrow(/desteklemiyor/i);

    expect(speakTurkishText('Merhaba', undefined, {})).toBe(false);
    expect(mapSpeechErrorToTurkish('not-allowed')).toMatch(/Mikrofon erişim izni/i);
    expect(mapSpeechErrorToTurkish('no-speech')).toMatch(/Ses algılanamadı/i);
    expect(mapSpeechErrorToTurkish('language-not-supported')).toMatch(/Türkçe ses tanıma/i);
    expect(createClientMutationId('test')).toMatch(/^test_/);
  });

  it('Android Chrome Web Speech API yinelenen onresult/onend ve stop sonrası interim yakalama durumlarını tekilleştirir', () => {
    const finals: string[] = [];
    const errors: string[] = [];
    let endCount = 0;

    class AndroidQuirkSpeechRecognition implements BrowserSpeechRecognitionInstance {
      lang = '';
      continuous = false;
      interimResults = false;
      onresult: ((e: BrowserSpeechRecognitionResultEvent) => void) | null = null;
      onerror: ((e: BrowserSpeechRecognitionErrorEvent) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        // Android Chrome interim followed by stop without isFinal
        this.onresult?.({
          resultIndex: 0,
          results: [{ isFinal: false, 0: { transcript: 'Ahmet borç 5 gram ekle' } }],
        });
      }
      stop() {
        // Chrome fires aborted onerror then onend after manual stop
        this.onerror?.({ error: 'aborted' });
        this.onend?.();
        // Duplicate onend must be ignored
        this.onend?.();
      }
    }

    const session = startTurkishVoiceRecognition(
      {
        onFinal: (t) => finals.push(t),
        onError: (e) => errors.push(e),
        onEnd: () => {
          endCount += 1;
        },
      },
      AndroidQuirkSpeechRecognition,
    );

    session.stop();
    expect(finals).toEqual(['Ahmet borç 5 gram ekle']);
    expect(errors).toEqual([]);
    expect(endCount).toBe(1);
  });

  it('ses oturumu iptal edildiğinde tamamlanmamış ara metni komut olarak göndermez', () => {
    const finals: string[] = [];

    class AbortableSpeechRecognition implements BrowserSpeechRecognitionInstance {
      lang = '';
      continuous = false;
      interimResults = true;
      onresult: ((e: BrowserSpeechRecognitionResultEvent) => void) | null = null;
      onerror: ((e: BrowserSpeechRecognitionErrorEvent) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        this.onresult?.({
          resultIndex: 0,
          results: [{ isFinal: false, 0: { transcript: 'Ahmet borç 5 gram ekle' } }],
        });
      }
      stop() {}
      abort() {
        this.onend?.();
      }
    }

    const session = startTurkishVoiceRecognition(
      {
        onFinal: (text) => finals.push(text),
        onError: () => {},
      },
      AbortableSpeechRecognition,
    );

    session.abort();
    expect(finals).toEqual([]);
  });

  it('pendingMutations ağ hatası/yenileme sonrasında aynı clientMutationId değerini korur, form değişince yeniler', () => {
    const backedMap = new Map<string, string>();
    const fakeSessionStorage: PendingStorageLike = {
      getItem: (k) => backedMap.get(k) ?? null,
      setItem: (k, v) => {
        backedMap.set(k, v);
      },
      removeItem: (k) => {
        backedMap.delete(k);
      },
    };

    // 1. Initial submission -> produces clientMutationId & frozenIso
    const first = acquirePendingMutation({
      uid: 'uid_persist_1',
      scopeKey: 'emanet_save:create',
      prefix: 'eman',
      deterministicInput: { musteriId: 'c1', turId: 't1', islemTipi: 'emanet-birak', miktar: 10 },
      storage: fakeSessionStorage,
      nowMs: 1_750_000_000_000,
    });
    expect(first.reused).toBe(false);

    // 2. Network timeout (503) -> pending entry retained across retry & simulated page reload
    expect(shouldRetainPendingMutationOnError(new KatipClientError('Timeout', 503))).toBe(true);
    expect(shouldRetainPendingMutationOnError(new KatipClientError('Unauthorized', 401))).toBe(true);
    expect(shouldRetainPendingMutationOnError(new KatipClientError('Validation failed', 400))).toBe(false);
    expect(shouldRetainPendingMutationOnError(new KatipClientError('Payload conflict', 409))).toBe(false);

    const retrySameInput = acquirePendingMutation({
      uid: 'uid_persist_1',
      scopeKey: 'emanet_save:create',
      prefix: 'eman',
      deterministicInput: { miktar: 10, turId: 't1', musteriId: 'c1', islemTipi: 'emanet-birak' },
      storage: fakeSessionStorage,
      nowMs: 1_750_000_060_000,
    });
    expect(retrySameInput.reused).toBe(true);
    expect(retrySameInput.clientMutationId).toBe(first.clientMutationId);
    expect(retrySameInput.frozenIso).toBe(first.frozenIso);

    // 3. User changes amount -> rotates to a fresh clientMutationId
    const changedInput = acquirePendingMutation({
      uid: 'uid_persist_1',
      scopeKey: 'emanet_save:create',
      prefix: 'eman',
      deterministicInput: { musteriId: 'c1', turId: 't1', islemTipi: 'emanet-birak', miktar: 12 },
      storage: fakeSessionStorage,
      nowMs: 1_750_000_090_000,
    });
    expect(changedInput.reused).toBe(false);
    expect(changedInput.clientMutationId).not.toBe(first.clientMutationId);

    // 4. Completion clears stored entry -> next identical submission gets fresh ID
    clearPendingMutation({
      uid: 'uid_persist_1',
      scopeKey: 'emanet_save:create',
      clientMutationId: changedInput.clientMutationId,
      storage: fakeSessionStorage,
    });
    const afterClear = acquirePendingMutation({
      uid: 'uid_persist_1',
      scopeKey: 'emanet_save:create',
      prefix: 'eman',
      deterministicInput: { musteriId: 'c1', turId: 't1', islemTipi: 'emanet-birak', miktar: 12 },
      storage: fakeSessionStorage,
      nowMs: 1_750_000_120_000,
    });
    expect(afterClear.reused).toBe(false);
    expect(afterClear.clientMutationId).not.toBe(changedInput.clientMutationId);
  });
});
