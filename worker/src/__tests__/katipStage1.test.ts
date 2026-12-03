import { describe, expect, it } from 'vitest';
import { calculateMusteriEmanetToplami } from '../../../src/lib/calculations.js';
import { KatipCoordinator, StaleEpochError } from '../coordinator';
import { base64UrlEncodeJson } from '../firebaseAuth';
import {
  applyKatipConversationContext,
  evaluateKatipIntent,
  enrichIntentFromUserMessage,
  mergePendingDraftWithIntent,
  resolveTypeMatches,
  inferDeterministicKatipIntent,
  inferCustomerQueryFromMessage,
  resolveCustomerMatches,
  resolveDateBounds,
} from '../katipCore';
import { MockRtdbAdapter } from '../rtdbRuleSimulator';
import type { LedgerSnapshot, SqlStorageLike } from '../types';
import { InMemoryWalBacking, InMemoryWalStore, KATIP_CONVERSATION_TTL_MS, SqliteWalStore } from '../walStore';

function makeServerCoordinatorToken(uid: string): string {
  const h = base64UrlEncodeJson({ alg: 'RS256', typ: 'JWT' });
  const p = base64UrlEncodeJson({ sub: uid, uid, katipCoordinator: true });
  return `${h}.${p}.mock_sig`;
}

function makeBrowserToken(uid: string): string {
  const h = base64UrlEncodeJson({ alg: 'RS256', typ: 'JWT' });
  const p = base64UrlEncodeJson({ sub: uid, uid });
  return `${h}.${p}.mock_sig`;
}

