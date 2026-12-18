import { currentUserId } from '../../auth/identity.js';
import crypto from 'node:crypto';
import type { DbClient } from '../../db/database.js';
import { z } from 'zod';
import type { AIStatus, FallbackReason } from '../../../shared/schemas/index.js';
import { callLlmJson, getLlmConfigStatus } from './llmAdapter.js';
import { listSkillSnapshots } from './skillUpdater.js';

export interface StudyPlanTask {
  title: string;
  materialId: string | null;
  estimatedMinutes: number;
  actions: string[];
  successCriteria: string;
  availabilityNote: string;
}

export interface StudyPlanRecord {
  planId: string;
  userId: string;
  planVersion: number;
  exam: string;
  budgetMinutes: number;
  goalSummary: string;
  basisEventIds: string[];
  tasks: StudyPlanTask[];
  status: string;
  aiStatus: AIStatus;
  fallbackReason?: FallbackReason;
  createdAt: string;
}

const LlmPlanOutputSchema = z.object({
  goalSummary: z.string().min(4).max(300),
  selectedMaterialId: z.string().nullable(),
  taskTitle: z.string().min(4).max(160),
  actions: z.array(z.string().min(2)).min(1).max(5),
  successCriteria: z.string().min(4).max(240),
});

/**
 * Independent Study Planner Module (§7.5–7.7, A01, A03, A04, N10).
 * - Only recommends verified publishable 2025 materials (never dev fixtures or other years).
 * - Calls real LLM when LLM_API_KEY is set and strictly validates selectedMaterialId against candidate whitelist.
 * - Never overwrites an `in_progress` plan (A04).
 */
