import type { EmanetType, ParsedKatipIntent } from './types';
import type { FetchLike } from './rtdbRestClient';

export const DEFAULT_GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export class GeminiClientError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'GeminiClientError';
    this.statusCode = statusCode;
  }
}

const KATIP_INTENT_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  required: ['intent'],
  properties: {
    intent: {
      type: 'STRING',
      enum: [
        'query_customer_balance',
        'query_customer_details',
        'query_customer_search',
        'query_customer_transactions',
        'query_customer_report',
        'query_date_transactions',
        'query_type_balance',
        'query_type_info',
        'query_emanet_report',
        'query_debt_report',
        'query_general_balance_report',
        'statement_request',
        'mutate_emanet',
        'mutate_debt',
        'mutate_customer_add',
        'mutate_customer_update',
        'mutate_type_add',
        'mutate_type_update',
      ],
    },
    customerQuery: { type: 'STRING' },
    typeQuery: { type: 'STRING' },
    categoryFilter: { type: 'STRING', enum: ['all', 'emanet', 'borc'] },
    emanetIslemTipi: { type: 'STRING', enum: ['emanet-birak', 'emanet-al'] },
    borcIslemTipi: { type: 'STRING', enum: ['borc-ver', 'borc-ode'] },
    amount: { type: 'NUMBER' },
    note: { type: 'STRING' },
    limit: { type: 'INTEGER' },
    dateFilter: {
      type: 'OBJECT',
      properties: {
        preset: {
          type: 'STRING',
          enum: ['today', 'this_week', 'this_month', 'all', 'custom'],
        },
        from: { type: 'STRING' },
        to: { type: 'STRING' },
      },
    },
    newCustomer: {
      type: 'OBJECT',
      properties: {
        ad: { type: 'STRING' },
        soyad: { type: 'STRING' },
        telefon: { type: 'STRING' },
        email: { type: 'STRING' },
        adres: { type: 'STRING' },
        not: { type: 'STRING' },
      },
    },
    updatedCustomer: {
      type: 'OBJECT',
      properties: {
        ad: { type: 'STRING' },
        soyad: { type: 'STRING' },
        telefon: { type: 'STRING' },
        email: { type: 'STRING' },
        adres: { type: 'STRING' },
        not: { type: 'STRING' },
      },
    },
    newType: {
      type: 'OBJECT',
      properties: {
        isim: { type: 'STRING' },
        takipSekli: { type: 'STRING', enum: ['gram', 'adet', 'TL'] },
        sembol: { type: 'STRING' },
        renk: { type: 'STRING' },
        aciklama: { type: 'STRING' },
      },
    },
    updatedType: {
      type: 'OBJECT',
      properties: {
        isim: { type: 'STRING' },
        takipSekli: { type: 'STRING', enum: ['gram', 'adet', 'TL'] },
        sembol: { type: 'STRING' },
        renk: { type: 'STRING' },
        aciklama: { type: 'STRING' },
      },
    },
  },
};

export interface ParseIntentWithGeminiParams {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  userMessage: string;
  activeTypes: Array<Pick<EmanetType, 'isim' | 'takipSekli' | 'sembol'>>;
  nowIso?: string;
  fetchFn?: FetchLike;
  signal?: AbortSignal;
}

/**
 * Modular server-side Gemini intent extractor.
 * Privacy rule: NEVER sends customer balances or transaction ledger data to Gemini —
 * sends only the user's Turkish prompt and active type catalog names/units.
 */
