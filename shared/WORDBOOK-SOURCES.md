# 公开四级单词本与双语例句来源说明

`shared/wordbooks/cet4-wordbooks.json` 与 `shared/wordbooks/cet4-paper-index.json` 由以下 **MIT / CC-BY 开源英文词库、双语平行句库** 以及系统本地 2025 四级真题库离线合并、去重与倒排构建而成：

1. **Qwerty Learner (`CET4_T.json`)**
   - 仓库：`https://github.com/Kaiyiwing/qwerty-learner`
   - 协议：**MIT License**
   - 用途：四级核心词表、美式/英式音标
2. **KyleBing English Vocabulary (`3-CET4-顺序.json`)**
   - 仓库：`https://github.com/KyleBing/english-vocabulary`
   - 协议：**MIT License**
   - 用途：多词性中文释义、四级高频固定搭配
3. **ECDICT (`shared/cet4-dictionary.json`)**
   - 仓库：`https://github.com/skywind3000/ECDICT`
   - 协议：**MIT License**
   - 用途：补充释义、屈折词形还原映射 (`forms`)
4. **Tatoeba 中英平行句库**
   - 源站点：`https://tatoeba.org`（镜像：`https://github.com/leonsilicon/tatoeba-sentence-pairs-in-mandarin-chinese-english`）
   - 协议：**CC-BY 2.0 FR**（Attribution: Tatoeba.org contributors）
   - 用途：为四级词汇提供简体中文优先的双语例句
5. **InkPrep 2025 四级官方真题倒排索引（6 套真题）**
   - 来源：`data/sources/CET4-2025-*`
   - 用途：听力原文（含精准音轨切片时间戳）、选词填空（答案词/备选词）、段落匹配、仔细阅读（含答案定位句）与写作题干原句溯源

重新生成脚本：
1. `pnpm exec tsx server/scripts/build-cet4-paper-index.ts`
2. `pnpm exec tsx server/scripts/import-public-wordbooks.ts`
