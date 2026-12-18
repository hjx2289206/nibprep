import {
  UI_COMPONENTS,
  collectReferencedItemIds,
  sanitizeUiDocument,
  type InkUiDocument,
  type UiNode,
  type UiProvenance,
} from '../../../shared/ai/uiDocument.js';

export const WORKSPACE_KINDS = [
  'drill_session',
  'sentence_anatomy',
  'listening_dictation',
  'vocab_studio',
  'writing_workshop',
  'analytics_report',
  'interactive_tool',
] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

export const WORKSPACE_PROVENANCE_KINDS: readonly UiProvenance[] = [
  'official_verbatim',
  'human_reviewed_guidance',
  'system_draft_guidance',
  'ai_generated',
];

export interface WorkspaceComposeInput {
  workspaceId?: string;
  kind?: WorkspaceKind;
  title?: string;
  intent?: string;
  params?: Record<string, unknown>;
  mode?: 'intent' | 'blocks';
  blocks?: unknown[];
  doc?: unknown;
  referencedItemIds?: string[];
  provenanceKind?: UiProvenance;
  docId?: string;
  userId?: string;
}

export interface CompiledWorkspaceDoc {
  doc: InkUiDocument;
  warnings: string[];
  sanitized: boolean;
  referencedItemIds: string[];
  title: string;
  kind: WorkspaceKind;
  provenanceKind: UiProvenance;
}

const KIND_BY_INTENT: Record<string, WorkspaceKind> = {
  drill: 'drill_session',
  mini_drill: 'drill_session',
  choice_drill: 'drill_session',
  drill_session: 'drill_session',
  compare_option_evidence: 'drill_session',
  evidence_contrast: 'drill_session',
  mistake_diagnosis: 'drill_session',
  sentence_anatomy: 'sentence_anatomy',
  listening: 'listening_dictation',
  listening_dictation: 'listening_dictation',
  cue_loop: 'listening_dictation',
  dictation: 'listening_dictation',
  vocab: 'vocab_studio',
  vocab_contrast: 'vocab_studio',
  vocab_matrix: 'vocab_studio',
  vocab_studio: 'vocab_studio',
  writing: 'writing_workshop',
  writing_review: 'writing_workshop',
  writing_diff: 'writing_workshop',
  study_plan: 'drill_session',
  study_plan_draft: 'drill_session',
  skill_trend: 'analytics_report',
  analytics_report: 'analytics_report',
  report: 'analytics_report',
  interactive_tool: 'interactive_tool',
  drag_reorder: 'interactive_tool',
  pair_match: 'interactive_tool',
  cloze_input: 'interactive_tool',
};

