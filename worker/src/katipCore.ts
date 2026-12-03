import {
  calculateGenelBorcToplami,
  calculateGenelEmanetToplami,
  calculateMusteriBakiye,
  formatDate,
  formatMiktarWithBirim,
  formatNetBakiye,
  normalizeTakipSekli,
  parseSafeDate,
  roundAmount,
  toPositiveAmount,
} from '../../src/lib/calculations.js';
import {
  getNextCustomerSira,
  isDuplicateCustomerName,
  normalizeCustomerName,
  toIsoStringSafe,
  validateDebtPaymentAmount,
  validateReturnAmount,
} from '../../src/lib/validators';
import type {
  BorcIslemTipi,
  Customer,
  CustomerStatementData,
  CustomerStatementRow,
  DebtRecord,
  EmanetIslemTipi,
  EmanetRecord,
  EmanetType,
  KatipDateFilter,
  KatipPreviewResult,
  KatipSource,
  LedgerSnapshot,
  ParsedKatipIntent,
  PendingActionInput,
} from './types';
import { isKatipIntentType } from './types';

export function foldTurkishForSearch(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase('tr-TR')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ı/g, 'i')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c');
}

function fuzzyNameTokenMatches(left: string, right: string): boolean {
  if (left === right) return true;
  const shorter = Math.min(left.length, right.length);
  if (shorter < 4) return false;
  const limit = Math.max(1, Math.min(2, Math.floor(shorter / 6)));
  if (Math.abs(left.length - right.length) > limit) return false;

  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    let rowMinimum = i;
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
      rowMinimum = Math.min(rowMinimum, current[j]);
    }
    if (rowMinimum > limit) return false;
    previous = current;
  }
  return previous[right.length] <= limit;
}

function fuzzyCustomerNameMatches(name: string, query: string): boolean {
  const nameTokens = foldTurkishForSearch(name).split(/\s+/).filter(Boolean);
  const queryTokens = foldTurkishForSearch(query).split(/\s+/).filter(Boolean);
  if (!nameTokens.length || !queryTokens.length || queryTokens.length > nameTokens.length) return false;

  const assign = (queryIndex: number, used: Set<number>): boolean => {
    if (queryIndex === queryTokens.length) return true;
    for (let i = 0; i < nameTokens.length; i += 1) {
      if (used.has(i) || !fuzzyNameTokenMatches(queryTokens[queryIndex], nameTokens[i])) continue;
      used.add(i);
      if (assign(queryIndex + 1, used)) return true;
      used.delete(i);
    }
    return false;
  };
  return assign(0, new Set());
}

export function resolveCustomerMatches(customers: Customer[], query: string): Customer[] {
  const cleanQuery = query.trim();
  if (!cleanQuery) return [];

  const exactLower = cleanQuery.replace(/\s+/g, ' ').toLocaleLowerCase('tr-TR');
  const foldedQuery = foldTurkishForSearch(cleanQuery);

  const exactMatches = customers.filter(
    (c) => normalizeCustomerName(c.ad || '', c.soyad || '') === exactLower,
  );
  if (exactMatches.length > 0) return exactMatches;

  const foldedExact = customers.filter(
    (c) => foldTurkishForSearch(`${c.ad || ''} ${c.soyad || ''}`) === foldedQuery,
  );
  if (foldedExact.length > 0) return foldedExact;

  const firstNameExact = customers.filter(
    (c) => foldTurkishForSearch(c.ad || '') === foldedQuery,
  );
  if (firstNameExact.length > 0) return firstNameExact;

  // Everyday Turkish often omits apostrophes: "ahmetin", "Ahmet'ten", "Ziya'nın".
  // Exact name matches above always win, so real names ending with these letters are safe.
  const withoutSuffix = foldedQuery.replace(
    /(nin|nten|sinden|sinde|sini|sina|den|ten|dan|tan|nda|nde|nin|in|ya|ye|na|ne|yi|yu)$/,
    '',
  );
  if (withoutSuffix && withoutSuffix !== foldedQuery) {
    const suffixMatches = customers.filter((c) => {
      const full = foldTurkishForSearch(`${c.ad || ''} ${c.soyad || ''}`);
      return full === withoutSuffix || foldTurkishForSearch(c.ad || '') === withoutSuffix;
    });
    if (suffixMatches.length > 0) return suffixMatches;
  }

  const substringMatches = customers.filter((c) => {
    const full = foldTurkishForSearch(`${c.ad || ''} ${c.soyad || ''}`);
    return full.includes(foldedQuery);
  });
  if (substringMatches.length > 0) return substringMatches;

  // Accept one speech/typing error in a full customer name. Returning every
  // equally close match lets the caller ask when the result is ambiguous.
  return customers.filter((customer) =>
    fuzzyCustomerNameMatches(`${customer.ad || ''} ${customer.soyad || ''}`, cleanQuery),
  );
}

const CUSTOMER_CONTEXT_INTENTS: ReadonlySet<ParsedKatipIntent['intent']> = new Set([
  'query_customer_balance',
  'query_customer_details',
  'query_customer_transactions',
  'query_customer_report',
  'query_latest_transaction',
  'statement_request',
  'mutate_customer_update',
  'mutate_customer_delete',
  'mutate_emanet',
  'mutate_debt',
  'mutate_transaction_update',
  'mutate_transaction_delete',
]);

/**
 * Applies minimal conversational context without treating it as financial data.
 * An explicitly named customer always takes precedence, including invalid or ambiguous names.
 */
export function applyKatipConversationContext(params: {
  intent: ParsedKatipIntent;
  snapshot: LedgerSnapshot;
  previousActiveCustomerId?: string;
}): { intent: ParsedKatipIntent; activeCustomerId?: string; customerCandidateIds?: string[] } {
  const { intent, snapshot } = params;
  const explicitQuery = (intent.customerQuery || '').trim();

  if (explicitQuery) {
    const matches = resolveCustomerMatches(snapshot.customers, explicitQuery);
    const activeCustomerId = matches.length === 1 ? matches[0].id : undefined;
    return {
      intent: activeCustomerId
        ? { ...intent, customerId: activeCustomerId }
        : { ...intent, customerId: undefined },
      activeCustomerId,
      customerCandidateIds: matches.slice(0, 20).map((customer) => customer.id),
    };
  }

  const previousCustomer = params.previousActiveCustomerId
    ? snapshot.customers.find((customer) => customer.id === params.previousActiveCustomerId)
    : undefined;

  if (
    CUSTOMER_CONTEXT_INTENTS.has(intent.intent) &&
    previousCustomer
  ) {
    return {
      intent: { ...intent, customerId: previousCustomer.id },
      activeCustomerId: previousCustomer.id,
    };
  }

  return { intent, activeCustomerId: previousCustomer?.id };
}

export function resolveTypeMatches(types: EmanetType[], query: string): EmanetType[] {
  const cleanQuery = query.trim();
  if (!cleanQuery) return [];

  const matchByString = (q: string): EmanetType[] => {
    const foldedQuery = foldTurkishForSearch(q);
    if (!foldedQuery) return [];

    const exact = types.filter(
      (t) =>
        foldTurkishForSearch(t.isim) === foldedQuery ||
        foldTurkishForSearch(t.sembol) === foldedQuery,
    );
    if (exact.length > 0) return exact;

    const substringMatches = types.filter((t) => foldTurkishForSearch(t.isim).includes(foldedQuery));
    if (substringMatches.length > 0) return substringMatches;

    // Natural speech often reverses catalog word order ("eski tam" vs
    // "tam altın eski") or omits the word "altın" ("çeyrek"). Only match
    // when every meaningful query token is present in the same catalog name.
    const tokens = foldedQuery.split(/\s+/).filter((token) => token.length > 1 && token !== 'altin');
    if (!tokens.length) return [];
    return types.filter((t) => {
      const foldedName = foldTurkishForSearch(t.isim);
      return tokens.every((token) => foldedName.includes(token));
    });
  };

  const direct = matchByString(cleanQuery);
  if (direct.length > 0) return direct;

  // Strip accidental leading numbers or unit words (e.g. "25 gram has altın" -> "has altın")
  const stripped = cleanQuery
    .replace(/^\s*\d+(?:[.,]\d+)?\s*/i, '')
    .replace(/\b(gram|gr|kilogram|kg|adet|ad|tane|tl|lira|₺)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped && stripped !== cleanQuery) {
    return matchByString(stripped);
  }

  return [];
}

/** Picks a single explicit customer mention without trusting model-provided IDs. */
export function inferCustomerQueryFromMessage(
  customers: Customer[],
  userMessage: string,
): string | undefined {
  const foldedMessage = foldTurkishForSearch(userMessage);
  if (!foldedMessage) return undefined;

  const candidates = customers
    .map((customer) => ({
      customer,
      names: [
        `${customer.ad || ''} ${customer.soyad || ''}`.trim(),
        (customer.ad || '').trim(),
      ].filter(Boolean),
    }))
    .sort((a, b) => Math.max(...b.names.map((name) => name.length)) - Math.max(...a.names.map((name) => name.length)));

  const matchedIds = new Set<string>();
  for (const { customer, names } of candidates) {
    const matched = names.some((name) => {
      const foldedName = foldTurkishForSearch(name);
      if (!foldedName) return false;
      let from = 0;
      while (from <= foldedMessage.length - foldedName.length) {
        const index = foldedMessage.indexOf(foldedName, from);
        if (index < 0) return false;
        const before = index === 0 ? '' : foldedMessage[index - 1];
        if (!before || !/[a-z]/.test(before)) return true;
        from = index + 1;
      }
      return false;
    });
    if (matched) matchedIds.add(customer.id);
  }

  if (matchedIds.size !== 1) {
    const messageTokens = foldedMessage.split(/[^a-z0-9]+/).filter(Boolean);
    const fuzzyIds = new Set<string>();
    for (const { customer } of candidates) {
      const fullName = `${customer.ad || ''} ${customer.soyad || ''}`.trim();
      const nameTokenCount = foldTurkishForSearch(fullName).split(/\s+/).filter(Boolean).length;
      for (let start = 0; start < messageTokens.length; start += 1) {
        let matched = false;
        for (let length = 1; length <= nameTokenCount && start + length <= messageTokens.length; length += 1) {
          if (fuzzyCustomerNameMatches(fullName, messageTokens.slice(start, start + length).join(' '))) {
            matched = true;
            break;
          }
        }
        if (matched) { fuzzyIds.add(customer.id); break; }
      }
    }
    if (fuzzyIds.size !== 1) return undefined;
    const fuzzyCustomer = customers.find((item) => item.id === Array.from(fuzzyIds)[0]);
    return fuzzyCustomer ? `${fuzzyCustomer.ad} ${fuzzyCustomer.soyad}`.trim() : undefined;
  }
  const customer = customers.find((item) => item.id === Array.from(matchedIds)[0]);
  return customer ? `${customer.ad} ${customer.soyad}`.trim() : undefined;
}

/** Resolves only names already present in the active application type catalog. */
export function inferTypeQueryFromMessage(
  types: EmanetType[],
  userMessage: string,
): string | undefined {
  const foldedMessage = foldTurkishForSearch(userMessage);
  if (!foldedMessage) return undefined;
  const matches = types
    .filter((type) => {
      const foldedName = foldTurkishForSearch(type.isim);
      return foldedName.length > 1 && foldedMessage.includes(foldedName);
    })
    .sort((a, b) => b.isim.length - a.isim.length);
  return matches[0]?.isim;
}

export function normalizeAmountForTrackingUnit(
  amount: number,
  amountUnit: ParsedKatipIntent['amountUnit'],
  takipSekli: EmanetType['takipSekli'],
): { amount: number } | { error: string } {
  const positive = toPositiveAmount(amount);
  if (positive === null) {
    return { error: 'İşlem miktarı sıfırdan büyük geçerli bir sayı olmalıdır.' };
  }

  if (takipSekli === 'gram') {
    if (amountUnit === 'adet' || amountUnit === 'TL' || amountUnit === 'USD' || amountUnit === 'EUR') {
      return { error: 'Gram takip edilen bir tür için miktar gram veya kilogram olmalıdır.' };
    }
    return { amount: roundAmount(amountUnit === 'kilogram' ? positive * 1000 : positive) };
  }

  if (takipSekli === 'adet') {
    if (amountUnit === 'gram' || amountUnit === 'kilogram' || amountUnit === 'TL' || amountUnit === 'USD' || amountUnit === 'EUR') {
      return { error: 'Adet takip edilen bir tür için miktar adet olmalıdır.' };
    }
    return { amount: roundAmount(positive) };
  }

  if (takipSekli === 'USD' || takipSekli === 'EUR') {
    if (amountUnit && amountUnit !== takipSekli) {
      return { error: `${takipSekli} takip edilen bir tür için miktar birimi ${takipSekli} olmalıdır.` };
    }
    return { amount: roundAmount(positive) };
  }
  if (amountUnit === 'gram' || amountUnit === 'kilogram' || amountUnit === 'adet' || amountUnit === 'USD' || amountUnit === 'EUR') {
    return { error: 'TL takip edilen bir tür için miktar TL olmalıdır.' };
  }
  return { amount: roundAmount(positive) };
}

/**
 * Deterministic fallback enrichment so clear Turkish numeric amounts or operation
 * directions in the user's message are never lost if the LLM omits a slot.
 */
