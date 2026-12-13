# dsh-split-solve

把一个复杂指令拆分成多个并行子对话、并带独立核验地端到端求解的 DSH Host 插件。它注册一个模型工具 `split_solve`：调用模型负责拆解，插件负责“提示词优化 → 并行执行 → 独立审查 → 带反馈返修 → 整合交付”。

当前版本：`1.3.0`。

## 它做什么

`split_solve` 把一个复杂指令拆成多个自包含子任务，先由一个可选的优化代理把每个任务 prompt 改写得更自包含、更可执行，再分派给相互并行的工作代理执行；每个结果由独立审查代理对照该任务的验收标准逐条核验（产物型任务会打开真实文件/产物，而不是只看 worker 的自述；纯文本/答案型任务则直接核验提交文本）；未通过的任务带上审查意见重新执行，最多 `maxRounds` 个额外轮次；全部结束后由整合代理把已核验的成果合并成一份最终交付物。

与直接使用 subagent 相比，它多了三道质量关卡：**按验收标准独立核验**、**失败自动返修**、**可选的运行时 prompt 优化**。代价是额外的 token 与时间开销（每个任务至少有 worker 与 reviewer 两次子代理调用，开启优化时再多一次）。

1.2.0 起，调用模型还可以为每个角色或单个任务选择 **Agent 预设（模式）**，并为子对话指定 **provider / model / 推理等级**。创造模式（`cordis`）的子任务可以编写 DSH 插件；但 `split_solve` 本身从不下载或安装任何插件/包，下载或安装前必须先向用户取得明确同意。1.3.0 起，每个子任务还可以单独设置 **输出 token 上限**（工具参数或任务级 `max_tokens`），并新增可在 DSH **插件页面**直接编辑的默认值与白名单（可选模式、模型、推理等级、全局 token 上限、父权限预设门槛）。

## 工具用法

工具名：`split_solve`。由调用模型（lead）先完成拆解，再调用本工具。

| 参数 | 必需 | 说明 |
|---|---|---|
| `goal` | 是 | 完整原始指令，需独立成文；worker、审查代理与整合代理都会看到。 |
| `context` | 否 | 所有任务共享的背景：环境事实、约束、约定、文件位置等。 |
| `tasks` | 是 | 子任务数组（1–16 项，推荐 2–8 项），每项 `{ id, prompt, acceptance[], mode? }`。 |
| `maxRounds` | 否 | 审查失败后的额外返修轮数，0–5；未传时使用配置 `maxRounds`（默认 2）。 |
| `mode` | 否 | 所有子对话使用的 Agent 预设（模式）。未传时使用各角色配置默认值或继承父对话。 |
| `worker_mode` | 否 | worker 的模式，优先于 `mode`；任务级 `mode` 再优先。 |
| `reviewer_mode` | 否 | reviewer 的模式，优先于 `mode`。 |
| `integrator_mode` | 否 | integrator 的模式，优先于 `mode`。 |
| `optimizer_mode` | 否 | 提示词优化代理的模式，优先于 `mode`。 |
| `provider` | 否 | 所有子对话的 LLM provider；必须与 `model` 一起提供。 |
| `model` | 否 | 所有子对话的 LLM model id；必须与 `provider` 一起提供。 |
| `reasoning_effort` | 否 | 子对话的推理等级；需要同时提供 `provider` 与 `model`。 |
| `max_tokens` | 否 | 所有子对话的输出 token 上限；任务级 `max_tokens` 或角色配置可覆盖，配置 `maxTokens` 是硬上限。 |
| `optimize_prompts` | 否 | 是否先运行一次提示词优化代理；未传时使用配置 `optimizePrompts`（默认开启）。 |

`tasks[]` 每项：

- `id`：任务唯一短 slug。会转为小写、非法字符替换为 `-`、截断到 24 字符，并用于 worker 命名与工作子目录；重复 id 或 slug 后冲突会直接报错。
- `prompt`：完全自包含的任务指令。worker 看不到原始消息，也看不到其他任务，所需背景必须写进 prompt。
- `acceptance`：至少 1 条（建议 2–5 条）具体、可对照核验的验收标准；审查代理只依据这些标准与实际文件/产物裁决。
- `mode`：可选，仅覆盖该任务 worker 的 Agent 预设；优先于 `worker_mode` 与 `mode`。
- `provider` / `model` / `reasoning_effort`：可选，仅覆盖该任务 worker 的 LLM 路线；`provider` 与 `model` 必须成对出现。
- `max_tokens`：可选，仅覆盖该任务 worker 的输出 token 上限；仍然受配置 `maxTokens` 硬上限约束。

