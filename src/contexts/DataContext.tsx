import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { onValue, ref } from 'firebase/database';
import { db } from '../lib/firebase';
import { useAuth } from './AuthContext';
import { useTheme } from './ThemeContext';
import {
  getNextCustomerSira,
  isDuplicateCustomerName,
  isDuplicateTypeName,
  sanitizeCustomerRecord,
  sanitizeDebtRecord,
  sanitizeEmanetRecord,
  sanitizeEmanetTypeRecord,
  toIsoStringSafe,
  validateDebtPaymentAmount,
  validateReturnAmount,
  type ParsedBackupPayload,
} from '../lib/validators';
import { normalizeTakipSekli } from '../lib/calculations';
import {
  createClientMutationId,
  executeLedgerCommand,
  isWorkerCoordinatorEnabled,
  KatipClientError,
  type LedgerCommand,
  type LedgerCommandResult,
} from '../lib/katipClient';
import {
  acquirePendingMutation,
  clearPendingMutation,
  shouldRetainPendingMutationOnError,
} from '../lib/pendingMutations';
import type {
  AppSettings,
  BorcIslemTipi,
  Customer,
  DebtRecord,
  EmanetIslemTipi,
  EmanetRecord,
  EmanetType,
  TrashRecord,
} from '../types';

function assertWorkerAndConnection(isRtdbConnected: boolean) {
  if (!isWorkerCoordinatorEnabled()) {
    throw new KatipClientError(
      'KÂTİP Worker sunucu adresi (VITE_KATIP_WORKER_URL) yapılandırılmadığı için işlem sunucuya iletilemedi. Doğrudan veritabanı yazımı güvenlik gereği devre dışıdır.',
      503,
    );
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('İnternet bağlantısı yok. Çevrimdışıyken değişiklik kaydedilemez.');
  }
  if (!isRtdbConnected) {
    throw new Error('Veritabanı sunucusuna şu anda ulaşılamıyor. Lütfen bağlantınızı kontrol edin.');
  }
}

async function runIdempotentLedgerCommand<TData = unknown>(params: {
  uid: string;
  scopeKey: string;
  prefix: string;
  deterministicInput: unknown;
  buildCommand: (clientMutationId: string, frozenIso: string) => LedgerCommand;
}): Promise<{ result: LedgerCommandResult<TData>; clientMutationId: string; frozenIso: string }> {
  const { clientMutationId, frozenIso } = acquirePendingMutation({
    uid: params.uid,
    scopeKey: params.scopeKey,
    prefix: params.prefix,
    deterministicInput: params.deterministicInput,
  });

  try {
    const command = params.buildCommand(clientMutationId, frozenIso);
    const result = await executeLedgerCommand<TData>(command);
    clearPendingMutation({
      uid: params.uid,
      scopeKey: params.scopeKey,
      clientMutationId,
    });
    return { result, clientMutationId, frozenIso };
  } catch (err) {
    if (!shouldRetainPendingMutationOnError(err)) {
      clearPendingMutation({
        uid: params.uid,
        scopeKey: params.scopeKey,
        clientMutationId,
      });
    }
    throw err;
  }
}

const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  autoBackup: false,
  backupFrequency: 'weekly',
};