export function enrichIntentFromUserMessage(
  intent: ParsedKatipIntent,
  userMessage?: string,
): ParsedKatipIntent {
  const msg = (userMessage || '').trim();
  if (!msg) return intent;

  const next: ParsedKatipIntent = { ...intent };
  const folded = foldTurkishForSearch(msg);

  if (next.intent === 'mutate_customer_add' && next.newCustomer) {
    next.newCustomer = { ...next.newCustomer };
    if (/^(yeni kisi|farkli kisi|ayri kisi|yeni kisi olsun|farkli kisi olsun)$/.test(folded)) {
      next.customerDuplicatePreference = 'new';
    } else if (/^(ayni kisi|ayni kisi olsun|aynisi|mevcut kisi|mevcut kayit|var olan kayit)$/.test(folded)) {
      next.customerDuplicatePreference = 'existing';
    }
    if (/^(hayir|yok|istemiyorum|gerek yok|numara yok|telefon yok|olmasin|eklemeyelim|girmeyelim)$/.test(folded) || /\b(?:telefon|numara).{0,24}\b(?:yok|istemiyorum|istemiyoruz|gerek yok|olmasin|eklemeyelim|girmeyelim)\b/.test(folded)) {
      next.customerPhonePreference = 'no';
    } else {
      const phoneMatch = /\+?\d[\d\s().-]{8,}\d/.exec(msg);
      const phoneDigits = phoneMatch?.[0].replace(/\D/g, '') || '';
      const mentionsPhone = /\b(telefon|numara|cep)\b/.test(folded);
      const isPhoneOnlyReply = /^[+\d\s().-]{10,}$/.test(msg);
      if (phoneDigits.length >= 10 && phoneDigits.length <= 13 && (mentionsPhone || isPhoneOnlyReply || /^(evet|olur|isterim)\b/.test(folded) || next.intent === 'mutate_customer_add')) {
        next.newCustomer.telefon = phoneDigits;
        next.customerPhonePreference = 'yes';
      } else if (/^(evet|olur|isterim|ekleyelim|ekle)\b/.test(folded)) {
        next.customerPhonePreference = 'yes';
      }
    }
  }

  const extractAmount = (): { amount: number; amountUnit?: ParsedKatipIntent['amountUnit']; magnitude?: boolean } | undefined => {
    const scaledCurrency = /\b(\d+(?:[.,]\d+)?)\s*(bin|milyon)\s*(tl|lira(?:si)?|turk lirasi|₺)\b/i.exec(folded);
    if (scaledCurrency) {
      const base = Number(scaledCurrency[1].replace(',', '.'));
      const multiplier = scaledCurrency[2] === 'milyon' ? 1_000_000 : 1_000;
      if (Number.isFinite(base) && base > 0) {
        return { amount: base * multiplier, amountUnit: 'TL', magnitude: true };
      }
    }
    const unitMatch = /(?:^|\s)(\d+(?:[.,]\d+)?)\s*(kilogram|kg|gram|gr|g|adet|ad|tane|dolar|usd|euro|eur|tl|lira|₺)(?:lik|lu|li)?\b/i.exec(
      msg,
    );
    if (unitMatch) {
      const val = Number(unitMatch[1].replace(',', '.'));
      if (Number.isFinite(val) && val > 0) {
        const unit = foldTurkishForSearch(unitMatch[2]);
        const amountUnit: ParsedKatipIntent['amountUnit'] =
          unit === 'kilogram' || unit === 'kg'
            ? 'kilogram'
            : unit === 'adet' || unit === 'ad' || unit === 'tane'
              ? 'adet'
              : unit === 'usd' || unit === 'dolar'
                ? 'USD'
                : unit === 'eur' || unit === 'euro'
                  ? 'EUR'
                  : unit === 'tl' || unit === 'lira' || unit === '₺'
                ? 'TL'
                : 'gram';
        return { amount: val, amountUnit };
      }
    }
    const bareMatch = /^\s*(\d+(?:[.,]\d+)?)\s*[.!?]?\s*$/i.exec(msg);
    if (bareMatch) {
      const val = Number(bareMatch[1].replace(',', '.'));
      if (Number.isFinite(val) && val > 0) return { amount: val };
    }
    const fractionMatch = /\b(yarim|ceyrek)\s+(kilogram|kg|gram|gr|g)\b/i.exec(msg);
    if (fractionMatch) {
      return {
        amount: foldTurkishForSearch(fractionMatch[1]) === 'yarim' ? 0.5 : 0.25,
        amountUnit:
          foldTurkishForSearch(fractionMatch[2]) === 'kilogram' ||
          foldTurkishForSearch(fractionMatch[2]) === 'kg'
            ? 'kilogram'
            : 'gram',
      };
    }
    return undefined;
  };

  if (next.intent === 'mutate_emanet' || next.intent === 'mutate_debt') {
    const extracted = extractAmount();
    if (extracted) {
      if (extracted.magnitude || next.amount === undefined || next.amount === null) next.amount = extracted.amount;
      if (!next.amountUnit && extracted.amountUnit) next.amountUnit = extracted.amountUnit;
    }
  }

  if (next.intent === 'mutate_transaction_update') {
    const existingUpdate = next.transactionUpdate ? { ...next.transactionUpdate } : {};
    const extracted = extractAmount();
    if (extracted) {
      if (extracted.magnitude || existingUpdate.amount === undefined || existingUpdate.amount === null) {
        existingUpdate.amount = extracted.amount;
      }
      if (!next.amountUnit && extracted.amountUnit) next.amountUnit = extracted.amountUnit;
    }
    next.transactionUpdate = existingUpdate;
  }

  if (next.intent === 'mutate_emanet' && !next.emanetIslemTipi) {
    if (/\b(iade(?:\w*)?|iade et(?:ti|tim|tin|tik|tiler)?|geri al(?:di|dim|din|dik|dilar)?|geri ver(?:di|dim|din|dik|diler)?|teslim al(?:di|dim|din|dik|dilar)?|teslim et(?:ti|tim|tin|tik|tiler)?|emanetini al(?:di|dim|din|dik|dilar)?|gotur(?:du|dum|dun|duk|duler|dular)?|cikis|boz(?:du|dum|dun|duk|dular)?|bozdur(?:du|dum|dun|duk|dular)?|sat(?:ti|tim|tin|tik|tilar)?|satti|nakde cevir(?:di|dim|din|dik|diler)?)\b/.test(folded)) {
      next.emanetIslemTipi = 'emanet-al';
    } else if (/\b(ekle(?:di|dim|din|dik|diler)?|birak(?:ti|tim|tin|tik|tilar|mis|mislar)?|ver(?:di|dim|din|dik|diler)?|teslim et(?:ti|tim|tin|tik|tiler)?|yatir(?:di|dim|din|dik|dilar)?|emanet gir(?:di|dim|din|dik|diler)?|giris|bize birak(?:ti|tim|tin|tilar)?)\b/.test(folded)) {
      next.emanetIslemTipi = 'emanet-birak';
    }
  }

  if (next.intent === 'mutate_debt' && !next.borcIslemTipi) {
    if (/\b(ode|odedim|odedin|odedi|odedik|odediler|oduyor|odemek|odeme|tahsil|kapat)\b/.test(folded)) {
      next.borcIslemTipi = 'borc-ode';
    } else if (/\b(ver|verdim|verdi|veriyor|yaz|yazdim|ekle|ekledim|borclan(?:di|dim|dik|dilar)?|borclandir(?:di|dim|dik|dilar)?)\b/.test(folded)) {
      next.borcIslemTipi = 'borc-ver';
    }
  }

  if (!next.dateFilter) {
    if (/\bgecen hafta\b/.test(folded)) next.dateFilter = { preset: 'last_week' };
    else if (/\bson 7 gun\b/.test(folded)) next.dateFilter = { preset: 'last_7_days' };
    else if (/\bgecen ay\b/.test(folded)) next.dateFilter = { preset: 'last_month' };
    else if (/\bdun\b/.test(folded)) next.dateFilter = { preset: 'yesterday' };
    else if (/\bbugun\b/.test(folded)) next.dateFilter = { preset: 'today' };
    else if (/\bbu hafta\b/.test(folded)) next.dateFilter = { preset: 'this_week' };
    else if (/\bbu ay\b/.test(folded)) next.dateFilter = { preset: 'this_month' };
  }

  if (
    next.limit === undefined &&
    (next.intent === 'query_customer_transactions' || next.intent === 'query_latest_transaction')
  ) {
    const limitMatch = /\bson\s+(\d{1,2})\s+islem/i.exec(msg);
    if (limitMatch) next.limit = Math.max(1, Math.min(100, Number(limitMatch[1])));
  }

  return next;
}

/** Conservative fallback for high-frequency Turkish questions when the model is uncertain. */
export function inferDeterministicKatipIntent(userMessage: string): ParsedKatipIntent | undefined {
  const folded = foldTurkishForSearch(userMessage)
    .replace(/[.,!?;:'"`’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!folded) return undefined;

  const rawTokens = userMessage.trim().split(/\s+/);
  const normalizedTokens = rawTokens.map((token) =>
    foldTurkishForSearch(token.replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, '')),
  );
  const customerActions = new Set(['olustur', 'olusturdu', 'olusturuldu', 'olustursun', 'olmustur', 'oldu', 'ekle', 'ekleyelim', 'kaydet']);
  const customerFieldLabels = new Set(['telefon', 'telefonu', 'numara', 'numarasi', 'cep', 'tel', 'eposta', 'e-posta', 'email', 'mail', 'adres', 'not', 'notu']);
  const readCustomerNameTokens = (start: number, end: number): string[] => {
    const result: string[] = [];
    for (let index = start; index < end; index += 1) {
      const normalized = normalizedTokens[index];
      if (customerActions.has(normalized) || customerFieldLabels.has(normalized) || /^\+?\d/.test(rawTokens[index])) break;
      if (['adina', 'adinda', 'olarak', 'musteri'].includes(normalized)) continue;
      const raw = rawTokens[index].replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, '');
      if (raw) result.push(raw);
    }
    return result;
  };
  let customerNameTokens: string[] | undefined;
  if (normalizedTokens[0] === 'yeni' && normalizedTokens[1] === 'musteri') {
    let start = 2;
    if (customerActions.has(normalizedTokens[start])) start += 1;
    customerNameTokens = readCustomerNameTokens(start, rawTokens.length);
  } else if (normalizedTokens[0] === 'musteri' && ['ekle', 'olustur', 'kaydet'].includes(normalizedTokens[1])) {
    customerNameTokens = readCustomerNameTokens(2, rawTokens.length);
  } else {
    const markerIndex = normalizedTokens.findIndex((token, index) => token === 'yeni' && normalizedTokens[index + 1] === 'musteri');
    if (markerIndex > 0 && customerActions.has(normalizedTokens[markerIndex + 2])) {
      customerNameTokens = readCustomerNameTokens(0, markerIndex);
    }
  }
  if (customerNameTokens) {
    if (normalizedTokens.some((token) => ['eposta', 'e-posta', 'email', 'mail', 'adres', 'not', 'notu'].includes(token))) {
      // Let Gemini parse the additional fields instead of dropping them in the fast path.
      return undefined;
    }
    const cleaned = customerNameTokens.filter(Boolean);
    return {
      intent: 'mutate_customer_add',
      newCustomer: cleaned.length >= 2
        ? { ad: cleaned.slice(0, -1).join(' '), soyad: cleaned[cleaned.length - 1] }
        : { ad: cleaned[0] || '', soyad: '' },
    };
  }

  const typeDelete = /^(.*?)\s+(?:urun(?:u|unu| turu| turunu)?|altin turu)\s+sil(?:\s+.)?$/.exec(folded);
  if (typeDelete?.[1]?.trim()) {
    return { intent: 'mutate_type_delete', typeQuery: typeDelete[1].trim() };
  }
  if (/^(?:tum |butun )?(?:urun|altin|emanet) turlerini? (?:goster|listele)$/.test(folded)) {
    return { intent: 'query_type_info' };
  }
  const typeLookup = /^(.*?)\s+(?:urununu|urununu|urununu|turunu|altin turunu)\s+(?:bul|goster|ara)$/.exec(folded);
  if (typeLookup?.[1]?.trim()) return { intent: 'query_type_info', typeQuery: typeLookup[1].trim() };

  if (/^(ac|goster|detaylarini goster|musteri detaylarini ac)$/.test(folded)) {
    return { intent: 'query_customer_details', openCustomerDetails: folded === 'ac' };
  }
  if (/^(onun |o musterinin )?son islemini goster|son \d+ islem(?:ler)?ini goster/.test(folded)) {
    const limitMatch = /\bson\s+(\d{1,2})\b/.exec(folded);
    return {
      intent: 'query_latest_transaction',
      limit: limitMatch ? Math.max(1, Math.min(100, Number(limitMatch[1]))) : 1,
    };
  }
  if (/biraz daha ayrintili|ayrintili anlat|detaylandir|biraz daha anlat/.test(folded)) {
    return { intent: 'query_customer_report' };
  }
  if (/gecen ay nasil|gecen ay ne kadar|gecen ayin ozeti/.test(folded)) {
    return { intent: 'query_daily_summary', dateFilter: { preset: 'last_month' } };
  }
  if (/^(devam et|devam|ilerle)$/.test(folded)) return { intent: 'clarification_needed' };
  if (/toplam kac musteri|kac musterim var|musteri sayisi/.test(folded)) {
    return { intent: 'query_customer_count' };
  }
  if (/toplam alacagim|toplam alacak|ne kadar alacagim var/.test(folded)) {
    return { intent: 'query_receivable_total' };
  }
  if (/gecen ay.{0,30}bu ay|bu ay.{0,30}gecen ay/.test(folded)) {
    return { intent: 'query_period_comparison' };
  }
  if (/hangi musteriler.{0,30}emanet|kimlerde.{0,20}emanet|hangilerinde.{0,20}emanet/.test(folded)) {
    return { intent: 'query_emanet_holders' };
  }
  if (/en cok borcu olan|borcu en cok olan/.test(folded)) {
    const limitMatch = /\b(?:ilk|son)\s+(\d{1,2})/.exec(folded);
    return {
      intent: 'query_analytics',
      analyticsMetric: 'top_debt',
      limit: limitMatch ? Math.max(1, Math.min(100, Number(limitMatch[1]))) : 10,
    };
  }
  if (/kimlerin.{0,20}borcu|kimin.{0,20}borcu|borclu musteriler|tahsilat bekliyorum/.test(folded)) {
    return { intent: 'query_debtor_list' };
  }
  if (/en son yaptigim islem|en son islemi|son yaptigim islem/.test(folded)) {
    return { intent: 'query_latest_transaction', limit: 1 };
  }
  if (/son islemleri|son islemlerini|islem gecmisi|son hareketleri/.test(folded)) {
    return { intent: 'query_customer_transactions' };
  }
  if (/genel (?:bir )?durum raporu|genel isletme ozeti|genel bakiye raporu/.test(folded)) {
    return { intent: 'query_general_balance_report' };
  }
  if (/bugunku hareketleri ozetle|bugunku islemleri ozetle|bugun kac islem|bugun ne kadar islem/.test(folded)) {
    return { intent: 'query_daily_summary', dateFilter: { preset: 'today' } };
  }
  if (/gecen hafta.{0,30}islem|son 7 gun.{0,30}islem/.test(folded)) {
    return { intent: 'query_date_transactions' };
  }
  if (/bu ay.{0,30}emanet/.test(folded)) {
    return { intent: 'query_emanet_report', dateFilter: { preset: 'this_month' }, categoryFilter: 'emanet' };
  }
  if (/bugun.{0,30}emanet/.test(folded)) {
    return { intent: 'query_latest_emanet', dateFilter: { preset: 'today' } };
  }
  if (/en son.{0,20}emanet aldim|en son kimden emanet/.test(folded)) {
    return { intent: 'query_latest_emanet' };
  }
  if (/musterisini ara|musteriyi bul|musterisi bul/.test(folded)) {
    return { intent: 'query_customer_search' };
  }
  if (/borcu ne|borcunu goster|ne kadar borcu|bana ne borcu|borcu var|ne kadar borclu|ne kadar borca|hesabina bak|hesabina goster/.test(folded)) {
    return { intent: 'query_customer_balance' };
  }
  // "X müşterinin ne emaneti var / emaneti ne?" asks for the current
  // balance, while explicit history wording below asks for transactions.
  if (/emanet(?:i|leri) (?:ne|nedir|neler|hangi|ne kadar)|(?:ne|hangi) emanet(?:i|leri) var|emanet(?:ini|lerini) goster|^(?:peki |onun |o musterinin )?emaneti(?: var| ne kadar| nedir)?$|hangi urunlerim bulunuyor/.test(folded)) {
    return { intent: 'query_customer_balance', categoryFilter: 'emanet' };
  }
  if (/musteri bilgileri|musteri detaylari|iletisim bilgileri/.test(folded)) {
    return { intent: 'query_customer_details' };
  }
  return undefined;
}

/**
 * Merges a pending clarification draft with the user's follow-up intent.
 * Allows natural multi-turn answers like "25 gram" or "has altın" after a prompt.
 */
export function mergePendingDraftWithIntent(
  draft: ParsedKatipIntent | undefined,
  incoming: ParsedKatipIntent,
  userMessage?: string,
  snapshot?: LedgerSnapshot,
): ParsedKatipIntent {
  if (!draft) return incoming;

  // A complete new command supersedes a pending clarification, even when its
  // intent matches (e.g. correcting the product in a second delete request).
  // Keep merging only short slot replies such as "25 gram" or "çeyrek altın".
  const message = foldTurkishForSearch(userMessage || '');
  const isPhoneFollowUp = draft.intent === 'mutate_customer_add' &&
    (/^(evet|hayir|olur|istemiyorum|gerek yok|ekleyelim)\b/.test(message) ||
      /\b(telefon|numara|cep)\b/.test(message) || /^[+\d\s().-]{10,}$/.test(userMessage || ''));
  if (!isPhoneFollowUp && message && /\b(sil|silmek|ekle|eklemek|birak|birakti|verdi|iade|geri al|listele|goster|bakiye|emanet|borc)\b/.test(message)) {
    const incomingType = (incoming.typeQuery || '').trim();
    const draftType = (draft.typeQuery || '').trim();
    if (incomingType && draftType && foldTurkishForSearch(incomingType) !== foldTurkishForSearch(draftType)) {
      return incoming;
    }
    if (/\b(sil|silmek|ekle|eklemek|birak|birakti|verdi|iade|geri al|listele|goster|bakiye)\b/.test(message)) {
      return incoming;
    }
  }

  const isBareReply =
    incoming.intent === 'unknown' ||
    incoming.intent === 'clarification_needed' ||
    incoming.intent === draft.intent ||
    incoming.intent === 'chat_response';

  if (!isBareReply) {
    return incoming;
  }

  const incomingCustomerQuery = (incoming.customerQuery || '').trim();
  if (incomingCustomerQuery) {
    if (!snapshot) {
      if (
        draft.customerQuery &&
        foldTurkishForSearch(draft.customerQuery) !== foldTurkishForSearch(incomingCustomerQuery)
      ) {
        return incoming;
      }
    } else {
      const incomingMatches = resolveCustomerMatches(snapshot.customers, incomingCustomerQuery);
      const draftMatches = draft.customerId
        ? snapshot.customers.filter((customer) => customer.id === draft.customerId)
        : draft.customerQuery
          ? resolveCustomerMatches(snapshot.customers, draft.customerQuery)
          : [];
      if (incomingMatches.length !== 1) return incoming;
      if (draftMatches.length === 1 && incomingMatches[0].id !== draftMatches[0].id) return incoming;
      if (
        draftMatches.length === 0 &&
        draft.customerQuery &&
        foldTurkishForSearch(draft.customerQuery) !== foldTurkishForSearch(incomingCustomerQuery)
      ) {
        return incoming;
      }
    }
  }

  const merged: ParsedKatipIntent = {
    ...draft,
    customerQuery: incoming.customerQuery || draft.customerQuery,
    customerId: incoming.customerId || draft.customerId,
    typeQuery: incoming.typeQuery || draft.typeQuery,
    categoryFilter: incoming.categoryFilter || draft.categoryFilter,
    emanetIslemTipi: incoming.emanetIslemTipi || draft.emanetIslemTipi,
    borcIslemTipi: incoming.borcIslemTipi || draft.borcIslemTipi,
    amount: incoming.amount !== undefined ? incoming.amount : draft.amount,
    amountUnit: incoming.amountUnit || draft.amountUnit,
    note: incoming.note || draft.note,
    dateFilter: incoming.dateFilter || draft.dateFilter,
    limit: incoming.limit ?? draft.limit,
    newCustomer: incoming.newCustomer
      ? { ...draft.newCustomer, ...incoming.newCustomer }
      : draft.newCustomer
        ? { ...draft.newCustomer }
        : undefined,
    customerPhonePreference: incoming.customerPhonePreference || draft.customerPhonePreference,
    customerDuplicateCheckAsked: incoming.customerDuplicateCheckAsked ?? draft.customerDuplicateCheckAsked,
    customerDuplicatePreference: incoming.customerDuplicatePreference || draft.customerDuplicatePreference,
    updatedCustomer: incoming.updatedCustomer
      ? { ...draft.updatedCustomer, ...incoming.updatedCustomer }
      : draft.updatedCustomer,
    updatedType: incoming.updatedType
      ? { ...draft.updatedType, ...incoming.updatedType }
      : draft.updatedType,
    transactionUpdate: incoming.transactionUpdate
      ? { ...draft.transactionUpdate, ...incoming.transactionUpdate }
      : draft.transactionUpdate,
  };

  return enrichIntentFromUserMessage(merged, userMessage);
}

