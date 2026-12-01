export interface BrowserSpeechRecognitionResultEvent {
  resultIndex: number;
  results: ArrayLike<{
    isFinal: boolean;
    0: {
      transcript: string;
      confidence?: number;
    };
  }>;
}

export interface BrowserSpeechRecognitionErrorEvent {
  error: string;
  message?: string;
}

export interface BrowserSpeechRecognitionInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives?: number;
  onresult: ((event: BrowserSpeechRecognitionResultEvent) => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

export type BrowserSpeechRecognitionConstructor = new () => BrowserSpeechRecognitionInstance;

interface WindowWithSpeech {
  SpeechRecognition?: BrowserSpeechRecognitionConstructor;
  webkitSpeechRecognition?: BrowserSpeechRecognitionConstructor;
  speechSynthesis?: SpeechSynthesis;
}

function getSpeechGlobal(): WindowWithSpeech {
  if (typeof window === 'undefined') return {};
  return window as unknown as WindowWithSpeech;
}

export function getSpeechRecognitionConstructor(
  target: WindowWithSpeech = getSpeechGlobal(),
): BrowserSpeechRecognitionConstructor | null {
  return target.SpeechRecognition || target.webkitSpeechRecognition || null;
}

export function isSpeechRecognitionSupported(target?: WindowWithSpeech): boolean {
  return Boolean(getSpeechRecognitionConstructor(target));
}

export function isSpeechSynthesisSupported(target: WindowWithSpeech = getSpeechGlobal()): boolean {
  return Boolean(target.speechSynthesis && typeof SpeechSynthesisUtterance !== 'undefined');
}

export function mapSpeechErrorToTurkish(errorCode: string): string {
  switch (errorCode) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Tarayıcı ses tanımayı başlatamadı. Site mikrofon iznini, güvenli HTTPS bağlantısını ve mobil tarayıcının ses tanıma desteğini kontrol edin.';
    case 'no-speech':
      return 'Ses algılanamadı. Lütfen mikrofona daha net konuşun ve tekrar deneyin.';
    case 'audio-capture':
      return 'Mikrofon cihazı bulunamadı veya şu anda başka bir uygulama tarafından kullanılıyor.';
    case 'network':
      return 'Ses tanıma servisi için ağ bağlantısı sağlanamadı.';
    case 'language-not-supported':
      return 'Cihazınızda Türkçe ses tanıma dili etkin değil. Komutlarınızı yazılı olarak girebilirsiniz.';
    case 'aborted':
      return 'Sesli dinleme durduruldu.';
    default:
      return 'Ses komutu algılanırken bir hata oluştu. Lütfen yazılı giriş veya tekrar deneme yapın.';
  }
}

export interface VoiceRecognitionSession {
  stop: () => void;
  abort: () => void;
}

export function startTurkishVoiceRecognition(
  callbacks: {
    onInterim?: (text: string) => void;
    onFinal: (text: string) => void;
    onError: (message: string) => void;
    onEnd?: () => void;
  },
  customConstructor?: BrowserSpeechRecognitionConstructor | null,
): VoiceRecognitionSession {
  const Ctor =
    customConstructor !== undefined ? customConstructor : getSpeechRecognitionConstructor();

  if (!Ctor) {
    throw new Error(
      'Bu tarayıcı Türkçe ses tanıma özelliğini (Web Speech API) desteklemiyor. Komutlarınızı yazılı olarak girebilirsiniz.',
    );
  }

  const recognition = new Ctor();
  recognition.lang = 'tr-TR';
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  let finalizedText = '';
  let lastInterimText = '';
  let deliveredFinal = false;
  let hadError = false;
  let intentionallyStopped = false;
  let aborted = false;
  let ended = false;

  recognition.onresult = (event) => {
    if (ended || deliveredFinal || aborted) return;
    let interim = '';
    const nextFinalParts: string[] = [];
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      const transcript = (result?.[0]?.transcript || '').trim();
      if (!transcript) continue;
      if (result?.isFinal) {
        nextFinalParts.push(transcript);
      } else {
        interim = `${interim} ${transcript}`.trim();
      }
    }

    if (nextFinalParts.length > 0) {
      finalizedText = `${finalizedText} ${nextFinalParts.join(' ')}`.trim();
      lastInterimText = '';
    } else if (interim) {
      lastInterimText = `${finalizedText} ${interim}`.trim();
      callbacks.onInterim?.(lastInterimText);
    }

    if (finalizedText && !deliveredFinal) {
      deliveredFinal = true;
      callbacks.onFinal(finalizedText);
    }
  };

  recognition.onerror = (event) => {
    if (ended || aborted) return;
    if (intentionallyStopped && event.error === 'aborted') {
      return;
    }
    hadError = true;
    callbacks.onError(mapSpeechErrorToTurkish(event.error));
  };

  recognition.onend = () => {
    if (ended) return;
    ended = true;
    const candidate =
      finalizedText || (!hadError && intentionallyStopped && !aborted ? lastInterimText : '');
    if (candidate && !deliveredFinal) {
      deliveredFinal = true;
      callbacks.onFinal(candidate);
    }
    callbacks.onEnd?.();
  };

  recognition.start();

  return {
    stop: () => {
      intentionallyStopped = true;
      try {
        recognition.stop();
      } catch {
        // Ignore stop errors if session already ended
      }
    },
    abort: () => {
      aborted = true;
      intentionallyStopped = true;
      try {
        if (recognition.abort) recognition.abort();
        else recognition.stop();
      } catch {
        // Ignore abort errors
      }
    },
  };
}

export function stopTurkishSpeech(target: WindowWithSpeech = getSpeechGlobal()): void {
  if (!target.speechSynthesis) return;
  target.speechSynthesis.cancel();
}

export function speakTurkishText(
  rawText: string,
  callbacks?: {
    onStart?: () => void;
    onEnd?: () => void;
    onError?: () => void;
  },
  target: WindowWithSpeech = getSpeechGlobal(),
): boolean {
  if (!isSpeechSynthesisSupported(target)) {
    return false;
  }

  const cleanText = rawText
    .replace(/[•✅⚠️❌]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanText) return false;

  const synthesis = target.speechSynthesis!;
  synthesis.cancel();

  const utterance = new SpeechSynthesisUtterance(cleanText);
  utterance.lang = 'tr-TR';
  utterance.rate = 1;

  const voices = typeof synthesis.getVoices === 'function' ? synthesis.getVoices() : [];
  const turkishVoice =
    voices.find((v) => v.lang.toLowerCase() === 'tr-tr') ||
    voices.find((v) => v.lang.toLowerCase().startsWith('tr'));
  if (turkishVoice) {
    utterance.voice = turkishVoice;
  }

  utterance.onstart = () => callbacks?.onStart?.();
  utterance.onend = () => callbacks?.onEnd?.();
  utterance.onerror = () => callbacks?.onError?.();

  synthesis.speak(utterance);
  return true;
}
