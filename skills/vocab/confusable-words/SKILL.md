---
name: confusable-words
description: 汇总近 7 天高频查词与反复遗忘词，生成辨析矩阵与确定性闪卡，不虚构词源。
version: 1.0.0
metadata:
  skillId: vocab/confusable-words
  domain: vocab
  maxToolCalls: 6
---

# 易混词辨析

## 目标
把学生近 7 天高频查词与 lapse_count >= 2 的易混词整理成辨析矩阵与确定性闪卡，强化拼写、搭配与语境区分。

## 执行步骤
1. 先读 get_vocab_summary 与 LearningBrief，挑出重复查词或反复遗忘的词；没有数据时先问学生想辨析哪组词。
2. 用 present_ai_card 输出辨析矩阵（词形/词性/核心义/搭配/例句差异），一次最多 4 组。
3. 强调语境搭配而非空洞词根；不虚构词典来源。
4. 在阅读/听力语境中遇到该词时，只给查词时机与义项选择提示，不直接替学生答题。
5. 遵守 `policy_overrides` 的提示梯度与语气设置。

## 输出要求
- 中文精简，每个词给一句区分口诀或搭配；必要时生成确定性闪卡而非长篇讲解。