### 模式（Agent 预设）选择

可用模式就是当前 DSH 组合中已安装且未损坏的 Agent preset。内置组合通常提供：

| 模式 id | GUI 名称 | 适合 |
|---|---|---|
| `standard` | 标准模式 | 通用任务 |
| `minimal` | 极简模式 | 轻量、只做少量操作的任务 |
| `ptc` | PTC 模式 | 需要程序化工具调用的任务 |
| `cordis` | 创造模式 | 需要编写/修改 DSH 插件、工具或 Cordis 扩展的任务 |

模式值可以是 id，也可以是内置中文/英文显示名（如 `创造模式`、`极简模式`、`PTC 模式`）；插件会优先按 id 精确匹配，再尝试别名。

优先级从高到低：

1. 任务级 `tasks[].mode`（只影响该任务 worker）
2. 角色参数 `worker_mode` / `reviewer_mode` / `integrator_mode` / `optimizer_mode`
3. 全局参数 `mode`
4. 配置中的角色默认值 `workerAgentPreset` / `reviewerAgentPreset` / `integratorAgentPreset` / `optimizerAgentPreset`
5. 配置中的 `agentPreset`
6. 未设置则继承父对话的组成（由 DSH 决定）

显式模式要求：子代理 provider 不能是 `inheritsParentContext` 的（即通常要用 `spawn`，不能用 `fork`），且 provider 必须声明支持 `agentPreset`。`allowedAgentPresets` 配置为 `[]` 时，所有模式参数会从工具 schema 中移除，模式选择被禁用。

### 模型 / 推理等级选择

`provider` + `model` 必须同时出现；`reasoning_effort` 单独出现会报错。实际生效的路线按“角色配置 < 全局配置 < 工具参数”合并，工具参数会覆盖所有角色。优先级从高到低：

1. 工具参数 `provider` / `model` / `reasoning_effort`（应用到所有子对话）
2. 角色配置 `workerAgentOptions` / `reviewerAgentOptions` / `integratorAgentOptions` / `optimizerAgentOptions`
3. 全局配置 `agentOptions`
4. 未设置则由 DSH 继承父对话路线或使用 provider 默认路线

如果工具参数显式给了 `provider` + `model` 但没给 `reasoning_effort`，子对话使用该模型的默认推理等级，而不是继承角色配置里的 effort。配置 `allowedModels` 可限制允许的路线；未设置时接受任何能被 `llm.resolveCallConfig` 解析的路线。显式路线要求 provider 声明支持 `agentOptions`。

### Token 上限

- 工具参数 `max_tokens` 应用到所有子对话；`tasks[].max_tokens` 只覆盖该任务 worker。
- 配置里的 `maxTokens` 是全局硬上限，`workerMaxTokens` / `reviewerMaxTokens` / `integratorMaxTokens` / `optimizerMaxTokens` 是各角色默认值；任务级与工具参数只能把上限设得更低，不能突破 `maxTokens`。
- 留空或 `0` 表示不额外限制，仍受所选模型自身的输出上限约束。
- token 上限通过子代理启动参数 `agentOptions.maxTokens` 传递，provider 必须声明支持 `agentOptions`；否则整次调用会在启动子对话前报错。

## 插件页面配置

DSH 的 **插件 → split-solve** 页面提供可视化配置，保存后由宿主插件重启并立即生效（正在进行的 `split_solve` 调用不受影响）。页面编辑的是**默认值与白名单**；调用时的 `mode` / `provider` / `model` / `reasoning_effort` / `max_tokens` 仍可逐角色或逐任务覆盖，但白名单与 `maxTokens` 硬上限优先。

页面包含：默认 Agent 模式、允许的模式（含插件扩展的模式）、是否允许调用时选择模型/推理等级、允许的模型、允许的推理等级、全局 token 上限、最大并行 worker 数、默认返修轮数、是否默认启用提示词优化、允许的父权限预设。角色级默认值（`workerAgentPreset` 等）与角色 token 上限目前仍需写在插件配置里。

## 何时使用

- 指令包含两个及以上**基本独立**的部分，可以并行推进（例如调研 + 实现 + 测试 + 文档，或几个互不依赖的文件/分析）。
- 每部分都值得交给一个完整代理自主完成（自己的文件修改、自己的验证）。

## 何时不要使用

- 步骤之间紧密顺序依赖的任务：拆分后无法并行，直接自己做。
- 过于简单的指令：拆分只会增加开销，不会提升质量。
- 拆解质量很差时（任务互相依赖、prompt 不自包含、验收标准含糊）效果会明显下降。