const DEFAULT_TITLE_BY_KIND: Record<WorkspaceKind, string> = {
  drill_session: '专项训练工作区',
  sentence_anatomy: '长难句拆解工作区',
  listening_dictation: '精听听写工作区',
  vocab_studio: '词汇辨析工作区',
  writing_workshop: '写作修改工作区',
  analytics_report: '学习分析报告',
  interactive_tool: '互动练习工作区',
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function normalizeIntent(intent: string | undefined): string {
  return (intent ?? '').trim().toLowerCase();
}

const INTENT_BY_KIND: Record<WorkspaceKind, string> = {
  drill_session: 'drill',
  sentence_anatomy: 'sentence_anatomy',
  listening_dictation: 'listening_dictation',
  vocab_studio: 'vocab_studio',
  writing_workshop: 'writing_diff',
  analytics_report: 'analytics_report',
  interactive_tool: 'interactive_tool',
};

const COMPONENT_ALIASES: Record<string, string> = {
  MetricBarBlock: 'MetricBar',
  DataTableBlock: 'DataTable',
  ActionBarBlock: 'ActionBar',
  micro_drill: 'ChoiceDrillBlock',
  choice_drill: 'ChoiceDrillBlock',
  drill: 'ChoiceDrillBlock',
  quiz: 'ChoiceDrillBlock',
  question: 'ChoiceDrillBlock',
  choice: 'ChoiceDrillBlock',
  paraphrase: 'ParaphraseTableBlock',
  paraphrase_table: 'ParaphraseTableBlock',
  vocab: 'VocabStudioBlock',
  vocab_matrix: 'VocabStudioBlock',
  vocab_studio: 'VocabStudioBlock',
  flashcard: 'VocabStudioBlock',
  writing_diff: 'WritingDiffBlock',
  writing_review: 'WritingDiffBlock',
  syntax_tree: 'SyntaxTreeBlock',
  sentence_anatomy: 'SyntaxTreeBlock',
  audio: 'CueAudioBlock',
  audio_loop: 'CueAudioBlock',
  cue_audio: 'CueAudioBlock',
  study_plan: 'StudyPlanBlock',
  plan: 'StudyPlanBlock',
  cloze: 'ClozeInputBlock',
  dictation: 'ClozeInputBlock',
  reorder: 'DragReorderBlock',
  drag_reorder: 'DragReorderBlock',
  pair_match: 'PairMatchBlock',
  matching: 'PairMatchBlock',
  passage_quote: 'PassageQuoteBlock',
  quote: 'PassageQuoteBlock',
  evidence: 'PassageQuoteBlock',
  metric_bar: 'MetricBar',
  data_table: 'DataTable',
  action_bar: 'ActionBar',
};

const MARKDOWN_ALIAS_TYPES = new Set([
  'header',
  'intro',
  'summary',
  'diagnosis',
  'checklist',
  'bullet_list',
  'points',
  'note',
  'tip',
  'markdown',
  'text',
  'callout',
]);

function normalizeOptionItems(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((entry, idx) => {
    if (typeof entry === 'string') {
      const m = entry.trim().match(/^([A-D])\s*[.、:：)\]]\s*(.+)$/);
      if (m) return { key: m[1], text: m[2].trim() };
      const fallbackKey = (['A', 'B', 'C', 'D'] as const)[idx];
      if (fallbackKey) return { key: fallbackKey, text: entry.trim() };
    }
    return entry;
  });
}

function formatSemanticMarkdownBlock(obj: Record<string, unknown>): string {
  const parts: string[] = [];
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : '';
  const subtitle = typeof obj.subtitle === 'string' && obj.subtitle.trim() ? obj.subtitle.trim() : '';
  const markdown =
    typeof obj.markdown === 'string' && obj.markdown.trim()
      ? obj.markdown.trim()
      : typeof obj.content === 'string' && obj.content.trim()
        ? obj.content.trim()
        : typeof obj.text === 'string' && obj.text.trim()
          ? obj.text.trim()
          : '';
  if (title) parts.push(`### ${title}`);
  if (subtitle) parts.push(subtitle);
  if (markdown) parts.push(markdown);
  if (Array.isArray(obj.items) && obj.items.length > 0) {
    const bullets = obj.items
      .slice(0, 20)
      .map((raw) => {
        if (typeof raw === 'string') return `- ${raw}`;
        const item = asRecord(raw);
        const label = typeof item.label === 'string' ? item.label.trim() : typeof item.title === 'string' ? item.title.trim() : '';
        const detail =
          typeof item.detail === 'string'
            ? item.detail.trim()
            : typeof item.description === 'string'
              ? item.description.trim()
              : typeof item.text === 'string'
                ? item.text.trim()
                : '';
        if (label && detail) return `- **${label}**：${detail}`;
        return label || detail ? `- ${label || detail}` : '';
      })
      .filter(Boolean);
    if (bullets.length > 0) parts.push(bullets.join('\n'));
  }
  if (typeof obj.note === 'string' && obj.note.trim()) parts.push(obj.note.trim());
  return parts.join('\n\n') || title || '学习说明';
}