function createSampleSnapshot(): LedgerSnapshot {
  const now = '2026-11-27T10:00:00.000Z';
  return {
    customers: [
      {
        id: 'c1',
        ad: 'Ahmet',
        soyad: 'Yılmaz',
        telefon: '05551112233',
        email: '',
        adres: '',
        not: '',
        sira: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'c2',
        ad: 'Mehmet',
        soyad: 'Kaya',
        telefon: '05554445566',
        email: '',
        adres: '',
        not: '',
        sira: 2,
        createdAt: now,
        updatedAt: now,
      },
    ],
    emanetTypes: [
      {
        id: 't_22k',
        isim: '22 Ayar Altın',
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
    ],
    emanets: [
      {
        id: 'e_init_1',
        musteriId: 'c1',
        turId: 't_22k',
        islemTipi: 'emanet-birak',
        miktar: 10,
        aciklama: 'Başlangıç emanet',
        tarih: now,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'e_init_2',
        musteriId: 'c2',
        turId: 't_22k',
        islemTipi: 'emanet-birak',
        miktar: 8,
        aciklama: 'Mehmet emanet',
        tarih: now,
        createdAt: now,
        updatedAt: now,
      },
    ],
    debts: [
      {
        id: 'd_init_1',
        musteriId: 'c1',
        turId: 't_tl',
        islemTipi: 'borc-ver',
        miktar: 1500,
        aciklama: 'İşçilik borcu',
        tarih: now,
        createdAt: now,
        updatedAt: now,
      },
    ],
  };
}

describe('KÂTİP Shared Core, Durable Object Queue, WAL Recovery & Security Tests', () => {
  it('evaluates read queries and mutation previews using real calculations.js and validators.ts', () => {
    const snapshot = createSampleSnapshot();
    const now = new Date('2026-11-27T12:00:00.000Z');

    const balanceQuery = evaluateKatipIntent({
      intent: { intent: 'query_customer_balance', customerQuery: 'Ahmet Yilmaz' },
      snapshot,
      uid: 'u1',
      source: 'web',
      actionId: 'q1',
      now,
    });
    expect(balanceQuery.kind).toBe('query_result');
    expect(balanceQuery.message).toContain('22 Ayar Altın');
    expect(balanceQuery.message).toContain('10,00 gram');
    expect(balanceQuery.message).toContain('1.500,00 TL');

    const invalidReturn = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 ayar',
        emanetIslemTipi: 'emanet-al',
        amount: 15,
      },
      snapshot,
      uid: 'u1',
      source: 'telegram',
      actionId: 'act_over',
      now,
    });
    expect(invalidReturn.kind).toBe('validation_error');

    const validReturn = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 ayar',
        emanetIslemTipi: 'emanet-al',
        amount: 6,
      },
      snapshot,
      uid: 'u1',
      source: 'telegram',
      actionId: 'act_valid',
      now,
    });
    expect(validReturn.kind).toBe('needs_confirmation');
    expect(validReturn.pendingAction?.deterministicRecordId).toBe('katip_act_valid');
  });

  it('serializes two concurrent returns for the same customer (6g + 6g on 10g balance): first succeeds, second fails', async () => {
    const uid = 'u1';
    const rtdb = new MockRtdbAdapter();
    rtdb.seedUser(uid, createSampleSnapshot());

    const backing = new InMemoryWalBacking();
    const wal = new InMemoryWalStore(backing);
    const coordinator = new KatipCoordinator({
      uid,
      wal,
      rtdb,
      getAuthToken: async () => makeServerCoordinatorToken(uid),
    });

    const snapshot = await rtdb.fetchSnapshot(uid);
    const p1 = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        emanetIslemTipi: 'emanet-al',
        amount: 6,
      },
      snapshot,
      uid,
      source: 'web',
      actionId: 'a1',
    });
    const p2 = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        emanetIslemTipi: 'emanet-al',
        amount: 6,
      },
      snapshot,
      uid,
      source: 'telegram',
      actionId: 'a2',
    });

    await coordinator.registerPendingAction(p1.pendingAction!);
    await coordinator.registerPendingAction(p2.pendingAction!);

    // Fire both concurrently
    const [res1, res2] = await Promise.all([
      coordinator.confirmPendingAction('a1'),
      coordinator.confirmPendingAction('a2'),
    ]);

    expect(res1.ok).toBe(true);
    expect(res1.status).toBe('completed');
    expect(res2.ok).toBe(false);
    expect(res2.status).toBe('rejected');

    const after = await rtdb.fetchSnapshot(uid);
    const remaining = calculateMusteriEmanetToplami(after.emanets, 'c1')['t_22k'];
    expect(remaining).toBe(4);
    expect(Object.keys(rtdb.getRawUserStore(uid).katipLogs)).toEqual(['a1']);
  });

  it('blocks late timed-out PUT via katipRevoked barrier when PUT arrives after revocation', async () => {
    const uid = 'u1';
    const rtdb = new MockRtdbAdapter();
    rtdb.seedUser(uid, createSampleSnapshot());

    const coordinator = new KatipCoordinator({
      uid,
      wal: new InMemoryWalStore(),
      rtdb,
      getAuthToken: async () => makeServerCoordinatorToken(uid),
    });

    const snapshot = await rtdb.fetchSnapshot(uid);
    const pA = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        emanetIslemTipi: 'emanet-al',
        amount: 6,
      },
      snapshot,
      uid,
      source: 'telegram',
      actionId: 'late_A',
    });
    const pB = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        emanetIslemTipi: 'emanet-al',
        amount: 6,
      },
      snapshot,
      uid,
      source: 'web',
      actionId: 'next_B',
    });

    await coordinator.registerPendingAction(pA.pendingAction!);
    await coordinator.registerPendingAction(pB.pendingAction!);

    // Simulate PUT for A timing out on client while packet arrives later
    rtdb.nextPutBehavior = 'timeout_and_arrive_after_revoke';
    const resA = await coordinator.confirmPendingAction('late_A');

    expect(resA.ok).toBe(false);
    expect(resA.status).toBe('aborted_revoked');
    expect(rtdb.getRawUserStore(uid).katipRevoked['katip_late_A']).toBe(true);

    // Delayed PUT finally reaches Firebase servers AFTER revoke -> MUST be rejected by RTDB rules!
    const delayedDelivery = rtdb.deliverPendingDelayedPut(uid);
    expect(delayedDelivery.allowed).toBe(false);
    expect(rtdb.lateRejectedAttempts).toHaveLength(1);
    expect(rtdb.lateSucceededAttempts).toHaveLength(0);

    // Now B runs safely against uncorrupted 10g balance
    const resB = await coordinator.confirmPendingAction('next_B');
    expect(resB.ok).toBe(true);
    const after = await rtdb.fetchSnapshot(uid);
    expect(calculateMusteriEmanetToplami(after.emanets, 'c1')['t_22k']).toBe(4);
  });

  it('settles timed-out PUT that DID land before katipRevoked so next operation sees the updated balance', async () => {
    const uid = 'u1';
    const rtdb = new MockRtdbAdapter();
    rtdb.seedUser(uid, createSampleSnapshot());

    const coordinator = new KatipCoordinator({
      uid,
      wal: new InMemoryWalStore(),
      rtdb,
      getAuthToken: async () => makeServerCoordinatorToken(uid),
    });

    const snapshot = await rtdb.fetchSnapshot(uid);
    const pA = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        emanetIslemTipi: 'emanet-al',
        amount: 6,
      },
      snapshot,
      uid,
      source: 'web',
      actionId: 'landed_A',
    });
    const pB = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        emanetIslemTipi: 'emanet-al',
        amount: 6,
      },
      snapshot,
      uid,
      source: 'telegram',
      actionId: 'after_A',
    });

    await coordinator.registerPendingAction(pA.pendingAction!);
    await coordinator.registerPendingAction(pB.pendingAction!);

    rtdb.nextPutBehavior = 'timeout_and_land_before_revoke';
    const resA = await coordinator.confirmPendingAction('landed_A');
    expect(resA.ok).toBe(true);
    expect(resA.status).toBe('completed');

    // B sees only 4g left and MUST be rejected
    const resB = await coordinator.confirmPendingAction('after_A');
    expect(resB.ok).toBe(false);
    expect(resB.status).toBe('rejected');

    const after = await rtdb.fetchSnapshot(uid);
    expect(calculateMusteriEmanetToplami(after.emanets, 'c1')['t_22k']).toBe(4);
  });

  it('blocks next operation when previous uncertain write cannot be settled via katipRevoked', async () => {
    const uid = 'u1';
    const rtdb = new MockRtdbAdapter();
    rtdb.seedUser(uid, createSampleSnapshot());

    const backing = new InMemoryWalBacking();
    const wal = new InMemoryWalStore(backing);
    // Inject leftover WRITING_RTDB crash state
    wal.upsertWalEntry({
      actionId: 'stuck_1',
      uid,
      musteriId: 'c1',
      epoch: wal.nextFencingEpoch(),
      operationType: 'emanet-al',
      targetCollection: 'emanets',
      deterministicRecordId: 'katip_stuck_1',
      payloadJson: '{}',
      status: 'WRITING_RTDB',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const coordinator = new KatipCoordinator({
      uid,
      wal,
      rtdb,
      getAuthToken: async () => makeServerCoordinatorToken(uid),
    });

    const snapshot = await rtdb.fetchSnapshot(uid);
    const pB = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        emanetIslemTipi: 'emanet-al',
        amount: 2,
      },
      snapshot,
      uid,
      source: 'web',
      actionId: 'blocked_B',
    });
    await coordinator.registerPendingAction(pB.pendingAction!);

    // Revocation barrier cannot reach Firebase -> next transaction MUST be blocked
    rtdb.revokeFailMode = true;
    const blockedRes = await coordinator.confirmPendingAction('blocked_B');
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.status).toBe('barrier_blocked');

    // Once Firebase recovers, barrier resolves stuck_1 safely and blocked_B executes cleanly
    rtdb.revokeFailMode = false;
    const okRes = await coordinator.confirmPendingAction('blocked_B');
    expect(okRes.ok).toBe(true);
    expect(wal.getWalEntry('stuck_1')?.status).toBe('ABORTED_REVOKED');
  });

  it('rejects stale epoch before RTDB PUT if current epoch advanced', async () => {
    const uid = 'u1';
    const rtdb = new MockRtdbAdapter();
    rtdb.seedUser(uid, createSampleSnapshot());

    const backing = new InMemoryWalBacking();
    const wal = new InMemoryWalStore(backing);
    const coordinator = new KatipCoordinator({
      uid,
      wal,
      rtdb,
      getAuthToken: async () => makeServerCoordinatorToken(uid),
      hooks: {
        onBeforeFinancialPut: (_entry, assertValid) => {
          // Simulate newer epoch taking over before PUT
          wal.nextFencingEpoch();
          assertValid();
        },
      },
    });

    const snapshot = await rtdb.fetchSnapshot(uid);
    const p = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        emanetIslemTipi: 'emanet-birak',
        amount: 5,
      },
      snapshot,
      uid,
      source: 'web',
      actionId: 'stale_act',
    });
    await coordinator.registerPendingAction(p.pendingAction!);

    const res = await coordinator.confirmPendingAction('stale_act');
    expect(res.ok).toBe(false);
    expect(res.message).toContain('İşlem güncelliğini yitirdi');
    expect(rtdb.putCallCount).toBe(0);
    expect(() => coordinator.assertActiveEpoch('stale_act', 1)).toThrow(StaleEpochError);
  });

  it('recovers safely when Worker/DO crashes right after financial PUT before audit log, without duplicate record', async () => {
    const uid = 'u1';
    const rtdb = new MockRtdbAdapter();
    rtdb.seedUser(uid, createSampleSnapshot());

    const sharedPersistentBacking = new InMemoryWalBacking();
    const crashingCoordinator = new KatipCoordinator({
      uid,
      wal: new InMemoryWalStore(sharedPersistentBacking),
      rtdb,
      getAuthToken: async () => makeServerCoordinatorToken(uid),
      hooks: {
        onAfterFinancialPutBeforeLog: () => {
          throw new Error('SIMULATED_DO_CRASH_AFTER_PUT');
        },
      },
    });

    const snapshot = await rtdb.fetchSnapshot(uid);
    const p = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        emanetIslemTipi: 'emanet-birak',
        amount: 5,
      },
      snapshot,
      uid,
      source: 'telegram',
      actionId: 'crash_act',
    });
    await crashingCoordinator.registerPendingAction(p.pendingAction!);

    // Notice confirmPendingAction catches non-barrier error after RECORD_WRITTEN;
    // simulate sudden hard crash by inspecting persisted WAL before recovery:
    await expect(crashingCoordinator.confirmPendingAction('crash_act')).resolves.toBeDefined();
    // Force WAL back to RECORD_WRITTEN as if process terminated abruptly at hook before catch block
    sharedPersistentBacking.walEntries.get('crash_act')!.status = 'RECORD_WRITTEN';
    sharedPersistentBacking.pendingActions.get('crash_act')!.status = 'processing';
    const putsBeforeRestart = rtdb.putCallCount;

    // Restart new Coordinator instance on same persistent WAL backing
    const restartedCoordinator = new KatipCoordinator({
      uid,
      wal: new InMemoryWalStore(sharedPersistentBacking),
      rtdb,
      getAuthToken: async () => makeServerCoordinatorToken(uid),
    });

    await restartedCoordinator.enqueueExclusive(async () => {
      await restartedCoordinator.reconcileUncertainTransactions();
    });

    // Must NOT write a second financial PUT; must complete log and WAL!
    expect(rtdb.putCallCount).toBe(putsBeforeRestart);
    expect(sharedPersistentBacking.walEntries.get('crash_act')?.status).toBe('COMPLETED');
    expect(rtdb.getRawUserStore(uid).katipLogs['crash_act']).toBeDefined();

    const after = await rtdb.fetchSnapshot(uid);
    expect(calculateMusteriEmanetToplami(after.emanets, 'c1')['t_22k']).toBe(15);
  });

  it('keeps post-write audit failures recoverable and never cancels them as unwritten', async () => {
    class AuditFailTwiceRtdb extends MockRtdbAdapter {
      public auditFailuresLeft = 2;

      override async writeAuditLog(
        ...args: Parameters<MockRtdbAdapter['writeAuditLog']>
      ): Promise<void> {
        if (this.auditFailuresLeft > 0) {
          this.auditFailuresLeft -= 1;
          throw new Error('SIMULATED_AUDIT_FAILURE');
        }
        await super.writeAuditLog(...args);
      }
    }

    const uid = 'u1';
    const rtdb = new AuditFailTwiceRtdb();
    rtdb.seedUser(uid, createSampleSnapshot());
    const wal = new InMemoryWalStore();
    const coordinator = new KatipCoordinator({
      uid,
      wal,
      rtdb,
      getAuthToken: async () => makeServerCoordinatorToken(uid),
    });
    const snapshot = await rtdb.fetchSnapshot(uid);
    const preview = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        emanetIslemTipi: 'emanet-birak',
        amount: 5,
      },
      snapshot,
      uid,
      source: 'web',
      actionId: 'audit_fail_act',
    });
    await coordinator.registerPendingAction(preview.pendingAction!);

    const blocked = await coordinator.confirmPendingAction('audit_fail_act');
    expect(blocked.ok).toBe(false);
    expect(blocked.status).toBe('barrier_blocked');
    expect(wal.getWalEntry('audit_fail_act')?.status).toBe('RECORD_WRITTEN');
    expect(wal.getPendingAction('audit_fail_act')?.status).toBe('processing');
    expect(rtdb.putCallCount).toBe(1);

    const cancelAfterRecovery = await coordinator.cancelPendingAction('audit_fail_act');
    expect(cancelAfterRecovery.ok).toBe(false);
    expect(cancelAfterRecovery.status).toBe('completed');
    expect(cancelAfterRecovery.message).toContain('iptal edilemez');
    expect(wal.getWalEntry('audit_fail_act')?.status).toBe('COMPLETED');
    expect(rtdb.putCallCount).toBe(1);
    expect(rtdb.getRawUserStore(uid).katipLogs['audit_fail_act']).toBeDefined();
  });

  it('handles Telegram updateId 4-state lifecycle: ignores duplicates and recovers crashed update without second financial write', async () => {
    const uid = 'u1';
    const rtdb = new MockRtdbAdapter();
    rtdb.seedUser(uid, createSampleSnapshot());

    const backing = new InMemoryWalBacking();
    let clockMs = 1_800_000_000_000;
    const makeCoord = () =>
      new KatipCoordinator({
        uid,
        wal: new InMemoryWalStore(backing),
        rtdb,
        getAuthToken: async () => makeServerCoordinatorToken(uid),
        nowFn: () => clockMs,
      });

    const coord1 = makeCoord();
    const snapshot = await rtdb.fetchSnapshot(uid);
    const p = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        emanetIslemTipi: 'emanet-birak',
        amount: 3,
      },
      snapshot,
      uid,
      source: 'telegram',
      actionId: 'tg_act_1',
      now: new Date(clockMs),
    });
    await coord1.registerPendingAction(p.pendingAction!);

    // Case A: Simulate worker crash mid-flight while confirmPendingAction already succeeded
    await expect(
      coord1.processTelegramUpdate({
        updateId: 777001,
        fromId: '123456',
        chatId: '123456',
        linkedActionId: 'tg_act_1',
        leaseDurationMs: 25_000,
        handler: async () => {
          const outcome = await coord1.confirmPendingAction('tg_act_1');
          expect(outcome.ok).toBe(true);
          throw new Error('SIMULATED_CRASH_BEFORE_TELEGRAM_REPLY');
        },
      }),
    ).rejects.toThrow('SIMULATED_CRASH_BEFORE_TELEGRAM_REPLY');

    // Lease still valid at +5s -> parallel duplicate ignored while lease active (if manually left processing)
    backing.telegramUpdates.get(777001)!.status = 'processing';
    clockMs += 5_000;
    const inFlightRes = await coord1.processTelegramUpdate({
      updateId: 777001,
      fromId: '123456',
      chatId: '123456',
      linkedActionId: 'tg_act_1',
      handler: async () => coord1.confirmPendingAction('tg_act_1'),
    });
    expect(inFlightRes.status).toBe('in_flight_ignored');

    // Lease expires (+30s) -> Telegram retries webhook on restarted coordinator -> recovers idempotently!
    clockMs += 30_000;
    const coord2 = makeCoord();
    const retryRes = await coord2.processTelegramUpdate({
      updateId: 777001,
      fromId: '123456',
      chatId: '123456',
      linkedActionId: 'tg_act_1',
      handler: async (rec) => coord2.confirmPendingAction(rec.linkedActionId!),
    });
    expect(retryRes.status).toBe('completed');
    expect(retryRes.actionOutcome?.idempotentReplay).toBe(true);

    // Another duplicate webhook after completion -> ignored completely
    const dupRes = await coord2.processTelegramUpdate({
      updateId: 777001,
      fromId: '123456',
      chatId: '123456',
      linkedActionId: 'tg_act_1',
      handler: async (rec) => coord2.confirmPendingAction(rec.linkedActionId!),
    });
    expect(dupRes.status).toBe('duplicate_ignored');

    // Balance increased by 3g ONLY ONCE (10 + 3 = 13)
    const after = await rtdb.fetchSnapshot(uid);
    expect(calculateMusteriEmanetToplami(after.emanets, 'c1')['t_22k']).toBe(13);
  });

  it('never turns an unknown intent into a financial mutation and requires an explicit operation direction', () => {
    const snapshot = createSampleSnapshot();
    const base = { snapshot, uid: 'u1', source: 'web' as const, now: new Date('2026-11-27T12:00:00.000Z') };

    const unknown = evaluateKatipIntent({
      ...base,
      actionId: 'unknown_1',
      intent: {
        intent: 'unsupported_intent' as never,
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        amount: 5,
      },
    });
    expect(unknown.kind).toBe('clarification_needed');
    expect(unknown.pendingAction).toBeUndefined();

    const missingDirection = evaluateKatipIntent({
      ...base,
      actionId: 'missing_direction',
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '22 Ayar Altın',
        amount: 5,
      },
    });
    expect(missingDirection.kind).toBe('clarification_needed');
    expect(missingDirection.pendingAction).toBeUndefined();
  });

  it('applies debt-only balance filtering and evaluates debtor lists from live ledger calculations', () => {
    const snapshot = createSampleSnapshot();
    const base = { snapshot, uid: 'u1', source: 'web' as const, now: new Date('2026-11-27T12:00:00.000Z') };

    const debtOnly = evaluateKatipIntent({
      ...base,
      actionId: 'debt_only',
      intent: { intent: 'query_customer_balance', customerQuery: 'Ahmet', categoryFilter: 'borc' },
    });
    expect(debtOnly.kind).toBe('query_result');
    expect(debtOnly.message).toContain('1.500,00 TL');
    expect(debtOnly.message).not.toContain('10,00 gram');

    const debtors = evaluateKatipIntent({
      ...base,
      actionId: 'debtors',
      intent: { intent: 'query_debtor_list' },
    });
    expect(debtors.kind).toBe('query_result');
    expect(debtors.message).toContain('Ahmet Yılmaz');
    expect(debtors.message).not.toContain('Mehmet Kaya');
    expect(debtors.details?.count).toBe(1);
  });

  it('builds daily totals and latest-emanet results without using conversational memory as financial truth', () => {
    const snapshot = createSampleSnapshot();
    snapshot.emanets[1].tarih = '2026-11-27T11:00:00.000Z';
    const base = { snapshot, uid: 'u1', source: 'web' as const, now: new Date('2026-11-27T12:00:00.000Z') };

    const daily = evaluateKatipIntent({
      ...base,
      actionId: 'daily_1',
      intent: { intent: 'query_daily_summary', dateFilter: { preset: 'today' } },
    });
    expect(daily.kind).toBe('query_result');
    expect(daily.message).toContain('Bugün Özet Raporu');
    expect(daily.message).toContain('3 işlem');
    expect(daily.message).toContain('18,00 gram');
    expect(daily.message).toContain('1.500,00 TL');

    const weekly = evaluateKatipIntent({
      ...base,
      actionId: 'weekly_1',
      intent: { intent: 'query_daily_summary', dateFilter: { preset: 'this_week' } },
    });
    expect(weekly.kind).toBe('query_result');
    expect(weekly.message).toContain('Bu Hafta Özet Raporu');
    expect(weekly.message).toContain('3 işlem');

    const monthly = evaluateKatipIntent({
      ...base,
      actionId: 'monthly_1',
      intent: { intent: 'query_daily_summary', dateFilter: { preset: 'this_month' } },
    });
    expect(monthly.kind).toBe('query_result');
    expect(monthly.message).toContain('Bu Ay Özet Raporu');
    expect(monthly.message).toContain('3 işlem');

    const latest = evaluateKatipIntent({
      ...base,
      actionId: 'latest_1',
      intent: { intent: 'query_latest_emanet', limit: 1 },
    });
    expect(latest.kind).toBe('query_result');
    expect(latest.message).toContain('Mehmet Kaya');
    expect(latest.message).not.toContain('Ahmet Yılmaz');
  });

  it('uses Europe/Istanbul calendar boundaries even when the Worker runtime is UTC', () => {
    const bounds = resolveDateBounds(
      { preset: 'today' },
      new Date('2026-11-29T22:30:00.000Z'),
    );
    expect(new Date(bounds.startMs!).toISOString()).toBe('2026-11-29T21:00:00.000Z');
    expect(new Date(bounds.endMs!).toISOString()).toBe('2026-11-30T20:59:59.999Z');

    const week = resolveDateBounds(
      { preset: 'this_week' },
      new Date('2026-11-29T22:30:00.000Z'),
    );
    expect(new Date(week.startMs!).toISOString()).toBe('2026-11-29T21:00:00.000Z');
    expect(new Date(week.endMs!).toISOString()).toBe('2026-11-30T20:59:59.999Z');

    const month = resolveDateBounds(
      { preset: 'this_month' },
      new Date('2026-11-29T22:30:00.000Z'),
    );
    expect(new Date(month.startMs!).toISOString()).toBe('2026-10-31T21:00:00.000Z');
    expect(new Date(month.endMs!).toISOString()).toBe('2026-11-30T20:59:59.999Z');

    const custom = resolveDateBounds(
      { preset: 'custom', from: '2026-11-27', to: '2026-11-27' },
      new Date('2026-11-29T22:30:00.000Z'),
    );
    expect(new Date(custom.startMs!).toISOString()).toBe('2026-11-26T21:00:00.000Z');
    expect(new Date(custom.endMs!).toISOString()).toBe('2026-11-27T20:59:59.999Z');
  });

  it('resolves follow-ups from minimal context while explicit customers override it', () => {
    const snapshot = createSampleSnapshot();
    const followUp = applyKatipConversationContext({
      intent: { intent: 'query_customer_transactions', categoryFilter: 'borc', limit: 1 },
      snapshot,
      previousActiveCustomerId: 'c1',
    });
    expect(followUp.intent.customerId).toBe('c1');
    expect(followUp.activeCustomerId).toBe('c1');

    const result = evaluateKatipIntent({
      intent: followUp.intent,
      snapshot,
      uid: 'u1',
      source: 'web',
      actionId: 'follow_up',
      now: new Date('2026-11-27T12:00:00.000Z'),
    });
    expect(result.kind).toBe('query_result');
    expect(result.message).toContain('Ahmet Yılmaz');
    expect(result.message).toContain('Borç Verme');

    const explicit = applyKatipConversationContext({
      intent: { intent: 'query_customer_balance', customerQuery: 'Mehmet' },
      snapshot,
      previousActiveCustomerId: 'c1',
    });
    expect(explicit.intent.customerId).toBe('c2');
    expect(explicit.activeCustomerId).toBe('c2');

    const invalid = applyKatipConversationContext({
      intent: { intent: 'query_customer_balance', customerQuery: 'Olmayan Müşteri' },
      snapshot,
      previousActiveCustomerId: 'c1',
    });
    expect(invalid.intent.customerId).toBeUndefined();
    expect(invalid.activeCustomerId).toBeUndefined();

    const stale = applyKatipConversationContext({
      intent: { intent: 'query_customer_balance' },
      snapshot,
      previousActiveCustomerId: 'deleted_customer',
    });
    expect(stale.intent.customerId).toBeUndefined();
    expect(stale.activeCustomerId).toBeUndefined();
  });

  it('stores minimal conversation context with UID, source, and TTL isolation', () => {
    const backing = new InMemoryWalBacking();
    const store = new InMemoryWalStore(backing);
    const now = 1_000_000;

    store.saveConversationContext(
      'u1',
      {
        source: 'web',
        conversationId: 'default',
        activeCustomerId: 'c1',
        lastIntent: 'query_customer_balance',
      },
      now,
    );

    expect(store.getConversationContext('u1', 'web', 'default', now + 1)).toEqual({
      source: 'web',
      conversationId: 'default',
      activeCustomerId: 'c1',
      lastIntent: 'query_customer_balance',
      updatedAt: now,
    });
    expect(store.getConversationContext('u2', 'web', 'default', now + 1)).toBeNull();
    expect(store.getConversationContext('u1', 'telegram', 'default', now + 1)).toBeNull();
    expect(store.getConversationContext('u1', 'web', 'other', now + 1)).toBeNull();
    expect(
      store.getConversationContext('u1', 'web', 'default', now + KATIP_CONVERSATION_TTL_MS),
    ).toBeNull();
    expect(backing.conversationContexts.size).toBe(0);

    const saved = [...backing.conversationContexts.values()][0];
    expect(saved).toBeUndefined();
  });

  it('rejects unauthorized browser-token writes directly on MockRtdbAdapter and executes SqliteWalStore parameterized SQL', async () => {
    const uid = 'u1';
    const rtdb = new MockRtdbAdapter();
    rtdb.seedUser(uid, createSampleSnapshot());

    await expect(
      rtdb.putRecord(uid, 'emanets', 'hack_1', { id: 'hack_1' }, makeBrowserToken(uid)),
    ).rejects.toThrow('katipCoordinator');

    // Verify SqliteWalStore calls sql.exec with parameterized bindings
    const sqlQueries: Array<{ query: string; bindings: unknown[] }> = [];
    const mockSql: SqlStorageLike = {
      exec(query: string, ...bindings: unknown[]) {
        sqlQueries.push({ query, bindings });
        if (query.includes('SELECT current_epoch')) {
          return { toArray: () => [{ current_epoch: 1 }], one: () => ({ current_epoch: 1 }) } as never;
        }
        return { toArray: () => [], one: () => null } as never;
      },
    };
    const sqliteStore = new SqliteWalStore(mockSql);
    sqliteStore.initSchema();
    const nextEpoch = sqliteStore.nextFencingEpoch(12345);
    expect(nextEpoch).toBe(2);
    expect(sqlQueries.some((q) => q.query.includes('UPDATE fencing_state SET current_epoch = ?'))).toBe(
      true,
    );
  });

  it('extracts numeric amount fallback and strips units from typeQuery for "Ahmet\'e 25 gram 22 ayar altın emanet ekle."', () => {
    const snapshot = createSampleSnapshot();
    const preview = evaluateKatipIntent({
      intent: {
        intent: 'mutate_emanet',
        customerQuery: 'Ahmet',
        typeQuery: '25 gram 22 ayar altın',
        emanetIslemTipi: 'emanet-birak',
        // amount intentionally omitted to test fallback enrichment
      },
      snapshot,
      uid: 'u1',
      source: 'web',
      actionId: 'act_fallback_25',
      userMessage: "Ahmet'e 25 gram 22 ayar altın emanet ekle.",
    });

    expect(preview.kind).toBe('needs_confirmation');
    expect(preview.message).toContain('25,00 gram');
    expect(preview.message).toContain('22 Ayar Altın');
    expect(preview.pendingAction?.payload.miktar).toBe(25);
  });

  it('supports multi-turn pending draft completion when user replies with missing amount', () => {
    const snapshot = createSampleSnapshot();
    const draft = {
      intent: 'mutate_emanet' as const,
      customerQuery: 'Ahmet',
      typeQuery: '22 ayar altın',
      emanetIslemTipi: 'emanet-birak' as const,
    };
    const merged = mergePendingDraftWithIntent(
      draft,
      { intent: 'unknown' },
      '25 gram',
    );
    const preview = evaluateKatipIntent({
      intent: merged,
      snapshot,
      uid: 'u1',
      source: 'web',
      actionId: 'act_multiturn_1',
      userMessage: '25 gram',
    });

    expect(preview.kind).toBe('needs_confirmation');
    expect(preview.pendingAction?.payload.miktar).toBe(25);
  });

  it('recognizes Turkish deposit and return conjugations without asking for the direction again', () => {
    const snapshot = createSampleSnapshot();
    for (const [verb, expected] of [['emanet bıraktı', 'emanet-birak'], ['emanet verdi', 'emanet-birak'], ['geri aldı', 'emanet-al'], ['iade ettik', 'emanet-al'], ['emanetini götürdü', 'emanet-al']] as const) {
      const message = `İbrahim 2 gram 22 ayar altın ${verb}.`;
      const preview = evaluateKatipIntent({
        intent: { intent: 'mutate_emanet', customerQuery: 'Ahmet', typeQuery: '22 ayar altın' },
        snapshot,
        uid: 'u1', source: 'web', actionId: `direction_${expected}_${verb}`, userMessage: message,
      });
      expect(preview.kind).not.toBe('clarification_needed');
      if (preview.kind === 'needs_confirmation') {
        expect(preview.pendingAction?.payload.islemTipi).toBe(expected);
      }
    }
  });

  it('maps gold sale wording to emanet return and blocks negated mutations', () => {
    const snapshot = createSampleSnapshot();
    const sold = evaluateKatipIntent({
      intent: { intent: 'mutate_emanet', customerQuery: 'Ahmet', typeQuery: '22 ayar altın', amount: 3, amountUnit: 'gram' },
      snapshot, uid: 'u1', source: 'web', actionId: 'sale_separate', userMessage: 'Ahmet 3 gram bilezik bozdu.',
    });
    expect(sold.kind).toBe('needs_confirmation');
    if (sold.kind === 'needs_confirmation') {
      expect(sold.pendingAction?.payload.islemTipi).toBe('emanet-al');
    }

    const negated = evaluateKatipIntent({
      intent: { intent: 'mutate_emanet', customerQuery: 'Ahmet', typeQuery: '22 ayar altın', amount: 3, amountUnit: 'gram', emanetIslemTipi: 'emanet-birak' },
      snapshot, uid: 'u1', source: 'web', actionId: 'negated_no_write', userMessage: 'Ahmet emanet bırakmadı.',
    });
    expect(negated.kind).toBe('clarification_needed');
    expect(negated.pendingAction).toBeUndefined();

    const speechTypo = evaluateKatipIntent({
      intent: { intent: 'mutate_emanet', customerQuery: 'Ahmet', typeQuery: '22 ayar altın', amount: 20, amountUnit: 'gram' },
      snapshot, uid: 'u1', source: 'web', actionId: 'speech_typo', userMessage: 'Ahmet 20 gram 22 ayar bilezik ameliyat bıraktı.',
    });
    expect(speechTypo.kind).toBe('clarification_needed');
    expect(speechTypo.message).toContain('“ameliyat bıraktı”');
    expect(speechTypo.pendingAction).toBeUndefined();
  });

  it('maps borçlandı to debt issuance and borcunu ödedi to debt payment', () => {
    const snapshot = createSampleSnapshot();
    for (const [message, expected, typeQuery] of [
      ['Ahmet 100 TL borçlandı.', 'borc-ver', 'Türk Lirası'],
      ['Ahmet 100 TL borcunu ödedi.', 'borc-ode', 'Türk Lirası'],
    ] as const) {
      const intent = enrichIntentFromUserMessage({
        intent: 'mutate_debt', customerQuery: 'Ahmet', typeQuery, amount: 100, amountUnit: 'TL',
      }, message);
      expect(intent.borcIslemTipi).toBe(expected);
      const preview = evaluateKatipIntent({
        intent, snapshot, uid: 'u1', source: 'web', actionId: `debt_${expected}`, userMessage: message,
      });
      expect(preview.kind).toBe('needs_confirmation');
      if (preview.kind === 'needs_confirmation') {
        expect(preview.pendingAction?.payload.islemTipi).toBe(expected);
      }
    }
  });

  it('expands bin TL and selects the sole active TL type for an emanet deposit', () => {
    const snapshot = createSampleSnapshot();
    snapshot.customers[0].soyad = 'Altuğ';
    const message = 'Ahmet Altuğ 400 bin TL emanet bıraktı.';
    const preview = evaluateKatipIntent({
      intent: { intent: 'mutate_emanet', customerQuery: 'Ahmet Altuğ' },
      snapshot, uid: 'u1', source: 'web', actionId: 'four_hundred_thousand_tl', userMessage: message,
    });
    expect(preview.kind).toBe('needs_confirmation');
    if (preview.kind === 'needs_confirmation') {
      expect(preview.pendingAction?.payload.miktar).toBe(400000);
      expect(preview.pendingAction?.payload.turId).toBe('t_tl');
      expect(preview.pendingAction?.payload.islemTipi).toBe('emanet-birak');
    }
  });

  it('resolves a single-character customer-name typo and asks when two names are equally close', () => {
    const snapshot = createSampleSnapshot();
    snapshot.customers[0].soyad = 'Altuğ';
    expect(resolveCustomerMatches(snapshot.customers, 'Ahmet Altun').map((customer) => customer.id)).toEqual(['c1']);
    expect(resolveCustomerMatches(snapshot.customers, 'Amet Altun').map((customer) => customer.id)).toEqual(['c1']);
    expect(resolveCustomerMatches(snapshot.customers, 'Altun Ahmet').map((customer) => customer.id)).toEqual(['c1']);
    expect(inferCustomerQueryFromMessage(snapshot.customers, 'Ahmet Altun 99,99 gram 22 ayar bilezik borçlandı'))
      .toBe('Ahmet Altuğ');
    const preview = evaluateKatipIntent({
      intent: { intent: 'query_customer_balance', customerQuery: 'Ahmet Altun' },
      snapshot, uid: 'u1', source: 'web', actionId: 'fuzzy_customer_query',
    });
    expect(preview.kind).toBe('query_result');
    expect(preview.message).toContain('Ahmet Altuğ');

    const ambiguous = [...snapshot.customers, { ...snapshot.customers[0], id: 'c3', soyad: 'Altug' }];
    expect(resolveCustomerMatches(ambiguous, 'Ahmet Altun').map((customer) => customer.id).sort())
      .toEqual(['c1', 'c3']);
  });

  it('asks whether to add an optional phone number before preparing a new-customer record', () => {
    const snapshot = createSampleSnapshot();
    const draft = { intent: 'mutate_customer_add' as const, newCustomer: { ad: 'Ayşe', soyad: 'Deniz' } };
    const initial = evaluateKatipIntent({
      intent: draft, snapshot, uid: 'u1', source: 'web', actionId: 'customer_phone_initial',
      userMessage: 'Yeni müşteri Ayşe Deniz ekle.',
    });
    expect(initial.kind).toBe('clarification_needed');
    expect(initial.message).toContain('telefon numarasını da eklemek ister misiniz');

    const yesDraft = mergePendingDraftWithIntent(draft, { intent: 'unknown' }, 'Evet');
    const yes = evaluateKatipIntent({
      intent: yesDraft, snapshot, uid: 'u1', source: 'web', actionId: 'customer_phone_yes', userMessage: 'Evet',
    });
    expect(yes.kind).toBe('clarification_needed');
    expect(yes.message).toContain('telefon numarasını yazın');

    const numberDraft = mergePendingDraftWithIntent(draft, { intent: 'unknown' }, '0532 123 45 67');
    const withPhone = evaluateKatipIntent({
      intent: numberDraft, snapshot, uid: 'u1', source: 'web', actionId: 'customer_phone_number', userMessage: '0532 123 45 67',
    });
    expect(withPhone.kind).toBe('needs_confirmation');
    if (withPhone.kind === 'needs_confirmation') {
      expect(withPhone.pendingAction?.payload.telefon).toBe('05321234567');
    }

    const noDraft = mergePendingDraftWithIntent(draft, { intent: 'unknown' }, 'Hayır');
    const withoutPhone = evaluateKatipIntent({
      intent: noDraft, snapshot, uid: 'u1', source: 'web', actionId: 'customer_phone_no', userMessage: 'Hayır',
    });
    expect(withoutPhone.kind).toBe('needs_confirmation');
    if (withoutPhone.kind === 'needs_confirmation') {
      expect(withoutPhone.pendingAction?.payload.telefon).toBe('');
    }
  });

  it('keeps a new-customer phone number out of the name and defers richer contact fields to Gemini', () => {
    const message = 'Yeni müşteri olmuştur Ahmet Sazan, telefon 0532 123 45 67.';
    const parsed = inferDeterministicKatipIntent(message);
    expect(parsed?.newCustomer).toMatchObject({ ad: 'Ahmet', soyad: 'Sazan' });
    expect(enrichIntentFromUserMessage(parsed!, message).newCustomer?.telefon).toBe('05321234567');
    expect(inferDeterministicKatipIntent('Yeni müşteri Ahmet Sazan, e-posta ahmet@example.com'))
      .toBeUndefined();
  });

  it('matches reordered catalog names and parses explicit type deletion independently', () => {
    const types = [
      { id: 'quarter', isim: 'Çeyrek Altın', takipSekli: 'adet' as const, sembol: 'Q', renk: '', aciklama: '', createdAt: '', updatedAt: '' },
      { id: 'old-full', isim: 'tam altın eski', takipSekli: 'adet' as const, sembol: 'Au', renk: '', aciklama: '', createdAt: '', updatedAt: '' },
    ];
    expect(resolveTypeMatches(types, 'çeyrek')).toEqual([types[0]]);
    expect(resolveTypeMatches(types, 'eski tam')).toEqual([types[1]]);
    expect(inferDeterministicKatipIntent('Çeyrek altın ürününü sil')).toMatchObject({
      intent: 'mutate_type_delete', typeQuery: 'ceyrek altin',
    });
  });

  it('handles conversational chat_response, transaction update, and analytics queries', () => {
    const snapshot = createSampleSnapshot();

    const chatRes = evaluateKatipIntent({
      intent: {
        intent: 'chat_response',
        assistantReply: 'Merhaba! Size emanet, borç ve raporlarda yardımcı olabilirim.',
      },
      snapshot,
      uid: 'u1',
      source: 'web',
      actionId: 'act_chat_1',
    });
    expect(chatRes.kind).toBe('query_result');
    expect(chatRes.message).toContain('Merhaba');

    const updateRes = evaluateKatipIntent({
      intent: {
        intent: 'mutate_transaction_update',
        customerQuery: 'Ahmet',
        categoryFilter: 'emanet',
        transactionUpdate: { amount: 15, note: 'Düzeltildi' },
      },
      snapshot,
      uid: 'u1',
      source: 'web',
      actionId: 'act_tx_upd_1',
    });
    expect(updateRes.kind).toBe('needs_confirmation');
    expect(updateRes.message).toContain('15,00 gram');

    const analyticsRes = evaluateKatipIntent({
      intent: {
        intent: 'query_analytics',
        analyticsMetric: 'top_emanet',
        limit: 3,
      },
      snapshot,
      uid: 'u1',
      source: 'web',
      actionId: 'act_analytics_1',
    });
    expect(analyticsRes.kind).toBe('query_result');
    expect(analyticsRes.message).toContain('Ahmet Yılmaz');
  });
});