## 拆解质量要求（写给调用模型）

- 2–8 个任务；硬上限 16 个，超过会报错。
- 每个 prompt 自包含：重复所有相关背景。
- 每个任务 2–5 条可核验的验收标准（要交付什么文件/行为/结果）。
- 不共用临时路径：插件把每个 worker 限制在各自的 `<task-id>-work` 子目录；共享事实放 `context`，原始指令放 `goal`。
- 拆解要在调用 `split_solve` 之前完成。

## 流水线

1. **拆解**：调用模型（lead）在拥有完整用户上下文的情况下产出 `tasks`；插件不替模型拆解。
2. **提示词优化**（默认开启）：一个优化代理读取 `goal`、`context` 与全部任务，返回每个任务改写后的 prompt。验收标准保持不变；优化失败或没有可用结果时自动回退到原始 prompt。
3. **并行执行**：每个任务交给一个全新的 worker 子代理，最多 `maxWorkers` 个并发；每个 worker 只写自己的 `<task-id>-work` 子目录。
4. **独立审查**：结果交给新的 reviewer 子代理，按 `acceptance` 逐条核验：产物型任务读取真实文件/产物，纯文本/答案型任务直接核验提交文本，输出 `{"verdict":"pass"|"fail","issues":[...],"summary":"..."}`。worker 未正常结束（`stopReason !== 'completed'`）时按失败处理。
5. **带反馈返修**：失败任务携带 reviewer 的 `issues` 重新起一个 worker 执行；最多 `maxRounds` 个额外轮次（即总尝试次数最多 `maxRounds + 1`）。
6. **整合**：integrator 子代理把各任务结果按裁决合并为一份最终交付物。

行为细节：

- 单任务调用（`tasks` 只有 1 项）跳过整合，直接把该 worker 的输出作为 `final`。
- 优化代理只改写 `prompt`；`acceptance`、任务 id 与角色模式不变。优化结果里未知 id、空 prompt、过短 prompt 会被忽略；一个可用项都没有时按失败回退。
- 整合代理抛错或返回空内容时，降级为把每个任务结果连同裁决拼接起来，保证不丢工作。
- 单个任务内部异常（启动或执行失败）只记为该任务 `fail`、`stopReason: "error"`，不会中断整条流水线；但 provider 不可用、模式不支持、模型路线无法解析等前置错误会让整次调用直接报错。
- 工具声明为并发安全，单次调用的总超时由配置 `timeoutMs` 控制。

## 插件与用户同意

- `split_solve` **从不**下载、安装、启用或删除任何插件/包，也不调用 `plugin_manager` 去安装。
- 创造模式子任务可以在自己的工作目录里编写插件源码；下载依赖、安装 bundle、启用插件等动作必须由 lead 在取得用户明确同意后执行（使用 `ask_user_question` 询问，再用 `plugin_manager`）。
- 子对话的 approval policy 是 `never`，所以不要在子任务里要求审批或安装；把它们留给 lead。

## 工作区约定

- 每个 worker 只使用 `<task-id>-work` 子目录（`task-id` 经 slug 规范化），其余路径视为只读；不得留下子目录外的临时文件。
- 审查代理只读核验，不修改交付物。
- 因为所有 worker 共享同一个工作区，拆解时必须保证任务相互独立、不共用临时路径；需要共享的事实统一放进 `context`。

## 配置

配置位置：profile 中 `@local/dsh-split-solve` 插件行的 `config`（补丁文件为 `cordis.patch.yml`）。所有键可选，未设置时使用默认值；数值会夹到允许范围内。