interface DataContextValue {
  customers: Customer[];
  emanets: EmanetRecord[];
  debts: DebtRecord[];
  emanetTypes: EmanetType[];
  archivedTypes: EmanetType[];
  trash: TrashRecord[];
  settings: AppSettings;
  isLoading: boolean;
  isOnline: boolean;
  isRtdbConnected: boolean;
  syncError: string | null;
  // Customer actions
  addCustomer: (input: {
    ad: string;
    soyad: string;
    telefon?: string;
    email?: string;
    adres?: string;
    not?: string;
  }) => Promise<Customer>;
  updateCustomer: (
    customerId: string,
    input: {
      ad: string;
      soyad: string;
      telefon?: string;
      email?: string;
      adres?: string;
      not?: string;
    },
  ) => Promise<void>;
  deleteCustomer: (customer: Customer) => Promise<void>;
  // Type actions
  addEmanetType: (input: {
    isim: string;
    takipSekli: 'gram' | 'adet' | 'TL' | 'USD' | 'EUR';
    sembol: string;
    renk: string;
    aciklama?: string;
  }) => Promise<EmanetType>;
  updateEmanetType: (
    typeId: string,
    input: {
      isim: string;
      takipSekli: 'gram' | 'adet' | 'TL' | 'USD' | 'EUR';
      sembol: string;
      renk: string;
      aciklama?: string;
    },
  ) => Promise<void>;
  deleteEmanetType: (emanetType: EmanetType) => Promise<void>;
  // Emanet actions
  addEmanet: (input: {
    musteriId: string;
    turId: string;
    islemTipi: EmanetIslemTipi;
    miktar: number;
    aciklama?: string;
    tarih?: string;
  }) => Promise<EmanetRecord>;
  updateEmanet: (
    record: EmanetRecord,
    patch: {
      turId: string;
      miktar: number;
      aciklama: string;
      islemTipi?: EmanetIslemTipi;
    },
  ) => Promise<void>;
  deleteEmanet: (record: EmanetRecord) => Promise<void>;
  // Debt actions
  addDebt: (input: {
    musteriId: string;
    turId: string;
    islemTipi: BorcIslemTipi;
    miktar: number;
    aciklama?: string;
    tarih?: string;
  }) => Promise<DebtRecord>;
  updateDebt: (
    record: DebtRecord,
    patch: {
      turId: string;
      miktar: number;
      aciklama: string;
      islemTipi?: BorcIslemTipi;
    },
  ) => Promise<void>;
  deleteDebt: (record: DebtRecord) => Promise<void>;
  // Trash actions
  restoreFromTrash: (item: TrashRecord) => Promise<{ restoredEmanets: number; restoredDebts: number }>;
  permanentlyDeleteFromTrash: (trashIds: string[]) => Promise<void>;
  emptyTrash: () => Promise<void>;
  // Settings & Backup
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;
  importBackup: (payload: ParsedBackupPayload) => Promise<void>;
}

const DataContext = createContext<DataContextValue | null>(null);

