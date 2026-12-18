# InkPrep 2025 四级真卷化开发计划

目标：阶段 0–3 连续交付。仅 2025 CET4（6 套、342 题位）；不扩卷、不动正式数据库、密钥、验收表或 Gemini 报告，不把模拟听校或浏览器笔迹当作人工/真机通过。六级和考研保留现有扩展和回归路径。

## 阶段与分工

|阶段|负责人（DeepSeek V4.1 Flash 1214，high）|交付和文件所有权|
|---|---|---|
|0|ClockServer|shared/examClock.ts、server/services/examService.ts、examPaper.ts、server/app.ts 考场路由：阶段、权限、卷面、墨迹作答与冻结|
|0|SectionApi|server/services/officialPaperLoader.ts、web/src/api/useOfficialCatalog.ts：只读听力大节与分段映射、非泄题和发布限制|
|0|ProtocolTests|tests/practice-review.test.ts 和新考场协议单测：第四轮 P1、时间边界、写保护、泄露和笔迹|
|1|InkSurface|PaperPage.vue 与墨水引擎：触控、页隔离、工具栏、坐标、撤销和本地恢复|
|1|PaperKit|App.vue、style.css、PaperChoices.vue、PracticeDrawer.vue：沉浸导航、纸面、原位题目、抽屉|
|2|ReadPaper|ReadingPracticeView.vue、PassageView.vue：段落分页与仔细阅读，保留证据、查词和练习链路|
|2|ListenPaper|ListeningPracticeView.vue：整节呈现，整节/单段/回听，字幕、词卡、讲解按需，保留冷启动及取消|
|2|WritePaper|WritingPracticeView.vue、AnswerSheet.vue：作文翻译、手写纸、确认文本、初稿冻结和二稿，复用全页墨水|
|2|SlotPaper|SlotPracticeView.vue、PaperBank.vue：文内空位、词表、互占、逐空辅助及复盘|
|3|ExamClient|ExamSimulatorView.vue、localDb.ts：阶段联动、整轨、失联恢复、令牌、提交队列、复盘|
|3|ExamPages|ExamBooklet.vue、AnswerGrid.vue：整卷原位点选、翻页、书写与红笔复盘，移除独立卡面板|
|3|BrowserTests|tests/e2e：更新真实交互、所有阶段、整卷 57 题及 55 键、输入/批注禁用、手写恢复与练习回归|
|集成|主代理|锁定共享接口，处理跨模块冲突与回归，隔离副本验证、Chrome 视觉与交互采样，说明未验项|

## 接口与版式（并行开发约定）

