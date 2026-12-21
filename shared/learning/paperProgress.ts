export interface PaperResumeTarget {
  attemptId: string;
  paperVersion: string;
  itemId: string;
  type: string;
  printedNo: number | null;
  materialId: string | null;
  segmentId: string | null;
  updatedAt: string;
  label: string;
}

export interface PaperProgressSummary {
  paperId: string;
  totalItems: number;
  answeredItems: number;
  completionPct: number;
  mistakeCount: number;
  submittedExamCount: number;
  status: 'not_started' | 'in_progress' | 'completed';
  lastActivity: PaperResumeTarget | null;
}

export interface PaperProgressResponse {
  papers: PaperProgressSummary[];
}