function normalizeRawBlock(raw: unknown, index: number): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const rawComp = typeof obj.component === 'string' ? obj.component.trim() : '';
  const rawType = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
  const nodeId =
    typeof obj.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(obj.id)
      ? obj.id
      : `b${index + 1}`;

  // Preserve explicit component nodes, fixing only *Block suffix aliases and missing props wrapper.
  if (rawComp) {
    const mappedComp = COMPONENT_ALIASES[rawComp] ?? rawComp;
    const hasPropsObj = obj.props && typeof obj.props === 'object' && !Array.isArray(obj.props);
    if (hasPropsObj) {
      return mappedComp === rawComp ? raw : { ...obj, component: mappedComp };
    }
    const { id: _id, component: _c, provenance: _p, visibleWhen: _v, bindings: _b, events: _e, children: _ch, ...rest } = obj;
    return {
      ...obj,
      id: nodeId,
      component: mappedComp,
      props: rest,
    };
  }

  if (!rawType) return raw;

  if (MARKDOWN_ALIAS_TYPES.has(rawType)) {
    const source = obj.props && typeof obj.props === 'object' && !Array.isArray(obj.props)
      ? { ...obj, ...(obj.props as Record<string, unknown>) }
      : obj;
    return {
      id: nodeId,
      component: 'MarkdownBlock',
      provenance: obj.provenance ?? 'ai_generated',
      props: { markdown: formatSemanticMarkdownBlock(source) },
    };
  }

  const mapped = COMPONENT_ALIASES[rawType];
  if (!mapped) return raw;

  const baseProps =
    obj.props && typeof obj.props === 'object' && !Array.isArray(obj.props)
      ? { ...(obj.props as Record<string, unknown>) }
      : (() => {
          const { id: _id, type: _t, provenance: _p, visibleWhen: _v, bindings: _b, events: _e, children: _ch, ...rest } = obj;
          return rest;
        })();

  if (mapped === 'ChoiceDrillBlock') {
    const props: Record<string, unknown> = {
      ...baseProps,
      prompt: baseProps.prompt ?? baseProps.question,
      options: normalizeOptionItems(baseProps.options),
      answerKey: baseProps.answerKey ?? baseProps.answer,
      explanationZh: baseProps.explanationZh ?? baseProps.explanation,
      drillItemId: baseProps.drillItemId ?? nodeId,
    };
    return {
      id: nodeId,
      component: 'ChoiceDrillBlock',
      provenance: obj.provenance ?? 'ai_generated',
      props,
      bindings: obj.bindings ?? { selected: `/state/${nodeId}/selected`, submitted: `/state/${nodeId}/submitted` },
      events: obj.events ?? {
        onSubmit: {
          kind: 'server_deterministic',
          endpoint: 'grade_drill',
          payload: { itemId: props.drillItemId ?? nodeId, statePath: `/state/${nodeId}` },
        },
      },
    };
  }

  return {
    id: nodeId,
    component: mapped,
    provenance: obj.provenance ?? 'ai_generated',
    props: baseProps,
    ...(obj.bindings ? { bindings: obj.bindings } : {}),
    ...(obj.events ? { events: obj.events } : {}),
    ...(Array.isArray(obj.children) ? { children: obj.children } : {}),
  };
}

function inferIntentFromKindOrParams(fallbackKind: WorkspaceKind | undefined, params: Record<string, unknown>): string | null {
  if (Array.isArray(params.items ?? params.questions ?? params.drills) && (params.items ?? params.questions ?? params.drills)) {
    const list = asArray(params.items ?? params.questions ?? params.drills);
    if (list.length > 0) {
      const first = asRecord(list[0]);
      if (first.original || first.improved) return 'writing_diff';
      if (first.prompt || first.question || first.options) return 'drill';
      if (first.phrase || first.equivalent) return 'evidence_contrast';
    }
  }
  if (Array.isArray(params.entries) && params.entries.length > 0) return 'vocab_studio';
  if (Array.isArray(params.tasks) && params.tasks.length > 0) return 'study_plan';
  if (Array.isArray(params.blanks) && params.blanks.length > 0) return 'cloze_input';
  if (Array.isArray(params.pairs) && params.pairs.length > 0) return 'pair_match';
  if (Array.isArray(params.tokens) && params.tokens.length > 0) return 'drag_reorder';
  if (params.sentence || params.nodes) return 'sentence_anatomy';
  if (params.cueId || params.segmentId) return 'listening_dictation';
  if (fallbackKind && INTENT_BY_KIND[fallbackKind] && INTENT_BY_KIND[fallbackKind] !== 'interactive_tool') {
    return INTENT_BY_KIND[fallbackKind];
  }
  return null;
}

