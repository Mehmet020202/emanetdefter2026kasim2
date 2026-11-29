import { AuthVerificationError } from './firebaseAuth';
import { GeminiClientError } from './geminiClient';
import { RtdbRestError } from './rtdbRestClient';
import { TelegramClientError } from './telegramHandler';

export const KATIP_GENERIC_ERROR_MESSAGE =
  'İşlem şu anda tamamlanamadı. Lütfen biraz sonra tekrar deneyin.';
export const KATIP_CONFIGURATION_ERROR_MESSAGE = 'Sunucu yapılandırması doğrulanamadı.';

export class KatipPublicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KatipPublicError';
  }
}

/**
 * Converts internal failures to messages that are safe for browser and Telegram clients.
 * Only explicitly public, already-sanitized error types retain their original message.
 */
export function getSafeKatipErrorMessage(
  error: unknown,
  fallback = KATIP_GENERIC_ERROR_MESSAGE,
): string {
  if (
    error instanceof KatipPublicError ||
    error instanceof GeminiClientError ||
    error instanceof RtdbRestError ||
    error instanceof TelegramClientError
  ) {
    return error.message;
  }
  if (error instanceof AuthVerificationError) {
    return error.statusCode >= 500 ? KATIP_CONFIGURATION_ERROR_MESSAGE : error.message;
  }
  return fallback;
}