const TURKEY_TIME_ZONE = 'Europe/Istanbul';

interface TurkeyDateParts {
  year: number;
  month: number;
  day: number;
}

interface TurkeyDateTimeParts extends TurkeyDateParts {
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

function getTurkeyDateTimeParts(date: Date): TurkeyDateTimeParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TURKEY_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return {
    year: Number(values.get('year')),
    month: Number(values.get('month')),
    day: Number(values.get('day')),
    hour: Number(values.get('hour')),
    minute: Number(values.get('minute')),
    second: Number(values.get('second')),
    millisecond: date.getUTCMilliseconds(),
  };
}

function getTurkeyDateParts(date: Date): TurkeyDateParts {
  const { year, month, day } = getTurkeyDateTimeParts(date);
  return { year, month, day };
}

function turkeyLocalTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  millisecond = 0,
): number {
  const target = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  let guess = target;
  for (let i = 0; i < 2; i++) {
    const actual = getTurkeyDateTimeParts(new Date(guess));
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      actual.millisecond,
    );
    guess += target - actualAsUtc;
  }
  return guess;
}

function parseCalendarDate(value: string): TurkeyDateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

export function resolveDateBounds(
  filter?: KatipDateFilter,
  now = new Date(),
): { startMs: number | null; endMs: number | null; label: string } {
  if (!filter || filter.preset === 'all') {
    return { startMs: null, endMs: null, label: 'Tüm Zamanlar' };
  }

  const today = getTurkeyDateParts(now);
  if (filter.preset === 'today') {
    return {
      startMs: turkeyLocalTimeToUtc(today.year, today.month, today.day),
      endMs: turkeyLocalTimeToUtc(today.year, today.month, today.day, 23, 59, 59, 999),
      label: 'Bugün',
    };
  }

  if (filter.preset === 'yesterday') {
    const yesterday = new Date(Date.UTC(today.year, today.month - 1, today.day - 1));
    return {
      startMs: turkeyLocalTimeToUtc(
        yesterday.getUTCFullYear(),
        yesterday.getUTCMonth() + 1,
        yesterday.getUTCDate(),
      ),
      endMs: turkeyLocalTimeToUtc(
        yesterday.getUTCFullYear(),
        yesterday.getUTCMonth() + 1,
        yesterday.getUTCDate(),
        23,
        59,
        59,
        999,
      ),
      label: 'Dün',
    };
  }

  if (filter.preset === 'this_week') {
    const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
    const diffToMonday = weekday === 0 ? 6 : weekday - 1;
    const monday = new Date(Date.UTC(today.year, today.month - 1, today.day - diffToMonday));
    return {
      startMs: turkeyLocalTimeToUtc(
        monday.getUTCFullYear(),
        monday.getUTCMonth() + 1,
        monday.getUTCDate(),
      ),
      endMs: turkeyLocalTimeToUtc(today.year, today.month, today.day, 23, 59, 59, 999),
      label: 'Bu Hafta',
    };
  }

  if (filter.preset === 'last_week') {
    const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
    const diffToMonday = weekday === 0 ? 6 : weekday - 1;
    const monday = new Date(Date.UTC(today.year, today.month - 1, today.day - diffToMonday - 7));
    const sunday = new Date(Date.UTC(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate() + 6));
    return {
      startMs: turkeyLocalTimeToUtc(
        monday.getUTCFullYear(),
        monday.getUTCMonth() + 1,
        monday.getUTCDate(),
      ),
      endMs: turkeyLocalTimeToUtc(
        sunday.getUTCFullYear(),
        sunday.getUTCMonth() + 1,
        sunday.getUTCDate(),
        23,
        59,
        59,
        999,
      ),
      label: 'Geçen Hafta',
    };
  }

  if (filter.preset === 'last_7_days') {
    const start = new Date(Date.UTC(today.year, today.month - 1, today.day - 6));
    return {
      startMs: turkeyLocalTimeToUtc(start.getUTCFullYear(), start.getUTCMonth() + 1, start.getUTCDate()),
      endMs: turkeyLocalTimeToUtc(today.year, today.month, today.day, 23, 59, 59, 999),
      label: 'Son 7 Gün',
    };
  }

  if (filter.preset === 'this_month') {
    const lastDay = new Date(Date.UTC(today.year, today.month, 0)).getUTCDate();
    return {
      startMs: turkeyLocalTimeToUtc(today.year, today.month, 1),
      endMs: turkeyLocalTimeToUtc(today.year, today.month, lastDay, 23, 59, 59, 999),
      label: 'Bu Ay',
    };
  }

  if (filter.preset === 'last_month') {
    const lastDay = new Date(Date.UTC(today.year, today.month - 1, 0)).getUTCDate();
    return {
      startMs: turkeyLocalTimeToUtc(today.year, today.month - 1, 1),
      endMs: turkeyLocalTimeToUtc(today.year, today.month - 1, lastDay, 23, 59, 59, 999),
      label: 'Geçen Ay',
    };
  }

  const fromCalendar = filter.from ? parseCalendarDate(filter.from) : null;
  const toCalendar = filter.to ? parseCalendarDate(filter.to) : null;
  const fromDate = filter.from ? parseSafeDate(filter.from) : null;
  const toDate = filter.to ? parseSafeDate(filter.to) : null;
  const startMs = fromCalendar
    ? turkeyLocalTimeToUtc(fromCalendar.year, fromCalendar.month, fromCalendar.day)
    : fromDate
      ? fromDate.getTime()
      : null;
  const toParts = toDate ? getTurkeyDateParts(toDate) : null;
  const endMs = toCalendar
    ? turkeyLocalTimeToUtc(toCalendar.year, toCalendar.month, toCalendar.day, 23, 59, 59, 999)
    : toParts
      ? turkeyLocalTimeToUtc(toParts.year, toParts.month, toParts.day, 23, 59, 59, 999)
      : null;
  const label = `${filter.from ? formatDate(filter.from) : '...'} - ${filter.to ? formatDate(filter.to) : '...'}`;
  return { startMs, endMs, label };
}

function isWithinDateBounds(
  tarih: string,
  bounds: { startMs: number | null; endMs: number | null },
): boolean {
  if (bounds.startMs === null && bounds.endMs === null) return true;
  const parsed = parseSafeDate(tarih);
  if (!parsed) return false;
  const ms = parsed.getTime();
  if (bounds.startMs !== null && ms < bounds.startMs) return false;
  if (bounds.endMs !== null && ms > bounds.endMs) return false;
  return true;
}

export function buildCustomerStatementData(params: {
  customer: Customer;
  snapshot: LedgerSnapshot;
  dateFilter?: KatipDateFilter;
  now?: Date;
}): CustomerStatementData {
  const { customer, snapshot, dateFilter, now = new Date() } = params;
  const typeMap = new Map(snapshot.emanetTypes.map((t) => [t.id, t]));
  const bakiye = calculateMusteriBakiye(snapshot.emanets, snapshot.debts, customer.id);

  const turIds = new Set([
    ...Object.keys(bakiye.emanet),
    ...Object.keys(bakiye.borc),
    ...Object.keys(bakiye.net),
  ]);

  const balancesByType = Array.from(turIds)
    .map((turId) => {
      const tur = typeMap.get(turId);
      return {
        turId,
        turIsmi: tur?.isim || 'Bilinmeyen Tür',
        takipSekli: normalizeTakipSekli(tur?.takipSekli),
        emanet: bakiye.emanet[turId] ?? 0,
        borc: bakiye.borc[turId] ?? 0,
        net: bakiye.net[turId] ?? 0,
      };
    })
    .filter((x) => x.emanet > 0 || x.borc > 0 || x.net !== 0);

  const bounds = resolveDateBounds(dateFilter, now);
  const rows: CustomerStatementRow[] = [];

  for (const e of snapshot.emanets) {
    if (e.musteriId !== customer.id) continue;
    if (!isWithinDateBounds(e.tarih, bounds)) continue;
    const tur = typeMap.get(e.turId);
    rows.push({
      id: e.id,
      tarih: e.tarih,
      kategori: 'emanet',
      islemTipi: e.islemTipi,
      turId: e.turId,
      turIsmi: tur?.isim || 'Bilinmeyen Tür',
      takipSekli: normalizeTakipSekli(tur?.takipSekli),
      miktar: e.miktar,
      aciklama: e.aciklama || '',
    });
  }

  for (const d of snapshot.debts) {
    if (d.musteriId !== customer.id) continue;
    if (!isWithinDateBounds(d.tarih, bounds)) continue;
    const tur = typeMap.get(d.turId);
    rows.push({
      id: d.id,
      tarih: d.tarih,
      kategori: 'borc',
      islemTipi: d.islemTipi,
      turId: d.turId,
      turIsmi: tur?.isim || 'Bilinmeyen Tür',
      takipSekli: normalizeTakipSekli(tur?.takipSekli),
      miktar: d.miktar,
      aciklama: d.aciklama || '',
    });
  }

  rows.sort((a, b) => {
    const ta = parseSafeDate(a.tarih)?.getTime() ?? 0;
    const tb = parseSafeDate(b.tarih)?.getTime() ?? 0;
    return tb - ta;
  });

  return {
    customer,
    generatedAt: now.toISOString(),
    dateFilter,
    balancesByType,
    rows,
  };
}

function formatActionLabel(islemTipi: string): string {
  switch (islemTipi) {
    case 'emanet-birak':
      return 'Emanet Giriş';
    case 'emanet-al':
      return 'Emanet İade';
    case 'borc-ver':
      return 'Borç Verme';
    case 'borc-ode':
      return 'Borç Ödeme';
    default:
      return islemTipi;
  }
}