function buildIntentNodes(
  intentRaw: string,
  params: Record<string, unknown>,
  fallbackKind?: WorkspaceKind,
): { nodes: UiNode[]; title?: string; warnings: string[] } {
  const normalized = normalizeIntent(intentRaw);
  const knownIntent = KIND_BY_INTENT[normalized] ? normalized : null;
  const intent = knownIntent ?? inferIntentFromKindOrParams(fallbackKind, params) ?? normalized;
  const warnings: string[] = [];
  if (normalized && !knownIntent && intent !== normalized) {
    warnings.push(`INTENT_INFERRED:${intent}`);
  }
  const title = typeof params.title === 'string' ? params.title : undefined;

  if (intent === 'compare_option_evidence' || intent === 'evidence_contrast') {
    const items = asArray(params.items ?? (params.quote || params.evidence ? [params] : []));
    const nodes: UiNode[] = [];
    nodes.push({
      id: 'q1',
      component: 'PassageQuoteBlock',
      provenance: 'official_verbatim',
      props: {
        title,
        items,
        sourceNote: params.sourceNote,
        paperId: params.paperId,
        itemId: params.itemId,
        sentenceId: params.sentenceId,
      },
    });
    const paraphraseItems = asArray(params.paraphrase ?? params.paraphrases);
    if (paraphraseItems.length > 0) {
      nodes.push({
        id: 'paraphrase_1',
        component: 'ParaphraseTableBlock',
        provenance: 'ai_generated',
        props: { title: '同义替换对照', items: paraphraseItems },
      });
    }
    return { nodes, title, warnings };
  }

  if (intent === 'drill' || intent === 'mini_drill' || intent === 'choice_drill' || intent === 'drill_session' || intent === 'mistake_diagnosis') {
    const rawItems = asArray(params.items ?? params.questions ?? params.drills);
    const nodes: UiNode[] = [];
    const focusList = asArray(params.focus).filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    if (focusList.length > 0 && rawItems.length === 0) {
      nodes.push({
        id: 'focus_markdown',
        component: 'MarkdownBlock',
        provenance: 'ai_generated',
        props: {
          markdown: `${title ? `### ${title}\n\n` : ''}**训练重点**\n${focusList.map((f) => `- ${f}`).join('\n')}`,
        },
      });
    }
    if (rawItems.length > 0) {
      rawItems.slice(0, 20).forEach((rawItem, index) => {
        const item = asRecord(rawItem);
        const itemId = typeof item.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(item.id) ? item.id : `q${index + 1}`;
        nodes.push({
          id: itemId,
          component: 'ChoiceDrillBlock',
          provenance: 'ai_generated',
          props: {
            title: item.title,
            prompt: item.prompt ?? item.question,
            options: normalizeOptionItems(item.options),
            answerKey: item.answerKey ?? item.answer,
            explanationZh: item.explanationZh ?? item.explanation,
            tip: item.tip,
            drillItemId: item.drillItemId ?? item.id,
            itemId: item.itemId ?? params.itemId,
            paperId: item.paperId ?? params.paperId,
          },
          bindings: { selected: `/state/${itemId}/selected`, submitted: `/state/${itemId}/submitted` },
          events: { onSubmit: { kind: 'server_deterministic', endpoint: 'grade_drill', payload: { itemId: item.drillItemId ?? item.id, statePath: `/state/${itemId}` } } },
        });
      });
    } else if (params.prompt || params.options) {
      nodes.push({
        id: 'q1',
        component: 'ChoiceDrillBlock',
        provenance: 'ai_generated',
        props: {
          title,
          prompt: params.prompt,
          options: normalizeOptionItems(params.options),
          answerKey: params.answerKey,
          explanationZh: params.explanationZh,
          sourceNote: params.sourceNote,
          itemId: params.itemId,
          paperId: params.paperId,
        },
        bindings: { selected: '/state/q1/selected', submitted: '/state/q1/submitted' },
        events: { onSubmit: { kind: 'server_deterministic', endpoint: 'grade_drill', payload: { statePath: '/state/q1' } } },
      });
    } else if (nodes.length === 0) {
      warnings.push('DRILL_MISSING_ITEMS');
    }
    return { nodes, title, warnings };
  }

  if (intent === 'sentence_anatomy') {
    const nodes: UiNode[] = [];
    if (params.sentence || params.nodes) {
      nodes.push({
        id: 'syntax_1',
        component: 'SyntaxTreeBlock',
        provenance: 'ai_generated',
        props: { sentence: params.sentence, nodes: params.nodes, notes: params.notes },
      });
    }
    if (params.quote || params.paperId || params.itemId) {
      nodes.push({
        id: 'quote_1',
        component: 'PassageQuoteBlock',
        provenance: 'official_verbatim',
        props: { quote: params.quote ?? params.sentence, paperId: params.paperId, itemId: params.itemId, sourceNote: params.sourceNote },
      });
    }
    if (nodes.length === 0) warnings.push('ANATOMY_MISSING_SENTENCE');
    return { nodes, title, warnings };
  }

  if (intent === 'listening' || intent === 'listening_dictation' || intent === 'cue_loop' || intent === 'dictation') {
    const nodes: UiNode[] = [];
    nodes.push({
      id: 'audio_1',
      component: 'CueAudioBlock',
      provenance: 'official_verbatim',
      props: {
        title: title ?? '精听原句',
        paperId: params.paperId,
        segmentId: params.segmentId,
        cueId: params.cueId,
        src: params.src,
        startMs: params.startMs,
        endMs: params.endMs,
        text: params.text,
        note: params.note,
        mode: params.dictation === false ? 'loop' : 'dictation',
      },
    });
    const blanks = asArray(params.blanks);
    if (blanks.length > 0) {
      nodes.push({
        id: 'cloze_1',
        component: 'ClozeInputBlock',
        provenance: 'ai_generated',
        props: { prompt: params.dictationPrompt ?? params.prompt, mode: 'dictation', blanks },
        bindings: { answers: '/state/cloze_1/answers' },
        events: { onCheck: { kind: 'server_deterministic', endpoint: 'check_dictation', payload: {} } },
      });
    }
    return { nodes, title, warnings };
  }

  if (intent === 'vocab' || intent === 'vocab_contrast' || intent === 'vocab_matrix' || intent === 'vocab_studio') {
    const entries = asArray(params.entries ?? (params.term ? [params] : []));
    const nodes: UiNode[] = [];
    if (entries.length > 0) {
      nodes.push({
        id: 'vocab_1',
        component: 'VocabStudioBlock',
        provenance: 'ai_generated',
        props: { title, note: params.note, mode: params.mode, entries },
        events: {
          onRate: { kind: 'server_deterministic', endpoint: 'rate_vocab', payload: {} },
          onSave: { kind: 'server_deterministic', endpoint: 'save_vocab', payload: {} },
        },
      });
    } else {
      warnings.push('VOCAB_MISSING_ENTRIES');
    }
    return { nodes, title, warnings };
  }

  if (intent === 'writing' || intent === 'writing_review' || intent === 'writing_diff') {
    const items = asArray(params.items ?? (params.original || params.improved ? [params] : []));
    const nodes: UiNode[] = [];
    if (items.length > 0) {
      nodes.push({
        id: 'writing_1',
        component: 'WritingDiffBlock',
        provenance: 'ai_generated',
        props: { title, task: params.task, note: params.note, items },
        events: { onAccept: { kind: 'server_deterministic', endpoint: 'accept_writing_edit', payload: {} } },
      });
    } else {
      warnings.push('WRITING_MISSING_ITEMS');
    }
    return { nodes, title, warnings };
  }

  if (intent === 'study_plan' || intent === 'study_plan_draft') {
    const tasks = asArray(params.tasks);
    const nodes: UiNode[] = [];
    if (tasks.length > 0) {
      nodes.push({
        id: 'plan_1',
        component: 'StudyPlanBlock',
        provenance: 'system_draft_guidance',
        props: {
          title: title ?? '学习计划',
          goalSummary: params.goalSummary,
          budgetMinutes: params.budgetMinutes,
          applied: params.applied,
          note: params.note,
          tasks,
        },
        events: { onApply: { kind: 'server_deterministic', endpoint: 'apply_plan', payload: {} } },
      });
    } else {
      warnings.push('PLAN_MISSING_TASKS');
    }
    return { nodes, title, warnings };
  }

  if (intent === 'skill_trend' || intent === 'analytics_report' || intent === 'report') {
    const items = asArray(params.items ?? params.metrics);
    const nodes: UiNode[] = [];
    if (params.label || typeof params.value === 'number') {
      nodes.push({
        id: 'metric_1',
        component: 'MetricBar',
        provenance: 'ai_generated',
        props: {
          label: params.label ?? title ?? '学习指标',
          value: params.value,
          max: params.max,
          note: params.note,
          confidence: params.confidence,
        },
      });
    }
    if (items.length > 0) {
      const rows = items.slice(0, 50).map((raw) => {
        const item = asRecord(raw);
        return {
          label: item.label === undefined ? '' : String(item.label),
          value: item.value === undefined ? '' : item.value,
          note: item.note === undefined ? '' : String(item.note),
        };
      });
      nodes.push({
        id: 'table_1',
        component: 'DataTable',
        provenance: 'ai_generated',
        props: {
          title,
          columns: [
            { key: 'label', label: '项目' },
            { key: 'value', label: '数值' },
            { key: 'note', label: '说明' },
          ],
          rows,
          note: params.summary,
        },
      });
    }
    return { nodes, title, warnings };
  }

  if (intent === 'drag_reorder') {
    return {
      nodes: [{
        id: 'reorder_1',
        component: 'DragReorderBlock',
        provenance: 'ai_generated',
        props: { prompt: params.prompt, tokens: params.tokens, correctOrder: params.correctOrder, mode: params.mode },
        bindings: { order: '/state/reorder_1/order' },
        events: { onSubmit: { kind: 'server_deterministic', endpoint: 'check_reorder', payload: {} } },
      }],
      title,
      warnings,
    };
  }

  if (intent === 'pair_match') {
    return {
      nodes: [{
        id: 'pair_1',
        component: 'PairMatchBlock',
        provenance: 'ai_generated',
        props: { prompt: params.prompt, pairs: params.pairs },
      }],
      title,
      warnings,
    };
  }

  if (intent === 'cloze_input' || intent === 'cloze') {
    return {
      nodes: [{
        id: 'cloze_1',
        component: 'ClozeInputBlock',
        provenance: 'ai_generated',
        props: { prompt: params.prompt, mode: params.mode ?? 'cloze', blanks: params.blanks, wordBank: params.wordBank },
        bindings: { answers: '/state/cloze_1/answers' },
        events: { onCheck: { kind: 'server_deterministic', endpoint: 'check_dictation', payload: {} } },
      }],
      title,
      warnings,
    };
  }

  warnings.push(`UNKNOWN_INTENT:${intent || 'empty'}`);
  return { nodes: [], title, warnings };
}

