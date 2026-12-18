import { legacyCardToUiDocument, type InkUiDocument } from '@shared/ai/uiDocument';
import type { AiTeachingCard } from '../../api/ai';

/**
 * Adapter for persisted legacy `cards_json` entries. Every historical card is
 * projected through the same whitelist + InkUiRenderer pipeline as workspace
 * blocks, so the retired static card components never render again.
 */
export function legacyCardDocument(
  card: AiTeachingCard,
  options: { id?: string; title?: string } = {},
): InkUiDocument | null {
  return legacyCardToUiDocument(card, {
    docId: options.id ?? `legacy_card_${card.type}`,
    title: options.title ?? 'AI 教学卡片',
    kind: 'inline_message',
  });
}
