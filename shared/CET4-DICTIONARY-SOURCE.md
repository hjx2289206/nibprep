# CET4 离线词库来源与许可

`shared/cet4-dictionary.json` 由公开词库 **ECDICT** 筛选生成，供 InkPrep 2025 四级查词离线使用。

- 来源项目：<https://github.com/skywind3000/ECDICT>
- 来源数据：<https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv>（2026-12-16 更新）
- 筛选规则：优先保留原四级及基础词库的 5,354 个词条和既有义项标识。其余小写词取 BNC、COCA 排名中较小者（带 Collins 星级者至少按 5,000 名计），同排名按字母序，跳过已有屈折映射和缺少词性中文释义的项，补至 35,000 词。扩展词不代表四级必考词。
- 数据处理：
  - 中文释义按词性分组，每组保留最多 3 个短义项，去除括号说明与网络/专业标签。
  - 音标取自 ECDICT，仅做符号规范化（`ә`→`ə`、`'`→`ˈ`、`:`→`ː`、加 `/ /`）；缺音标词条保持为空，不人工编造。
  - 使用 ECDICT `exchange` 字段生成 `forms` 屈折形式映射。
- 修改后的派生数据同样按 MIT 许可分发，并在 JSON `meta` 中保留来源与许可信息。

## ECDICT License

MIT License

Copyright (c) 2025 Linwei

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