export function deriveWorkspaceKind(input: { kind?: WorkspaceKind; intent?: string; mode?: 'intent' | 'blocks'; doc?: unknown }): WorkspaceKind {
  if (input.kind && (WORKSPACE_KINDS as readonly string[]).includes(input.kind)) return input.kind;
  const byIntent = KIND_BY_INTENT[normalizeIntent(input.intent)];
  if (byIntent) return byIntent;
  if (input.doc && typeof input.doc === 'object') {
    const doc = input.doc as { kind?: unknown };
    if (doc.kind === 'workspace') return 'interactive_tool';
  }
  return 'interactive_tool';
}

export function compileWorkspaceDoc(input: WorkspaceComposeInput): CompiledWorkspaceDoc {
  const kind = deriveWorkspaceKind(input);
  const params = asRecord(input.params);
  const warnings: string[] = [];
  const baseTitle =
    (typeof input.title === 'string' && input.title.trim()) ||
    (typeof params.title === 'string' && params.title.trim()) ||
    DEFAULT_TITLE_BY_KIND[kind];
  const provenanceKind: UiProvenance =
    input.provenanceKind && WORKSPACE_PROVENANCE_KINDS.includes(input.provenanceKind)
      ? input.provenanceKind
      : 'ai_generated';
  const docId = input.docId ?? `wsdoc_${input.workspaceId ?? 'new'}`;

  // Explicit InkUiDocument input takes precedence (already declarative).
  if (input.doc !== undefined && input.doc !== null && input.mode !== 'blocks') {
    const parsed = asRecord(input.doc);
    const rawDoc = {
      ...parsed,
      schemaVersion: '1.0',
      docId: typeof parsed.docId === 'string' && parsed.docId ? parsed.docId : docId,
      title: typeof parsed.title === 'string' && parsed.title ? parsed.title : baseTitle,
      kind: parsed.kind === 'inline_message' ? 'inline_message' : 'workspace',
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      permissionScope: {
        ...asRecord(parsed.permissionScope),
        userId: input.userId ?? asRecord(parsed.permissionScope).userId ?? '',
        referencedItemIds: [
          ...asArray(asRecord(parsed.permissionScope).referencedItemIds),
          ...asArray(input.referencedItemIds),
        ].filter((value, index, arr): value is string => typeof value === 'string' && arr.indexOf(value) === index),
      },
    };
    const sanitized = sanitizeUiDocument(rawDoc, { userId: input.userId, docId, title: baseTitle, kind: 'workspace' });
    const referenced = sanitized ? collectReferencedItemIds(sanitized) : [];
    const doc: InkUiDocument = sanitized ?? {
      schemaVersion: '1.0',
      docId,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      title: baseTitle,
      kind: 'workspace',
      permissionScope: { userId: input.userId ?? '', referencedItemIds: referenced, requiresUnlockedAnswers: false },
      initialState: {},
      root: { id: 'root_stack', component: 'Stack', props: { gap: 'md', direction: 'column' }, children: [] },
    };
    return {
      doc,
      warnings: sanitized ? warnings : [...warnings, 'DOC_SANITIZE_FAILED'],
      sanitized: !sanitized || sanitized !== rawDoc,
      referencedItemIds: referenced,
      title: doc.title,
      kind,
      provenanceKind,
    };
  }

  let childNodes: UiNode[] = [];
  if (input.mode === 'blocks' || (Array.isArray(input.blocks) && input.blocks.length > 0)) {
    const rawBlocks = (Array.isArray(input.blocks) ? input.blocks : []).map((block, index) =>
      normalizeRawBlock(block, index),
    );
    const wrapper = sanitizeUiDocument(
      {
        schemaVersion: '1.0',
        docId,
        title: baseTitle,
        kind: 'workspace',
        permissionScope: { userId: input.userId ?? '', referencedItemIds: input.referencedItemIds ?? [], requiresUnlockedAnswers: false },
        initialState: {},
        root: {
          id: 'root_stack',
          component: 'Stack',
          props: { gap: 'md', direction: 'column' },
          children: rawBlocks,
        },
      },
      { userId: input.userId, docId, title: baseTitle, kind: 'workspace' },
    );
    childNodes = wrapper?.root.children ?? [];
    if (!wrapper) warnings.push('BLOCKS_SANITIZE_FAILED');
  } else if (input.intent || Object.keys(params).length > 0) {
    const compiled = buildIntentNodes(input.intent ?? '', params, kind);
    childNodes = compiled.nodes;
    warnings.push(...compiled.warnings);
  } else {
    warnings.push('COMPOSE_INTENT_MISSING');
  }

  if (childNodes.length === 0) {
    const fallbackText =
      typeof params.note === 'string' && params.note.trim()
        ? params.note.trim().slice(0, 1200)
        : baseTitle;
    childNodes = [{ id: 'intro_markdown', component: 'MarkdownBlock', props: { markdown: fallbackText } }];
  }

  const rawDoc = {
    schemaVersion: '1.0',
    docId,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    title: baseTitle,
    kind: 'workspace',
    permissionScope: {
      userId: input.userId ?? '',
      referencedItemIds: input.referencedItemIds ?? [],
      requiresUnlockedAnswers: input.referencedItemIds ? input.referencedItemIds.length > 0 : false,
    },
    initialState: {},
    root: {
      id: 'root_stack',
      component: 'Stack',
      props: { gap: 'md', direction: 'column' },
      children: childNodes,
    },
  };
  const doc = sanitizeUiDocument(rawDoc, { userId: input.userId, docId, title: baseTitle, kind: 'workspace' });
  if (!doc) warnings.push('DOC_SANITIZE_FAILED');
  const finalDoc: InkUiDocument = doc ?? {
    schemaVersion: '1.0',
    docId,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    title: baseTitle,
    kind: 'workspace',
    permissionScope: { userId: input.userId ?? '', referencedItemIds: input.referencedItemIds ?? [], requiresUnlockedAnswers: false },
    initialState: {},
    root: { id: 'root_stack', component: 'Stack', props: { gap: 'md', direction: 'column' }, children: [] },
  };
  const referenced = collectReferencedItemIds(finalDoc);
  return {
    doc: finalDoc,
    warnings,
    sanitized: warnings.length > 0,
    referencedItemIds: referenced,
    title: finalDoc.title,
    kind,
    provenanceKind,
  };
}

