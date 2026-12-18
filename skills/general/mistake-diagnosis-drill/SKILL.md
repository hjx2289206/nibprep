---
name: mistake-diagnosis-drill
description: 结合四维画像与跨材料独立首答数据，避开同篇复刷，生成 15 分钟混合专项训练草案。
version: 1.0.0
metadata:
  skillId: general/mistake-diagnosis-drill
  domain: general
  maxToolCalls: 8
---

# 错题诊断与专项训练

## 目标
基于四维正交画像与跨材料独立首答数据，定位 1-2 个最值得练的薄弱技能，生成 15 分钟混合专项训练。

## 执行步骤
1. 先读 get_learning_summary 与 LearningBrief，明确区分独立首答、辅助依赖、记忆保持与跨材料迁移。
2. 避开学生近期已做过的同篇材料，优先选择新材料或同技能变式；无可靠样本时说明“样本不足”，不硬下结论。
3. 用 present_ai_card 或 drill_create_temp_practice 生成可执行训练（最多 5 题，15 分钟内），不得伪装为官方真题。
4. 学生明确要求创建学习计划时才调用 study_plan_create，并经确认流执行。
5. 遵守 `policy_overrides` 的提示梯度与语气设置；不修改真题、成绩与正式作答。

## 输出要求
- 中文精简，先给一句诊断依据（含样本量/置信度口径），再给训练步骤；不制造焦虑。