- 保留所有现有 URL、卷和题目 ID，主选择器仍是各页第一个 select，示例与真题隔离。进入 /practice /listening /slots /writing /exam 后 App 收起大导航，保留精简返回入口。练习页使用 `.paper-shell` 外框、`.paper-bar` 紧凑工具条、`.paper-title`、`.paper-text`、`.paper-columns`（平板横屏两栏）、`.paper-lines` 作答横线；白暖纸、黑色衬线英文、细横线、小号墨绿选中态，避免多重面板和大面积留白。按可用空间分页，禁止缩到不可读或裁剪题干。每次一张纸。练习辅助用 `PracticeDrawer.vue`，`v-model` 布尔、`title` 字符串、默认 slot，关闭不挡卷面。各页在工具条提供“提示与讲解”入口，查词、提示、核对后按需打开，考中不渲染辅助。
- `web/src/components/PaperPage.vue`：本身为全页纸张，包裹默认 slot（只放当前页正文），props `attemptId:string, anchorId:string, pageNo?:number`(从1开始), `readonly?:boolean, ink?:PaperStroke[]`，emit `inkChange(strokes:PaperStroke[])`（当前页全量，空数组代表清页）；`ink` 传入则外部受控（模考，不从本机覆盖冻结稿），省略则本地持久化（练习，按 attemptId + anchorId + pageNo 隔离），换页不丢历史，不能用 :key 强制卸载同一练习的纸张。默认兼容触摸、鼠标和笔，提供浏览/落笔开关；不吞按钮、输入、链接、查词轻点，不能绘画时允许翻页。可选 `writing?:boolean` 兼容原有写作 anchor `${itemId}:page-${pageNo}`，此时 anchorId 传 itemId，逻辑坐标 1200×1700，未传 writing 用独立命名空间。`shared/paperInk.ts` 由主代理提供 PaperStroke 类型：strokeId、pageNo、tool（pen/highlighter）、color、points [x,y,pressure][]。显示已存笔数，撤销/重做按钮 title 分别为“撤销”“重做”。
- `PaperChoices.vue`：每题一组件，props `id:string, no:number, options:{key:string;text:string}[], stem?:string, value?:string|null, correct?:string|null, disabled?:boolean, active?:boolean`，emit `choose(key:string)`、`focusQuestion()`。根 role=group aria-label='第 N 题' data-item=id，题号按钮名“第 N 题”；选项是紧随题号的纸面文本按钮，accessible name=字母+空格+选项文本，aria-pressed，正确项仅传 correct 时显示红笔。长字母表可折叠原位弹出。`PaperBank.vue` 同时给练习和考试用，props `paragraphs:string[], words:string[], blanks:{id:string;no:number}[], answers:Record<string,string>, activeId?:string, disabled?:boolean, correct?:Record<string,string>`，answers/correct 均为字母；emit `choose(id:string,key:string)`、`focusBlank(id:string)`。题号按钮名“第 N 题”，词表按原序。`web/src/components/` 为所有 Vue 组件目录。
- 听力：目录 `/api/official/papers` 每卷及 `/catalog` 新增 `listeningSections: {id:'A'|'B'|'C'; title:string; publishable:boolean; segments:{segmentId:string; startMs:number; endMs:number; numbers:number[]; publishable:boolean}[]}[]`；由现有分段和题位生成。练习在同一 attemptId 下用现有 `GET /api/attempts/:id?segmentId=...` 加载各段；整节必须全部就绪，部分就绪只允许逐段，不泄露未审内容、答案、提示或字幕。保持现有单段选项 value、回跳、‘播放整段’、‘整段重听’、‘提交本段’等功能。选单篇也显示所属已开放整节；另有“播放整节”。
- 考场仅四级改动，保留 card1/2 作为后端归属。PRE_CHECK 10 分钟仅写作只读；WRITING 30 分钟仅作文可写；LISTENING 原轨实际 durationMs（与已核准停笔点 actualListeningStopMs 分开），仅 25 道听力可写，1 倍单次播放；LISTENING_BUFFER 20 秒听力只读禁播；COLLECT_CARD_1 到 10:10 仅后半卷四类可见只读；READING_TRANSLATION 70 分钟仅后半卷可写；FINISHED 截止等待提交期间不泄题，已提交含提前交卷则返回完整 sections 及 frozenSnapshot 只读红笔复盘。字段 canViewWriting、canAnnotate，其余时钟字段保留。仅测试夹具允许使用注入时长。正式录音若异常长仍保证缓冲和 70 分钟且收卷阶段不消失。停笔期写作答/墨水 403 STOP_WRITING_LOCKED，pendingDrafts 不得绕过。状态轮询 knownPhase 变化及已提交首次返回必须更新 sections；封存后隐藏旧题面和旧答案，不能下发答案键直到已交卷。保持原令牌、断网队列、幂等与末尾 1800ms 在途保护。
- 模考 `PATCH /api/exam/attempts/:id/card` 新增可选 `ink:PaperStroke[]`（该 item 所有页的最新笔迹，[]为清空；同一 section 以首个 item 为批注锚，写作翻译以自己为锚；客观批注不计作答，主观手写计作答）。复用 ink_strokes 表，服务端校验所有权和阶段、幂等替换，不新增正式库迁移。state 额外字段 `inkByItem:Record<string,PaperStroke[]>`（只返回当前允许查看部分），frozenSnapshot 同字段，原 answers 结构不变。客户端 IndexedDB 失败队列与文字/选项合并，不能互相覆盖。模考组件 `ExamBooklet.vue` props `attemptId:string, sections:ExamSection[], answers:Record<string,string>, texts:Record<string,string>, inkByItem:Record<string,PaperStroke[]>, readonly:boolean, review?:{no:number;correct:string;chosen:string|null}[]`，emit `choose(id:string,key:string)`、`text(id:string,value:string)`、`blurText(id:string,value:string)`、`inkChange(id:string,strokes:PaperStroke[])`（该 item 所有页）。外层 ExamClient 合成题目和答案并处理所有保存；正式四级、示例四级均使用同一试卷组件，示例由 ExamClient 构造 ExamSection[]，保留原示例 id。保留预留考试的功能，响应式考场选择器不变。按 section 翻页，标题含题型，讲解不在考场渲染。复盘需显示全部题面及红笔标出所选与正解。禁用状态仍可翻页。

## 验收

只在无 .env、独立 SQLite 和独立端口的副本运行类型检查、构建、Vitest 和 Chrome Playwright。覆盖四级 32 题可练/0 套正式模考的真实边界，缺失音轨、旧标志、封存、跨时段、离线及刷新、重复交卷、笔与触摸、取消、旋转、翻页、抽屉、完整卷面和复盘。模拟放行仅限测试进程内存，正式听校、真时长和物理 OPPO 测试单独记录，不改验收表。
