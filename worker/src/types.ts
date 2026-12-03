import type {
  AppSettings,
  BackupFrequency,
  BorcIslemTipi,
  Customer,
  DebtRecord,
  EmanetIslemTipi,
  EmanetRecord,
  EmanetType,
  TakipSekli,
  ThemePreference,
  TrashRecord,
} from '../../src/types';

export type {
  BorcIslemTipi,
  Customer,
  DebtRecord,
  EmanetIslemTipi,
  EmanetRecord,
  EmanetType,
  TakipSekli,
  TrashRecord,
};

export interface LedgerSnapshot {
  customers: Customer[];
  emanets: EmanetRecord[];
  debts: DebtRecord[];
  emanetTypes: EmanetType[];
  trash?: TrashRecord[];
  settings?: Partial<AppSettings>;
}

export type KatipSource = 'web' | 'telegram';

export const KATIP_INTENT_VALUES = [
  'query_customer_balance',
  'query_customer_details',
  'query_customer_search',
  'query_customer_transactions',
  'query_customer_report',
  'query_customer_count',
  'query_receivable_total',
  'query_date_transactions',
  'query_daily_summary',
  'query_latest_transaction',
  'query_emanet_holders',
  'query_period_comparison',
  'query_type_balance',
  'query_type_info',
  'query_emanet_report',
  'query_debt_report',
  'query_general_balance_report',
  'query_debtor_list',
  'query_latest_emanet',
  'statement_request',
  'unknown',
  'clarification_needed',
  'mutate_emanet',
  'mutate_debt',
  'mutate_customer_add',
  'mutate_customer_update',
  'mutate_customer_delete',
  'mutate_type_add',
  'mutate_type_update',
  'mutate_type_delete',
  'mutate_transaction_delete',
  'query_trash',
  'mutate_trash_restore',
  'mutate_trash_delete_permanent',
  'mutate_trash_empty',
  'mutate_settings_update',
  'query_settings',
  'mutate_transaction_update',
  'query_analytics',
  'chat_response',
] as const;

export type KatipIntentType = (typeof KATIP_INTENT_VALUES)[number];

const KATIP_INTENT_SET: ReadonlySet<string> = new Set(KATIP_INTENT_VALUES);

export function isKatipIntentType(value: unknown): value is KatipIntentType {
  return typeof value === 'string' && KATIP_INTENT_SET.has(value);
}

export type DateRangePreset =
  | 'today'
  | 'yesterday'
  | 'this_week'
  | 'last_week'
  | 'last_7_days'
  | 'this_month'
  | 'last_month'
  | 'all'
  | 'custom';

export interface KatipDateFilter {
  preset: DateRangePreset;
  from?: string;
  to?: string;
}

export interface ParsedKatipIntent {
  intent: KatipIntentType;
  customerQuery?: string;
  /** Server-resolved customer ID. Never accepted from Gemini output. */
  customerId?: string;
  typeQuery?: string;
  categoryFilter?: 'all' | 'emanet' | 'borc';
  emanetIslemTipi?: EmanetIslemTipi;
  borcIslemTipi?: BorcIslemTipi;
  amount?: number;
  amountUnit?: 'gram' | 'kilogram' | 'adet' | 'TL' | 'USD' | 'EUR';
  note?: string;
  dateFilter?: KatipDateFilter;
  limit?: number;
  /** Server-only navigation hint for contextual "aç" commands. */
  openCustomerDetails?: boolean;
  newCustomer?: {
    ad: string;
    soyad?: string;
    telefon?: string;
    email?: string;
    adres?: string;
    not?: string;
  };
  /** Server-side response state for the optional phone-number question during customer creation. */
  customerPhonePreference?: 'yes' | 'no';
  /** Requires an explicit choice before creating a near-duplicate customer name. */
  customerDuplicateCheckAsked?: boolean;
  customerDuplicatePreference?: 'existing' | 'new';
  updatedCustomer?: {
    ad?: string;
    soyad?: string;
    telefon?: string;
    email?: string;
    adres?: string;
    not?: string;
  };
  newType?: {
    isim: string;
    takipSekli?: TakipSekli;
    sembol?: string;
    renk?: string;
    aciklama?: string;
  };
  updatedType?: {
    isim?: string;
    takipSekli?: TakipSekli;
    sembol?: string;
    renk?: string;
    aciklama?: string;
  };
  trashQuery?: string;
  settingsUpdate?: {
    theme?: ThemePreference;
    autoBackup?: boolean;
    backupFrequency?: BackupFrequency;
  };
  assistantReply?: string;
  secondaryCustomerQuery?: string;
  analyticsMetric?:
    | 'top_emanet'
    | 'top_debt'
    | 'top_net'
    | 'compare_customers'
    | 'missing_contact'
    | 'inactive_customers'
    | 'period_type_summary'
    | 'overview';
  transactionUpdate?: {
    amount?: number;
    note?: string;
    typeQuery?: string;
  };
}