export async function parseKatipIntentWithGemini(
  params: ParseIntentWithGeminiParams,
): Promise<ParsedKatipIntent> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    throw new GeminiClientError('GEMINI_API_KEY sunucu sırrı yapılandırılmamış.', 500);
  }

  const message = params.userMessage.trim();
  if (!message) {
    throw new GeminiClientError('Komut metni boş olamaz.', 400);
  }

  const model = (params.model || DEFAULT_GEMINI_MODEL).trim();
  const baseUrl = (params.baseUrl || DEFAULT_GEMINI_API_BASE_URL).trim().replace(/\/+$/g, '');
  const fetchFn = params.fetchFn ?? fetch;
  const nowIso = params.nowIso ?? new Date().toISOString();

  const typesSummary =
    params.activeTypes.length > 0
      ? params.activeTypes.map((t) => `${t.isim} (${t.takipSekli}, ${t.sembol})`).join('; ')
      : 'Henüz tanımlı tür yok';

  const systemInstruction = [
    'Sen KÂTİP isimli Türkçe kuyumcu emanet ve borç defteri asistanının niyet çıkarım modülüsün.',
    'Görevin yalnızca kullanıcının Türkçe cümlesini yapılandırılmış JSON niyet nesnesine dönüştürmektir.',
    'Asla bakiye hesaplama veya eksik değer uydurma. Belirtilmeyen alanları boş bırak.',
    `Bugünün tarihi (ISO): ${nowIso}`,
    `Aktif emanet/borç türleri: ${typesSummary}`,
    'Emanet bırakma/ekleme için intent="mutate_emanet", emanetIslemTipi="emanet-birak" kullan.',
    'Emanet iade/geri alma için intent="mutate_emanet", emanetIslemTipi="emanet-al" kullan.',
    'Borç verme için intent="mutate_debt", borcIslemTipi="borc-ver" kullan.',
    'Borç ödeme/tahsilat için intent="mutate_debt", borcIslemTipi="borc-ode" kullan.',
    'Yeni müşteri ekleme için intent="mutate_customer_add" ve newCustomer (ad ve soyad ayrı) doldur.',
    'Müşteri bilgisi güncelleme (telefon, e-posta, adres, not, ad/soyad) için intent="mutate_customer_update", customerQuery ve updatedCustomer doldur.',
    'Müşteri bilgilerini/iletişim detaylarını görüntüleme için intent="query_customer_details" ve customerQuery doldur.',
    'Müşteri arama veya müşterileri listeleme için intent="query_customer_search" ve varsa customerQuery doldur.',
    'Müşterinin son hareketleri / emanet veya borç işlemleri için intent="query_customer_transactions" (gerektiğinde categoryFilter="emanet"|"borc") kullan.',
    'Müşterinin bakiyesi sorulduğunda intent="query_customer_balance" (varsa typeQuery ve categoryFilter) kullan.',
    'Müşteri bazlı özet rapor için intent="query_customer_report"; hesap ekstresi / PDF ekstresi için intent="statement_request" kullan.',
    'Tarih/gün bazlı işlemler için intent="query_date_transactions" (gerektiğinde categoryFilter ve dateFilter) kullan.',
    'Emanet türlerini listeleme veya tür detayı/birimi sorgulama için intent="query_type_info"; tür bakiyeleri için intent="query_type_balance" kullan.',
    'Yeni altın/emanet türü oluşturma için intent="mutate_type_add" ve newType (isim, takipSekli: gram|adet|TL) doldur; takipSekli belirtilmemişse altın türlerinde varsayılan "gram" kullan.',
    'Mevcut altın/emanet türünü düzenleme için intent="mutate_type_update", typeQuery (hedef tür) ve updatedType doldur.',
    'Dönemsel emanet raporu için intent="query_emanet_report", borç raporu için intent="query_debt_report", genel bakiye raporu için intent="query_general_balance_report" kullan.',
  ].join('\n');

  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
      'User-Agent': 'aistudio-build',
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: 'user', parts: [{ text: message }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: KATIP_INTENT_RESPONSE_SCHEMA,
      },
    }),
    signal: params.signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new GeminiClientError(
      `Gemini API isteği başarısız (${response.status}): ${errText}`,
      response.status === 429 ? 429 : 502,
    );
  }

  const data = (await response.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
  };
  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new GeminiClientError('Gemini API geçerli JSON yanıtı döndürmedi.', 502);
  }

  let parsed: ParsedKatipIntent;
  try {
    parsed = JSON.parse(rawText) as ParsedKatipIntent;
  } catch {
    throw new GeminiClientError('Gemini JSON yanıtı ayrıştırılamadı.', 502);
  }

  if (!parsed || typeof parsed.intent !== 'string') {
    throw new GeminiClientError('Gemini yanıtında niyet (intent) alanı eksik.', 502);
  }

  return parsed;
}

export const DEFAULT_GEMINI_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';

export interface TranscribeAudioWithGeminiParams {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  audioBase64: string;
  mimeType: string;
  fetchFn?: FetchLike;
  signal?: AbortSignal;
}

export async function transcribeKatipAudioWithGemini(
  params: TranscribeAudioWithGeminiParams,
): Promise<string> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    throw new GeminiClientError('GEMINI_API_KEY sunucu sırrı yapılandırılmamış.', 500);
  }
  const audioBase64 = (params.audioBase64 || '').trim();
  if (!audioBase64) {
    throw new GeminiClientError('Ses verisi boş olamaz.', 400);
  }

  const model = (params.model || DEFAULT_GEMINI_TRANSCRIBE_MODEL).trim();
  const baseUrl = (params.baseUrl || DEFAULT_GEMINI_API_BASE_URL).trim().replace(/\/+$/g, '');
  const fetchFn = params.fetchFn ?? fetch;

  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
      'User-Agent': 'aistudio-build',
    },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: params.mimeType || 'audio/ogg',
                data: audioBase64,
              },
            },
            {
              text: 'Bu Türkçe ses kaydını kuyumcu emanet ve borç defteri komutları bağlamında kelimesi kelimesine metne dök. Yalnızca duyduğun Türkçe metni döndür, başka açıklama ekleme.',
            },
          ],
        },
      ],
    }),
    signal: params.signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new GeminiClientError(
      `Gemini ses çözümleme isteği başarısız (${response.status}): ${errText}`,
      response.status === 429 ? 429 : 502,
    );
  }

  const data = (await response.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
  };
  return (data.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
}