/** Compile a legacy AI teaching card into a workspace InkUiDocument. */
export function compileCardToWorkspaceDoc(card: unknown, input: { userId: string; docId: string; title?: string; workspaceId?: string }): InkUiDocument {
  return compileWorkspaceDoc({
    doc: cardToDoc(card, input),
    userId: input.userId,
    docId: input.docId,
    title: input.title,
    workspaceId: input.workspaceId,
  }).doc;
}

function cardToDoc(card: unknown, input: { userId: string; docId: string; title?: string; workspaceId?: string }): unknown {
  const obj = asRecord(card);
  const type = typeof obj.type === 'string' ? obj.type : '';
  const props = asRecord(obj.props);
  if (type === 'mini_drill') {
    return {
      schemaVersion: '1.0',
      docId: input.docId,
      title: input.title ?? props.title ?? '微训练',
      kind: 'workspace',
      permissionScope: { userId: input.userId, referencedItemIds: [], requiresUnlockedAnswers: false },
      initialState: {},
      root: {
        id: 'root_stack',
        component: 'Stack',
        props: { gap: 'md', direction: 'column' },
        children: [
          {
            id: 'q1',
            component: 'ChoiceDrillBlock',
            props: {
              title: props.title,
              instructions: props.instructions,
              items: props.items,
              sourceNote: props.sourceNote,
              origin: props.origin,
            },
          },
        ],
      },
    };
  }
  const mapping: Record<string, string> = {
    vocab_matrix: 'VocabStudioBlock',
    writing_diff: 'WritingDiffBlock',
    study_plan_draft: 'StudyPlanBlock',
    evidence_contrast: 'PassageQuoteBlock',
    paraphrase_contrast: 'ParaphraseTableBlock',
    audio_loop: 'CueAudioBlock',
    skill_trend: 'DataTable',
  };
  const component = mapping[type];
  if (!component) return null;
  return {
    schemaVersion: '1.0',
    docId: input.docId,
    title: input.title ?? (typeof props.title === 'string' ? props.title : '学习内容'),
    kind: 'workspace',
    permissionScope: { userId: input.userId, referencedItemIds: [], requiresUnlockedAnswers: false },
    initialState: {},
    root: {
      id: 'root_stack',
      component: 'Stack',
      props: { gap: 'md', direction: 'column' },
      children: [{ id: 'card_1', component, props }],
    },
  };
}

export const UI_COMPONENT_CATALOG_SIZE = UI_COMPONENTS.length;
