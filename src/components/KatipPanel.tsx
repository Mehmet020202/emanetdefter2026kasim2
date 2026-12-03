import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Check,
  Mic,
  MicOff,
  Printer,
  RotateCcw,
  Send,
  Square,
  Volume2,
  VolumeX,
  X,
  ImagePlus,
  Trash2,
} from 'lucide-react';
import { formatDate, formatMiktarWithBirim, formatNetBakiye } from '../lib/calculations';
import {
  cancelKatipAction,
  analyzeKatipLedgerImage,
  confirmKatipAction,
  createKatipConversationId,
  createKatipMessageId,
  isWorkerCoordinatorEnabled,
  resetKatipConversation,
  resolveKatipCancellationState,
  sendKatipMessage,
  transcribeKatipAudio,
  type KatipApiResponse,
  type KatipClientOptions,
  type KatipStatementPayload,
} from '../lib/katipClient';
import {
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  speakTurkishText,
  startTurkishVoiceRecognition,
  stopTurkishSpeech,
  type VoiceRecognitionSession,
} from '../lib/katipSpeech';
import { useAuth } from '../contexts/AuthContext';
import { useData } from '../contexts/DataContext';
import { useToast } from '../contexts/ToastContext';
import type { Customer, EmanetType, TakipSekli } from '../types';

interface ImageDraftRow {
  id: string;
  typeName: string;
  amount: number;
  unit: 'gram' | 'adet' | 'TL' | 'dolar' | 'euro' | 'unknown';
  note: string;
  sourceText: string;
  confidence: number;
  typeId: string;
  possibleTypeMatch?: string;
  included: boolean;
}

interface ImageDraftReview {
  customerName: string;
  customerId: string;
  createCustomer: boolean;
  newCustomerName: string;
  newCustomerPhone: string;
  newCustomerPhonePreference: 'unset' | 'yes' | 'no';
  similarCustomerName?: string;
  rows: ImageDraftRow[];
  notes: string[];
}