export const DataProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const { setTheme } = useTheme();

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [emanets, setEmanets] = useState<EmanetRecord[]>([]);
  const [debts, setDebts] = useState<DebtRecord[]>([]);
  const [emanetTypes, setEmanetTypes] = useState<EmanetType[]>([]);
  const [trash, setTrash] = useState<TrashRecord[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);

  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [isRtdbConnected, setIsRtdbConnected] = useState<boolean>(true);
  const cleanedExpiredRef = useRef<string | null>(null);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Monitor Firebase RTDB connection state
  useEffect(() => {
    if (!db || !user) {
      setIsRtdbConnected(false);
      return;
    }
    const connectedRef = ref(db, '.info/connected');
    const unsub = onValue(connectedRef, (snap) => {
      setIsRtdbConnected(Boolean(snap.val()));
    });
    return () => unsub();
  }, [user]);

  // Real-time listeners scoped strictly to users/{uid}
  useEffect(() => {
    if (!user || !db) {
      setCustomers([]);
      setEmanets([]);
      setDebts([]);
      setEmanetTypes([]);
      setTrash([]);
      setSettings(DEFAULT_SETTINGS);
      setIsLoading(false);
      setSyncError(null);
      cleanedExpiredRef.current = null;
      return;
    }

    const uid = user.uid;
    setIsLoading(true);
    setSyncError(null);

    const loadedFlags = {
      customers: false,
      emanets: false,
      debts: false,
      types: false,
      settings: false,
      trash: false,
    };

    const markLoaded = (key: keyof typeof loadedFlags) => {
      loadedFlags[key] = true;
      if (Object.values(loadedFlags).every(Boolean)) {
        setIsLoading(false);
      }
    };

    const handleError = (err: Error) => {
      setSyncError(err.message || 'Veriler senkronize edilirken bir hata oluştu.');
      setIsLoading(false);
    };

    const unsubCustomers = onValue(
      ref(db, `users/${uid}/customers`),
      (snap) => {
        const val = snap.val() as Record<string, Record<string, unknown>> | null;
        if (!val || typeof val !== 'object') {
          setCustomers([]);
        } else {
          let fallbackSira = 1;
          const list: Customer[] = [];
          for (const [key, raw] of Object.entries(val)) {
            if (!raw || typeof raw !== 'object') continue;
            const c = sanitizeCustomerRecord(key, raw, fallbackSira);
            list.push(c);
            fallbackSira = Math.max(fallbackSira + 1, c.sira + 1);
          }
          list.sort((a, b) => a.sira - b.sira);
          setCustomers(list);
        }
        markLoaded('customers');
      },
      handleError,
    );

    const unsubEmanets = onValue(
      ref(db, `users/${uid}/emanets`),
      (snap) => {
        const val = snap.val() as Record<string, Record<string, unknown>> | null;
        if (!val || typeof val !== 'object') {
          setEmanets([]);
        } else {
          const list: EmanetRecord[] = [];
          for (const [key, raw] of Object.entries(val)) {
            if (!raw || typeof raw !== 'object') continue;
            const clean = sanitizeEmanetRecord(key, raw);
            if (clean) list.push(clean);
          }
          setEmanets(list);
        }
        markLoaded('emanets');
      },
      handleError,
    );

    const unsubDebts = onValue(
      ref(db, `users/${uid}/debts`),
      (snap) => {
        const val = snap.val() as Record<string, Record<string, unknown>> | null;
        if (!val || typeof val !== 'object') {
          setDebts([]);
        } else {
          const list: DebtRecord[] = [];
          for (const [key, raw] of Object.entries(val)) {
            if (!raw || typeof raw !== 'object') continue;
            const clean = sanitizeDebtRecord(key, raw);
            if (clean) list.push(clean);
          }
          setDebts(list);
        }
        markLoaded('debts');
      },
      handleError,
    );

    const unsubTypes = onValue(
      ref(db, `users/${uid}/emanetTypes`),
      (snap) => {
        const val = snap.val() as Record<string, Record<string, unknown>> | null;
        if (!val || typeof val !== 'object') {
          setEmanetTypes([]);
        } else {
          const list: EmanetType[] = [];
          for (const [key, raw] of Object.entries(val)) {
            if (!raw || typeof raw !== 'object') continue;
            list.push(sanitizeEmanetTypeRecord(key, raw));
          }
          list.sort((a, b) => a.isim.localeCompare(b.isim, 'tr-TR'));
          setEmanetTypes(list);
        }
        markLoaded('types');
      },
      handleError,
    );

    const unsubSettings = onValue(
      ref(db, `users/${uid}/settings`),
      (snap) => {
        const val = snap.val() as Partial<AppSettings> | null;
        if (val && typeof val === 'object') {
          const next: AppSettings = {
            theme:
              val.theme === 'dark' || val.theme === 'light' || val.theme === 'system'
                ? val.theme
                : 'light',
            autoBackup: Boolean(val.autoBackup),
            backupFrequency:
              val.backupFrequency === 'daily' ||
              val.backupFrequency === 'weekly' ||
              val.backupFrequency === 'monthly'
                ? val.backupFrequency
                : 'weekly',
            lastBackupAt: typeof val.lastBackupAt === 'string' ? val.lastBackupAt : undefined,
          };
          setSettings(next);
          if (val.theme === 'dark' || val.theme === 'light' || val.theme === 'system') {
            setTheme(val.theme);
          }
        } else {
          setSettings(DEFAULT_SETTINGS);
        }
        markLoaded('settings');
      },
      handleError,
    );

    const unsubTrash = onValue(
      ref(db, `users/${uid}/trash`),
      (snap) => {
        const val = snap.val() as Record<string, Record<string, unknown>> | null;
        if (!val || typeof val !== 'object') {
          setTrash([]);
        } else {
          const list: TrashRecord[] = [];
          for (const [key, raw] of Object.entries(val)) {
            if (!raw || typeof raw !== 'object') continue;
            const type = raw.type;
            if (
              type !== 'customer' &&
              type !== 'emanet' &&
              type !== 'debt' &&
              type !== 'emanetType'
            ) {
              continue;
            }
            list.push({
              id: typeof raw.id === 'string' && raw.id ? raw.id : key,
              originalId: typeof raw.originalId === 'string' ? raw.originalId : key,
              type,
              data:
                raw.data && typeof raw.data === 'object'
                  ? (raw.data as Record<string, unknown>)
                  : {},
              relatedTrashIds: Array.isArray(raw.relatedTrashIds)
                ? raw.relatedTrashIds.filter((x): x is string => typeof x === 'string')
                : undefined,
              relatedSummary:
                raw.relatedSummary && typeof raw.relatedSummary === 'object'
                  ? (raw.relatedSummary as { emanets: number; debts: number })
                  : undefined,
              parentCustomerId:
                typeof raw.parentCustomerId === 'string' ? raw.parentCustomerId : undefined,
              deletedAt: toIsoStringSafe(raw.deletedAt),
              expiresAt: toIsoStringSafe(raw.expiresAt),
            });
          }
          list.sort((a, b) => new Date(b.deletedAt).getTime() - new Date(a.deletedAt).getTime());
          setTrash(list);
        }
        markLoaded('trash');
      },
      handleError,
    );

    return () => {
      unsubCustomers();
      unsubEmanets();
      unsubDebts();
      unsubTypes();
      unsubSettings();
      unsubTrash();
    };
  }, [user, setTheme]);

  // Automatic cleanup of strictly expired trash items once per user session when online
  useEffect(() => {
    if (!user || !isOnline || !isRtdbConnected || trash.length === 0) return;
    if (cleanedExpiredRef.current === user.uid) return;
    const nowMs = Date.now();
    const expiredIds = trash
      .filter((t) => {
        const exp = new Date(t.expiresAt).getTime();
        return Number.isFinite(exp) && exp <= nowMs;
      })
      .map((t) => t.id);

    cleanedExpiredRef.current = user.uid;
    if (expiredIds.length > 0 && isWorkerCoordinatorEnabled()) {
      executeLedgerCommand({
        kind: 'trash_delete_permanent',
        clientMutationId: createClientMutationId('autoexp'),
        trashIds: expiredIds,
      }).catch(() => {
        // Non-blocking auto-cleanup
      });
    }
  }, [user, isOnline, isRtdbConnected, trash]);

  const archivedTypes = useMemo(() => {
    const list: EmanetType[] = [];
    for (const item of trash) {
      if (item.type === 'emanetType' && item.data) {
        list.push(sanitizeEmanetTypeRecord(item.originalId, item.data));
      }
    }
    return list;
  }, [trash]);

  const effectiveConnected = isOnline && isRtdbConnected;

  const addCustomer = useCallback(
    async (input: {
      ad: string;
      soyad: string;
      telefon?: string;
      email?: string;
      adres?: string;
      not?: string;
    }) => {
      if (!user) throw new Error('Oturum açık değil.');
      const ad = input.ad.trim();
      const soyad = input.soyad.trim();
      if (!ad || !soyad) {
        throw new Error('Ad ve soyad alanları zorunludur.');
      }
      if (isDuplicateCustomerName(customers, ad, soyad)) {
        throw new Error('Bu ad ve soyad ile kayıtlı bir müşteri zaten mevcut.');
      }
      const cleanFields = {
        ad,
        soyad,
        telefon: (input.telefon || '').trim(),
        email: (input.email || '').trim(),
        adres: (input.adres || '').trim(),
        not: (input.not || '').trim(),
      };

      assertWorkerAndConnection(effectiveConnected);
      const { result, frozenIso } = await runIdempotentLedgerCommand<Customer>({
        uid: user.uid,
        scopeKey: 'customer_save:create',
        prefix: 'cust',
        deterministicInput: { kind: 'customer_save', mode: 'create', ...cleanFields },
        buildCommand: (clientMutationId, createdAt) => ({
          kind: 'customer_save',
          clientMutationId,
          mode: 'create',
          customer: {
            ...cleanFields,
            createdAt,
          },
        }),
      });
      return (
        result.data ?? {
          id: result.recordId || createClientMutationId('cust'),
          ...cleanFields,
          sira: getNextCustomerSira(customers),
          createdAt: frozenIso,
          updatedAt: frozenIso,
        }
      );
    },
    [user, customers, effectiveConnected],
  );

  const updateCustomer = useCallback(
    async (
      customerId: string,
      input: {
        ad: string;
        soyad: string;
        telefon?: string;
        email?: string;
        adres?: string;
        not?: string;
      },
    ) => {
      if (!user) throw new Error('Oturum açık değil.');
      const ad = input.ad.trim();
      const soyad = input.soyad.trim();
      if (!ad || !soyad) {
        throw new Error('Ad ve soyad alanları zorunludur.');
      }
      if (isDuplicateCustomerName(customers, ad, soyad, customerId)) {
        throw new Error('Bu ad ve soyad ile kayıtlı başka bir müşteri zaten mevcut.');
      }
      const cleanFields = {
        ad,
        soyad,
        telefon: (input.telefon || '').trim(),
        email: (input.email || '').trim(),
        adres: (input.adres || '').trim(),
        not: (input.not || '').trim(),
      };

      assertWorkerAndConnection(effectiveConnected);
      await runIdempotentLedgerCommand({
        uid: user.uid,
        scopeKey: `customer_save:update:${customerId}`,
        prefix: 'custupd',
        deterministicInput: {
          kind: 'customer_save',
          mode: 'update',
          id: customerId,
          ...cleanFields,
        },
        buildCommand: (clientMutationId) => ({
          kind: 'customer_save',
          clientMutationId,
          mode: 'update',
          customer: {
            id: customerId,
            ...cleanFields,
          },
        }),
      });
    },
    [user, customers, effectiveConnected],
  );

  const deleteCustomer = useCallback(
    async (customer: Customer) => {
      if (!user) throw new Error('Oturum açık değil.');
      assertWorkerAndConnection(effectiveConnected);
      await runIdempotentLedgerCommand({
        uid: user.uid,
        scopeKey: `customer_delete:${customer.id}`,
        prefix: 'custdel',
        deterministicInput: { kind: 'customer_delete', customerId: customer.id },
        buildCommand: (clientMutationId) => ({
          kind: 'customer_delete',
          clientMutationId,
          customerId: customer.id,
        }),
      });
    },
    [user, effectiveConnected],
  );

  const addEmanetType = useCallback(
    async (input: {
      isim: string;
      takipSekli: 'gram' | 'adet' | 'TL' | 'USD' | 'EUR';
      sembol: string;
      renk: string;
      aciklama?: string;
    }) => {
      if (!user) throw new Error('Oturum açık değil.');
      const isim = input.isim.trim();
      if (!isim) throw new Error('Tür ismi zorunludur.');
      if (isDuplicateTypeName(emanetTypes, isim)) {
        throw new Error('Bu isimde bir emanet türü zaten mevcut.');
      }
      const cleanType = {
        isim,
        takipSekli: normalizeTakipSekli(input.takipSekli),
        sembol: input.sembol.trim() || 'Au',
        renk: input.renk.trim() || '#B38B3F',
        aciklama: (input.aciklama || '').trim(),
      };

      assertWorkerAndConnection(effectiveConnected);
      const { result, frozenIso } = await runIdempotentLedgerCommand<EmanetType>({
        uid: user.uid,
        scopeKey: 'type_save:create',
        prefix: 'type',
        deterministicInput: { kind: 'type_save', mode: 'create', ...cleanType },
        buildCommand: (clientMutationId, createdAt) => ({
          kind: 'type_save',
          clientMutationId,
          mode: 'create',
          emanetType: {
            ...cleanType,
            createdAt,
          },
        }),
      });
      return (
        result.data ?? {
          id: result.recordId || createClientMutationId('type'),
          ...cleanType,
          createdAt: frozenIso,
          updatedAt: frozenIso,
        }
      );
    },
    [user, emanetTypes, effectiveConnected],
  );

  const updateEmanetType = useCallback(
    async (
      typeId: string,
      input: {
        isim: string;
        takipSekli: 'gram' | 'adet' | 'TL' | 'USD' | 'EUR';
        sembol: string;
        renk: string;
        aciklama?: string;
      },
    ) => {
      if (!user) throw new Error('Oturum açık değil.');
      const existing = emanetTypes.find((t) => t.id === typeId);
      if (!existing) throw new Error('Güncellenecek tür bulunamadı.');
      const isim = input.isim.trim();
      if (!isim) throw new Error('Tür ismi zorunludur.');
      if (isDuplicateTypeName(emanetTypes, isim, typeId)) {
        throw new Error('Bu isimde başka bir emanet türü zaten mevcut.');
      }
      const cleanPatch = {
        isim,
        takipSekli: normalizeTakipSekli(input.takipSekli),
        sembol: input.sembol.trim() || existing.sembol,
        renk: input.renk.trim() || existing.renk,
        aciklama: (input.aciklama || '').trim(),
      };

      assertWorkerAndConnection(effectiveConnected);
      await runIdempotentLedgerCommand({
        uid: user.uid,
        scopeKey: `type_save:update:${typeId}`,
        prefix: 'typeupd',
        deterministicInput: { kind: 'type_save', mode: 'update', id: typeId, ...cleanPatch },
        buildCommand: (clientMutationId) => ({
          kind: 'type_save',
          clientMutationId,
          mode: 'update',
          emanetType: {
            id: typeId,
            ...cleanPatch,
            createdAt: existing.createdAt,
          },
        }),
      });
    },
    [user, emanetTypes, effectiveConnected],
  );

  const deleteEmanetType = useCallback(
    async (emanetType: EmanetType) => {
      if (!user) throw new Error('Oturum açık değil.');
      assertWorkerAndConnection(effectiveConnected);
      await runIdempotentLedgerCommand({
        uid: user.uid,
        scopeKey: `type_delete:${emanetType.id}`,
        prefix: 'typedel',
        deterministicInput: { kind: 'type_delete', typeId: emanetType.id },
        buildCommand: (clientMutationId) => ({
          kind: 'type_delete',
          clientMutationId,
          typeId: emanetType.id,
        }),
      });
    },
    [user, effectiveConnected],
  );

  const addEmanet = useCallback(
    async (input: {
      musteriId: string;
      turId: string;
      islemTipi: EmanetIslemTipi;
      miktar: number;
      aciklama?: string;
      tarih?: string;
    }) => {
      if (!user) throw new Error('Oturum açık değil.');
      if (!input.musteriId) throw new Error('Müşteri seçimi zorunludur.');
      if (!input.turId) throw new Error('Tür seçimi zorunludur.');
      if (!Number.isFinite(input.miktar) || input.miktar <= 0) {
        throw new Error('Miktar sıfırdan büyük olmalıdır.');
      }
      if (input.islemTipi === 'emanet-al') {
        const check = validateReturnAmount(emanets, input.musteriId, input.turId, input.miktar);
        if (!check.valid) throw new Error(check.message || 'İade miktarı geçersiz.');
      }
      const aciklama =
        (input.aciklama || '').trim() ||
        (input.islemTipi === 'emanet-birak' ? 'Emanet eklendi' : 'Emanet iade edildi');
      const explicitTarih = input.tarih ? toIsoStringSafe(input.tarih) : '';

      assertWorkerAndConnection(effectiveConnected);
      const { result, frozenIso } = await runIdempotentLedgerCommand<EmanetRecord>({
        uid: user.uid,
        scopeKey: 'emanet_save:create',
        prefix: 'eman',
        deterministicInput: {
          kind: 'emanet_save',
          mode: 'create',
          musteriId: input.musteriId,
          turId: input.turId,
          islemTipi: input.islemTipi,
          miktar: Number(input.miktar),
          aciklama,
          explicitTarih,
        },
        buildCommand: (clientMutationId, createdAt) => ({
          kind: 'emanet_save',
          clientMutationId,
          mode: 'create',
          record: {
            musteriId: input.musteriId,
            turId: input.turId,
            islemTipi: input.islemTipi,
            miktar: Number(input.miktar),
            aciklama,
            tarih: explicitTarih || createdAt,
            createdAt,
          },
        }),
      });
      const tarih = explicitTarih || frozenIso;
      return (
        result.data ?? {
          id: result.recordId || createClientMutationId('eman'),
          musteriId: input.musteriId,
          turId: input.turId,
          islemTipi: input.islemTipi,
          miktar: Number(input.miktar),
          aciklama,
          tarih,
          createdAt: frozenIso,
          updatedAt: frozenIso,
        }
      );
    },
    [user, emanets, effectiveConnected],
  );

  const updateEmanet = useCallback(
    async (
      record: EmanetRecord,
      patch: {
        turId: string;
        miktar: number;
        aciklama: string;
        islemTipi?: EmanetIslemTipi;
      },
    ) => {
      if (!user) throw new Error('Oturum açık değil.');
      if (!patch.turId) throw new Error('Tür seçimi zorunludur.');
      if (!Number.isFinite(patch.miktar) || patch.miktar <= 0) {
        throw new Error('Miktar sıfırdan büyük olmalıdır.');
      }
      const nextType = patch.islemTipi ?? record.islemTipi;
      if (nextType === 'emanet-al') {
        const check = validateReturnAmount(
          emanets,
          record.musteriId,
          patch.turId,
          patch.miktar,
          record.id,
        );
        if (!check.valid) throw new Error(check.message || 'İade miktarı geçersiz.');
      }

      const cleanPayload = {
        id: record.id,
        musteriId: record.musteriId,
        turId: patch.turId,
        islemTipi: nextType,
        miktar: Number(patch.miktar),
        aciklama: patch.aciklama.trim(),
        tarih: record.tarih,
        createdAt: record.createdAt,
      };

      assertWorkerAndConnection(effectiveConnected);
      await runIdempotentLedgerCommand({
        uid: user.uid,
        scopeKey: `emanet_save:update:${record.id}`,
        prefix: 'emanupd',
        deterministicInput: { kind: 'emanet_save', mode: 'update', ...cleanPayload },
        buildCommand: (clientMutationId) => ({
          kind: 'emanet_save',
          clientMutationId,
          mode: 'update',
          record: cleanPayload,
        }),
      });
    },
    [user, emanets, effectiveConnected],
  );

  const deleteEmanet = useCallback(
    async (record: EmanetRecord) => {
      if (!user) throw new Error('Oturum açık değil.');
      assertWorkerAndConnection(effectiveConnected);
      await runIdempotentLedgerCommand({
        uid: user.uid,
        scopeKey: `emanet_delete:${record.id}`,
        prefix: 'emandel',
        deterministicInput: { kind: 'emanet_delete', recordId: record.id },
        buildCommand: (clientMutationId) => ({
          kind: 'emanet_delete',
          clientMutationId,
          recordId: record.id,
        }),
      });
    },
    [user, effectiveConnected],
  );

  const addDebt = useCallback(
    async (input: {
      musteriId: string;
      turId: string;
      islemTipi: BorcIslemTipi;
      miktar: number;
      aciklama?: string;
      tarih?: string;
    }) => {
      if (!user) throw new Error('Oturum açık değil.');
      if (!input.musteriId) throw new Error('Müşteri seçimi zorunludur.');
      if (!input.turId) throw new Error('Tür seçimi zorunludur.');
      if (!Number.isFinite(input.miktar) || input.miktar <= 0) {
        throw new Error('Miktar sıfırdan büyük olmalıdır.');
      }
      if (input.islemTipi === 'borc-ode') {
        const check = validateDebtPaymentAmount(debts, input.musteriId, input.turId, input.miktar);
        if (!check.valid) throw new Error(check.message || 'Ödeme miktarı geçersiz.');
      }
      const aciklama =
        (input.aciklama || '').trim() ||
        (input.islemTipi === 'borc-ver' ? 'Borç verildi' : 'Borç ödendi');
      const explicitTarih = input.tarih ? toIsoStringSafe(input.tarih) : '';

      assertWorkerAndConnection(effectiveConnected);
      const { result, frozenIso } = await runIdempotentLedgerCommand<DebtRecord>({
        uid: user.uid,
        scopeKey: 'debt_save:create',
        prefix: 'debt',
        deterministicInput: {
          kind: 'debt_save',
          mode: 'create',
          musteriId: input.musteriId,
          turId: input.turId,
          islemTipi: input.islemTipi,
          miktar: Number(input.miktar),
          aciklama,
          explicitTarih,
        },
        buildCommand: (clientMutationId, createdAt) => ({
          kind: 'debt_save',
          clientMutationId,
          mode: 'create',
          record: {
            musteriId: input.musteriId,
            turId: input.turId,
            islemTipi: input.islemTipi,
            miktar: Number(input.miktar),
            aciklama,
            tarih: explicitTarih || createdAt,
            createdAt,
          },
        }),
      });
      const tarih = explicitTarih || frozenIso;
      return (
        result.data ?? {
          id: result.recordId || createClientMutationId('debt'),
          musteriId: input.musteriId,
          turId: input.turId,
          islemTipi: input.islemTipi,
          miktar: Number(input.miktar),
          aciklama,
          tarih,
          createdAt: frozenIso,
          updatedAt: frozenIso,
        }
      );
    },
    [user, debts, effectiveConnected],
  );

  const updateDebt = useCallback(
    async (
      record: DebtRecord,
      patch: {
        turId: string;
        miktar: number;
        aciklama: string;
        islemTipi?: BorcIslemTipi;
      },
    ) => {
      if (!user) throw new Error('Oturum açık değil.');
      if (!patch.turId) throw new Error('Tür seçimi zorunludur.');
      if (!Number.isFinite(patch.miktar) || patch.miktar <= 0) {
        throw new Error('Miktar sıfırdan büyük olmalıdır.');
      }
      const nextType = patch.islemTipi ?? record.islemTipi;
      if (nextType === 'borc-ode') {
        const check = validateDebtPaymentAmount(
          debts,
          record.musteriId,
          patch.turId,
          patch.miktar,
          record.id,
        );
        if (!check.valid) throw new Error(check.message || 'Ödeme miktarı geçersiz.');
      }

      const cleanPayload = {
        id: record.id,
        musteriId: record.musteriId,
        turId: patch.turId,
        islemTipi: nextType,
        miktar: Number(patch.miktar),
        aciklama: patch.aciklama.trim(),
        tarih: record.tarih,
        createdAt: record.createdAt,
      };

      assertWorkerAndConnection(effectiveConnected);
      await runIdempotentLedgerCommand({
        uid: user.uid,
        scopeKey: `debt_save:update:${record.id}`,
        prefix: 'debtupd',
        deterministicInput: { kind: 'debt_save', mode: 'update', ...cleanPayload },
        buildCommand: (clientMutationId) => ({
          kind: 'debt_save',
          clientMutationId,
          mode: 'update',
          record: cleanPayload,
        }),
      });
    },
    [user, debts, effectiveConnected],
  );

  const deleteDebt = useCallback(
    async (record: DebtRecord) => {
      if (!user) throw new Error('Oturum açık değil.');
      assertWorkerAndConnection(effectiveConnected);
      await runIdempotentLedgerCommand({
        uid: user.uid,
        scopeKey: `debt_delete:${record.id}`,
        prefix: 'debtdel',
        deterministicInput: { kind: 'debt_delete', recordId: record.id },
        buildCommand: (clientMutationId) => ({
          kind: 'debt_delete',
          clientMutationId,
          recordId: record.id,
        }),
      });
    },
    [user, effectiveConnected],
  );

  const restoreFromTrash = useCallback(
    async (item: TrashRecord) => {
      if (!user) throw new Error('Oturum açık değil.');
      assertWorkerAndConnection(effectiveConnected);
      const { result } = await runIdempotentLedgerCommand<{
        restoredEmanets: number;
        restoredDebts: number;
      }>({
        uid: user.uid,
        scopeKey: `trash_restore:${item.id}`,
        prefix: 'restore',
        deterministicInput: { kind: 'trash_restore', trashId: item.id },
        buildCommand: (clientMutationId) => ({
          kind: 'trash_restore',
          clientMutationId,
          trashId: item.id,
        }),
      });
      return result.data ?? { restoredEmanets: 0, restoredDebts: 0 };
    },
    [user, effectiveConnected],
  );

  const permanentlyDeleteFromTrash = useCallback(
    async (trashIds: string[]) => {
      if (!user) throw new Error('Oturum açık değil.');
      assertWorkerAndConnection(effectiveConnected);
      const sortedIds = [...trashIds].sort();
      await runIdempotentLedgerCommand({
        uid: user.uid,
        scopeKey: 'trash_delete_permanent',
        prefix: 'trashdel',
        deterministicInput: { kind: 'trash_delete_permanent', trashIds: sortedIds },
        buildCommand: (clientMutationId) => ({
          kind: 'trash_delete_permanent',
          clientMutationId,
          trashIds,
        }),
      });
    },
    [user, effectiveConnected],
  );

  const emptyTrash = useCallback(async () => {
    if (!user) throw new Error('Oturum açık değil.');
    assertWorkerAndConnection(effectiveConnected);
    await runIdempotentLedgerCommand({
      uid: user.uid,
      scopeKey: 'trash_empty',
      prefix: 'trashempty',
      deterministicInput: { kind: 'trash_empty' },
      buildCommand: (clientMutationId) => ({
        kind: 'trash_empty',
        clientMutationId,
      }),
    });
  }, [user, effectiveConnected]);

  const updateSettings = useCallback(
    async (patch: Partial<AppSettings>) => {
      if (!user) throw new Error('Oturum açık değil.');
      if (patch.theme) setTheme(patch.theme);

      assertWorkerAndConnection(effectiveConnected);
      await runIdempotentLedgerCommand({
        uid: user.uid,
        scopeKey: 'settings_save',
        prefix: 'settings',
        deterministicInput: { kind: 'settings_save', settings: patch },
        buildCommand: (clientMutationId) => ({
          kind: 'settings_save',
          clientMutationId,
          settings: patch,
        }),
      });
    },
    [user, effectiveConnected, setTheme],
  );

  const importBackup = useCallback(
    async (payload: ParsedBackupPayload) => {
      if (!user) throw new Error('Oturum açık değil.');
      assertWorkerAndConnection(effectiveConnected);
      const importPayload = {
        version: payload.version,
        exportedAt: payload.exportedAt,
        customers: payload.customers,
        emanets: payload.emanets,
        debts: payload.debts,
        emanetTypes: payload.emanetTypes,
        settings: payload.settings,
      };
      await runIdempotentLedgerCommand({
        uid: user.uid,
        scopeKey: 'backup_import',
        prefix: 'backup',
        deterministicInput: { kind: 'backup_import', payload: importPayload },
        buildCommand: (clientMutationId) => ({
          kind: 'backup_import',
          clientMutationId,
          payload: importPayload,
        }),
      });
      if (payload.settings.theme) {
        setTheme(payload.settings.theme);
      }
    },
    [user, effectiveConnected, setTheme],
  );

  return (
    <DataContext.Provider
      value={{
        customers,
        emanets,
        debts,
        emanetTypes,
        archivedTypes,
        trash,
        settings,
        isLoading,
        isOnline,
        isRtdbConnected,
        syncError,
        addCustomer,
        updateCustomer,
        deleteCustomer,
        addEmanetType,
        updateEmanetType,
        deleteEmanetType,
        addEmanet,
        updateEmanet,
        deleteEmanet,
        addDebt,
        updateDebt,
        deleteDebt,
        restoreFromTrash,
        permanentlyDeleteFromTrash,
        emptyTrash,
        updateSettings,
        importBackup,
      }}
    >
      {children}
    </DataContext.Provider>
  );
};

export function useData() {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error('useData must be used within DataProvider');
  return ctx;
}