| 键 | 默认 | 说明 |
|---|---|---|
| `provider` | `spawn` | 子代理 provider：`spawn`（全新上下文）/ `fork`（继承上下文）。显式模式通常要求 `spawn`。 |
| `maxWorkers` | `6` | 并行 worker 上限（1–16）。 |
| `maxRounds` | `2` | 审查失败后的额外返修轮数（0–5）。 |
| `maxDepth` | `1` | 传给 worker 子代理的递归深度上限（0–8）；reviewer/optimizer/integrator 固定使用 1。 |
| `timeoutMs` | `3600000` | 单次 `split_solve` 调用总超时，毫秒（1 000–86 400 000）。 |
| `workerOutputLimit` | `40000` | 结果里每个 worker 输出保留的字符数（1 000–400 000）。 |
| `finalOutputLimit` | `120000` | 结果里最终交付物保留的字符数（1 000–1 000 000）。 |
| `renderWorkerLimit` | `900` | 渲染回复中每个 worker 信息的字符数（100–8 000）。 |
| `renderFinalLimit` | `12000` | 渲染回复中最终交付物的字符数（1 000–120 000）。 |
| `agentPreset` | 未设置 | 所有子对话的默认模式；可写 id 或内置显示名。 |
| `workerAgentPreset` | 未设置 | worker 模式默认值，优先于 `agentPreset`。 |
| `reviewerAgentPreset` | 未设置 | reviewer 模式默认值，优先于 `agentPreset`。 |
| `integratorAgentPreset` | 未设置 | integrator 模式默认值，优先于 `agentPreset`。 |
| `optimizerAgentPreset` | 未设置 | 优化代理模式默认值；未设置时依次回退到 `integratorAgentPreset`、`agentPreset`。 |
| `allowedAgentPresets` | 未设置 | 可选白名单（数组）。未设置 = 所有已安装且未损坏的 preset 可选；`[]` = 禁用模式参数。 |
| `allowedEfforts` | 未设置 | 可选推理等级白名单，例如 `[off, low, high, max]`；未设置 = 不额外限制。 |
| `maxTokens` | 未设置 | 所有子对话的输出 token 硬上限；`0` 或不设置 = 不额外限制。 |
| `workerMaxTokens` | 未设置 | worker 默认输出 token 上限，不得超过 `maxTokens`。 |
| `reviewerMaxTokens` | 未设置 | reviewer 默认输出 token 上限，不得超过 `maxTokens`。 |
| `integratorMaxTokens` | 未设置 | integrator 默认输出 token 上限，不得超过 `maxTokens`。 |
| `optimizerMaxTokens` | 未设置 | 优化代理默认输出 token 上限；未设置时回退到 `maxTokens`。 |
| `allowedPermissionPresets` | 未设置 | 可选父权限预设白名单；只允许在这些权限预设下调用 `split_solve`，不是给子对话单独授权。 |
| `modelSelection` | `true` | 是否在工具 schema 中暴露 `provider`/`model`/`reasoning_effort`；`false` 时仍可使用下面的配置路线。 |
| `allowedModels` | 未设置 | 可选模型白名单，元素为 `"provider/model"` 或 `{provider, model}`；未设置时接受任何能被 DSH 解析的显式路线。 |
| `agentOptions` | 未设置 | 所有子对话的默认路线 `{provider, model, reasoningEffort?, maxTokens?}`。 |
| `workerAgentOptions` | 未设置 | worker 路线默认值，优先于 `agentOptions`。 |
| `reviewerAgentOptions` | 未设置 | reviewer 路线默认值，优先于 `agentOptions`。 |
| `integratorAgentOptions` | 未设置 | integrator 路线默认值，优先于 `agentOptions`。 |
| `optimizerAgentOptions` | 未设置 | 优化代理路线默认值；未设置时回退到 `integratorAgentOptions`、`agentOptions`。 |
| `optimizePrompts` | `true` | 是否默认运行提示词优化代理；工具参数 `optimize_prompts` 可覆盖。 |

示例：

```yaml
- insert:
  - id: dsh-split-solve
    name: '@local/dsh-split-solve'
    config:
      maxWorkers: 4
      maxRounds: 1
      maxTokens: 60000
      allowedEfforts: [off, low, high, max]
      agentPreset: standard
      reviewerAgentPreset: minimal
      agentOptions:
        provider: deepseek-account
        model: deepseek-flash
        reasoningEffort: max
      allowedModels:
        - deepseek-account/deepseek-flash
```

## 返回结果

工具返回 lossless JSON（已去除 undefined 等不可序列化值）：

- `status`：`"complete"`（全部任务通过审查）、`"partial"`（部分通过）、`"failed"`（没有任何任务通过）。
- `goal`：本次传入的 goal。
- `modes`：实际使用的角色模式；只包含显式设置了的角色（`worker`/`reviewer`/`integrator`/`optimizer`）。
- `routes`：实际使用的角色模型路线标签，如 `"deepseek-account/deepseek-flash (max)"`；只包含显式路线。
- `tokens`：实际应用的各角色 token 上限，如 `{"worker":8000,"reviewer":4000}`；只包含显式设置的角色。
- `optimization`：`{status, summary?, tasks?, error?}`。
  - `status`：`"applied"` / `"skipped"` / `"failed"`。
  - `tasks`：实际改写成功的任务 id 列表。
