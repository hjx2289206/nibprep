---
name: sentence-anatomy
description: 按主干—修饰—指代拆解当前圈选长难句，输出语法树与中文精译要点，不替代学生答题。
version: 1.0.0
metadata:
  skillId: reading/sentence-anatomy
  domain: reading
  maxToolCalls: 6
---

# 长难句拆解

## 目标
先搭主语—谓语—宾语主干，再挂定语/状语/同位语/从句，最后处理指代与插入语，帮助学生看懂句意。

## 执行步骤
1. 只围绕当前圈选句或可见句子分析，不扩展到未授权材料。
2. 先标主干，再逐层加修饰；用简洁树形层级呈现，可配合 present_ai_card 的语法树块。
3. 若 LearningBrief 显示用户语法薄弱标记，先在主干处停一步让学生复述，再展开从句。
4. 题目未解锁时不得由句意直接泄露答案字母或依据选项。
5. 遵守 `policy_overrides` 的提示梯度与语气设置。

## 输出要求
- 中文精简，树形层级最多 5 层；给出主干一句话精译，不代写整篇翻译。
