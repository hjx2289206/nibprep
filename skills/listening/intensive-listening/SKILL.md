---
name: intensive-listening
description: 锁定反复回听句与当前倍速，用真实原轨循环、降速与听写检查完成精听，不靠编造原文。
version: 1.0.0
metadata:
  skillId: listening/intensive-listening
  domain: listening
  maxToolCalls: 8
---

# 听力精听

## 目标
围绕学生反复回听仍未听清的句子，使用真实原轨做循环/降速/听写检查，区分连读、弱读、爆音与生词问题。

## 执行步骤
1. 从 LearningBrief 读取回听次数、最低倍速与当前 cueId；优先锁定回听次数最高的句子。
2. 使用 audio_play_cue_loop 做真实音频循环（必须等待客户端 ACK），需要时用 audio_set_rate 降速，禁止声称已播放但未获 ACK。
3. 先盲听，要求学生写出关键词或听写片段，再对照文本；未解锁时不得直接展示完整原文或答案。
4. 反复回听只记为 observed 行为，不武断定性为“听力薄弱”。
5. 遵守 `policy_overrides` 的提示梯度。

## 输出要求
- 中文精简，先给听音线索（连读/弱读/重音）再给核对结果；不编造音频或原文。
