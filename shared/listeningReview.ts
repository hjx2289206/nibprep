export interface TimeRange {
  startMs: number;
  endMs: number;
}
export interface ReviewCue extends TimeRange {
  id: string;
  kind: 'direction' | 'utterance' | 'question' | 'silence';
  text: string;
  evidenceFor: number[];
}
export interface ReviewSegment extends TimeRange {
  id: string;
  verified: boolean;
  blocked: boolean;
  cues: ReviewCue[];
}
export interface ListeningReview {
  revision: string;
  durationMs: number;
  candidateMs: number | null;
  stopMs: number | null;
  segments: ReviewSegment[];
  history: { date: string; editor: string; reason: string }[];
}

export function validIntervals(rows: TimeRange[], start: number, end: number) {
  return (
    rows.length > 0 &&
    rows.every(
      (r, i) =>
        Number.isInteger(r.startMs) &&
        Number.isInteger(r.endMs) &&
        r.startMs >= (i ? rows[i - 1].endMs : start) &&
        r.endMs > r.startMs &&
        r.endMs <= end,
    )
  );
}