- `workers[]`：每个任务一项 `{ id, verdict, attempts, stopReason, issues, summary, mode, model, maxTokens, output }`（异常任务还会带 `diagnostic`）。
  - `verdict`：`"pass"` 或 `"fail"`。
  - `attempts`：实际“执行 + 审查”的次数（含首次执行与每次返修）。worker 启动即失败时为 0。
  - `stopReason`：最后一次执行的子代理结束状态；执行异常时为 `"error"`。
  - `issues`：审查代理给出的具体返修意见（无需返修时为空数组）。
  - `summary`：审查摘要。
  - `mode`：该任务 worker 实际使用的模式（未显式设置时省略）。
  - `model`：该任务 worker 实际使用的模型路线标签（未显式设置时省略）。
  - `maxTokens`：该任务 worker 实际使用的输出 token 上限（未设置时省略）。
  - `output`：最后一次执行的工作输出，按 `workerOutputLimit` 截断。
- `final`：整合后的最终交付物；按 `finalOutputLimit` 截断。

渲染内容（工具结果展示给模型/用户的部分）：

1. 首行：`split_solve <status>: <passed>/<total> task(s) verified.`
2. 若优化生效，追加一行 `Prompt optimization: applied to N task(s) — <summary>.`；失败时追加 `Prompt optimization: failed — <error>.`
3. 若有 token 上限，追加一行 `Token limits: worker 8000, reviewer 4000.`。
4. 每个 worker 一行：`- <id>: <verdict> (end: <stopReason>, <attempts> attempt(s), mode: <mode>, model: <model>, max <n> tok) — <第一条 issue>`（未设置的字段按情况省略，issue 按 `renderWorkerLimit / 4` 截断）。
5. 空行后是 `## Final deliverable`，以及按 `renderFinalLimit` 截断的 `final`；没有交付物时显示 `(none — every task failed verification; see the per-task issues above)`。

## 已知限制

- 需要可用的 subagent provider（默认 `spawn`，DSH 自带；`fork` 也随 DSH 提供）。provider 不可用时工具直接报错。
- 显式模式需要 `agentPresets` 服务与支持 `agentPreset` 的 provider；`fork` 因为继承父对话，不能应用显式模式。
- 显式模型路线需要 provider 声明支持 `agentOptions`，并通过 `llm.resolveCallConfig` 预检；否则整次调用在启动任何子对话之前报错。
- 受用户/系统的 subagent 深度与并发设置影响：`maxDepth` 会经 `subagents.resolveMaxDepth` 折算为实际可用深度；并发还受用户 subagent 设置约束。
- worker 共享同一工作区：任务不独立或共用临时路径时可能互相覆盖，这也是“任务越独立效果越好”的原因。
- 紧密顺序依赖的任务不适合拆分；拆分本身消耗额外 token 与时间，任务越多、返修越多、开启优化时开销越大。
- 审查代理只能依据验收标准与实际交付物核验：产物型任务看工作区文件/产物，纯文本/答案型任务看 worker 提交文本；验收标准含糊时审查结论也不可靠。
- 传给审查代理的 worker 提交内容按 40 000 字符截断（产物型任务以实际文件为准）；传给整合代理的每个结果同样按 40 000 字符截断。
- 单任务调用时 `final` 直接取该 worker 输出，因此受 `workerOutputLimit`（而不是 `finalOutputLimit`）约束。
- 最终交付物与各 worker 输出都可能被相应上限截断，超长内容需以工作区文件为准。
- `split_solve` 不会下载/安装插件；创造模式任务只负责编写源码，安装与启用由 lead 在用户同意后执行。
- 子对话能用哪些插件/工具由所选 Agent 预设决定；权限与沙箱继承主对话，DSH 子代理接口不支持给单个子对话单独放宽权限（子对话的审批始终为 `never`）。`allowedPermissionPresets` 只限制“在哪些父权限预设下可以调用 split_solve”。
- token 上限依赖 provider 的 `agentOptions` 能力；子对话仍受所选模型自身的输出上限与上下文窗口约束。

## 目录

- `index.js` — 插件主体（`split_solve` 工具定义、流水线、系统提示词注入、Config 架构）。
- `client.js` — 插件页面的可视化配置面板（模式/模型/推理等级白名单、token 上限、权限门槛）。
- `cordis.patch.yml` — 插件行注入清单。
- `locale/en.json`、`locale/zh.json` — 标题、描述与详情文档路径。
- `docs/DETAIL.md`、`docs/DETAIL.zh.md` — 详情页的两份单图文档。
- `docs/preview.svg` — 详情页特性图（无文字，浅色/深色主题通用）。
- `icon.svg` — 插件图标。