export function evaluateKatipIntent(params: {
  intent: ParsedKatipIntent;
  snapshot: LedgerSnapshot;
  uid: string;
  source: KatipSource;
  actionId: string;
  userMessage?: string;
  now?: Date;
}): KatipPreviewResult {
  const { snapshot, uid, source, actionId, userMessage, now = new Date() } = params;
  let intent = enrichIntentFromUserMessage(params.intent, userMessage);
  if (
    userMessage &&
    (intent.intent === 'unknown' || intent.intent === 'clarification_needed')
  ) {
    const inferred = inferDeterministicKatipIntent(userMessage);
    if (inferred) intent = enrichIntentFromUserMessage({ ...intent, ...inferred }, userMessage);
  }
  const foldedMessage = foldTurkishForSearch(userMessage || '');
  if (
    (intent.intent === 'mutate_emanet' || intent.intent === 'mutate_debt') &&
    /\b(?:emanet birakmadi|emanet vermedi|birakmadi|vermedi|iade etmedi|geri almadi|altin bozmadi|bozmadi|borc vermedi|odeme yapmadi)\b/.test(foldedMessage)
  ) {
    return {
      kind: 'clarification_needed',
      message: 'Cümlenizde işlemin yapılmadığını belirten bir ifade var. Yanlış kayıt oluşturmamak için işlem hazırlamadım; kayıt yapılmasını istiyorsanız olumlu şekilde yeniden belirtin.',
    };
  }
  if (userMessage && !intent.customerQuery) {
    const inferredCustomer = inferCustomerQueryFromMessage(snapshot.customers, userMessage);
    if (inferredCustomer) intent = { ...intent, customerQuery: inferredCustomer };
  }
  if (
    userMessage &&
    !intent.typeQuery &&
    (intent.intent === 'mutate_emanet' ||
      intent.intent === 'mutate_debt' ||
      intent.intent === 'query_type_balance' ||
      intent.intent === 'query_type_info')
  ) {
    const inferredType = inferTypeQueryFromMessage(snapshot.emanetTypes, userMessage);
    if (inferredType) intent = { ...intent, typeQuery: inferredType };
  }
  const nowMs = now.getTime();
  const typeMap = new Map(snapshot.emanetTypes.map((t) => [t.id, t]));
  const customerMap = new Map(snapshot.customers.map((c) => [c.id, c]));

  if (intent.intent === 'chat_response') {
    return {
      kind: 'query_result',
      message:
        (intent.assistantReply || '').trim() ||
        'Merhaba! Ben KÂTİP. Müşteri, emanet, borç, bakiye ve rapor işlemlerinizde size yardımcı olabilirim.',
    };
  }

  if (
    intent.intent === 'mutate_emanet' &&
    /\bameliyat\s+(?:birakti|biraktim|birakmis|verdi|etti)\b/.test(foldedMessage)
  ) {
    return {
      kind: 'clarification_needed',
      message: 'Sesli yazımda “ameliyat bıraktı” olarak algılandı. “Emanet bıraktı” demek istiyorsanız komutu bu şekilde tekrar söyleyin; ardından onaylamanız için kayıt taslağı hazırlayayım.',
    };
  }

  if (!isKatipIntentType(intent.intent) || intent.intent === 'unknown') {
    return {
      kind: 'clarification_needed',
      message:
        'Bu komutu anlayamadım. Müşteri, bakiye, emanet/borç, tür, rapor veya çöp kutusu işlemlerinden birini belirterek tekrar deneyebilir misiniz?',
    };
  }
  if (intent.intent === 'clarification_needed') {
    return {
      kind: 'clarification_needed',
      message:
        'Komut biraz belirsiz. Hangi işlemi (ör. yeni müşteri, bakiye sorgu, emanet/borç ekleme veya silme) ve ilgili bilgileri yapmak istediğinizi biraz daha açık belirtir misiniz?',
    };
  }

  if (intent.intent === 'query_customer_search') {
    const query = (intent.customerQuery || '').trim();
    const list = intent.customerId
      ? snapshot.customers.filter((customer) => customer.id === intent.customerId)
      : query
        ? (() => {
            const matchedIds = new Set(
              resolveCustomerMatches(snapshot.customers, query).map((customer) => customer.id),
            );
            const folded = foldTurkishForSearch(query);
            return snapshot.customers.filter((customer) => {
              const phone = foldTurkishForSearch(customer.telefon || '');
              return matchedIds.has(customer.id) || (phone && phone.includes(folded));
            });
          })()
        : snapshot.customers;

    if (list.length === 0) {
      return {
        kind: 'query_result',
        message: query
          ? `"${query}" aramasıyla eşleşen müşteri bulunamadı.`
          : 'Henüz kayıtlı müşteri bulunmuyor.',
        details: { count: 0, customers: [] },
      };
    }

    const slice = list.slice(0, intent.limit ?? 25);
    const lines = slice.map((c) => {
      const telPart = c.telefon ? ` · ${c.telefon}` : '';
      return `• #${c.sira} ${c.ad} ${c.soyad}${telPart}`;
    });
    return {
      kind: 'query_result',
      message: `${query ? `"${query}" Arama Sonuçları` : 'Kayıtlı Müşteriler'} (${list.length} müşteri):\n${lines.join('\n')}`,
      details: { count: list.length, customers: slice },
    };
  }

  if (intent.intent === 'query_customer_count') {
    return {
      kind: 'query_result',
      message: `Toplam ${snapshot.customers.length} müşteriniz bulunuyor.`,
      details: { count: snapshot.customers.length },
    };
  }

  if (intent.intent === 'query_receivable_total') {
    const totals = calculateGenelBorcToplami(snapshot.debts);
    const lines = snapshot.emanetTypes
      .map((type) => ({ type, amount: totals[type.id] ?? 0 }))
      .filter(({ amount }) => amount > 0)
      .map(({ type, amount }) => `• ${type.isim}: ${formatMiktarWithBirim(amount, type.takipSekli)}`);
    return {
      kind: 'query_result',
      message:
        lines.length > 0
          ? `Toplam alacağınız tür bazında:\n${lines.join('\n')}`
          : 'Şu anda tahsil edilecek bir alacağınız bulunmuyor.',
      details: { totalsByType: totals },
    };
  }

  if (intent.intent === 'query_latest_transaction') {
    let filterTypeIds: Set<string> | null = null;
    if (intent.typeQuery) {
      const matched = resolveTypeMatches(snapshot.emanetTypes, intent.typeQuery);
      if (matched.length === 0) {
        return {
          kind: 'clarification_needed',
          message: `"${intent.typeQuery}" adlı bir emanet/borç türü bulunamadı.`,
        };
      }
      filterTypeIds = new Set(matched.map((type) => type.id));
    }
    const bounds = resolveDateBounds(intent.dateFilter, now);
    const categoryFilter = intent.categoryFilter ?? 'all';
    const rows: CustomerStatementRow[] = [];
    if (categoryFilter === 'all' || categoryFilter === 'emanet') {
      for (const record of snapshot.emanets) {
        if (intent.customerId && record.musteriId !== intent.customerId) continue;
        if (filterTypeIds && !filterTypeIds.has(record.turId)) continue;
        if (!isWithinDateBounds(record.tarih, bounds)) continue;
        const customer = customerMap.get(record.musteriId);
        const type = typeMap.get(record.turId);
        rows.push({
          id: record.id,
          tarih: record.tarih,
          kategori: 'emanet',
          islemTipi: record.islemTipi,
          turId: record.turId,
          turIsmi: type?.isim || 'Bilinmeyen Tür',
          takipSekli: normalizeTakipSekli(type?.takipSekli),
          miktar: record.miktar,
          aciklama: customer ? `${customer.ad} ${customer.soyad}` : 'Bilinmeyen müşteri',
        });
      }
    }
    if (categoryFilter === 'all' || categoryFilter === 'borc') {
      for (const record of snapshot.debts) {
        if (intent.customerId && record.musteriId !== intent.customerId) continue;
        if (filterTypeIds && !filterTypeIds.has(record.turId)) continue;
        if (!isWithinDateBounds(record.tarih, bounds)) continue;
        const customer = customerMap.get(record.musteriId);
        const type = typeMap.get(record.turId);
        rows.push({
          id: record.id,
          tarih: record.tarih,
          kategori: 'borc',
          islemTipi: record.islemTipi,
          turId: record.turId,
          turIsmi: type?.isim || 'Bilinmeyen Tür',
          takipSekli: normalizeTakipSekli(type?.takipSekli),
          miktar: record.miktar,
          aciklama: customer ? `${customer.ad} ${customer.soyad}` : 'Bilinmeyen müşteri',
        });
      }
    }
    rows.sort((a, b) => (parseSafeDate(b.tarih)?.getTime() ?? 0) - (parseSafeDate(a.tarih)?.getTime() ?? 0));
    const slice = rows.slice(0, intent.limit ?? 1);
    if (slice.length === 0) {
      return {
        kind: 'query_result',
        message: intent.customerId ? 'Bu müşteri için kayıtlı işlem bulunamadı.' : 'Kayıtlı işlem bulunamadı.',
        details: { count: 0, rows: [] },
      };
    }
    const customer = intent.customerId ? customerMap.get(intent.customerId) : undefined;
    const title = customer ? `${customer.ad} ${customer.soyad} Son İşlemi` : 'En Son Yapılan İşlem';
    const lines = slice.map(
      (row) =>
        `• ${formatDate(row.tarih)} | ${row.aciklama} | ${formatActionLabel(row.islemTipi)}: ${formatMiktarWithBirim(row.miktar, row.takipSekli)} ${row.turIsmi}`,
    );
    return {
      kind: 'query_result',
      message: `${title}:\n${lines.join('\n')}`,
      details: { count: rows.length, rows: slice },
    };
  }

  if (intent.intent === 'query_emanet_holders') {
    let filterTypeIds: Set<string> | null = null;
    if (intent.typeQuery) {
      const matched = resolveTypeMatches(snapshot.emanetTypes, intent.typeQuery);
      if (matched.length === 0) {
        return {
          kind: 'clarification_needed',
          message: `"${intent.typeQuery}" adlı bir emanet/altın türü bulunamadı.`,
        };
      }
      filterTypeIds = new Set(matched.map((type) => type.id));
    }
    const holders: Array<{ customer: Customer; amounts: Array<{ turId: string; amount: number }> }> = [];
    for (const customer of snapshot.customers) {
      const balance = calculateMusteriBakiye(snapshot.emanets, snapshot.debts, customer.id);
      const amounts = Object.entries(balance.emanet)
        .filter(([turId, amount]) => amount > 0 && (!filterTypeIds || filterTypeIds.has(turId)))
        .map(([turId, amount]) => ({ turId, amount }));
      if (amounts.length > 0) holders.push({ customer, amounts });
    }
    if (holders.length === 0) {
      return {
        kind: 'query_result',
        message: 'Şu anda emanet bakiyesi olan müşteri bulunmuyor.',
        details: { count: 0, holders: [] },
      };
    }
    const slice = holders.slice(0, intent.limit ?? 25);
    const lines = slice.map(({ customer, amounts }) => {
      const parts = amounts.map(({ turId, amount }) => {
        const type = typeMap.get(turId);
        return `${type?.isim || 'Bilinmeyen Tür'}: ${formatMiktarWithBirim(amount, type?.takipSekli)}`;
      });
      return `• ${customer.ad} ${customer.soyad}: ${parts.join(' | ')}`;
    });
    return {
      kind: 'query_result',
      message: `Emaneti Bulunan Müşteriler (${holders.length} müşteri):\n${lines.join('\n')}`,
      details: { count: holders.length, holders: slice },
    };
  }

  if (intent.intent === 'query_period_comparison') {
    const summarize = (preset: 'this_month' | 'last_month') => {
      const bounds = resolveDateBounds({ preset }, now);
      const inflow: Record<string, number> = {};
      const returns: Record<string, number> = {};
      const debtGiven: Record<string, number> = {};
      const debtPaid: Record<string, number> = {};
      let count = 0;
      for (const record of snapshot.emanets) {
        if (!isWithinDateBounds(record.tarih, bounds)) continue;
        const amount = toPositiveAmount(record.miktar);
        if (amount === null) continue;
        const target = record.islemTipi === 'emanet-birak' ? inflow : returns;
        target[record.turId] = roundAmount((target[record.turId] || 0) + amount);
        count += 1;
      }
      for (const record of snapshot.debts) {
        if (!isWithinDateBounds(record.tarih, bounds)) continue;
        const amount = toPositiveAmount(record.miktar);
        if (amount === null) continue;
        const target = record.islemTipi === 'borc-ver' ? debtGiven : debtPaid;
        target[record.turId] = roundAmount((target[record.turId] || 0) + amount);
        count += 1;
      }
      return { count, inflow, returns, debtGiven, debtPaid };
    };
    const previous = summarize('last_month');
    const current = summarize('this_month');
    const turIds = Array.from(
      new Set([
        ...Object.keys(previous.inflow),
        ...Object.keys(previous.returns),
        ...Object.keys(previous.debtGiven),
        ...Object.keys(previous.debtPaid),
        ...Object.keys(current.inflow),
        ...Object.keys(current.returns),
        ...Object.keys(current.debtGiven),
        ...Object.keys(current.debtPaid),
      ]),
    );
    const lines = turIds.map((turId) => {
      const type = typeMap.get(turId);
      const unit = type?.takipSekli;
      const name = type?.isim || 'Bilinmeyen Tür';
      return [
        `• ${name}:`,
        `  Emanet giriş: ${formatMiktarWithBirim(previous.inflow[turId] || 0, unit)} → ${formatMiktarWithBirim(current.inflow[turId] || 0, unit)}`,
        `  Emanet iade: ${formatMiktarWithBirim(previous.returns[turId] || 0, unit)} → ${formatMiktarWithBirim(current.returns[turId] || 0, unit)}`,
        `  Borç verilen: ${formatMiktarWithBirim(previous.debtGiven[turId] || 0, unit)} → ${formatMiktarWithBirim(current.debtGiven[turId] || 0, unit)}`,
        `  Borç ödenen: ${formatMiktarWithBirim(previous.debtPaid[turId] || 0, unit)} → ${formatMiktarWithBirim(current.debtPaid[turId] || 0, unit)}`,
      ].join('\n');
    });
    return {
      kind: 'query_result',
      message: [
        `Geçen Ay / Bu Ay Karşılaştırması:`,
        `• İşlem sayısı: ${previous.count} → ${current.count}`,
        ...(lines.length > 0 ? lines : ['• Karşılaştırılacak emanet/borç hareketi bulunamadı.']),
      ].join('\n'),
      details: { previousMonth: previous, currentMonth: current },
    };
  }

  if (intent.intent === 'query_type_info') {
    if (intent.typeQuery) {
      const matched = resolveTypeMatches(snapshot.emanetTypes, intent.typeQuery);
      if (matched.length === 0) {
        return {
          kind: 'clarification_needed',
          message: `"${intent.typeQuery}" adlı bir emanet/altın türü bulunamadı.`,
        };
      }
      if (matched.length > 1) {
        return {
          kind: 'clarification_needed',
          message: `Birden fazla tür eşleşti: ${matched.map((t) => t.isim).join(', ')}. Lütfen tam adını belirtin.`,
        };
      }
      const t = matched[0];
      const genelEmanet = calculateGenelEmanetToplami(snapshot.emanets)[t.id] ?? 0;
      const genelBorc = calculateGenelBorcToplami(snapshot.debts)[t.id] ?? 0;
      return {
        kind: 'query_result',
        message: [
          `${t.isim} Tür Bilgileri:`,
          `• Takip Şekli: ${t.takipSekli}`,
          `• Sembol: ${t.sembol || '-'}`,
          `• Açıklama: ${t.aciklama || 'Belirtilmemiş'}`,
          `• Toplam Emanet: ${formatMiktarWithBirim(genelEmanet, t.takipSekli)}`,
          `• Toplam Borç: ${formatMiktarWithBirim(genelBorc, t.takipSekli)}`,
        ].join('\n'),
        details: { tur: t, emanet: genelEmanet, borc: genelBorc },
      };
    }

    if (snapshot.emanetTypes.length === 0) {
      return {
        kind: 'query_result',
        message: 'Henüz tanımlı emanet/altın türü bulunmuyor.',
        details: { count: 0, types: [] },
      };
    }

    const lines = snapshot.emanetTypes.map(
      (t) =>
        `• ${t.isim} (${t.takipSekli}, Sembol: ${t.sembol || '-'})${t.aciklama ? ` — ${t.aciklama}` : ''}`,
    );
    return {
      kind: 'query_result',
      message: `Tanımlı Emanet / Altın Türleri (${snapshot.emanetTypes.length} tür):\n${lines.join('\n')}`,
      details: { count: snapshot.emanetTypes.length, types: snapshot.emanetTypes },
    };
  }

  if (intent.intent === 'query_type_balance') {
    if (intent.typeQuery) {
      const matchedTypes = resolveTypeMatches(snapshot.emanetTypes, intent.typeQuery);
      if (matchedTypes.length === 0) {
        return {
          kind: 'clarification_needed',
          message: `"${intent.typeQuery}" adlı bir emanet/borç türü bulunamadı.`,
        };
      }
      if (matchedTypes.length > 1) {
        return {
          kind: 'clarification_needed',
          message: `Birden fazla tür eşleşti: ${matchedTypes.map((t) => t.isim).join(', ')}. Lütfen tam adını belirtin.`,
        };
      }
      const tur = matchedTypes[0];
      const genelEmanet = calculateGenelEmanetToplami(snapshot.emanets)[tur.id] ?? 0;
      const genelBorc = calculateGenelBorcToplami(snapshot.debts)[tur.id] ?? 0;
      const net = roundAmount(genelEmanet - genelBorc);
      return {
        kind: 'query_result',
        message: `${tur.isim} Toplam Durumu:\n• Toplam Emanet: ${formatMiktarWithBirim(genelEmanet, tur.takipSekli)}\n• Toplam Borç: ${formatMiktarWithBirim(genelBorc, tur.takipSekli)}\n• Net: ${formatNetBakiye(net, tur)}`,
        details: { turId: tur.id, emanet: genelEmanet, borc: genelBorc, net },
      };
    }

    const genelEmanet = calculateGenelEmanetToplami(snapshot.emanets);
    const genelBorc = calculateGenelBorcToplami(snapshot.debts);
    const lines = snapshot.emanetTypes.map((tur) => {
      const e = genelEmanet[tur.id] ?? 0;
      const b = genelBorc[tur.id] ?? 0;
      return `• ${tur.isim}: Emanet ${formatMiktarWithBirim(e, tur.takipSekli)} | Borç ${formatMiktarWithBirim(b, tur.takipSekli)}`;
    });
    return {
      kind: 'query_result',
      message: lines.length > 0 ? lines.join('\n') : 'Tanımlı emanet türü bulunmuyor.',
    };
  }

  if (intent.intent === 'query_general_balance_report') {
    const genelEmanet = calculateGenelEmanetToplami(snapshot.emanets);
    const genelBorc = calculateGenelBorcToplami(snapshot.debts);

    let creditorCount = 0;
    let debtorCount = 0;
    for (const c of snapshot.customers) {
      const b = calculateMusteriBakiye(snapshot.emanets, snapshot.debts, c.id);
      if (b.durum.alacakliTurler.length > 0) creditorCount++;
      if (b.durum.borcluTurler.length > 0) debtorCount++;
    }

    const lines = snapshot.emanetTypes.map((tur) => {
      const e = genelEmanet[tur.id] ?? 0;
      const b = genelBorc[tur.id] ?? 0;
      const net = roundAmount(e - b);
      return `• ${tur.isim}: Emanet ${formatMiktarWithBirim(e, tur.takipSekli)} | Borç ${formatMiktarWithBirim(b, tur.takipSekli)} | Net ${formatNetBakiye(net, tur)}`;
    });

    return {
      kind: 'query_result',
      message: [
        `Genel Bakiye Raporu (${snapshot.customers.length} müşteri, Alacaklı: ${creditorCount}, Borçlu: ${debtorCount}):`,
        ...(lines.length > 0 ? lines : ['Henüz tanımlı emanet/borç türü bulunmuyor.']),
      ].join('\n'),
      details: {
        customerCount: snapshot.customers.length,
        creditorCount,
        debtorCount,
        genelEmanet,
        genelBorc,
      },
    };
  }

  if (intent.intent === 'query_debtor_list') {
    let filterTypeIds: Set<string> | null = null;
    if (intent.typeQuery) {
      const matched = resolveTypeMatches(snapshot.emanetTypes, intent.typeQuery);
      if (matched.length === 0) {
        return {
          kind: 'clarification_needed',
          message: `"${intent.typeQuery}" adlı bir emanet/borç türü bulunamadı.`,
        };
      }
      filterTypeIds = new Set(matched.map((t) => t.id));
    }

    const debtors: Array<{
      customer: Customer;
      debtsByType: Array<{ turId: string; amount: number }>;
    }> = [];
    for (const customer of snapshot.customers) {
      const bakiye = calculateMusteriBakiye(snapshot.emanets, snapshot.debts, customer.id);
      const debtsByType = Object.entries(bakiye.borc)
        .filter(([turId, amount]) => amount > 0 && (!filterTypeIds || filterTypeIds.has(turId)))
        .map(([turId, amount]) => ({ turId, amount }));
      if (debtsByType.length > 0) debtors.push({ customer, debtsByType });
    }

    if (debtors.length === 0) {
      return {
        kind: 'query_result',
        message: 'Borç bakiyesi olan müşteri bulunmuyor.',
        details: { count: 0, debtors: [] },
      };
    }

    const debtorUnits = new Set(
      debtors.flatMap(({ debtsByType }) =>
        debtsByType.map(({ turId }) => normalizeTakipSekli(typeMap.get(turId)?.takipSekli)),
      ),
    );
    if (debtorUnits.size === 1) {
      debtors.sort(
        (a, b) =>
          b.debtsByType.reduce((sum, item) => sum + item.amount, 0) -
          a.debtsByType.reduce((sum, item) => sum + item.amount, 0),
      );
    }
    const slice = debtors.slice(0, intent.limit ?? 25);
    const lines = slice.map(({ customer, debtsByType }) => {
      const amounts = debtsByType.map(({ turId, amount }) => {
        const tur = typeMap.get(turId);
        return formatMiktarWithBirim(amount, tur?.takipSekli);
      });
      return `• ${customer.ad} ${customer.soyad}: ${amounts.join(' | ')}`;
    });
    return {
      kind: 'query_result',
      message: `Borçlu Müşteriler (${debtors.length} müşteri):\n${lines.join('\n')}`,
      details: { count: debtors.length, debtors: slice },
    };
  }

  if (intent.intent === 'query_latest_emanet') {
    let filterTypeIds: Set<string> | null = null;
    if (intent.typeQuery) {
      const matched = resolveTypeMatches(snapshot.emanetTypes, intent.typeQuery);
      if (matched.length === 0) {
        return {
          kind: 'clarification_needed',
          message: `"${intent.typeQuery}" adlı bir emanet/altın türü bulunamadı.`,
        };
      }
      filterTypeIds = new Set(matched.map((t) => t.id));
    }

    const bounds = resolveDateBounds(intent.dateFilter, now);
    const latest = snapshot.emanets
      .filter(
        (e) =>
          e.islemTipi === 'emanet-birak' &&
          (!filterTypeIds || filterTypeIds.has(e.turId)) &&
          isWithinDateBounds(e.tarih, bounds),
      )
      .sort(
        (a, b) => (parseSafeDate(b.tarih)?.getTime() ?? 0) - (parseSafeDate(a.tarih)?.getTime() ?? 0),
      );
    const slice = latest.slice(0, intent.limit ?? 5);
    if (slice.length === 0) {
      return {
        kind: 'query_result',
        message: 'Henüz alınmış bir emanet kaydı bulunmuyor.',
        details: { count: 0, items: [] },
      };
    }

    const lines = slice.map((e) => {
      const customer = customerMap.get(e.musteriId);
      const tur = typeMap.get(e.turId);
      return `• ${formatDate(e.tarih)} | ${customer ? `${customer.ad} ${customer.soyad}` : 'Bilinmeyen müşteri'} | ${formatMiktarWithBirim(e.miktar, tur?.takipSekli)} ${tur?.isim || 'Bilinmeyen tür'}`;
    });
    return {
      kind: 'query_result',
      message: `Son Alınan Emanetler (${latest.length} kayıt):\n${lines.join('\n')}`,
      details: { count: latest.length, items: slice },
    };
  }

  if (intent.intent === 'query_date_transactions') {
    const bounds = resolveDateBounds(intent.dateFilter ?? { preset: 'today' }, now);
    const categoryFilter = intent.categoryFilter ?? 'all';
    const combined: CustomerStatementRow[] = [];

    if (categoryFilter === 'all' || categoryFilter === 'emanet') {
      for (const e of snapshot.emanets) {
        if (!isWithinDateBounds(e.tarih, bounds)) continue;
        const tur = typeMap.get(e.turId);
        combined.push({
          id: e.id,
          tarih: e.tarih,
          kategori: 'emanet',
          islemTipi: e.islemTipi,
          turId: e.turId,
          turIsmi: tur?.isim || 'Bilinmeyen Tür',
          takipSekli: normalizeTakipSekli(tur?.takipSekli),
          miktar: e.miktar,
          aciklama: `${customerMap.get(e.musteriId)?.ad || ''} ${customerMap.get(e.musteriId)?.soyad || ''}`.trim(),
        });
      }
    }

    if (categoryFilter === 'all' || categoryFilter === 'borc') {
      for (const d of snapshot.debts) {
        if (!isWithinDateBounds(d.tarih, bounds)) continue;
        const tur = typeMap.get(d.turId);
        combined.push({
          id: d.id,
          tarih: d.tarih,
          kategori: 'borc',
          islemTipi: d.islemTipi,
          turId: d.turId,
          turIsmi: tur?.isim || 'Bilinmeyen Tür',
          takipSekli: normalizeTakipSekli(tur?.takipSekli),
          miktar: d.miktar,
          aciklama: `${customerMap.get(d.musteriId)?.ad || ''} ${customerMap.get(d.musteriId)?.soyad || ''}`.trim(),
        });
      }
    }

    combined.sort(
      (a, b) => (parseSafeDate(b.tarih)?.getTime() ?? 0) - (parseSafeDate(a.tarih)?.getTime() ?? 0),
    );
    const slice = combined.slice(0, intent.limit ?? 20);
    if (slice.length === 0) {
      return {
        kind: 'query_result',
        message: `${bounds.label} için kayıtlı işlem bulunamadı.`,
        details: { count: 0, label: bounds.label },
      };
    }

    const lines = slice.map(
      (r) =>
        `• ${formatDate(r.tarih)} | ${r.aciklama} | ${formatActionLabel(r.islemTipi)}: ${formatMiktarWithBirim(r.miktar, r.takipSekli)} ${r.turIsmi}`,
    );
    return {
      kind: 'query_result',
      message: `${bounds.label} İşlemleri (${combined.length} kayıt):\n${lines.join('\n')}`,
      details: { count: combined.length, items: slice },
    };
  }

  if (intent.intent === 'query_daily_summary') {
    const bounds = resolveDateBounds(intent.dateFilter ?? { preset: 'today' }, now);
    const categoryFilter = intent.categoryFilter ?? 'all';
    const inflowByType: Record<string, number> = {};
    const returnByType: Record<string, number> = {};
    const debtGivenByType: Record<string, number> = {};
    const debtPaidByType: Record<string, number> = {};
    let emanetCount = 0;
    let debtCount = 0;

    if (categoryFilter === 'all' || categoryFilter === 'emanet') {
      for (const e of snapshot.emanets) {
        if (!isWithinDateBounds(e.tarih, bounds)) continue;
        const amount = toPositiveAmount(e.miktar);
        if (amount === null) continue;
        if (e.islemTipi === 'emanet-birak') {
          inflowByType[e.turId] = roundAmount((inflowByType[e.turId] || 0) + amount);
        } else {
          returnByType[e.turId] = roundAmount((returnByType[e.turId] || 0) + amount);
        }
        emanetCount++;
      }
    }

    if (categoryFilter === 'all' || categoryFilter === 'borc') {
      for (const d of snapshot.debts) {
        if (!isWithinDateBounds(d.tarih, bounds)) continue;
        const amount = toPositiveAmount(d.miktar);
        if (amount === null) continue;
        if (d.islemTipi === 'borc-ver') {
          debtGivenByType[d.turId] = roundAmount((debtGivenByType[d.turId] || 0) + amount);
        } else {
          debtPaidByType[d.turId] = roundAmount((debtPaidByType[d.turId] || 0) + amount);
        }
        debtCount++;
      }
    }

    const count = emanetCount + debtCount;
    if (count === 0) {
      return {
        kind: 'query_result',
        message: `${bounds.label} için kayıtlı işlem bulunmuyor.`,
        details: { count: 0, label: bounds.label, emanetCount, debtCount },
      };
    }

    const turIds = Array.from(
      new Set([
        ...Object.keys(inflowByType),
        ...Object.keys(returnByType),
        ...Object.keys(debtGivenByType),
        ...Object.keys(debtPaidByType),
      ]),
    );
    const lines = turIds.map((turId) => {
      const tur = typeMap.get(turId);
      const parts: string[] = [];
      if (categoryFilter !== 'borc') {
        parts.push(
          `Emanet giriş ${formatMiktarWithBirim(inflowByType[turId] || 0, tur?.takipSekli)} | iade ${formatMiktarWithBirim(returnByType[turId] || 0, tur?.takipSekli)}`,
        );
      }
      if (categoryFilter !== 'emanet') {
        parts.push(
          `Borç verilen ${formatMiktarWithBirim(debtGivenByType[turId] || 0, tur?.takipSekli)} | ödenen ${formatMiktarWithBirim(debtPaidByType[turId] || 0, tur?.takipSekli)}`,
        );
      }
      return `• ${tur?.isim || 'Tür'}: ${parts.join(' | ')}`;
    });

    return {
      kind: 'query_result',
      message: `${bounds.label} Özet Raporu (${count} işlem):\n${lines.join('\n')}`,
      details: {
        count,
        emanetCount,
        debtCount,
        label: bounds.label,
        inflowByType,
        returnByType,
        debtGivenByType,
        debtPaidByType,
      },
    };
  }

  if (intent.intent === 'query_emanet_report') {
    const bounds = resolveDateBounds(intent.dateFilter ?? { preset: 'this_month' }, now);
    const inflowByType: Record<string, number> = {};
    const returnByType: Record<string, number> = {};
    let count = 0;

    for (const e of snapshot.emanets) {
      if (!isWithinDateBounds(e.tarih, bounds)) continue;
      const amt = toPositiveAmount(e.miktar);
      if (amt === null) continue;
      if (e.islemTipi === 'emanet-birak') {
        inflowByType[e.turId] = roundAmount((inflowByType[e.turId] || 0) + amt);
      } else {
        returnByType[e.turId] = roundAmount((returnByType[e.turId] || 0) + amt);
      }
      count++;
    }

    const turIds = Array.from(new Set([...Object.keys(inflowByType), ...Object.keys(returnByType)]));
    const lines = turIds.map((turId) => {
      const tur = typeMap.get(turId);
      const giris = inflowByType[turId] || 0;
      const iade = returnByType[turId] || 0;
      return `• ${tur?.isim || 'Tür'}: Giriş ${formatMiktarWithBirim(giris, tur?.takipSekli)} | İade ${formatMiktarWithBirim(iade, tur?.takipSekli)}`;
    });

    return {
      kind: 'query_result',
      message:
        count === 0
          ? `${bounds.label} döneminde emanet hareketi bulunmuyor.`
          : `${bounds.label} Emanet Raporu (${count} işlem):\n${lines.join('\n')}`,
      details: { count, inflowByType, returnByType },
    };
  }

  if (intent.intent === 'query_debt_report') {
    const bounds = resolveDateBounds(intent.dateFilter ?? { preset: 'this_month' }, now);
    const periodTotalsByType: Record<string, number> = {};
    const paidByType: Record<string, number> = {};
    let count = 0;
    for (const d of snapshot.debts) {
      if (!isWithinDateBounds(d.tarih, bounds)) continue;
      const amt = toPositiveAmount(d.miktar);
      if (amt === null) continue;
      if (d.islemTipi === 'borc-ver') {
        periodTotalsByType[d.turId] = roundAmount((periodTotalsByType[d.turId] || 0) + amt);
      } else {
        paidByType[d.turId] = roundAmount((paidByType[d.turId] || 0) + amt);
      }
      count++;
    }

    const turIds = Array.from(new Set([...Object.keys(periodTotalsByType), ...Object.keys(paidByType)]));
    const lines = turIds.map((turId) => {
      const tur = typeMap.get(turId);
      const verilen = periodTotalsByType[turId] || 0;
      const tahsil = paidByType[turId] || 0;
      return `• ${tur?.isim || 'Tür'}: Verilen ${formatMiktarWithBirim(verilen, tur?.takipSekli)} | Ödenen ${formatMiktarWithBirim(tahsil, tur?.takipSekli)}`;
    });

    return {
      kind: 'query_result',
      message:
        count === 0
          ? `${bounds.label} döneminde borç kaydı bulunmuyor.`
          : `${bounds.label} Borç Raporu (${count} işlem):\n${lines.join('\n')}`,
      details: { count, periodTotalsByType, paidByType },
    };
  }

  if (intent.intent === 'mutate_customer_delete') {
    const query = (intent.customerQuery || '').trim();
    if (!query && !intent.customerId) {
      return {
        kind: 'clarification_needed',
        message: 'Hangi müşteriyi silmek istiyorsunuz? Müşteri adını belirtin.',
      };
    }
    const matches = intent.customerId
      ? snapshot.customers.filter((customer) => customer.id === intent.customerId)
      : resolveCustomerMatches(snapshot.customers, query);
    if (matches.length === 0) {
      return {
        kind: 'validation_error',
        message: `"${query}" adına uyan kayıtlı müşteri bulunamadı.`,
      };
    }
    if (matches.length > 1) {
      const names = matches
        .slice(0, 5)
        .map((c) => `#${c.sira} ${c.ad} ${c.soyad}`)
        .join(', ');
      return {
        kind: 'clarification_needed',
        message: `"${query}" için birden fazla müşteri bulundu (${names}). Hangisini silmek istediğinizi tam adıyla belirtin.`,
      };
    }
    const target = matches[0];
    const emanetCount = snapshot.emanets.filter((e) => e.musteriId === target.id).length;
    const debtCount = snapshot.debts.filter((d) => d.musteriId === target.id).length;
    const summary = `Müşteri silme (çöp kutusuna taşıma): #${target.sira} ${target.ad} ${target.soyad} (${emanetCount} emanet, ${debtCount} borç kaydıyla birlikte)`;
    return {
      kind: 'needs_confirmation',
      message: `${summary}\nOnaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: target.id,
        targetCollection: 'customers',
        deterministicRecordId: actionId,
        operationType: 'ledger-command',
        payload: {
          command: {
            kind: 'customer_delete',
            clientMutationId: actionId,
            customerId: target.id,
          },
        },
        expiresAt: nowMs + 10 * 60 * 1000,
      },
    };
  }

  if (intent.intent === 'mutate_type_delete') {
    const typeQuery = (intent.typeQuery || '').trim();
    if (!typeQuery) {
      return {
        kind: 'clarification_needed',
        message: 'Hangi emanet/altın türünü silmek istiyorsunuz? Tür adını belirtin.',
      };
    }
    const matched = resolveTypeMatches(snapshot.emanetTypes, typeQuery);
    if (matched.length === 0) {
      return {
        kind: 'validation_error',
        message: `"${typeQuery}" adına uyan bir emanet/altın türü bulunamadı.`,
      };
    }
    if (matched.length > 1) {
      return {
        kind: 'clarification_needed',
        message: `"${typeQuery}" için birden fazla tür eşleşti (${matched.map((t) => t.isim).join(', ')}). Tam tür adını belirtin.`,
      };
    }
    const target = matched[0];
    const usedCount =
      snapshot.emanets.filter((e) => e.turId === target.id).length +
      snapshot.debts.filter((d) => d.turId === target.id).length;
    if (usedCount > 0) {
      return {
        kind: 'validation_error',
        message: `"${target.isim}" türü ${usedCount} adet aktif emanet/borç kaydında kullanıldığı için silinemez.`,
      };
    }
    const summary = `Tür silme (çöp kutusuna taşıma): ${target.isim} (${target.takipSekli})`;
    return {
      kind: 'needs_confirmation',
      message: `${summary}\nOnaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: '__system__',
        targetCollection: 'emanetTypes',
        deterministicRecordId: actionId,
        operationType: 'ledger-command',
        payload: {
          command: {
            kind: 'type_delete',
            clientMutationId: actionId,
            typeId: target.id,
          },
        },
        expiresAt: nowMs + 10 * 60 * 1000,
      },
    };
  }

  if (intent.intent === 'mutate_transaction_delete') {
    const custQuery = (intent.customerQuery || '').trim();
    if (!custQuery && !intent.customerId) {
      return {
        kind: 'clarification_needed',
        message: 'Hangi müşterinin emanet veya borç kaydını silmek istiyorsunuz? Müşteri adını belirtin.',
      };
    }
    const matches = intent.customerId
      ? snapshot.customers.filter((customer) => customer.id === intent.customerId)
      : resolveCustomerMatches(snapshot.customers, custQuery);
    if (matches.length === 0) {
      return {
        kind: 'validation_error',
        message: `"${custQuery}" adına uyan kayıtlı müşteri bulunamadı.`,
      };
    }
    if (matches.length > 1) {
      return {
        kind: 'clarification_needed',
        message: `"${custQuery}" için birden fazla müşteri bulundu (${matches.slice(0, 5).map((c) => `${c.ad} ${c.soyad}`).join(', ')}). Tam adıyla belirtin.`,
      };
    }
    const customer = matches[0];
    let targetTypeId: string | undefined;
    if (intent.typeQuery) {
      const matchedTypes = resolveTypeMatches(snapshot.emanetTypes, intent.typeQuery);
      if (matchedTypes.length === 1) {
        targetTypeId = matchedTypes[0].id;
      }
    }

    const cat = intent.categoryFilter ?? 'all';
    const candidateEmanets =
      cat === 'borc'
        ? []
        : snapshot.emanets
            .filter((e) => e.musteriId === customer.id)
            .filter((e) => (!targetTypeId ? true : e.turId === targetTypeId))
            .filter((e) => (intent.amount ? Math.abs(e.miktar - intent.amount) < 0.0001 : true))
            .map((e) => ({ kind: 'emanet' as const, record: e, ts: parseSafeDate(e.tarih || e.createdAt)?.getTime() ?? 0 }));
    const candidateDebts =
      cat === 'emanet'
        ? []
        : snapshot.debts
            .filter((d) => d.musteriId === customer.id)
            .filter((d) => (!targetTypeId ? true : d.turId === targetTypeId))
            .filter((d) => (intent.amount ? Math.abs(d.miktar - intent.amount) < 0.0001 : true))
            .map((d) => ({ kind: 'borc' as const, record: d, ts: parseSafeDate(d.tarih || d.createdAt)?.getTime() ?? 0 }));

    const allCandidates = [...candidateEmanets, ...candidateDebts].sort((a, b) => b.ts - a.ts);
    if (allCandidates.length === 0) {
      return {
        kind: 'validation_error',
        message: `${customer.ad} ${customer.soyad} için belirtilen kriterlere uyan emanet/borç kaydı bulunamadı.`,
      };
    }
    const chosen = allCandidates[0];
    const t = typeMap.get(chosen.record.turId);
    const label = t ? `${t.isim}` : chosen.record.turId;
    const unitText = formatMiktarWithBirim(chosen.record.miktar, t?.takipSekli ?? 'gram');
    const dateText = formatDate(chosen.record.tarih || chosen.record.createdAt);
    const opLabel = chosen.kind === 'emanet' ? 'Emanet kaydı' : 'Borç kaydı';
    const summary = `${opLabel} silme (çöp kutusuna taşıma): ${customer.ad} ${customer.soyad} · ${dateText} · ${unitText} ${label}`;
    return {
      kind: 'needs_confirmation',
      message: `${summary}\nOnaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: customer.id,
        targetCollection: chosen.kind === 'emanet' ? 'emanets' : 'debts',
        deterministicRecordId: actionId,
        operationType: 'ledger-command',
        payload: {
          command:
            chosen.kind === 'emanet'
              ? { kind: 'emanet_delete', clientMutationId: actionId, recordId: chosen.record.id }
              : { kind: 'debt_delete', clientMutationId: actionId, recordId: chosen.record.id },
        },
        expiresAt: nowMs + 10 * 60 * 1000,
      },
    };
  }

  if (intent.intent === 'query_trash') {
    const trashList = [...(snapshot.trash || [])].sort(
      (a, b) => (parseSafeDate(b.deletedAt)?.getTime() ?? 0) - (parseSafeDate(a.deletedAt)?.getTime() ?? 0),
    );
    if (trashList.length === 0) {
      return {
        kind: 'query_result',
        message: 'Çöp kutusu şu anda boş.',
        details: { count: 0, items: [] },
      };
    }
    const slice = trashList.slice(0, intent.limit ?? 20);
    const lines = slice.map((item, idx) => {
      const dataObj = (item.data || {}) as Record<string, unknown>;
      const desc =
        item.type === 'customer'
          ? `Müşteri: ${dataObj.ad || ''} ${dataObj.soyad || ''}`.trim()
          : item.type === 'emanetType'
            ? `Tür: ${dataObj.isim || ''}`.trim()
            : item.type === 'emanet'
              ? `Emanet: ${dataObj.miktar || ''} (${dataObj.islemTipi || ''})`
              : `Borç: ${dataObj.miktar || ''} (${dataObj.islemTipi || ''})`;
      return `${idx + 1}. [${item.id}] ${desc} · Silinme: ${formatDate(item.deletedAt)}`;
    });
    return {
      kind: 'query_result',
      message: `Çöp Kutusu (${trashList.length} kayıt):\n${lines.join('\n')}`,
      details: { count: trashList.length, items: slice },
    };
  }

  if (intent.intent === 'mutate_trash_restore') {
    const trashList = [...(snapshot.trash || [])].sort(
      (a, b) => (parseSafeDate(b.deletedAt)?.getTime() ?? 0) - (parseSafeDate(a.deletedAt)?.getTime() ?? 0),
    );
    if (trashList.length === 0) {
      return {
        kind: 'validation_error',
        message: 'Çöp kutusu boş olduğu için geri yüklenecek kayıt yok.',
      };
    }
    const q = (intent.trashQuery || intent.customerQuery || intent.typeQuery || '').trim();
    let target = trashList[0];
    if (q) {
      const foldedQ = foldTurkishForSearch(q);
      const matched = trashList.filter((item) => {
        if (foldTurkishForSearch(item.id).includes(foldedQ)) return true;
        const dataStr = foldTurkishForSearch(JSON.stringify(item.data || {}));
        return dataStr.includes(foldedQ);
      });
      if (matched.length === 0) {
        return {
          kind: 'validation_error',
          message: `Çöp kutusunda "${q}" ile eşleşen bir kayıt bulunamadı.`,
        };
      }
      target = matched[0];
    }
    const summary = `Çöp kutusundan geri yükleme: ${target.type} (${target.id})`;
    return {
      kind: 'needs_confirmation',
      message: `${summary}\nOnaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: '__system__',
        targetCollection: 'trash',
        deterministicRecordId: actionId,
        operationType: 'ledger-command',
        payload: {
          command: {
            kind: 'trash_restore',
            clientMutationId: actionId,
            trashId: target.id,
          },
        },
        expiresAt: nowMs + 10 * 60 * 1000,
      },
    };
  }

  if (intent.intent === 'mutate_trash_empty') {
    const trashCount = (snapshot.trash || []).length;
    if (trashCount === 0) {
      return {
        kind: 'query_result',
        message: 'Çöp kutusu zaten boş.',
      };
    }
    const summary = `Çöp kutusunu kalıcı olarak boşalt (${trashCount} kayıt kalıcı silinecek)`;
    return {
      kind: 'needs_confirmation',
      message: `⚠️ ${summary}\nBu işlem geri alınamaz. Onaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: '__system__',
        targetCollection: 'trash',
        deterministicRecordId: actionId,
        operationType: 'ledger-command',
        payload: {
          command: {
            kind: 'trash_empty',
            clientMutationId: actionId,
          },
        },
        expiresAt: nowMs + 10 * 60 * 1000,
      },
    };
  }

  if (intent.intent === 'mutate_settings_update') {
    const s = intent.settingsUpdate;
    const settingsPayload: NonNullable<ParsedKatipIntent['settingsUpdate']> = {};
    if (s?.theme) settingsPayload.theme = s.theme;
    if (typeof s?.autoBackup === 'boolean') settingsPayload.autoBackup = s.autoBackup;
    if (s?.backupFrequency) settingsPayload.backupFrequency = s.backupFrequency;
    if (Object.keys(settingsPayload).length === 0) {
      return {
        kind: 'clarification_needed',
        message:
          'Hangi ayarı güncellemek istiyorsunuz? Tema (açık/koyu/sistem), otomatik yedekleme veya yedekleme sıklığı belirtebilirsiniz.',
      };
    }
    const labels: Record<string, string> = {
      theme: 'Tema',
      autoBackup: 'Otomatik yedekleme',
      backupFrequency: 'Yedekleme sıklığı',
    };
    const summary = `Ayarları güncelle: ${Object.entries(settingsPayload)
      .map(([key, value]) => `${labels[key]}=${String(value)}`)
      .join(', ')}`;
    return {
      kind: 'needs_confirmation',
      message: `${summary}\nOnaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: '__system__',
        targetCollection: 'customers',
        deterministicRecordId: actionId,
        operationType: 'ledger-command',
        payload: {
          command: {
            kind: 'settings_save',
            clientMutationId: actionId,
            settings: settingsPayload,
          },
        },
        expiresAt: nowMs + 10 * 60 * 1000,
      },
    };
  }
  
  if (intent.intent === 'query_settings') {
    const settings = snapshot.settings || {};
    const themeLabel =
      settings.theme === 'dark' ? 'Koyu' : settings.theme === 'system' ? 'Sistem' : 'Açık';
    const backupLabel = settings.autoBackup ? 'Açık' : 'Kapalı';
    const frequencyLabel =
      settings.backupFrequency === 'daily'
        ? 'Günlük'
        : settings.backupFrequency === 'monthly'
          ? 'Aylık'
          : 'Haftalık';
    return {
      kind: 'query_result',
      message: `Mevcut ayarlar:\n• Tema: ${themeLabel}\n• Otomatik yedekleme: ${backupLabel}\n• Yedekleme sıklığı: ${frequencyLabel}${settings.lastBackupAt ? `\n• Son yedekleme: ${settings.lastBackupAt}` : ''}`,
      details: { settings },
    };
  }

  if (intent.intent === 'mutate_trash_delete_permanent') {
    const trashList = [...(snapshot.trash || [])].sort(
      (a, b) => (parseSafeDate(b.deletedAt)?.getTime() ?? 0) - (parseSafeDate(a.deletedAt)?.getTime() ?? 0),
    );
    if (trashList.length === 0) {
      return {
        kind: 'validation_error',
        message: 'Çöp kutusu boş olduğu için kalıcı olarak silinecek kayıt yok.',
      };
    }
    const q = (intent.trashQuery || intent.customerQuery || intent.typeQuery || '').trim();
    if (!q) {
      return {
        kind: 'clarification_needed',
        message: 'Çöp kutusundan hangi kaydı kalıcı olarak silmek istiyorsunuz? (İsim veya kayıt ID belirtin.)',
      };
    }
    const foldedQ = foldTurkishForSearch(q);
    const matched = trashList.filter((item) => {
      if (foldTurkishForSearch(item.id).includes(foldedQ)) return true;
      return foldTurkishForSearch(JSON.stringify(item.data || {})).includes(foldedQ);
    });
    if (matched.length === 0) {
      return {
        kind: 'validation_error',
        message: `Çöp kutusunda "${q}" ile eşleşen bir kayıt bulunamadı.`,
      };
    }
    const target = matched[0];
    const summary = `Çöp kutusundan kalıcı silme: ${target.type} (${target.id})`;
    return {
      kind: 'needs_confirmation',
      message: `⚠️ ${summary}\nBu işlem geri alınamaz. Onaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: '__system__',
        targetCollection: 'trash',
        deterministicRecordId: actionId,
        operationType: 'ledger-command',
        payload: {
          command: {
            kind: 'trash_delete_permanent',
            clientMutationId: actionId,
            trashIds: [target.id],
          },
        },
        expiresAt: nowMs + 10 * 60 * 1000,
      },
    };
  }

  if (intent.intent === 'mutate_transaction_update') {
    let customer: Customer | undefined;
    if (intent.customerId) {
      customer = customerMap.get(intent.customerId);
    }
    if (!customer && intent.customerQuery) {
      const matches = resolveCustomerMatches(snapshot.customers, intent.customerQuery);
      if (matches.length === 0) {
        return {
          kind: 'validation_error',
          message: `"${intent.customerQuery}" adına uyan kayıtlı müşteri bulunamadı.`,
        };
      }
      if (matches.length > 1) {
        return {
          kind: 'clarification_needed',
          message: `"${intent.customerQuery}" için birden fazla müşteri bulundu (${matches.slice(0, 5).map((c) => `${c.ad} ${c.soyad}`).join(', ')}). Tam adıyla belirtin.`,
        };
      }
      customer = matches[0];
    }
    if (!customer) {
      return {
        kind: 'clarification_needed',
        message: 'Hangi müşterinin emanet veya borç kaydını güncellemek istiyorsunuz?',
      };
    }

    const cat = intent.categoryFilter ?? 'all';
    const candidateEmanets =
      cat === 'borc'
        ? []
        : snapshot.emanets
            .filter((e) => e.musteriId === customer!.id)
            .map((e) => ({ kind: 'emanet' as const, record: e, ts: parseSafeDate(e.tarih || e.createdAt)?.getTime() ?? 0 }));
    const candidateDebts =
      cat === 'emanet'
        ? []
        : snapshot.debts
            .filter((d) => d.musteriId === customer!.id)
            .map((d) => ({ kind: 'borc' as const, record: d, ts: parseSafeDate(d.tarih || d.createdAt)?.getTime() ?? 0 }));

    const allCandidates = [...candidateEmanets, ...candidateDebts].sort((a, b) => b.ts - a.ts);
    if (allCandidates.length === 0) {
      return {
        kind: 'validation_error',
        message: `${customer.ad} ${customer.soyad} için güncellenecek emanet veya borç kaydı bulunamadı.`,
      };
    }

    const chosen = allCandidates[0];
    const upd = intent.transactionUpdate || {};
    const nextAmountRaw = upd.amount ?? intent.amount;
    const requestedAmount =
      nextAmountRaw !== undefined ? toPositiveAmount(nextAmountRaw) : chosen.record.miktar;
    if (requestedAmount === null) {
      return {
        kind: 'validation_error',
        message: 'Güncellenecek miktar sıfırdan büyük geçerli bir sayı olmalıdır.',
      };
    }

    let nextTurId = chosen.record.turId;
    if (upd.typeQuery) {
      const matchedTypes = resolveTypeMatches(snapshot.emanetTypes, upd.typeQuery);
      if (matchedTypes.length !== 1) {
        return {
          kind: 'clarification_needed',
          message: `"${upd.typeQuery}" türü netleştirilemedi. Lütfen tam tür adını belirtin.`,
        };
      }
      nextTurId = matchedTypes[0].id;
    }

    const nextNote = upd.note ?? intent.note ?? chosen.record.aciklama ?? '';
    const nextTur = typeMap.get(nextTurId);
    const normalizedAmount = normalizeAmountForTrackingUnit(
      requestedAmount,
      intent.amountUnit,
      normalizeTakipSekli(nextTur?.takipSekli),
    );
    if ('error' in normalizedAmount) {
      return { kind: 'validation_error', message: normalizedAmount.error };
    }
    const nextAmount = normalizedAmount.amount;
    if (
      nextAmount === chosen.record.miktar &&
      nextTurId === chosen.record.turId &&
      nextNote === (chosen.record.aciklama ?? '')
    ) {
      return {
        kind: 'clarification_needed',
        message: `${customer.ad} ${customer.soyad} son işleminde neyi değiştirmek istiyorsunuz? (Örn. yeni miktar veya açıklama belirtin.)`,
      };
    }
    const unitText = formatMiktarWithBirim(nextAmount, nextTur?.takipSekli ?? 'gram');
    const summary = `İşlem güncelleme: ${customer.ad} ${customer.soyad} · Yeni değer: ${unitText} ${nextTur?.isim ?? nextTurId}${nextNote ? ` · Not: ${nextNote}` : ''}`;

    return {
      kind: 'needs_confirmation',
      message: `${summary}\nOnaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: customer.id,
        targetCollection: chosen.kind === 'emanet' ? 'emanets' : 'debts',
        deterministicRecordId: actionId,
        operationType: 'ledger-command',
        payload: {
          command:
            chosen.kind === 'emanet'
              ? {
                  kind: 'emanet_save',
                  clientMutationId: actionId,
                  mode: 'update',
                  record: {
                    id: chosen.record.id,
                    musteriId: chosen.record.musteriId,
                    turId: nextTurId,
                    islemTipi: chosen.record.islemTipi,
                    miktar: nextAmount,
                    aciklama: nextNote,
                    tarih: chosen.record.tarih,
                    createdAt: chosen.record.createdAt,
                  },
                }
              : {
                  kind: 'debt_save',
                  clientMutationId: actionId,
                  mode: 'update',
                  record: {
                    id: chosen.record.id,
                    musteriId: chosen.record.musteriId,
                    turId: nextTurId,
                    islemTipi: chosen.record.islemTipi,
                    miktar: nextAmount,
                    aciklama: nextNote,
                    tarih: chosen.record.tarih,
                    createdAt: chosen.record.createdAt,
                  },
                },
        },
        expiresAt: nowMs + 10 * 60 * 1000,
      },
    };
  }

  if (intent.intent === 'query_analytics') {
    const metric = intent.analyticsMetric ?? 'overview';
    const limit = intent.limit ?? 5;

    let filterTypeIds: Set<string> | null = null;
    if (intent.typeQuery) {
      const matched = resolveTypeMatches(snapshot.emanetTypes, intent.typeQuery);
      if (matched.length === 0) {
        return {
          kind: 'clarification_needed',
          message: `"${intent.typeQuery}" adlı bir emanet/borç türü bulunamadı.`,
        };
      }
      filterTypeIds = new Set(matched.map((t) => t.id));
    }

    if (metric === 'missing_contact') {
      const missing = snapshot.customers.filter((c) => !(c.telefon || '').trim());
      if (missing.length === 0) {
        return {
          kind: 'query_result',
          message: 'Tüm kayıtlı müşterilerin telefon numarası mevcut.',
        };
      }
      const lines = missing.slice(0, intent.limit ?? 20).map((c) => `• ${c.ad} ${c.soyad}`);
      return {
        kind: 'query_result',
        message: `Telefon numarası eksik müşteriler (${missing.length} kişi):\n${lines.join('\n')}`,
      };
    }

    if (metric === 'inactive_customers') {
      const activeIds = new Set<string>([
        ...snapshot.emanets.map((e) => e.musteriId),
        ...snapshot.debts.map((d) => d.musteriId),
      ]);
      const inactive = snapshot.customers.filter((c) => !activeIds.has(c.id));
      if (inactive.length === 0) {
        return {
          kind: 'query_result',
          message: 'Tüm müşterilerin en az bir emanet veya borç hareketi bulunuyor.',
        };
      }
      const lines = inactive.slice(0, intent.limit ?? 20).map((c) => `• ${c.ad} ${c.soyad}`);
      return {
        kind: 'query_result',
        message: `Hiç işlemi olmayan müşteriler (${inactive.length} kişi):\n${lines.join('\n')}`,
      };
    }

    if (metric === 'compare_customers') {
      const c1List = intent.customerQuery
        ? resolveCustomerMatches(snapshot.customers, intent.customerQuery)
        : [];
      const c2List = intent.secondaryCustomerQuery
        ? resolveCustomerMatches(snapshot.customers, intent.secondaryCustomerQuery)
        : [];
      if (c1List.length !== 1 || c2List.length !== 1) {
        return {
          kind: 'clarification_needed',
          message: 'Karşılaştırmak için iki müşterinin adını net belirtin (ör. "Ahmet ile Mehmet\'i karşılaştır").',
        };
      }
      const formatCustomerSummary = (c: Customer) => {
        const b = calculateMusteriBakiye(snapshot.emanets, snapshot.debts, c.id);
        const turIds = Array.from(new Set([...Object.keys(b.emanet), ...Object.keys(b.borc)]));
        const parts = turIds
          .map((tid) => {
            const t = typeMap.get(tid);
            const e = b.emanet[tid] ?? 0;
            const d = b.borc[tid] ?? 0;
            if (e === 0 && d === 0) return null;
            return `${t?.isim || 'Tür'}: Emanet ${formatMiktarWithBirim(e, t?.takipSekli)}, Borç ${formatMiktarWithBirim(d, t?.takipSekli)}`;
          })
          .filter(Boolean);
        return `• ${c.ad} ${c.soyad}: ${parts.length > 0 ? parts.join(' | ') : 'Aktif bakiye yok (Dengede)'}`;
      };
      return {
        kind: 'query_result',
        message: `Müşteri Karşılaştırması:\n${formatCustomerSummary(c1List[0])}\n${formatCustomerSummary(c2List[0])}`,
      };
    }

    if (metric === 'top_emanet' || metric === 'top_debt' || metric === 'top_net') {
      const groups = new Map<
        string,
        Array<{ customer: Customer; total: number; detail: string }>
      >();
      for (const customer of snapshot.customers) {
        const balance = calculateMusteriBakiye(snapshot.emanets, snapshot.debts, customer.id);
        const map = metric === 'top_emanet' ? balance.emanet : metric === 'top_debt' ? balance.borc : balance.net;
        const totalsByUnit = new Map<string, number>();
        const detailsByUnit = new Map<string, string[]>();
        for (const [turId, value] of Object.entries(map)) {
          if (filterTypeIds && !filterTypeIds.has(turId)) continue;
          const absOrPos = metric === 'top_net' ? Math.abs(value) : value;
          if (absOrPos <= 0) continue;
          const type = typeMap.get(turId);
          const unit = normalizeTakipSekli(type?.takipSekli);
          totalsByUnit.set(unit, roundAmount((totalsByUnit.get(unit) || 0) + absOrPos));
          const details = detailsByUnit.get(unit) || [];
          details.push(
            `${type?.isim || 'Tür'}: ${
              metric === 'top_net' ? formatNetBakiye(value, type) : formatMiktarWithBirim(value, type?.takipSekli)
            }`,
          );
          detailsByUnit.set(unit, details);
        }
        for (const [unit, total] of totalsByUnit) {
          if (total <= 0) continue;
          const group = groups.get(unit) || [];
          group.push({ customer, total, detail: (detailsByUnit.get(unit) || []).join(', ') });
          groups.set(unit, group);
        }
      }
      if (groups.size === 0) {
        return {
          kind: 'query_result',
          message: 'Bu kritere uyan aktif bakiye bulunamadı.',
        };
      }
      const title =
        metric === 'top_emanet'
          ? 'En Çok Emaneti Olan Müşteriler'
          : metric === 'top_debt'
            ? 'En Çok Borcu Olan Müşteriler'
            : 'En Yüksek Net Bakiyeli Müşteriler';
      const unitLabels: Record<string, string> = { gram: 'Gram', adet: 'Adet', TL: 'TL' };
      const sections = Array.from(groups.entries()).map(([unit, ranked]) => {
        ranked.sort((a, b) => b.total - a.total);
        const lines = ranked
          .slice(0, limit)
          .map((row, index) => `${index + 1}. ${row.customer.ad} ${row.customer.soyad} — ${row.detail}`);
        return `${unitLabels[unit] || unit} bazında:\n${lines.join('\n')}`;
      });
      return {
        kind: 'query_result',
        message: [
          `${title}:`,
          ...(groups.size > 1 ? ['Farklı takip birimleri ayrı ayrı sıralandı.'] : []),
          ...sections,
        ].join('\n\n'),
        details: {
          groups: Array.from(groups.entries()).map(([unit, ranked]) => ({
            takipSekli: unit,
            items: ranked.slice(0, limit),
          })),
        },
      };
    }

    // overview or period_type_summary
    let activeEmanetHolders = 0;
    let activeDebtors = 0;
    for (const c of snapshot.customers) {
      const b = calculateMusteriBakiye(snapshot.emanets, snapshot.debts, c.id);
      if (Object.values(b.emanet).some((v) => v > 0)) activeEmanetHolders += 1;
      if (Object.values(b.borc).some((v) => v > 0)) activeDebtors += 1;
    }
    const genelEmanet = calculateGenelEmanetToplami(snapshot.emanets);
    const genelBorc = calculateGenelBorcToplami(snapshot.debts);
    const typeLines = snapshot.emanetTypes
      .filter((t) => !filterTypeIds || filterTypeIds.has(t.id))
      .map((t) => {
        const e = genelEmanet[t.id] ?? 0;
        const d = genelBorc[t.id] ?? 0;
        return `• ${t.isim}: Emanet ${formatMiktarWithBirim(e, t.takipSekli)} | Borç ${formatMiktarWithBirim(d, t.takipSekli)}`;
      });
    return {
      kind: 'query_result',
      message: [
        `Genel İşletme Özeti:`,
        `• Toplam müşteri: ${snapshot.customers.length} (${activeEmanetHolders} emanetçi, ${activeDebtors} borçlu)`,
        `• Toplam işlem: ${snapshot.emanets.length} emanet, ${snapshot.debts.length} borç kaydı`,
        ...(typeLines.length > 0 ? typeLines : []),
      ].join('\n'),
    };
  }

  if (intent.intent === 'mutate_customer_add') {
    let ad = (intent.newCustomer?.ad || '').trim();
    let soyad = (intent.newCustomer?.soyad || '').trim();

    if (ad && !soyad) {
      const parts = ad.split(/\s+/).filter(Boolean);
      if (parts.length >= 2) {
        soyad = parts.pop()!;
        ad = parts.join(' ');
      }
    }

    if (!ad || !soyad) {
      return {
        kind: 'clarification_needed',
        message: 'Yeni müşteri eklemek için ad ve soyad bilgilerini birlikte belirtin.',
      };
    }
    if (isDuplicateCustomerName(snapshot.customers, ad, soyad)) {
      return {
        kind: 'validation_error',
        message: `"${ad} ${soyad}" adında kayıtlı bir müşteri zaten mevcut.`,
      };
    }

    const nearDuplicates = resolveCustomerMatches(snapshot.customers, `${ad} ${soyad}`)
      .filter((customer) => normalizeCustomerName(customer.ad, customer.soyad) !== normalizeCustomerName(ad, soyad));
    if (nearDuplicates.length > 0 && intent.customerDuplicatePreference !== 'new') {
      if (intent.customerDuplicatePreference === 'existing') {
        return {
          kind: 'query_result',
          message: `Mevcut müşteri kaydını kullanıyorum: ${nearDuplicates.map((customer) => `${customer.ad} ${customer.soyad}`).join(', ')}. Yeni müşteri oluşturmadım.`,
        };
      }
      intent.customerDuplicateCheckAsked = true;
      return {
        kind: 'clarification_needed',
        message: `Bu ada benzeyen kayıtlı müşteri var: ${nearDuplicates.map((customer) => `${customer.ad} ${customer.soyad}`).join(', ')}. Aynı kişiyse “aynı kişi”, gerçekten başka biriyse “yeni kişi” deyin.`,
      };
    }

    if (!(intent.newCustomer?.telefon || '').trim() && intent.customerPhonePreference !== 'no') {
      return {
        kind: 'clarification_needed',
        message: intent.customerPhonePreference === 'yes'
          ? `${ad} ${soyad} için telefon numarasını yazın. Telefon eklemeden devam etmek için “hayır” diyebilirsiniz.`
          : `${ad} ${soyad} müşterisinin telefon numarasını da eklemek ister misiniz? Varsa numarayı yazın; istemiyorsanız “hayır” deyin.`,
      };
    }

    const nowIso = now.toISOString();
    const recordId = `katip_${actionId}`;
    const nextSira = getNextCustomerSira(snapshot.customers);
    const customerPayload: Customer = {
      id: recordId,
      ad,
      soyad,
      telefon: (intent.newCustomer?.telefon || '').trim(),
      email: (intent.newCustomer?.email || '').trim(),
      adres: (intent.newCustomer?.adres || '').trim(),
      not: (intent.newCustomer?.not || '').trim(),
      sira: nextSira,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const summary = `Müşteri: ${ad} ${soyad}${customerPayload.telefon ? `\nTelefon: ${customerPayload.telefon}` : ''}\nİşlem: Yeni müşteri kaydı`;
    return {
      kind: 'needs_confirmation',
      message: `${summary}\n\nBu müşteriyi kaydetmemi onaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: `new_customer:${normalizeCustomerName(ad, soyad)}`,
        targetCollection: 'customers',
        deterministicRecordId: recordId,
        operationType: 'customer-add',
        payload: customerPayload as unknown as Record<string, unknown>,
        expiresAt: now.getTime() + 5 * 60 * 1000,
      },
    };
  }

  if (intent.intent === 'mutate_type_add') {
    const isim = (intent.newType?.isim || intent.typeQuery || '').trim();
    if (!isim) {
      return {
        kind: 'clarification_needed',
        message: 'Yeni altın/emanet türü oluşturmak için tür adını belirtin (ör. "22 ayar Trabzon hasır").',
      };
    }

    const foldedNew = foldTurkishForSearch(isim);
    const duplicate = snapshot.emanetTypes.some(
      (t) => foldTurkishForSearch(t.isim) === foldedNew,
    );
    if (duplicate) {
      return {
        kind: 'validation_error',
        message: `"${isim}" adında bir emanet/altın türü zaten tanımlı.`,
      };
    }

    const takipSekli = normalizeTakipSekli(intent.newType?.takipSekli || 'gram');
    const sembol =
      (intent.newType?.sembol || '').trim() ||
      (takipSekli === 'TL' ? '₺' : takipSekli === 'USD' ? '$' : takipSekli === 'EUR' ? '€' : takipSekli === 'adet' ? '🪙' : 'Au');
    const renk = (intent.newType?.renk || '').trim() || '#B38B3F';
    const nowIso = now.toISOString();
    const recordId = `katip_${actionId}`;

    const typePayload: EmanetType = {
      id: recordId,
      isim,
      takipSekli,
      sembol,
      renk,
      aciklama: (intent.newType?.aciklama || '').trim(),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const summary = `Tür Adı: ${isim}\nTakip Şekli: ${takipSekli}\nSembol: ${sembol}\nİşlem: Yeni emanet/altın türü kaydı`;
    return {
      kind: 'needs_confirmation',
      message: `${summary}\n\nBu türü oluşturmamı onaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: `new_type:${foldedNew}`,
        targetCollection: 'emanetTypes',
        deterministicRecordId: recordId,
        operationType: 'type-add',
        payload: typePayload as unknown as Record<string, unknown>,
        expiresAt: now.getTime() + 5 * 60 * 1000,
      },
    };
  }

  if (intent.intent === 'mutate_type_update') {
    const targetQuery = (intent.typeQuery || intent.updatedType?.isim || '').trim();
    if (!targetQuery) {
      return {
        kind: 'clarification_needed',
        message: 'Düzenlemek istediğiniz emanet/altın türünün adını belirtin.',
      };
    }
    const matchedTypes = resolveTypeMatches(snapshot.emanetTypes, targetQuery);
    if (matchedTypes.length === 0) {
      return {
        kind: 'clarification_needed',
        message: `"${targetQuery}" ile eşleşen bir emanet/altın türü bulunamadı.`,
      };
    }
    if (matchedTypes.length > 1) {
      return {
        kind: 'clarification_needed',
        message: `Birden fazla tür eşleşti: ${matchedTypes.map((t) => t.isim).join(', ')}. Lütfen tam adını belirtin.`,
      };
    }

    const existing = matchedTypes[0];
    const patch = intent.updatedType || intent.newType || {};
    const hasChanges =
      patch.isim !== undefined ||
      patch.takipSekli !== undefined ||
      patch.sembol !== undefined ||
      patch.renk !== undefined ||
      patch.aciklama !== undefined;

    if (!hasChanges) {
      return {
        kind: 'clarification_needed',
        message: `"${existing.isim}" türünde hangi alanı (ad, takip şekli, sembol veya açıklama) değiştirmek istiyorsunuz?`,
      };
    }

    const nextIsim = (patch.isim ?? existing.isim).trim();
    if (!nextIsim) {
      return {
        kind: 'validation_error',
        message: 'Tür ismi boş bırakılamaz.',
      };
    }
    const foldedNext = foldTurkishForSearch(nextIsim);
    const duplicate = snapshot.emanetTypes.some(
      (t) => t.id !== existing.id && foldTurkishForSearch(t.isim) === foldedNext,
    );
    if (duplicate) {
      return {
        kind: 'validation_error',
        message: `"${nextIsim}" adında başka bir emanet/altın türü zaten tanımlı.`,
      };
    }

    const nextTakipSekli = patch.takipSekli
      ? normalizeTakipSekli(patch.takipSekli)
      : existing.takipSekli;
    const nextSembol = (patch.sembol ?? existing.sembol).trim() || existing.sembol;
    const nextRenk = (patch.renk ?? existing.renk).trim() || existing.renk;
    const nextAciklama = (patch.aciklama ?? existing.aciklama ?? '').trim();

    const updatedPayload: EmanetType = {
      ...existing,
      isim: nextIsim,
      takipSekli: nextTakipSekli,
      sembol: nextSembol,
      renk: nextRenk,
      aciklama: nextAciklama,
      updatedAt: now.toISOString(),
    };

    const summary = `Tür: ${existing.isim}${nextIsim !== existing.isim ? ` → ${nextIsim}` : ''}\nTakip Şekli: ${nextTakipSekli}\nSembol: ${nextSembol}\nİşlem: Emanet/altın türü güncelleme`;
    return {
      kind: 'needs_confirmation',
      message: `${summary}\n\nBu tür güncellemesini kaydetmemi onaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: existing.id,
        targetCollection: 'emanetTypes',
        deterministicRecordId: actionId,
        operationType: 'type-update',
        payload: updatedPayload as unknown as Record<string, unknown>,
        expiresAt: now.getTime() + 5 * 60 * 1000,
      },
    };
  }

  // Remaining intents require resolving an existing customer
  const customerQuery = (intent.customerQuery || '').trim();
  const customerMatches = intent.customerId
    ? snapshot.customers.filter((c) => c.id === intent.customerId)
    : resolveCustomerMatches(snapshot.customers, customerQuery);
  if (!customerQuery && !intent.customerId) {
    return {
      kind: 'clarification_needed',
      message: 'Lütfen işlem veya sorgu yapmak istediğiniz müşterinin adını belirtin.',
    };
  }

  if (customerMatches.length === 0) {
    return {
      kind: 'clarification_needed',
      message: `"${customerQuery || 'Belirtilen müşteri'}" ile eşleşen bir müşteri bulunamadı.`,
    };
  }
  if (customerMatches.length > 1) {
    return {
      kind: 'clarification_needed',
      message: `Birden fazla müşteri bulundu: ${customerMatches.map((c) => `${c.ad} ${c.soyad}`).join(', ')}. Lütfen tam adı belirtin.`,
    };
  }

  const customer = customerMatches[0];
  const fullName = `${customer.ad} ${customer.soyad}`.trim();

  if (intent.intent === 'query_customer_details') {
    const bakiye = calculateMusteriBakiye(snapshot.emanets, snapshot.debts, customer.id);
    return {
      kind: 'query_result',
      message: [
        intent.openCustomerDetails
          ? `${fullName} müşteri detaylarını açtım.`
          : `${fullName} (#${customer.sira}) Müşteri Bilgileri:`,
        `• Telefon: ${customer.telefon || 'Belirtilmemiş'}`,
        `• E-posta: ${customer.email || 'Belirtilmemiş'}`,
        `• Adres: ${customer.adres || 'Belirtilmemiş'}`,
        `• Not: ${customer.not || 'Yok'}`,
        `• Genel Durum: ${bakiye.durum.genelDurum}`,
      ].join('\n'),
      details: {
        customer,
        bakiye,
        customerId: customer.id,
        openCustomerDetails: intent.openCustomerDetails === true,
        navigateTo: intent.openCustomerDetails ? `/musteriler/${encodeURIComponent(customer.id)}` : undefined,
      },
    };
  }

  if (intent.intent === 'mutate_customer_update') {
    const patch = intent.updatedCustomer || intent.newCustomer || {};
    const hasChanges =
      patch.ad !== undefined ||
      patch.soyad !== undefined ||
      patch.telefon !== undefined ||
      patch.email !== undefined ||
      patch.adres !== undefined ||
      patch.not !== undefined;

    if (!hasChanges) {
      return {
        kind: 'clarification_needed',
        message: `${fullName} müşterisinin hangi bilgisini (telefon, e-posta, adres, not, ad/soyad) güncellemek istiyorsunuz?`,
      };
    }

    const nextAd = (patch.ad ?? customer.ad).trim();
    const nextSoyad = (patch.soyad ?? customer.soyad).trim();
    if (!nextAd || !nextSoyad) {
      return {
        kind: 'validation_error',
        message: 'Müşteri ad ve soyadı boş bırakılamaz.',
      };
    }
    if (isDuplicateCustomerName(snapshot.customers, nextAd, nextSoyad, customer.id)) {
      return {
        kind: 'validation_error',
        message: `"${nextAd} ${nextSoyad}" adında başka bir müşteri zaten mevcut.`,
      };
    }

    const updatedPayload: Customer = {
      ...customer,
      ad: nextAd,
      soyad: nextSoyad,
      telefon: (patch.telefon ?? customer.telefon ?? '').trim(),
      email: (patch.email ?? customer.email ?? '').trim(),
      adres: (patch.adres ?? customer.adres ?? '').trim(),
      not: (patch.not ?? customer.not ?? '').trim(),
      updatedAt: now.toISOString(),
    };

    const changedParts: string[] = [];
    if (nextAd !== customer.ad || nextSoyad !== customer.soyad) {
      changedParts.push(`Ad Soyad: ${nextAd} ${nextSoyad}`);
    }
    if (patch.telefon !== undefined) changedParts.push(`Telefon: ${updatedPayload.telefon || '-'}`);
    if (patch.email !== undefined) changedParts.push(`E-posta: ${updatedPayload.email || '-'}`);
    if (patch.adres !== undefined) changedParts.push(`Adres: ${updatedPayload.adres || '-'}`);
    if (patch.not !== undefined) changedParts.push(`Not: ${updatedPayload.not || '-'}`);

    const summary = `Müşteri: ${fullName}\n${changedParts.join('\n')}\nİşlem: Müşteri bilgileri güncelleme`;
    return {
      kind: 'needs_confirmation',
      message: `${summary}\n\nBu güncellemeyi kaydetmemi onaylıyor musunuz?`,
      pendingAction: {
        actionId,
        uid,
        source,
        summary,
        musteriId: customer.id,
        targetCollection: 'customers',
        deterministicRecordId: actionId,
        operationType: 'customer-update',
        payload: updatedPayload as unknown as Record<string, unknown>,
        expiresAt: now.getTime() + 5 * 60 * 1000,
      },
    };
  }

  if (intent.intent === 'query_customer_balance') {
    const bakiye = calculateMusteriBakiye(snapshot.emanets, snapshot.debts, customer.id);
    let filterTypeIds: Set<string> | null = null;
    if (intent.typeQuery) {
      const matched = resolveTypeMatches(snapshot.emanetTypes, intent.typeQuery);
      if (matched.length === 0) {
        return {
          kind: 'clarification_needed',
          message: `"${intent.typeQuery}" adlı bir emanet/altın türü bulunamadı.`,
        };
      }
      filterTypeIds = new Set(matched.map((t) => t.id));
    }

    const turIds = Array.from(
      new Set([...Object.keys(bakiye.emanet), ...Object.keys(bakiye.borc), ...Object.keys(bakiye.net)]),
    ).filter((id) => !filterTypeIds || filterTypeIds.has(id));

    const categoryFilter = intent.categoryFilter ?? 'all';
    const lines: string[] = [];
    for (const turId of turIds) {
      const tur = typeMap.get(turId);
      const e = bakiye.emanet[turId] ?? 0;
      const b = bakiye.borc[turId] ?? 0;
      const n = bakiye.net[turId] ?? 0;
      if (categoryFilter === 'emanet') {
        if (e === 0) continue;
        lines.push(`• ${tur?.isim || 'Tür'}: Emanet ${formatMiktarWithBirim(e, tur?.takipSekli)}`);
      } else if (categoryFilter === 'borc') {
        if (b === 0) continue;
        lines.push(`• ${tur?.isim || 'Tür'}: Borç ${formatMiktarWithBirim(b, tur?.takipSekli)}`);
      } else {
        if (e === 0 && b === 0 && n === 0) continue;
        lines.push(
          `• ${tur?.isim || 'Tür'}: Emanet ${formatMiktarWithBirim(e, tur?.takipSekli)}, Borç ${formatMiktarWithBirim(b, tur?.takipSekli)}, Net ${formatNetBakiye(n, tur)}`,
        );
      }
    }

    const emptyMessage =
      categoryFilter === 'emanet'
        ? `${fullName} için aktif emanet bakiyesi bulunmuyor.`
        : categoryFilter === 'borc'
          ? `${fullName} için aktif borç bakiyesi bulunmuyor.`
          : `${fullName} için aktif emanet veya borç bakiyesi bulunmuyor (Dengede).`;
    const statusPart = categoryFilter === 'all' ? ` (${bakiye.durum.genelDurum})` : '';
    return {
      kind: 'query_result',
      message:
        lines.length === 0
          ? emptyMessage
          : `${fullName} Bakiye Özeti${statusPart}:\n${lines.join('\n')}`,
      details: { customerId: customer.id, categoryFilter, bakiye },
    };
  }

  if (intent.intent === 'query_customer_transactions') {
    const stmt = buildCustomerStatementData({
      customer,
      snapshot,
      dateFilter: intent.dateFilter,
      now,
    });
    const categoryFilter = intent.categoryFilter ?? 'all';
    const filteredRows =
      categoryFilter === 'all'
        ? stmt.rows
        : stmt.rows.filter((r) => r.kategori === categoryFilter);
    const rows = filteredRows.slice(0, intent.limit ?? 10);
    if (rows.length === 0) {
      return {
        kind: 'query_result',
        message: `${fullName} için işlem geçmişi bulunamadı.`,
      };
    }
    const lines = rows.map(
      (r) =>
        `• ${formatDate(r.tarih)} | ${formatActionLabel(r.islemTipi)} | ${formatMiktarWithBirim(r.miktar, r.takipSekli)} ${r.turIsmi}`,
    );
    return {
      kind: 'query_result',
      message: `${fullName} Son İşlemleri (${filteredRows.length} kayıt):\n${lines.join('\n')}`,
      details: { customerId: customer.id, rows },
    };
  }

  if (intent.intent === 'query_customer_report') {
    const stmt = buildCustomerStatementData({
      customer,
      snapshot,
      dateFilter: intent.dateFilter,
      now,
    });
    const balLines = stmt.balancesByType.map(
      (b) =>
        `• ${b.turIsmi}: Emanet ${formatMiktarWithBirim(b.emanet, b.takipSekli)} | Borç ${formatMiktarWithBirim(b.borc, b.takipSekli)} | Net ${formatNetBakiye(b.net, { takipSekli: b.takipSekli })}`,
    );
    return {
      kind: 'query_result',
      message: [
        `${fullName} Müşteri Bazlı Rapor (${stmt.rows.length} işlem):`,
        ...(balLines.length > 0 ? balLines : ['• Aktif bakiye bulunmuyor (Dengede).']),
      ].join('\n'),
      statementPayload: stmt,
      details: { customerId: customer.id, rowCount: stmt.rows.length },
    };
  }

  if (intent.intent === 'statement_request') {
    const stmt = buildCustomerStatementData({
      customer,
      snapshot,
      dateFilter: intent.dateFilter,
      now,
    });
    return {
      kind: 'query_result',
      message: `${fullName} için hesap ekstresi hazırlandı (${stmt.rows.length} işlem).`,
      statementPayload: stmt,
    };
  }

  if (intent.intent !== 'mutate_emanet' && intent.intent !== 'mutate_debt') {
    return {
      kind: 'clarification_needed',
      message: 'Bu komut için geçerli bir finansal işlem belirlenemedi.',
    };
  }
  if (intent.intent === 'mutate_emanet' && !intent.emanetIslemTipi) {
    return {
      kind: 'clarification_needed',
      message: 'Emanet işleminin emanet bırakma mı, emanet iade mi olduğunu belirtin.',
    };
  }
  if (intent.intent === 'mutate_debt' && !intent.borcIslemTipi) {
    return {
      kind: 'clarification_needed',
      message: 'Borç işleminin borç verme mi, borç ödeme mi olduğunu belirtin.',
    };
  }

  // Financial mutations: mutate_emanet | mutate_debt
  if (intent.amount === undefined || intent.amount === null) {
    return {
      kind: 'clarification_needed',
      message: `${fullName} için gerçekleştirmek istediğiniz işlemin miktarını belirtin.`,
    };
  }

  const requestedAmount = toPositiveAmount(intent.amount);
  if (requestedAmount === null) {
    return {
      kind: 'validation_error',
      message: 'İşlem miktarı sıfırdan büyük geçerli bir sayı olmalıdır.',
    };
  }

  let typeQuery = (intent.typeQuery || '').trim();
  if (!typeQuery && (intent.intent === 'mutate_debt' || intent.intent === 'mutate_emanet') && intent.amountUnit === 'TL') {
    const tlTypes = snapshot.emanetTypes.filter((type) => normalizeTakipSekli(type.takipSekli) === 'TL');
    if (tlTypes.length === 1) typeQuery = tlTypes[0].isim;
  }
  if (!typeQuery) {
    const availableList = snapshot.emanetTypes.map((t) => t.isim).join(', ');
    return {
      kind: 'clarification_needed',
      message: availableList
        ? `Hangi emanet/altın türünü kullanmak istersiniz? (${availableList})`
        : 'İşlem için tür adı belirtmelisiniz.',
    };
  }

  let matchedTypes = resolveTypeMatches(snapshot.emanetTypes, typeQuery);
  if (matchedTypes.length === 0 && /^(tl|lira|turk lirasi)$/i.test(foldTurkishForSearch(typeQuery))) {
    matchedTypes = snapshot.emanetTypes.filter((type) => normalizeTakipSekli(type.takipSekli) === 'TL');
  }
  if (matchedTypes.length === 0) {
    return {
      kind: 'clarification_needed',
      message: `"${typeQuery}" ile eşleşen bir tür bulunamadı. Lütfen geçerli bir tür adı belirtin.`,
    };
  }
  if (matchedTypes.length > 1) {
    return {
      kind: 'clarification_needed',
      message: `Birden fazla tür eşleşti: ${matchedTypes.map((t) => t.isim).join(', ')}. Lütfen tam tür adını yazın.`,
    };
  }

  const tur = matchedTypes[0];
  const normalizedAmount = normalizeAmountForTrackingUnit(requestedAmount, intent.amountUnit, tur.takipSekli);
  if ('error' in normalizedAmount) {
    return { kind: 'validation_error', message: normalizedAmount.error };
  }
  const amount = normalizedAmount.amount;
  const nowIso = now.toISOString();
  const recordId = `katip_${actionId}`;

  if (intent.intent === 'mutate_emanet') {
    const islemTipi: EmanetIslemTipi = intent.emanetIslemTipi ?? 'emanet-birak';
    if (islemTipi === 'emanet-al') {
      const check = validateReturnAmount(snapshot.emanets, customer.id, tur.id, amount);
      if (!check.valid) {
        return {
          kind: 'validation_error',
          message: `${check.message} (Mevcut emanet: ${formatMiktarWithBirim(check.available, tur.takipSekli)})`,
        };
      }
    }

    const record: EmanetRecord = {
      id: recordId,
      musteriId: customer.id,
      turId: tur.id,
      islemTipi,
      miktar: amount,
      aciklama:
        (intent.note || '').trim() ||
        (islemTipi === 'emanet-birak'
          ? 'KÂTİP ile emanet girişi'
          : 'KÂTİP ile emanet iadesi'),
      tarih: toIsoStringSafe(undefined, nowIso),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const actionLabel = islemTipi === 'emanet-birak' ? 'Emanet girişi' : 'Emanet iadesi';
    const summary = `Müşteri: ${fullName}\nTür: ${tur.isim}\nMiktar: ${formatMiktarWithBirim(amount, tur.takipSekli)}\nİşlem: ${actionLabel}`;

    const pending: PendingActionInput = {
      actionId,
      uid,
      source,
      summary,
      musteriId: customer.id,
      targetCollection: 'emanets',
      deterministicRecordId: recordId,
      operationType: islemTipi,
      payload: record as unknown as Record<string, unknown>,
      expiresAt: now.getTime() + 5 * 60 * 1000,
    };

    return {
      kind: 'needs_confirmation',
      message: `${summary}\n\nBu işlemi kaydetmemi onaylıyor musunuz?`,
      pendingAction: pending,
    };
  }

  if (intent.intent !== 'mutate_debt') {
    return {
      kind: 'clarification_needed',
      message: 'Bu komut için geçerli bir borç işlemi belirlenemedi.',
    };
  }

  // mutate_debt
  const islemTipi: BorcIslemTipi = intent.borcIslemTipi ?? 'borc-ver';
  if (islemTipi === 'borc-ode') {
    const check = validateDebtPaymentAmount(snapshot.debts, customer.id, tur.id, amount);
    if (!check.valid) {
      return {
        kind: 'validation_error',
        message: `${check.message} (Mevcut borç: ${formatMiktarWithBirim(check.available, tur.takipSekli)})`,
      };
    }
  }

  const record: DebtRecord = {
    id: recordId,
    musteriId: customer.id,
    turId: tur.id,
    islemTipi,
    miktar: amount,
    aciklama:
      (intent.note || '').trim() ||
      (islemTipi === 'borc-ver' ? 'KÂTİP ile borç verildi' : 'KÂTİP ile borç ödemesi'),
    tarih: toIsoStringSafe(undefined, nowIso),
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const actionLabel = islemTipi === 'borc-ver' ? 'Borç verme' : 'Borç ödeme';
  const summary = `Müşteri: ${fullName}\nTür: ${tur.isim}\nMiktar: ${formatMiktarWithBirim(amount, tur.takipSekli)}\nİşlem: ${actionLabel}`;

  return {
    kind: 'needs_confirmation',
    message: `${summary}\n\nBu işlemi kaydetmemi onaylıyor musunuz?`,
    pendingAction: {
      actionId,
      uid,
      source,
      summary,
      musteriId: customer.id,
      targetCollection: 'debts',
      deterministicRecordId: recordId,
      operationType: islemTipi,
      payload: record as unknown as Record<string, unknown>,
      expiresAt: now.getTime() + 5 * 60 * 1000,
    },
  };
}

/**
 * Authoritative snapshot validation executed inside the serial DO queue
 * right before committing any financial record to RTDB.
 */
export function validateActionAgainstLiveSnapshot(params: {
  operationType: string;
  musteriId: string;
  payload: Record<string, unknown>;
  snapshot: LedgerSnapshot;
}): { valid: boolean; reason?: string } {
  const { operationType, musteriId, payload, snapshot } = params;

  if (operationType === 'ledger-command') {
    return { valid: true };
  }

  if (operationType === 'customer-add') {
    const ad = String(payload.ad || '').trim();
    const soyad = String(payload.soyad || '').trim();
    if (!ad || !soyad) {
      return { valid: false, reason: 'Müşteri ad ve soyadı zorunludur.' };
    }
    if (isDuplicateCustomerName(snapshot.customers, ad, soyad)) {
      return {
        valid: false,
        reason: `"${ad} ${soyad}" adında kayıtlı bir müşteri zaten mevcut.`,
      };
    }
    return { valid: true };
  }

  if (operationType === 'customer-update') {
    const id = String(payload.id || musteriId || '').trim();
    if (id !== musteriId) {
      return { valid: false, reason: 'Güncellenecek müşteri kimliği onaylanan işlemle eşleşmiyor.' };
    }
    const existing = snapshot.customers.find((c) => c.id === id);
    if (!existing) {
      return { valid: false, reason: 'Güncellenecek müşteri aktif müşteri listesinde bulunamadı.' };
    }
    const ad = String(payload.ad || '').trim();
    const soyad = String(payload.soyad || '').trim();
    if (!ad || !soyad) {
      return { valid: false, reason: 'Müşteri ad ve soyadı zorunludur.' };
    }
    if (isDuplicateCustomerName(snapshot.customers, ad, soyad, id)) {
      return {
        valid: false,
        reason: `"${ad} ${soyad}" adında başka bir müşteri zaten mevcut.`,
      };
    }
    return { valid: true };
  }

  if (operationType === 'type-add') {
    const isim = String(payload.isim || '').trim();
    if (!isim) {
      return { valid: false, reason: 'Emanet/altın türü adı zorunludur.' };
    }
    const folded = foldTurkishForSearch(isim);
    if (snapshot.emanetTypes.some((t) => foldTurkishForSearch(t.isim) === folded)) {
      return { valid: false, reason: `"${isim}" adında bir emanet/altın türü zaten mevcut.` };
    }
    return { valid: true };
  }

  if (operationType === 'type-update') {
    const id = String(payload.id || musteriId || '').trim();
    const existing = snapshot.emanetTypes.find((t) => t.id === id);
    if (!existing) {
      return { valid: false, reason: 'Güncellenecek emanet/altın türü bulunamadı.' };
    }
    const isim = String(payload.isim || '').trim();
    if (!isim) {
      return { valid: false, reason: 'Emanet/altın türü adı zorunludur.' };
    }
    const folded = foldTurkishForSearch(isim);
    if (snapshot.emanetTypes.some((t) => t.id !== id && foldTurkishForSearch(t.isim) === folded)) {
      return { valid: false, reason: `"${isim}" adında başka bir emanet/altın türü zaten mevcut.` };
    }
    return { valid: true };
  }

  const amount = toPositiveAmount(payload.miktar);
  const turId = String(payload.turId || '');
  const payloadCustomerId = String(payload.musteriId || '');
  if (amount === null || !turId) {
    return { valid: false, reason: 'Geçersiz işlem tutarı veya türü.' };
  }
  if (payloadCustomerId !== musteriId) {
    return { valid: false, reason: 'İşlem müşterisi onaylanan müşteriyle eşleşmiyor.' };
  }
  if (!snapshot.emanetTypes.some((type) => type.id === turId)) {
    return { valid: false, reason: 'İşlem türü aktif tür kataloğunda bulunamadı.' };
  }

  const customerExists = snapshot.customers.some((c) => c.id === musteriId);
  if (!customerExists) {
    return { valid: false, reason: 'Hedef müşteri aktif müşteri listesinde bulunamadı.' };
  }

  if (operationType === 'emanet-al') {
    const check = validateReturnAmount(snapshot.emanets, musteriId, turId, amount);
    return check.valid ? { valid: true } : { valid: false, reason: check.message };
  }

  if (operationType === 'borc-ode') {
    const check = validateDebtPaymentAmount(snapshot.debts, musteriId, turId, amount);
    return check.valid ? { valid: true } : { valid: false, reason: check.message };
  }

  if (operationType === 'emanet-birak' || operationType === 'borc-ver') {
    return { valid: true };
  }

  return { valid: false, reason: `Desteklenmeyen işlem tipi: ${operationType}` };
}
