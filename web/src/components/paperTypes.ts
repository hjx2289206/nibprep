export interface PaperLassoSelection {
  kind: 'word' | 'sentence' | 'option';
  anchorBlockId: string;
  itemId?: string;
  optionKey?: string;
  text: string;
  sentenceId?: string;
  paragraphId?: string;
  cueId?: string;
}