export interface KatipConversationContext {
  source: KatipSource;
  conversationId: string;
  activeCustomerId?: string;
  customerCandidateIds?: string[];
  lastIntent?: KatipIntentType;
  lastResultKind?: KatipPreviewResult['kind'];
  lastDateFilter?: KatipDateFilter;
  recentUserMessages?: string[];
  pendingDraft?: ParsedKatipIntent;
  pendingActionId?: string;
  updatedAt: number;
}

export type KatipConversationContextInput = Omit<KatipConversationContext, 'updatedAt'>;

export interface KatipMessageReceipt {
  uid: string;
  source: KatipSource;
  conversationId: string;
  clientMessageId: string;
  message: string;
  responseJson: string;
  updatedAt: number;
}

export interface KatipPreviewResult {
  kind: 'query_result' | 'needs_confirmation' | 'clarification_needed' | 'validation_error';
  message: string;
  pendingAction?: PendingActionInput;
  statementPayload?: CustomerStatementData;
  details?: Record<string, unknown>;
}

export interface CustomerStatementRow {
  id: string;
  tarih: string;
  kategori: 'emanet' | 'borc';
  islemTipi: EmanetIslemTipi | BorcIslemTipi;
  turId: string;
  turIsmi: string;
  takipSekli: TakipSekli;
  miktar: number;
  aciklama: string;
}

export interface CustomerStatementData {
  customer: Customer;
  generatedAt: string;
  dateFilter?: KatipDateFilter;
  balancesByType: Array<{
    turId: string;
    turIsmi: string;
    takipSekli: TakipSekli;
    emanet: number;
    borc: number;
    net: number;
  }>;
  rows: CustomerStatementRow[];
}

export type TargetCollection = 'emanets' | 'debts' | 'customers' | 'emanetTypes' | 'trash';

export interface PendingActionInput {
  actionId: string;
  uid: string;
  source: KatipSource;
  conversationId?: string;
  summary: string;
  musteriId: string;
  targetCollection: TargetCollection;
  deterministicRecordId: string;
  operationType:
    | 'emanet-birak'
    | 'emanet-al'
    | 'borc-ver'
    | 'borc-ode'
    | 'customer-add'
    | 'customer-update'
    | 'type-add'
    | 'type-update'
    | 'ledger-command';
  payload: Record<string, unknown>;
  expiresAt: number;
}

export type WalStatus =
  | 'PENDING'
  | 'VALIDATING'
  | 'WRITING_RTDB'
  | 'UNCERTAIN_RECONCILING'
  | 'RECORD_WRITTEN'
  | 'LOGGED'
  | 'COMPLETED'
  | 'ABORTED_REVOKED'
  | 'FAILED';

export interface WalEntry {
  actionId: string;
  uid: string;
  musteriId: string;
  epoch: number;
  operationType: string;
  targetCollection: TargetCollection;
  deterministicRecordId: string;
  payloadJson: string;
  status: WalStatus;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
}

export type PendingActionStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'cancelled'
  | 'expired'
  | 'failed';

export interface StoredPendingAction {
  actionId: string;
  uid: string;
  source: KatipSource;
  conversationId?: string;
  summary: string;
  musteriId: string;
  targetCollection: TargetCollection;
  deterministicRecordId: string;
  operationType: string;
  payloadJson: string;
  status: PendingActionStatus;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
  resultMessage?: string;
}

export type TelegramUpdateStatus = 'received' | 'processing' | 'completed' | 'failed';

export interface TelegramUpdateRecord {
  updateId: number;
  uid: string;
  fromId: string;
  chatId: string;
  status: TelegramUpdateStatus;
  attemptCount: number;
  linkedActionId?: string;
  leaseExpiresAt: number;
  errorMessage?: string;
  retryable: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface FirebaseServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

export interface RtdbAdapter {
  fetchSnapshot(uid: string, authToken: string, signal?: AbortSignal): Promise<LedgerSnapshot>;
  getRecord<T = Record<string, unknown>>(
    uid: string,
    collection: string,
    recordId: string,
    authToken: string,
    signal?: AbortSignal,
  ): Promise<T | null>;
  putRecord(
    uid: string,
    collection: string,
    recordId: string,
    data: unknown,
    authToken: string,
    signal?: AbortSignal,
  ): Promise<void>;
  patchUserPaths(
    uid: string,
    updates: Record<string, unknown>,
    authToken: string,
    signal?: AbortSignal,
  ): Promise<void>;
  revokeRecordId(
    uid: string,
    recordId: string,
    authToken: string,
    signal?: AbortSignal,
  ): Promise<void>;
  writeAuditLog(
    uid: string,
    actionId: string,
    logEntry: Record<string, unknown>,
    authToken: string,
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface SqlCursorLike<T = Record<string, unknown>> {
  toArray(): T[];
  one(): T | null;
}

export interface SqlStorageLike {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursorLike<T>;
}

export interface DurableObjectStateLike {
  id: { toString(): string };
  storage: {
    sql?: SqlStorageLike;
  };
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}