export async function generateStudyPlan(params: {
  db: DbClient;
  userId?: string;
  exam?: string;
  budgetMinutes?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<StudyPlanRecord> {
  const userId = params.userId ?? currentUserId();
  const exam = params.exam ?? 'CET4';
  const budgetMinutes = Math.max(5, Math.min(60, params.budgetMinutes ?? 20));
  const llmStatus = getLlmConfigStatus(params.env);

  const snapshots = await listSkillSnapshots(params.db, userId, exam);
  const prioritySkill =
    snapshots.find((s) => s.status === 'priority_training') ?? snapshots[0] ?? null;
  const tags = prioritySkill?.confirmedErrorTags ?? [];

  // Query ONLY verified publishable 2025 materials matching the target skill's question type (never dev fixtures or other years!)
  const targetTypePrefix = prioritySkill?.skillId?.split('.')[0] ?? null;
  const publishableMaterials = (
    targetTypePrefix
      ? await params.db.query(`SELECT m.material_id, m.type, p.paper_id
             FROM materials m
             JOIN papers p ON p.paper_id = m.paper_id
             WHERE p.exam_year = 2025 AND p.is_fixture = 0 AND p.exam = $1 AND m.review_state = 'reviewed' AND m.type = $2
             LIMIT 5`, [exam, targetTypePrefix])
      : await params.db.query(`SELECT m.material_id, m.type, p.paper_id
             FROM materials m
             JOIN papers p ON p.paper_id = m.paper_id
             WHERE p.exam_year = 2025 AND p.is_fixture = 0 AND p.exam = $1 AND m.review_state = 'reviewed'
             LIMIT 5`, [exam])
  ) as Array<{ material_id: string; type: string; paper_id: string }>;

  const candidateIds = new Set(publishableMaterials.map((m) => m.material_id));

  // Build adaptive deterministic baseline tailored to confirmedErrorTags (A01 & §7.4)
  let adaptiveTitle = prioritySkill
    ? `针对 ${prioritySkill.skillId} 开展一段新材料独立验证`
    : `完成 2025 ${exam} 已核准材料专项训练`;
  let adaptiveActions = ['blind_attempt', 'review_evidence', 'verify_new_material'];
  let adaptiveCriteria = '不借助二级以上提示独立定位并答对核心题目';

  if (tags.includes('speech_perception_missed_verb')) {
    adaptiveTitle = '辨音专项：关闭字幕原速局部回听，再做一段新对话盲听';
    adaptiveActions = ['snippet_replay_no_subtitles', 'blind_new_conversation', 'confirm_verb_recognition'];
    adaptiveCriteria = '在无字幕情况下独立听清改口动词与最终时间/地点';
  } else if (tags.includes('initial_plan_confusion')) {
    adaptiveTitle = '改口逻辑专项：识别 but/actually 后的最终安排';
    adaptiveActions = ['blind_segment', 'compare_initial_vs_final', 'verify_new_material'];
    adaptiveCriteria = '在新对话中先标出改口词，独立选对最终安排';
  }

  let goalSummary = prioritySkill
    ? `围绕 ${prioritySkill.skillId}（已观察 ${prioritySkill.distinctMaterials} 份独立材料，错因：${tags.join(', ') || '待确认'}）制定 ${budgetMinutes} 分钟计划`
    : `初始基线计划（样本不足）：${budgetMinutes} 分钟短材料摸底`;

  let aiStatus: AIStatus = 'fallback_unverified';
  let fallbackReason: FallbackReason | undefined = llmStatus.configured ? undefined : 'missing_api_key';
  let chosenMaterialId: string | null = publishableMaterials[0]?.material_id ?? null;

  if (llmStatus.configured) {
    const llmRes = await callLlmJson(
      [
        {
          role: 'system',
          content:
            '你是 InkPrep 2025 学习规划模块。根据技能快照、已确认错因与允许的 2025 候选材料，输出下一轮可执行短计划 JSON。严禁编造不在 candidateMaterialIds 中的材料 ID；候选为空时 selectedMaterialId 必须为 null。',
        },
        {
          role: 'user',
          content: JSON.stringify({
            exam,
            budgetMinutes,
            prioritySkill,
            candidateMaterialIds: Array.from(candidateIds),
            outputSchema:
              '{"goalSummary":string,"selectedMaterialId":string|null,"taskTitle":string,"actions":string[],"successCriteria":string}',
          }),
        },
      ],
      params.env,
    );

    if (llmRes.ok && llmRes.content) {
      try {
        const parsed = LlmPlanOutputSchema.safeParse(JSON.parse(llmRes.content));
        const matOk =
          parsed.success &&
          (parsed.data.selectedMaterialId === null || candidateIds.has(parsed.data.selectedMaterialId));
        if (parsed.success && matOk) {
          aiStatus = 'verified_llm';
          fallbackReason = undefined;
          goalSummary = parsed.data.goalSummary;
          chosenMaterialId = parsed.data.selectedMaterialId;
          adaptiveTitle = parsed.data.taskTitle;
          adaptiveActions = parsed.data.actions;
          adaptiveCriteria = parsed.data.successCriteria;
        } else {
          aiStatus = 'fallback_unverified';
          fallbackReason = 'validation_failed';
        }
      } catch {
        aiStatus = 'fallback_unverified';
        fallbackReason = 'validation_failed';
      }
    } else {
      aiStatus = 'fallback_unverified';
      fallbackReason = llmRes.fallbackReason ?? 'provider_error';
    }
  }

  const tasks: StudyPlanTask[] = chosenMaterialId
    ? [
        {
          title: adaptiveTitle,
          materialId: chosenMaterialId,
          estimatedMinutes: Math.min(budgetMinutes, 15),
          actions: adaptiveActions,
          successCriteria: adaptiveCriteria,
          availabilityNote: `来源：已核准 2025 材料 ${chosenMaterialId}`,
        },
      ]
    : [
        {
          title: `${adaptiveTitle}（2025 正式材料待补）`,
          materialId: null,
          estimatedMinutes: Math.min(budgetMinutes, 10),
          actions: adaptiveActions,
          successCriteria: adaptiveCriteria,
          availabilityNote: '待补新材料：正式推荐严格限定已核准 2025 题库，不混入非 2025 或开发样例',
        },
      ];

  return await params.db.withTransaction(async (tx) => {
    await tx.queryOne(`SELECT user_id FROM users WHERE user_id = $1 FOR UPDATE`, [userId]);
    const prevVersionRow = await tx.queryOne(`SELECT MAX(plan_version) as max_v FROM study_plans WHERE user_id = $1`, [userId]) as { max_v: number | string | null } | undefined;
    const planVersion = Number(prevVersionRow?.max_v ?? 0) + 1;
    const planId = `plan-${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();

    // A04: Never overwrite an in_progress plan; only supersede idle active plans
    await tx.execute(`UPDATE study_plans SET status = 'superseded' WHERE user_id = $1 AND status = 'active'`, [userId]);

    await tx.execute(`INSERT INTO study_plans
          (plan_id, user_id, plan_version, exam, budget_minutes, goal_summary, basis_event_ids_json, tasks_json, status, ai_status, fallback_reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9, $10, $11)`, [planId, userId, planVersion, exam, budgetMinutes, goalSummary, JSON.stringify(prioritySkill?.basisEventIds ?? []), JSON.stringify(tasks), aiStatus, fallbackReason ?? null, now]);

    return {
      planId,
      userId,
      planVersion,
      exam,
      budgetMinutes,
      goalSummary,
      basisEventIds: prioritySkill?.basisEventIds ?? [],
      tasks,
      status: 'active',
      aiStatus,
      fallbackReason,
      createdAt: now,
    };
  });
}

export async function startStudyPlan(db: DbClient, planId: string, userId: string = currentUserId()): Promise<boolean> {
  const res = await db.execute(`UPDATE study_plans SET status = 'in_progress' WHERE plan_id = $1 AND user_id = $2 AND status = 'active'`, [planId, userId]);
  return Number(res.rowCount) > 0;
}

export async function getCurrentStudyPlan(
  db: DbClient,
  userId: string = currentUserId(),
): Promise<StudyPlanRecord | null> {
  const row = await db.queryOne(`SELECT * FROM study_plans
       WHERE user_id = $1 AND status IN ('in_progress', 'active')
       ORDER BY CASE status WHEN 'in_progress' THEN 0 ELSE 1 END, plan_version DESC
       LIMIT 1`, [userId]) as Record<string, unknown> | undefined;

  if (!row) return null;
  return {
    planId: String(row.plan_id),
    userId: String(row.user_id),
    planVersion: Number(row.plan_version),
    exam: String(row.exam),
    budgetMinutes: Number(row.budget_minutes),
    goalSummary: String(row.goal_summary),
    basisEventIds: JSON.parse(String(row.basis_event_ids_json)),
    tasks: JSON.parse(String(row.tasks_json)),
    status: String(row.status),
    aiStatus: row.ai_status as AIStatus,
    fallbackReason: row.fallback_reason ? (row.fallback_reason as FallbackReason) : undefined,
    createdAt: String(row.created_at),
  };
}