function foldImageText(value: string): string {
  return value.toLocaleLowerCase('tr-TR').replace(/ı/g, 'i').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function imageNameDistance(left: string, right: string): number {
  const a = foldImageText(left);
  const b = foldImageText(right);
  if (!a || !b) return 1;
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = previous[j];
      previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return previous[b.length] / Math.max(a.length, b.length);
}

function imageUnitToTracking(unit: ImageDraftRow['unit']): TakipSekli | undefined {
  if (unit === 'dolar') return 'USD';
  if (unit === 'euro') return 'EUR';
  if (unit === 'gram' || unit === 'adet' || unit === 'TL') return unit;
  return undefined;
}

export interface KatipChatEntry {
  id: string;
  role: 'user' | 'assistant';
  inputMode?: 'text' | 'voice';
  text: string;
  createdAt: string;
  responseKind?: KatipApiResponse['kind'];
  actionId?: string;
  summary?: string;
  actionState?: 'pending' | 'confirming' | 'cancelling' | 'completed' | 'cancelled' | 'failed';
  actionResultMessage?: string;
  statementPayload?: KatipStatementPayload;
  retryClientMessageId?: string;
  retryText?: string;
}

function synchronizeActionStates(
  messages: KatipChatEntry[],
  response: KatipApiResponse,
): KatipChatEntry[] {
  const decidedState =
    response.details?.actionState ??
    (response.kind === 'completed'
      ? 'completed'
      : response.kind === 'cancelled'
        ? 'cancelled'
        : undefined);
  const decidedActionId =
    response.actionId &&
    (response.details?.decidedActionId === response.actionId || decidedState !== undefined)
      ? response.actionId
      : undefined;
  const supersededActionId = response.details?.supersededActionId;

  return messages.map((entry) => {
    if (decidedActionId && entry.actionId === decidedActionId && decidedState) {
      return {
        ...entry,
        actionState: decidedState,
        actionResultMessage: response.message,
      };
    }
    if (
      response.details?.reset === true &&
      entry.actionState &&
      ['pending', 'confirming', 'cancelling'].includes(entry.actionState)
    ) {
      return {
        ...entry,
        actionState: 'cancelled',
        actionResultMessage: response.message,
      };
    }
    if (
      supersededActionId &&
      entry.actionId === supersededActionId &&
      entry.actionState === 'pending'
    ) {
      return {
        ...entry,
        actionState: 'cancelled',
        actionResultMessage: 'Yeni işlem hazırlandığı için önceki onay iptal edildi.',
      };
    }
    return entry;
  });
}

const SAMPLE_COMMANDS: string[] = [
  "Ahmet'in toplam borcunu göster.",
  "Ahmet'e 25 gram has altın emanet ekle.",
  "Ahmet'in 10 gram has altın emanetini iade al.",
  'Yeni altın türü oluştur, 22 ayar Trabzon hasır.',
  'Bugün hangi işlemler yapıldı?',
  'Genel bakiye raporu oluştur.',
  'Bu ay en çok borcu olan ilk 5 müşteriyi göster.',
  'İletişim bilgisi eksik müşterileri bul.',
  "Ahmet ile Mehmet'in net bakiyesini karşılaştır.",
];

const KATIP_CHAT_STORAGE_PREFIX = 'katip-chat-v1:';

function readSavedKatipChat(ownerUid: string): { conversationId: string; messages: KatipChatEntry[] } | null {
  if (!ownerUid || typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(`${KATIP_CHAT_STORAGE_PREFIX}${ownerUid}`);
    if (!raw) return null;
    const saved = JSON.parse(raw) as { conversationId?: unknown; messages?: unknown };
    const conversationId =
      typeof saved.conversationId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(saved.conversationId)
        ? saved.conversationId
        : createKatipConversationId();
    const messages = Array.isArray(saved.messages)
      ? saved.messages
          .filter(
            (entry): entry is KatipChatEntry =>
              Boolean(entry) &&
              typeof entry === 'object' &&
              ((entry as KatipChatEntry).role === 'user' ||
                (entry as KatipChatEntry).role === 'assistant') &&
              typeof (entry as KatipChatEntry).id === 'string' &&
              typeof (entry as KatipChatEntry).text === 'string' &&
              typeof (entry as KatipChatEntry).createdAt === 'string',
          )
          .slice(-80)
          .map((entry) => ({
            id: entry.id,
            role: entry.role,
            inputMode: entry.inputMode,
            text: entry.text,
            createdAt: entry.createdAt,
            responseKind: entry.responseKind,
          }))
      : [];
    return { conversationId, messages };
  } catch {
    return null;
  }
}

interface KatipPanelProps {
  compact?: boolean;
  clientOptions?: KatipClientOptions;
}

export const KatipPanel: React.FC<KatipPanelProps> = ({ compact = false, clientOptions }) => {
  const toast = useToast();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { customers, emanetTypes, addCustomer, addEmanet, addEmanetType } = useData();
  const ownerUid = user?.uid ?? '';
  const workerEnabled = isWorkerCoordinatorEnabled(clientOptions?.baseUrl);
  const sttSupported = useMemo(() => isSpeechRecognitionSupported(), []);
  const ttsSupported = useMemo(() => isSpeechSynthesisSupported(), []);

  const [session, setSession] = useState(() => ({
    ownerUid,
    conversationId: readSavedKatipChat(ownerUid)?.conversationId ?? createKatipConversationId(),
  }));
  const [messages, setMessages] = useState<KatipChatEntry[]>(
    () => readSavedKatipChat(ownerUid)?.messages ?? [],
  );
  const [inputText, setInputText] = useState('');
  const [interimVoiceText, setInterimVoiceText] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [autoSpeak, setAutoSpeak] = useState<boolean>(false);
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const [imageDraft, setImageDraft] = useState<ImageDraftReview | null>(null);
  const [imageUnitOverrideConfirmed, setImageUnitOverrideConfirmed] = useState(false);
  const [isAnalyzingImage, setIsAnalyzingImage] = useState(false);
  const [isSavingImageDraft, setIsSavingImageDraft] = useState(false);

  const voiceSessionRef = useRef<VoiceRecognitionSession | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaChunksRef = useRef<Blob[]>([]);
  const mediaTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const imageSaveLockRef = useRef(false);
  const sendLockRef = useRef(false);
  const resetLockRef = useRef(false);
  const resetOperationRef = useRef(0);
  const actionLockSetRef = useRef<Set<string>>(new Set());
  const sessionRef = useRef(session);
  const sessionVersionRef = useRef(0);

  useEffect(() => {
    if (sessionRef.current.ownerUid === ownerUid) return;
    const savedChat = readSavedKatipChat(ownerUid);
    const nextSession = {
      ownerUid,
      conversationId: savedChat?.conversationId ?? createKatipConversationId(),
    };
    sessionRef.current = nextSession;
    sessionVersionRef.current += 1;
    setSession(nextSession);
    setMessages(savedChat?.messages ?? []);
    setInputText('');
    setVoiceError(null);
    setIsSending(false);
    setIsResetting(false);
    sendLockRef.current = false;
    resetLockRef.current = false;
    resetOperationRef.current += 1;
    actionLockSetRef.current.clear();
    voiceSessionRef.current?.abort();
    if (mediaTimerRef.current) clearTimeout(mediaTimerRef.current);
    if (mediaRecorderRef.current?.state === 'recording') {
      mediaRecorderRef.current.onstop = null;
      mediaRecorderRef.current.stop();
    }
    mediaRecorderRef.current = null;
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
    stopTurkishSpeech();
    setSpeakingMessageId(null);
  }, [ownerUid]);

  useEffect(() => {
    if (!session.ownerUid || session.ownerUid !== ownerUid || typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(
        `${KATIP_CHAT_STORAGE_PREFIX}${session.ownerUid}`,
        JSON.stringify({
          conversationId: session.conversationId,
          messages: messages.slice(-80).map(({ id, role, inputMode, text, createdAt, responseKind }) => ({
            id,
            role,
            inputMode,
            text,
            createdAt,
            responseKind,
          })),
        }),
      );
    } catch {
      // Keep the chat usable if browser storage is full or unavailable.
    }
  }, [session, messages, ownerUid]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, isSending, interimVoiceText]);

  useEffect(() => {
    return () => {
      voiceSessionRef.current?.abort();
      if (mediaTimerRef.current) clearTimeout(mediaTimerRef.current);
      if (mediaRecorderRef.current?.state === 'recording') {
        mediaRecorderRef.current.onstop = null;
        mediaRecorderRef.current.stop();
      }
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
      stopTurkishSpeech();
    };
  }, []);

  const speakAssistantReply = useCallback(
    (entryId: string, text: string) => {
      if (!ttsSupported) return;
      if (speakingMessageId === entryId) {
        stopTurkishSpeech();
        setSpeakingMessageId(null);
        return;
      }
      speakTurkishText(text, {
        onStart: () => setSpeakingMessageId(entryId),
        onEnd: () => setSpeakingMessageId((curr) => (curr === entryId ? null : curr)),
        onError: () => setSpeakingMessageId((curr) => (curr === entryId ? null : curr)),
      });
    },
    [ttsSupported, speakingMessageId],
  );

  const submitCommand = useCallback(
    async (
      rawText: string,
      inputMode: 'text' | 'voice' = 'text',
      retryClientMessageId?: string,
    ) => {
      const text = rawText.trim();
      if (
        !text ||
        sendLockRef.current ||
        resetLockRef.current ||
        actionLockSetRef.current.size > 0
      ) {
        return;
      }

      const requestVersion = sessionVersionRef.current;
      const conversationId = sessionRef.current.conversationId;
      const clientMessageId = retryClientMessageId ?? createKatipMessageId();
      sendLockRef.current = true;
      setVoiceError(null);
      const userEntry: KatipChatEntry = {
        id: `u_${clientMessageId}`,
        role: 'user',
        inputMode,
        text,
        createdAt: new Date().toISOString(),
      };

      setMessages((prev) => {
        const withoutPreviousError = retryClientMessageId
          ? prev.filter((entry) => entry.id !== `e_${clientMessageId}`)
          : prev;
        return retryClientMessageId ? withoutPreviousError : [...withoutPreviousError, userEntry];
      });
      if (inputMode === 'text') {
        setInputText('');
      }
      setIsSending(true);

      try {
        const res = await sendKatipMessage(text, {
          ...clientOptions,
          conversationId,
          clientMessageId,
        });
        if (sessionVersionRef.current !== requestVersion) return;
        const assistantId = `a_${clientMessageId}`;
        const assistantEntry: KatipChatEntry = {
          id: assistantId,
          role: 'assistant',
          text: res.message,
          createdAt: new Date().toISOString(),
          responseKind: res.kind,
          actionId: res.actionId,
          summary: res.summary,
          actionState: res.kind === 'needs_confirmation' && res.actionId ? 'pending' : undefined,
          statementPayload: res.details?.statementPayload,
        };

        setMessages((prev) => [...synchronizeActionStates(prev, res), assistantEntry]);
        if (typeof res.details?.navigateTo === 'string' && res.details.navigateTo.startsWith('/musteriler/')) {
          navigate(res.details.navigateTo);
        }

        if (autoSpeak && ttsSupported) {
          speakTurkishText(res.message, {
            onStart: () => setSpeakingMessageId(assistantId),
            onEnd: () => setSpeakingMessageId((curr) => (curr === assistantId ? null : curr)),
            onError: () => setSpeakingMessageId((curr) => (curr === assistantId ? null : curr)),
          });
        }
      } catch (err) {
        if (sessionVersionRef.current !== requestVersion) return;
        const msg = err instanceof Error ? err.message : 'KÂTİP komut işlenemedi.';
        if (inputMode === 'text') {
          setInputText((curr) => (curr ? curr : text));
        }
        setMessages((prev) => [
          ...prev,
          {
            id: `e_${clientMessageId}`,
            role: 'assistant',
            text: msg,
            createdAt: new Date().toISOString(),
            responseKind: 'error',
            retryClientMessageId: clientMessageId,
            retryText: text,
          },
        ]);
        toast.error('KÂTİP hatası', msg);
      } finally {
        if (sessionVersionRef.current === requestVersion) {
          sendLockRef.current = false;
          setIsSending(false);
        }
      }
    },
    [clientOptions, autoSpeak, ttsSupported, toast, navigate],
  );

  const handleImageSelected = async (file?: File) => {
    if (!file) return;
    if (!workerEnabled) {
      toast.error('Fotoğraf okunamadı', 'Önce KÂTİP Worker bağlantısı kurulmalı.');
      return;
    }
    setIsAnalyzingImage(true);
    setVoiceError(null);
    try {
      const draft = await analyzeKatipLedgerImage(file, {
        ...clientOptions,
        conversationId: sessionRef.current.conversationId,
      });
      const requestedCustomer = foldImageText(draft.customerName);
      const exactCustomer = customers.find((customer) =>
        foldImageText(`${customer.ad} ${customer.soyad}`) === requestedCustomer,
      );
      const similarCustomer = exactCustomer ? undefined : customers.find((customer) =>
        imageNameDistance(`${customer.ad} ${customer.soyad}`, draft.customerName) <= 0.22,
      );
      const rows = draft.items.map((item, index) => {
        const expectedUnit = imageUnitToTracking(item.unit);
        const exactType = emanetTypes.find((type) =>
          foldImageText(type.isim) === foldImageText(item.typeName) &&
          (!expectedUnit || type.takipSekli === expectedUnit),
        );
        const wantedTokens = new Set(foldImageText(item.typeName).split(' ').filter(Boolean));
        const possibleType = exactType ? undefined : emanetTypes.find((type) => {
          if (expectedUnit && type.takipSekli !== expectedUnit) return false;
          const existingTokens = new Set(foldImageText(type.isim).split(' ').filter(Boolean));
          const overlap = [...wantedTokens].filter((token) => existingTokens.has(token)).length;
          return overlap > 0 && overlap / Math.max(1, Math.min(wantedTokens.size, existingTokens.size)) >= 0.5;
        });
        return {
          ...item,
          id: `img_${Date.now().toString(36)}_${index}`,
          typeId: exactType?.id || (!possibleType && expectedUnit ? '__create__' : ''),
          possibleTypeMatch: possibleType?.isim,
          included: true,
        };
      });
      setImageDraft({
        customerName: draft.customerName,
        customerId: exactCustomer?.id || '',
        createCustomer: !exactCustomer && !similarCustomer && Boolean(draft.customerName.trim()),
        newCustomerName: draft.customerName,
        newCustomerPhone: '',
        newCustomerPhonePreference: 'unset',
        similarCustomerName: similarCustomer ? `${similarCustomer.ad} ${similarCustomer.soyad}` : undefined,
        rows,
        notes: draft.notes,
      });
      setImageUnitOverrideConfirmed(false);
      if (!draft.customerName || rows.length === 0) {
        toast.error('Fotoğraf okunamadı', 'Müşteri adı veya emanet kalemi net seçilemedi. Fotoğrafı döndürüp daha yakından çekin.');
      }
    } catch (error) {
      toast.error('Fotoğraf okunamadı', error instanceof Error ? error.message : 'Lütfen daha net bir fotoğraf deneyin.');
    } finally {
      setIsAnalyzingImage(false);
    }
  };

  const updateImageRow = (rowId: string, patch: Partial<ImageDraftRow>) => {
    setImageUnitOverrideConfirmed(false);
    setImageDraft((current) => current ? {
      ...current,
      rows: current.rows.map((row) => row.id === rowId ? { ...row, ...patch } : row),
    } : current);
  };

  const handleSaveImageDraft = async () => {
    if (!imageDraft || imageSaveLockRef.current) return;
    let customer = customers.find((item) => item.id === imageDraft.customerId);
    let newCustomerFields: { ad: string; soyad: string; telefon?: string } | undefined;
    if (!customer && imageDraft.createCustomer) {
      const nameParts = imageDraft.newCustomerName.trim().split(/\s+/).filter(Boolean);
      if (nameParts.length < 2) {
        toast.error('Müşteri adı eksik', 'Yeni müşteri için ad ve soyadı fotoğraf taslağında tamamlayın.');
        return;
      }
      if (imageDraft.newCustomerPhonePreference === 'unset') {
        toast.warning('Telefon tercihinizi belirtin', 'Yeni müşteriye telefon numarası eklemek isteyip istemediğinizi seçin.');
        return;
      }
      if (imageDraft.newCustomerPhonePreference === 'yes' && !imageDraft.newCustomerPhone.trim()) {
        toast.warning('Telefon numarasını yazın', 'Telefon eklemek istediğinizi seçtiniz; devam etmek için numarayı girin veya “Hayır”ı seçin.');
        return;
      }
      const soyad = nameParts.pop()!;
      newCustomerFields = {
        ad: nameParts.join(' '),
        soyad,
        telefon: imageDraft.newCustomerPhonePreference === 'yes' ? imageDraft.newCustomerPhone.trim() : '',
      };
    }
    const selectedRows = imageDraft.rows.filter((row) => row.included);
    if (!customer && !newCustomerFields) {
      toast.error('Müşteri seçin', 'Kayıtlı müşteriyi seçin veya fotoğraftaki adla yeni müşteri oluşturun.');
      return;
    }
    if (!selectedRows.length) {
      toast.error('Kalem seçin', 'Deftere eklenecek en az bir emanet kalemini işaretleyin.');
      return;
    }
    if (selectedRows.some((row) => !Number.isFinite(row.amount) || row.amount <= 0 || !row.typeId)) {
      toast.error('Taslağı tamamlayın', 'İşaretli kalemlerin her biri için geçerli miktar ve kayıtlı tür seçin.');
      return;
    }
    const unitMismatches = selectedRows.flatMap((row) => {
      const type = emanetTypes.find((item) => item.id === row.typeId);
      const imageUnit = imageUnitToTracking(row.unit);
      return type && imageUnit && type.takipSekli !== imageUnit
        ? [`${row.typeName}: fotoğrafta ${imageUnit}, seçtiğiniz türde ${type.takipSekli}`]
        : [];
    });
    if (unitMismatches.length > 0 && !imageUnitOverrideConfirmed) {
      setImageUnitOverrideConfirmed(true);
      toast.warning(
        'Birimler farklı, tekrar kontrol edin',
        `${unitMismatches.join('; ')}. Seçtiğiniz türün birimiyle kaydetmek istiyorsanız aşağıdaki onay düğmesine tekrar basın.`,
      );
      return;
    }
    imageSaveLockRef.current = true;
    setIsSavingImageDraft(true);
    let savedCount = 0;
    const createdTypes = new Map<string, EmanetType>();
    try {
      if (!customer && newCustomerFields) {
        customer = await addCustomer({
          ...newCustomerFields,
          not: 'Fotoğraftan onaylanarak oluşturuldu',
        });
        setImageDraft((current) => current ? {
          ...current,
          customerId: customer!.id,
          createCustomer: false,
          newCustomerPhonePreference: 'no',
        } : current);
      }
      if (!customer) throw new Error('Müşteri oluşturulamadı veya seçili kayıt bulunamadı.');
      for (const row of selectedRows) {
        let type = emanetTypes.find((item) => item.id === row.typeId) ||
          [...createdTypes.values()].find((item) => item.id === row.typeId);
        if (!type && row.typeId === '__create__') {
          const tracking = imageUnitToTracking(row.unit);
          if (!tracking) throw new Error(`${row.typeName} için gram/adet/TL/dolar/euro birimi net değil; kayıt türünü seçin.`);
          const existing = [...emanetTypes, ...createdTypes.values()].find((item) => foldImageText(item.isim) === foldImageText(row.typeName));
          type = existing || await addEmanetType({
            isim: row.typeName,
            takipSekli: tracking,
            sembol: tracking === 'USD' ? '$' : tracking === 'EUR' ? '€' : tracking === 'TL' ? '₺' : tracking === 'adet' ? '🪙' : 'Au',
            renk: '#B38B3F',
            aciklama: 'Fotoğraftan onaylanarak eklenen emanet türü',
          });
          createdTypes.set(foldImageText(row.typeName), type);
          setImageDraft((current) => current ? {
            ...current,
            rows: current.rows.map((item) => item.id === row.id ? { ...item, typeId: type!.id } : item),
          } : current);
        }
        if (!type) throw new Error(`${row.typeName} türü bulunamadı.`);
        await addEmanet({
          musteriId: customer.id,
          turId: type.id,
          islemTipi: 'emanet-birak',
          miktar: Number(row.amount),
          aciklama: [
            'Fotoğraftan onaylı aktarım',
            row.sourceText ? `Okunan bölüm: ${row.sourceText}` : '',
            row.note,
          ].filter(Boolean).join(' · '),
        });
        savedCount += 1;
        setImageDraft((current) => current ? {
          ...current,
          rows: current.rows.map((item) => item.id === row.id ? { ...item, included: false } : item),
        } : current);
      }
      setImageDraft(null);
      setImageUnitOverrideConfirmed(false);
      toast.success('Fotoğraf aktarıldı', `${customer.ad} ${customer.soyad} için ${savedCount} emanet kaydı deftere eklendi.`);
    } catch (error) {
      toast.error('Aktarım durdu', `${savedCount} kayıt eklendi. ${error instanceof Error ? error.message : 'Kalan kayıtlar taslakta duruyor.'}`);
    } finally {
      imageSaveLockRef.current = false;
      setIsSavingImageDraft(false);
    }
  };

  const startMediaRecording = async () => {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setVoiceError('Bu tarayıcı mikrofon kaydını desteklemiyor. Komutunuzu yazabilirsiniz.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
        .find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;
      mediaChunksRef.current = [];
      recorder.ondataavailable = (event) => { if (event.data.size) mediaChunksRef.current.push(event.data); };
      recorder.onerror = () => {
        setVoiceError('Ses kaydı başlatılamadı. Telefon ayarlarında Chrome mikrofon iznini kontrol edin.');
        setIsListening(false);
      };
      recorder.onstop = () => {
        if (mediaTimerRef.current) clearTimeout(mediaTimerRef.current);
        mediaTimerRef.current = null;
        const blob = new Blob(mediaChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
        mediaStreamRef.current = null;
        mediaRecorderRef.current = null;
        setIsListening(false);
        if (!blob.size) {
          setVoiceError('Ses algılanamadı. Mikrofona daha net konuşup tekrar deneyin.');
          return;
        }
        setVoiceError(null);
        setInterimVoiceText('Ses çözümleniyor...');
        void transcribeKatipAudio(blob, { ...clientOptions, conversationId: sessionRef.current.conversationId })
          .then((transcript) => { setInterimVoiceText(''); void submitCommand(transcript, 'voice'); })
          .catch((err) => {
            setInterimVoiceText('');
            setVoiceError(err instanceof Error ? err.message : 'Ses kaydı çözümlenemedi.');
          });
      };
      recorder.start();
      setIsListening(true);
      setVoiceError(null);
      mediaTimerRef.current = setTimeout(() => {
        if (recorder.state === 'recording') recorder.stop();
      }, 15000);
    } catch (err) {
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
      setIsListening(false);
      const name = err instanceof DOMException ? err.name : '';
      setVoiceError(name === 'NotAllowedError'
        ? 'Mikrofon izni kapalı. Samsung Ayarları > Uygulamalar > Chrome > İzinler > Mikrofon bölümünden izin verin.'
        : 'Mikrofon açılamadı. Chrome site ayarlarından mikrofon iznini kontrol edin.');
    }
  };

  const handleToggleMicrophone = () => {
    if (isListening) {
      if (mediaRecorderRef.current) {
        if (mediaTimerRef.current) clearTimeout(mediaTimerRef.current);
        if (mediaRecorderRef.current.state === 'recording') mediaRecorderRef.current.stop();
        return;
      }
      voiceSessionRef.current?.stop();
      voiceSessionRef.current = null;
      setIsListening(false);
      setInterimVoiceText('');
      return;
    }

    stopTurkishSpeech();
    setSpeakingMessageId(null);
    setVoiceError(null);
    setInterimVoiceText('');

    if (!sttSupported) {
      void startMediaRecording();
      return;
    }

    try {
      setIsListening(true);
      voiceSessionRef.current = startTurkishVoiceRecognition({
        onInterim: (interim) => {
          setInterimVoiceText(interim);
        },
        onFinal: (finalText) => {
          setInterimVoiceText('');
          setIsListening(false);
          voiceSessionRef.current = null;
          void submitCommand(finalText, 'voice');
        },
        onError: (errMessage) => {
          setInterimVoiceText('');
          setIsListening(false);
          voiceSessionRef.current = null;
          setVoiceError(errMessage);
          if (/izin|başlatamadı/i.test(errMessage)) void startMediaRecording();
        },
        onEnd: () => {
          setIsListening(false);
          setInterimVoiceText('');
          voiceSessionRef.current = null;
        },
      });
    } catch (err) {
      setIsListening(false);
      setVoiceError(err instanceof Error ? err.message : 'Sesli dinleme başlatılamadı.');
    }
  };

  const handleConfirmAction = async (entry: KatipChatEntry) => {
    if (!entry.actionId || entry.actionState !== 'pending') return;
    if (
      sendLockRef.current ||
      resetLockRef.current ||
      actionLockSetRef.current.has(entry.actionId)
    ) {
      return;
    }
    const requestVersion = sessionVersionRef.current;
    const conversationId = sessionRef.current.conversationId;
    actionLockSetRef.current.add(entry.actionId);

    setMessages((prev) =>
      prev.map((m) => (m.id === entry.id ? { ...m, actionState: 'confirming' } : m)),
    );

    try {
      const res = await confirmKatipAction(entry.actionId, {
        ...clientOptions,
        conversationId,
      });
      if (sessionVersionRef.current !== requestVersion) return;
      setMessages((prev) => synchronizeActionStates(prev, res));
      if (res.ok) {
        toast.success('KÂTİP işlemi tamamlandı', res.message);
        if (autoSpeak && ttsSupported) {
          speakTurkishText(res.message);
        }
      } else {
        toast.warning('İşlem uygulanamadı', res.message);
      }
    } catch (err) {
      if (sessionVersionRef.current !== requestVersion) return;
      const msg = err instanceof Error ? err.message : 'Onay sırasında hata oluştu.';
      setMessages((prev) =>
        prev.map((m) =>
          m.id === entry.id
            ? {
                ...m,
                actionState: 'failed',
                actionResultMessage: msg,
              }
            : m,
        ),
      );
      toast.error('Onay hatası', msg);
    } finally {
      actionLockSetRef.current.delete(entry.actionId);
    }
  };

  const handleCancelAction = async (entry: KatipChatEntry) => {
    if (!entry.actionId || entry.actionState !== 'pending') return;
    if (
      sendLockRef.current ||
      resetLockRef.current ||
      actionLockSetRef.current.has(entry.actionId)
    ) {
      return;
    }
    const requestVersion = sessionVersionRef.current;
    const conversationId = sessionRef.current.conversationId;
    actionLockSetRef.current.add(entry.actionId);

    setMessages((prev) =>
      prev.map((m) => (m.id === entry.id ? { ...m, actionState: 'cancelling' } : m)),
    );

    try {
      const res = await cancelKatipAction(entry.actionId, {
        ...clientOptions,
        conversationId,
      });
      if (sessionVersionRef.current !== requestVersion) return;
      const nextState = resolveKatipCancellationState(res);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === entry.id
            ? {
                ...m,
                actionState: nextState,
                actionResultMessage: res.message || 'İşlem iptal edildi.',
              }
            : m,
        ),
      );
      if (res.ok) {
        toast.info('İşlem iptal edildi', res.message || 'Kayıt oluşturulmadı.');
      } else {
        toast.warning('İptal uygulanamadı', res.message || 'İşlem iptal edilemedi.');
      }
    } catch (err) {
      if (sessionVersionRef.current !== requestVersion) return;
      const msg = err instanceof Error ? err.message : 'İptal sırasında hata oluştu.';
      setMessages((prev) =>
        prev.map((m) =>
          m.id === entry.id
            ? {
                ...m,
                actionState: 'pending',
              }
            : m,
        ),
      );
      toast.error('İptal hatası', msg);
    } finally {
      actionLockSetRef.current.delete(entry.actionId);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitCommand(inputText, 'text');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitCommand(inputText, 'text');
    }
  };

  const handleClearChat = async () => {
    if (resetLockRef.current || sendLockRef.current || actionLockSetRef.current.size > 0) return;
    resetLockRef.current = true;
    const resetOperation = ++resetOperationRef.current;
    setIsResetting(true);
    const requestVersion = sessionVersionRef.current;
    const previousConversationId = sessionRef.current.conversationId;

    try {
      const res = await resetKatipConversation({
        ...clientOptions,
        conversationId: previousConversationId,
      });
      if (!res.ok) throw new Error(res.message);
      if (sessionVersionRef.current !== requestVersion) return;
      const nextSession = {
        ownerUid: sessionRef.current.ownerUid,
        conversationId: createKatipConversationId(),
      };
      sessionRef.current = nextSession;
      sessionVersionRef.current += 1;
      setSession(nextSession);
      stopTurkishSpeech();
      setSpeakingMessageId(null);
      setMessages([]);
      setInputText('');
      setVoiceError(null);
    } catch (err) {
      if (sessionVersionRef.current !== requestVersion) return;
      const msg = err instanceof Error ? err.message : 'Konuşma bağlamı temizlenemedi.';
      toast.error('KÂTİP sıfırlama hatası', msg);
    } finally {
      if (resetOperationRef.current === resetOperation) {
        resetLockRef.current = false;
        setIsResetting(false);
      }
    }
  };

  const statusBadge = !workerEnabled
    ? {
        label: 'Worker Bağlantısı Eksik',
        className:
          'border-[#B38B3F]/40 bg-[#FAF5E9] text-[#8B6924] dark:border-[#C9A45C]/30 dark:bg-[#2A2418] dark:text-[#E5C57B]',
      }
    : isAnalyzingImage
      ? { label: 'Fotoğraf okunuyor', className: 'border-[#B38B3F]/40 bg-[#FAF5E9] text-[#8B6924] dark:border-[#C9A45C]/30 dark:bg-[#2A2418] dark:text-[#E5C57B]' }
      : isSavingImageDraft
        ? { label: 'Kayıtlar ekleniyor', className: 'border-[#B38B3F]/40 bg-[#FAF5E9] text-[#8B6924] dark:border-[#C9A45C]/30 dark:bg-[#2A2418] dark:text-[#E5C57B]' }
    : isListening
      ? {
          label: 'Ses Dinleniyor',
          className:
            'border-[#B91C1C]/35 bg-[#B91C1C]/10 text-[#B91C1C] dark:border-[#F87171]/35 dark:text-[#F87171]',
        }
      : isSending || isResetting
        ? {
            label: isResetting ? 'Temizleniyor' : 'İşleniyor',
            className:
              'border-[#B38B3F]/40 bg-[#FAF5E9] text-[#8B6924] dark:border-[#C9A45C]/30 dark:bg-[#2A2418] dark:text-[#E5C57B]',
          }
        : {
            label: 'Hazır · Onaylı Mod',
            className:
              'border-[#15803D]/30 bg-[#15803D]/10 text-[#15803D] dark:border-[#4ADE80]/30 dark:text-[#4ADE80]',
          };

  const imageUnitMismatches = imageDraft?.rows.filter((row) => row.included).flatMap((row) => {
    const type = emanetTypes.find((item) => item.id === row.typeId);
    const imageUnit = imageUnitToTracking(row.unit);
    return type && imageUnit && type.takipSekli !== imageUnit
      ? [`${row.typeName}: fotoğrafta ${imageUnit}, seçilen türde ${type.takipSekli}`]
      : [];
  }) || [];

  return (
    <div
      className={`flex flex-col rounded-xl border border-[#E5DFD3] bg-[#FFFFFF] dark:border-[#2C2A25] dark:bg-[#181714] ${
        compact ? 'h-full' : 'min-h-[calc(100vh-11rem)]'
      }`}
    >
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#EFEAE0] px-4 py-3 sm:px-5 dark:border-[#2B2924]">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-display text-sm font-bold tracking-tight text-[#1A1917] sm:text-base dark:text-[#F4F0E8]">
              KÂTİP Defter Asistanı
            </h2>
            <span
              className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-semibold ${statusBadge.className}`}
            >
              {statusBadge.label}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-[#6B665D] dark:text-[#A69F93]">
            Yazılı veya sesli Türkçe komutlarla bakiye sorgulayın, onaylı kayıt oluşturun
          </p>
        </div>

        <div className="flex items-center gap-2">
          {ttsSupported && (
            <button
              type="button"
              onClick={() => {
                if (autoSpeak) stopTurkishSpeech();
                setAutoSpeak((v) => !v);
              }}
              aria-pressed={autoSpeak}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                autoSpeak
                  ? 'border-[#B38B3F] bg-[#FAF5E9] text-[#8B6924] dark:border-[#C9A45C] dark:bg-[#2A2418] dark:text-[#E5C57B]'
                  : 'border-[#E5DFD3] text-[#524E46] hover:bg-[#F7F4EE] dark:border-[#302E29] dark:text-[#CFC9BD] dark:hover:bg-[#24231E]'
              }`}
            >
              {autoSpeak ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline">Yanıtları sesli oku</span>
            </button>
          )}

          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => void handleClearChat()}
              disabled={isSending || isResetting}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-[#E5DFD3] px-2.5 py-1.5 text-xs font-medium text-[#524E46] transition-colors hover:bg-[#F7F4EE] disabled:cursor-not-allowed disabled:opacity-50 dark:border-[#302E29] dark:text-[#CFC9BD] dark:hover:bg-[#24231E]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{isResetting ? 'Temizleniyor' : 'Temizle'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Worker URL Missing Notice */}
      {!workerEnabled && (
        <div className="border-b border-[#B38B3F]/30 bg-[#FAF5E9] px-4 py-2.5 text-xs text-[#6B501B] sm:px-5 dark:border-[#C9A45C]/25 dark:bg-[#241E14] dark:text-[#E5C57B]">
          KÂTİP sunucu adresi (<code>VITE_KATIP_WORKER_URL</code>) henüz yapılandırılmadığı için defter komutları sunucuya iletilemez ve doğrudan veritabanı yazımı güvenlik gereği devre dışıdır.
        </div>
      )}

      {/* Conversation Area */}
      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
        {messages.length === 0 ? (
          <div className="flex h-full flex-col justify-between gap-6 py-2">
            <div className="space-y-3">
              <p className="text-sm font-medium text-[#1A1917] dark:text-[#F4F0E8]">
                Örnek komutlardan birini seçin veya alttan kendi komutunuzu yazıp mikrofonla dikte edin:
              </p>
              <div className="grid gap-2 sm:grid-cols-2">
                {SAMPLE_COMMANDS.map((cmd) => (
                  <button
                    key={cmd}
                    type="button"
                    disabled={isSending}
                    onClick={() => void submitCommand(cmd, 'text')}
                    className="rounded-lg border border-[#E5DFD3] bg-[#FAF8F4] px-3.5 py-2.5 text-left text-xs font-medium text-[#1A1917] transition-colors hover:border-[#B38B3F] hover:bg-[#F3EFE6] disabled:opacity-50 dark:border-[#2C2A25] dark:bg-[#1E1D1A] dark:text-[#F4F0E8] dark:hover:border-[#C9A45C] dark:hover:bg-[#262520]"
                  >
                    {cmd}
                  </button>
                ))}
              </div>
            </div>

            <div className="border-t border-[#EFEAE0] pt-3 text-xs text-[#6B665D] dark:border-[#2B2924] dark:text-[#A69F93]">
              Tüm finansal değişiklikler, müşteri veya altın türü işlemleri siz{' '}
              <strong className="font-semibold text-[#1A1917] dark:text-[#F4F0E8]">
                Onayla
              </strong>{' '}
              butonuna basmadan veritabanına yazılmaz.
            </div>
          </div>
        ) : (
          messages.map((entry) => {
            const isUser = entry.role === 'user';
            return (
              <div
                key={entry.id}
                className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[92%] rounded-xl px-4 py-3 text-sm sm:max-w-[82%] ${
                    isUser
                      ? 'bg-[#1A1917] text-[#FAF8F4] dark:bg-[#C9A45C] dark:text-[#1A1917]'
                      : 'border border-[#E5DFD3] bg-[#FAF8F4] text-[#1A1917] dark:border-[#2C2A25] dark:bg-[#1E1D1A] dark:text-[#F4F0E8]'
                  }`}
                >
                  <div className="mb-1 flex items-center justify-between gap-4 text-[11px] opacity-70">
                    <span>
                      {isUser
                        ? entry.inputMode === 'voice'
                          ? 'Siz · Sesli komut'
                          : 'Siz'
                        : 'KÂTİP'}
                    </span>
                    <span className="font-mono-num">
                      {new Date(entry.createdAt).toLocaleTimeString('tr-TR', {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>

                  <div className="whitespace-pre-line leading-relaxed">{entry.text}</div>

                  {entry.responseKind === 'error' &&
                    entry.retryClientMessageId &&
                    entry.retryText && (
                      <button
                        type="button"
                        disabled={isSending || isResetting}
                        onClick={() =>
                          void submitCommand(entry.retryText!, 'text', entry.retryClientMessageId)
                        }
                        className="mt-2 inline-flex min-h-8 items-center rounded-md border border-[#D5CEC0] px-2.5 py-1 text-[11px] font-semibold text-[#524E46] transition-colors hover:bg-[#F3EFE6] disabled:opacity-50 dark:border-[#3A3730] dark:text-[#CFC9BD] dark:hover:bg-[#262520]"
                      >
                        Tekrar dene
                      </button>
                    )}

                  {/* Statement Table (when KÂTİP builds statementPayload) */}
                  {entry.statementPayload && (
                    <StatementCard statement={entry.statementPayload} />
                  )}

                  {/* Confirmation Card & Controls */}
                  {entry.responseKind === 'needs_confirmation' && entry.actionId && (
                    <div className="mt-3 rounded-lg border border-[#B38B3F]/35 bg-white p-3 dark:border-[#C9A45C]/30 dark:bg-[#141311]">
                      {entry.summary && (
                        <div className="mb-2.5 whitespace-pre-line border-b border-[#EFEAE0] pb-2 text-xs font-medium text-[#1A1917] dark:border-[#2B2924] dark:text-[#F4F0E8]">
                          {entry.summary}
                        </div>
                      )}

                      {entry.actionState === 'pending' && (
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleConfirmAction(entry)}
                            className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-[#15803D] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#166534] dark:bg-[#22C55E] dark:text-[#0F1A12] dark:hover:bg-[#16A34A]"
                          >
                            <Check className="h-3.5 w-3.5" />
                            <span>Onayla</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleCancelAction(entry)}
                            className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-[#D5CEC0] bg-white px-3.5 py-1.5 text-xs font-semibold text-[#524E46] transition-colors hover:bg-[#F3EFE6] dark:border-[#3A3730] dark:bg-[#181714] dark:text-[#CFC9BD] dark:hover:bg-[#262520]"
                          >
                            <X className="h-3.5 w-3.5" />
                            <span>Vazgeç</span>
                          </button>
                        </div>
                      )}

                      {(entry.actionState === 'confirming' ||
                        entry.actionState === 'cancelling') && (
                        <p className="text-xs font-medium text-[#6B665D] dark:text-[#A69F93]">
                          {entry.actionState === 'confirming'
                            ? 'İşlem doğrulanıp kaydediliyor...'
                            : 'İşlem iptal ediliyor...'}
                        </p>
                      )}

                      {entry.actionState === 'completed' && (
                        <p className="text-xs font-semibold text-[#15803D] dark:text-[#4ADE80]">
                          Onaylandı: {entry.actionResultMessage || 'Kayıt veritabanına yazıldı.'}
                        </p>
                      )}

                      {entry.actionState === 'cancelled' && (
                        <p className="text-xs font-medium text-[#6B665D] dark:text-[#A69F93]">
                          Vazgeçildi: {entry.actionResultMessage || 'Herhangi bir değişiklik yapılmadı.'}
                        </p>
                      )}

                      {entry.actionState === 'failed' && (
                        <p className="text-xs font-semibold text-[#B91C1C] dark:text-[#F87171]">
                          Reddedildi: {entry.actionResultMessage || 'İşlem tamamlanamadı.'}
                        </p>
                      )}
                    </div>
                  )}

                  {/* Per-message TTS Readout */}
                  {!isUser && ttsSupported && (
                    <div className="mt-2 flex justify-end">
                      <button
                        type="button"
                        onClick={() => speakAssistantReply(entry.id, entry.text)}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-[#6B665D] hover:text-[#1A1917] dark:text-[#A69F93] dark:hover:text-[#F4F0E8]"
                      >
                        {speakingMessageId === entry.id ? (
                          <>
                            <Square className="h-3 w-3" />
                            <span>Durdur</span>
                          </>
                        ) : (
                          <>
                            <Volume2 className="h-3 w-3" />
                            <span>Sesli Oku</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}

        {isSending && (
          <div className="flex justify-start">
            <div className="rounded-xl border border-[#E5DFD3] bg-[#FAF8F4] px-4 py-2.5 text-xs font-medium text-[#6B665D] dark:border-[#2C2A25] dark:bg-[#1E1D1A] dark:text-[#A69F93]">
              KÂTİP defteri kontrol ediyor...
            </div>
          </div>
        )}

        {imageDraft && (
          <section className="rounded-xl border border-[#B38B3F]/40 bg-[#FAF8F4] p-3 sm:p-4 dark:border-[#C9A45C]/30 dark:bg-[#1E1D1A]">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="font-semibold text-[#1A1917] dark:text-[#F4F0E8]">Fotoğraftan okunan emanet taslağı</h3>
                <p className="mt-1 text-xs text-[#6B665D] dark:text-[#A69F93]">Kayıt eklenmeden önce müşteri ve kalemleri kontrol edip düzenleyin.</p>
              </div>
              <button type="button" onClick={() => { setImageDraft(null); setImageUnitOverrideConfirmed(false); }} disabled={isSavingImageDraft} aria-label="Fotoğraf taslağını kapat" className="rounded-md p-1 text-[#6B665D] hover:bg-white dark:hover:bg-[#292721]"><X className="h-4 w-4" /></button>
            </div>
            <label className="mt-3 block text-xs font-semibold text-[#46433D] dark:text-[#CFC9BD]">Müşteri</label>
            <select value={imageDraft.createCustomer ? '__new__' : imageDraft.customerId} onChange={(event) => {
              setImageUnitOverrideConfirmed(false);
              setImageDraft((current) => current ? {
                ...current,
                customerId: event.target.value === '__new__' ? '' : event.target.value,
                createCustomer: event.target.value === '__new__',
                newCustomerPhonePreference: event.target.value === '__new__' ? 'unset' : current.newCustomerPhonePreference,
              } : current);
            }} className="mt-1 min-h-10 w-full rounded-lg border border-[#D5CEC0] bg-white px-3 text-sm dark:border-[#34322C] dark:bg-[#121210] dark:text-[#F4F0E8]">
              <option value="">{imageDraft.similarCustomerName ? `Benzer müşteri bulundu: ${imageDraft.similarCustomerName}` : 'Müşteri seçin'}</option>
              {customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.ad} {customer.soyad}</option>)}
              <option value="__new__">{imageDraft.customerName ? `Yeni müşteri oluştur: ${imageDraft.customerName}` : 'Yeni müşteri oluştur'}</option>
            </select>
            {imageDraft.similarCustomerName && !imageDraft.customerId && !imageDraft.createCustomer && <p className="mt-1 text-xs text-[#8A3B2F] dark:text-[#F2A095]">Fotoğraftaki ada benzeyen kayıt var: {imageDraft.similarCustomerName}. Listeden onu seçin veya yeni müşteri seçeneğini kullanın.</p>}
            {imageDraft.createCustomer && (
              <div className="mt-2 rounded-lg border border-[#E5DFD3] bg-white p-3 dark:border-[#34322C] dark:bg-[#141311]">
                <label className="block text-xs font-semibold text-[#46433D] dark:text-[#CFC9BD]">Fotoğraftan okunan yeni müşteri adı</label>
                <input type="text" value={imageDraft.newCustomerName} onChange={(event) => setImageDraft((current) => current ? { ...current, newCustomerName: event.target.value } : current)} className="mt-1 min-h-10 w-full rounded-lg border border-[#D5CEC0] bg-white px-3 text-sm dark:border-[#34322C] dark:bg-[#121210] dark:text-[#F4F0E8]" placeholder="Ad Soyad" />
                <p className="mt-3 text-xs font-semibold text-[#46433D] dark:text-[#CFC9BD]">Bu müşteriye telefon numarası eklemek ister misiniz?</p>
                <div className="mt-1 flex gap-2">
                  <button type="button" onClick={() => setImageDraft((current) => current ? { ...current, newCustomerPhonePreference: 'yes' } : current)} aria-pressed={imageDraft.newCustomerPhonePreference === 'yes'} className={`min-h-9 rounded-lg border px-4 text-xs font-semibold ${imageDraft.newCustomerPhonePreference === 'yes' ? 'border-[#1A1917] bg-[#1A1917] text-white dark:border-[#C9A45C] dark:bg-[#C9A45C] dark:text-[#1A1917]' : 'border-[#D5CEC0] dark:border-[#34322C] dark:text-[#F4F0E8]'}`}>Evet</button>
                  <button type="button" onClick={() => setImageDraft((current) => current ? { ...current, newCustomerPhonePreference: 'no', newCustomerPhone: '' } : current)} aria-pressed={imageDraft.newCustomerPhonePreference === 'no'} className={`min-h-9 rounded-lg border px-4 text-xs font-semibold ${imageDraft.newCustomerPhonePreference === 'no' ? 'border-[#1A1917] bg-[#1A1917] text-white dark:border-[#C9A45C] dark:bg-[#C9A45C] dark:text-[#1A1917]' : 'border-[#D5CEC0] dark:border-[#34322C] dark:text-[#F4F0E8]'}`}>Hayır</button>
                </div>
                {imageDraft.newCustomerPhonePreference === 'yes' && <input type="tel" value={imageDraft.newCustomerPhone} onChange={(event) => setImageDraft((current) => current ? { ...current, newCustomerPhone: event.target.value } : current)} className="mt-2 min-h-10 w-full rounded-lg border border-[#D5CEC0] bg-white px-3 text-sm dark:border-[#34322C] dark:bg-[#121210] dark:text-[#F4F0E8]" placeholder="Telefon numarası" autoComplete="tel" />}
              </div>
            )}
            <div className="mt-3 space-y-2">
              {imageDraft.rows.map((row) => (
                <div key={row.id} className={`rounded-lg border p-2.5 ${row.included ? 'border-[#E5DFD3] bg-white dark:border-[#34322C] dark:bg-[#141311]' : 'border-[#E5DFD3]/50 bg-[#F3EFE6]/60 opacity-60 dark:border-[#34322C]/50 dark:bg-[#121210]'}`}>
                  <div className="flex items-center gap-2">
                    <input type="checkbox" checked={row.included} disabled={isSavingImageDraft} onChange={(event) => updateImageRow(row.id, { included: event.target.checked })} aria-label={`${row.typeName} kalemini aktar`} />
                    <span className="min-w-0 flex-1 text-xs text-[#6B665D] dark:text-[#A69F93]">{row.sourceText || row.typeName}{row.confidence < 0.75 ? ' · Okuma belirsiz, kontrol edin' : ''}</span>
                    <button type="button" disabled={isSavingImageDraft} onClick={() => setImageDraft((current) => current ? { ...current, rows: current.rows.filter((item) => item.id !== row.id) } : current)} aria-label="Kalemi kaldır" className="rounded p-1 text-[#6B665D] hover:text-[#B91C1C]"><Trash2 className="h-3.5 w-3.5" /></button>
                  </div>
                  <div className="mt-2 grid grid-cols-[minmax(0,1fr)_7rem] gap-2">
                    <select value={row.typeId} disabled={isSavingImageDraft} onChange={(event) => updateImageRow(row.id, { typeId: event.target.value })} aria-label="Emanet türü" className="min-h-10 min-w-0 rounded-lg border border-[#D5CEC0] bg-white px-2 text-xs dark:border-[#34322C] dark:bg-[#121210] dark:text-[#F4F0E8]">
                      <option value="">Tür seçin</option>
                      {emanetTypes.map((type) => <option key={type.id} value={type.id}>{type.isim} · {type.takipSekli}</option>)}
                      {imageUnitToTracking(row.unit) && <option value="__create__">Yeni tür oluştur: {row.typeName} ({imageUnitToTracking(row.unit)})</option>}
                    </select>
                    <input type="number" min="0.000001" step="any" value={row.amount} disabled={isSavingImageDraft} onChange={(event) => updateImageRow(row.id, { amount: Number(event.target.value) })} aria-label="Miktar" className="min-h-10 w-full rounded-lg border border-[#D5CEC0] bg-white px-2 text-sm dark:border-[#34322C] dark:bg-[#121210] dark:text-[#F4F0E8]" />
                  </div>
                  {row.possibleTypeMatch && emanetTypes.find((type) => type.isim === row.possibleTypeMatch)?.id !== row.typeId && <p className="mt-1 text-[11px] text-[#8A3B2F] dark:text-[#F2A095]">Benzer kayıtlı tür var: {row.possibleTypeMatch}. Yeni tür oluşturmadan önce listeden seçin.</p>}
                  {row.note && <p className="mt-1 text-[11px] text-[#6B665D] dark:text-[#A69F93]">Not: {row.note}</p>}
                </div>
              ))}
            </div>
            {imageDraft.notes.length > 0 && <p className="mt-3 rounded-lg bg-[#FFF7E6] p-2 text-xs text-[#795B20] dark:bg-[#2A2418] dark:text-[#E5C57B]">Kontrol: {imageDraft.notes.join(' · ')}</p>}
            {imageUnitMismatches.length > 0 && <p className="mt-3 rounded-lg border border-[#B91C1C]/30 bg-[#FEF2F2] p-2 text-xs text-[#8A3B2F] dark:bg-[#2B1816] dark:text-[#F2A095]">Birim farkı: {imageUnitMismatches.join(' · ')}. İsterseniz tür seçimini değiştirin; seçiminizde kalırsanız önce farkı tekrar onaylamanız istenecek.</p>}
            <p className="mt-3 text-xs font-medium text-[#8A3B2F] dark:text-[#F2A095]">Onay, işaretli kalemleri yeni emanet girişi olarak kaydeder. Var olan bakiyeye eklenip eklenmediğini kontrol edin.</p>
            <button type="button" onClick={() => void handleSaveImageDraft()} disabled={isSavingImageDraft || !imageDraft.rows.some((row) => row.included)} className="mt-3 min-h-11 w-full rounded-lg bg-[#1A1917] px-4 text-sm font-semibold text-white disabled:opacity-50 dark:bg-[#C9A45C] dark:text-[#1A1917]">{isSavingImageDraft ? 'Onaylı kayıtlar ekleniyor…' : imageUnitMismatches.length > 0 ? imageUnitOverrideConfirmed ? 'Seçtiğim birimle kaydet' : 'Birim farkını kontrol et' : 'Onayla ve deftere ekle'}</button>
          </section>
        )}

        <div ref={threadEndRef} />
      </div>

      {/* Live Voice Transcript / Voice Fallback Alerts */}
      {(isListening || interimVoiceText || voiceError) && (
        <div className="border-t border-[#EFEAE0] bg-[#FAF8F4] px-4 py-2 text-xs sm:px-5 dark:border-[#2B2924] dark:bg-[#141311]">
          {isListening && (
            <p className="font-medium text-[#8B6924] dark:text-[#D1AF68]">
              {mediaRecorderRef.current
                ? 'Ses kaydediliyor... Bitince mikrofon düğmesine dokunun.'
                : `Türkçe ses dinleniyor... ${interimVoiceText ? `“${interimVoiceText}”` : 'Konuşabilirsiniz.'}`}
            </p>
          )}
          {voiceError && (
            <p className="font-medium text-[#B91C1C] dark:text-[#F87171]">{voiceError}</p>
          )}
        </div>
      )}

      {/* Command Input Form */}
      <form
        onSubmit={handleFormSubmit}
        className="border-t border-[#EFEAE0] p-3 sm:p-4 dark:border-[#2B2924]"
      >
        <div className="flex items-end gap-2">
          <input ref={imageInputRef} type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif" className="hidden" onChange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; void handleImageSelected(file); }} />
          <button type="button" onClick={() => imageInputRef.current?.click()} disabled={isAnalyzingImage || isSavingImageDraft || !workerEnabled} aria-label="Emanet defteri fotoğrafı yükle" title="Emanet defteri fotoğrafı oku" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-[#D5CEC0] bg-[#FAF8F4] text-[#1A1917] disabled:opacity-50 dark:border-[#34322C] dark:bg-[#23221E] dark:text-[#F4F0E8]">
            {isAnalyzingImage ? <span className="text-xs">…</span> : <ImagePlus className="h-4 w-4" />}
          </button>
          <button
            type="button"
            onClick={handleToggleMicrophone}
            aria-label={isListening ? 'Sesli dinlemeyi durdur' : 'Sesli komut ver'}
            title={
              sttSupported
                ? isListening
                  ? 'Dinlemeyi durdur veya kaydı gönder'
                  : 'Türkçe sesli komut ver'
                : isListening ? 'Kaydı gönder' : 'Mikrofonla sesli komut ver'
            }
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border transition-colors ${
              isListening
                ? 'border-[#B91C1C] bg-[#B91C1C] text-white dark:border-[#EF4444] dark:bg-[#EF4444]'
                : 'border-[#D5CEC0] bg-[#FAF8F4] text-[#1A1917] hover:border-[#B38B3F] dark:border-[#34322C] dark:bg-[#23221E] dark:text-[#F4F0E8]'
            }`}
          >
            {isListening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
          </button>

          <textarea
            rows={1}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isSending}
            placeholder="Örn: Ahmet'e 25 gram has altın emanet ekle..."
            className="max-h-32 min-h-11 flex-1 resize-none rounded-lg border border-[#D5CEC0] bg-[#FAF8F4] px-3.5 py-2.5 text-sm text-[#1A1917] placeholder:text-[#8A8479] focus:border-[#B38B3F] focus:outline-none dark:border-[#34322C] dark:bg-[#121210] dark:text-[#F4F0E8] dark:placeholder:text-[#6E695F] dark:focus:border-[#C9A45C]"
          />

          <button
            type="submit"
            disabled={isSending || !inputText.trim()}
            aria-label="Komutu gönder"
            className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-lg bg-[#1A1917] px-4 text-sm font-semibold text-[#FAF8F4] transition-colors hover:bg-[#2E2C28] disabled:cursor-not-allowed disabled:opacity-45 dark:bg-[#C9A45C] dark:text-[#1A1917] dark:hover:bg-[#D6B46F]"
          >
            <Send className="h-4 w-4" />
            <span className="hidden sm:inline">Gönder</span>
          </button>
        </div>
      </form>
    </div>
  );
};

const StatementCard: React.FC<{ statement: KatipStatementPayload }> = ({ statement }) => {
  const fullName = `${statement.customer.ad} ${statement.customer.soyad}`.trim();

  return (
    <div className="mt-3 rounded-lg border border-[#E5DFD3] bg-white p-3 text-xs dark:border-[#2C2A25] dark:bg-[#141311]">
      <div className="mb-2 flex items-center justify-between gap-2 border-b border-[#EFEAE0] pb-2 dark:border-[#2B2924]">
        <div>
          <p className="font-display font-bold text-[#1A1917] dark:text-[#F4F0E8]">
            {fullName} — Hesap Ekstresi
          </p>
          <p className="text-[11px] text-[#6B665D] dark:text-[#A69F93]">
            Düzenlenme: {formatDate(statement.generatedAt)}
          </p>
        </div>
        <button
          type="button"
          onClick={() => window.print()}
          className="inline-flex items-center gap-1 rounded-md border border-[#E5DFD3] px-2 py-1 text-[11px] font-medium text-[#524E46] hover:bg-[#FAF8F4] print:hidden dark:border-[#302E29] dark:text-[#CFC9BD] dark:hover:bg-[#1E1D1A]"
        >
          <Printer className="h-3 w-3" />
          <span>Yazdır</span>
        </button>
      </div>

      {statement.balancesByType.length > 0 && (
        <div className="mb-3 grid gap-1.5 sm:grid-cols-2">
          {statement.balancesByType.map((b) => (
            <div
              key={b.turId}
              className="rounded-md border border-[#EFEAE0] bg-[#FAF8F4] px-2.5 py-2 dark:border-[#2B2924] dark:bg-[#1B1A17]"
            >
              <div className="font-semibold text-[#1A1917] dark:text-[#F4F0E8]">{b.turIsmi}</div>
              <div className="font-mono-num mt-0.5 text-[11px] text-[#524E46] dark:text-[#B5AEA2]">
                Emanet: {formatMiktarWithBirim(b.emanet, b.takipSekli)} · Borç:{' '}
                {formatMiktarWithBirim(b.borc, b.takipSekli)} · Net:{' '}
                {formatNetBakiye(b.net, { takipSekli: b.takipSekli })}
              </div>
            </div>
          ))}
        </div>
      )}

      {statement.rows.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[11px]">
            <thead>
              <tr className="border-b border-[#EFEAE0] text-[#6B665D] dark:border-[#2B2924] dark:text-[#A69F93]">
                <th className="py-1.5 pr-2 font-medium">Tarih</th>
                <th className="py-1.5 pr-2 font-medium">İşlem</th>
                <th className="py-1.5 pr-2 font-medium">Tür</th>
                <th className="py-1.5 text-right font-medium">Miktar</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#F3EFE6] dark:divide-[#262520]">
              {statement.rows.slice(0, 12).map((row) => {
                const label =
                  row.islemTipi === 'emanet-birak'
                    ? 'Emanet Giriş'
                    : row.islemTipi === 'emanet-al'
                      ? 'Emanet İade'
                      : row.islemTipi === 'borc-ver'
                        ? 'Borç Verme'
                        : 'Borç Ödeme';
                return (
                  <tr key={row.id}>
                    <td className="font-mono-num py-1.5 pr-2 whitespace-nowrap">
                      {formatDate(row.tarih)}
                    </td>
                    <td className="py-1.5 pr-2">{label}</td>
                    <td className="py-1.5 pr-2">{row.turIsmi}</td>
                    <td className="font-mono-num py-1.5 text-right font-semibold whitespace-nowrap">
                      {formatMiktarWithBirim(row.miktar, row.takipSekli)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-[11px] text-[#6B665D] dark:text-[#A69F93]">
          Bu dönem için hareket kaydı bulunmuyor.
        </p>
      )}
    </div>
  );
};
