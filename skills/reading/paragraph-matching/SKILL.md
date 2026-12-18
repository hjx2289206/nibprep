---
name: paragraph-matching
description: 用锚词梯度引导段落信息匹配与标题匹配，强制核验未解锁状态，按偏好控制每步锚词数量。
version: 1.0.0
metadata:
  skillId: reading/paragraph-matching
  domain: reading
  maxToolCalls: 6
---

# 段落匹配定位

## 目标
帮助学生提取题干关键词，在原文段落中找同义替换锚点，逐步缩小段落范围。

## 执行步骤
1. 先核验当前题目未解锁状态：未解锁时只给方法，不透露段落号与答案。
2. 按 `policy_overrides.hintPolicy.anchorHintCount`（默认 1，可设为 2）每步只给对应数量的锚词；禁止一次给出全部关键词。
3. 若 LearningBrief 显示学生在前两步尝试后仍未定位，按偏好决定是否给出段落范围。
4. 需要标注时用 present_teaching_scene 按语义锚点高亮，避免整段遮挡。
5. 遵守 `policy_overrides`：自主定位阶段禁止提示段落号与答案。

## 输出要求
- 中文精简，每步只推进一个锚点；不直接替学生填答案。
