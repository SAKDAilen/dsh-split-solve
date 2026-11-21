# dsh-split-solve

把一个复杂指令拆分成多个并行子对话、并带独立核验地端到端求解的 DSH Host 插件。它注册一个模型工具 `split_solve`：调用模型负责拆解，插件负责“并行执行 → 独立审查 → 带反馈返修 → 整合交付”。

当前版本：`1.1.0`。

## 它做什么

`split_solve` 把一个复杂指令拆成多个自包含子任务，分派给相互并行的工作代理执行；每个结果由独立审查代理对照该任务的验收标准逐条核验（会打开真实文件/产物，而不是只看 worker 的自述）；未通过的任务带上审查意见重新执行，最多 `maxRounds` 个额外轮次；全部结束后由整合代理把已核验的成果合并成一份最终交付物。

与直接使用 subagent 相比，它多了两道质量关卡：**按验收标准独立核验**与**失败自动返修**。代价是额外的 token 与时间开销（每个任务至少有 worker 与 reviewer 两次子代理调用）。

## 工具用法

工具名：`split_solve`。由调用模型（lead）先完成拆解，再调用本工具。

| 参数 | 必需 | 说明 |
|---|---|---|
| `goal` | 是 | 完整原始指令，需独立成文；worker、审查代理与整合代理都会看到。 |
| `context` | 否 | 所有任务共享的背景：环境事实、约束、约定、文件位置等。 |
| `tasks` | 是 | 子任务数组（1–16 项，推荐 2–8 项），每项 `{ id, prompt, acceptance[] }`。 |
| `maxRounds` | 否 | 审查失败后的额外返修轮数，0–5；未传时使用配置 `maxRounds`（默认 2）。 |

`tasks[]` 每项：

- `id`：任务唯一短 slug。会转为小写、非法字符替换为 `-`、截断到 24 字符，并用于 worker 命名与工作子目录；重复 id 或 slug 后冲突会直接报错。
- `prompt`：完全自包含的任务指令。worker 看不到原始消息，也看不到其他任务，所需背景必须写进 prompt。
- `acceptance`：至少 1 条（建议 2–5 条）具体、可对照核验的验收标准；审查代理只依据这些标准与实际文件/产物裁决。

### 何时使用

- 指令包含两个及以上**基本独立**的部分，可以并行推进（例如调研 + 实现 + 测试 + 文档，或几个互不依赖的文件/分析）。
- 每部分都值得交给一个完整代理自主完成（自己的文件修改、自己的验证）。

### 何时不要使用

- 步骤之间紧密顺序依赖的任务：拆分后无法并行，直接自己做。
- 过于简单的指令：拆分只会增加开销，不会提升质量。
- 拆解质量很差时（任务互相依赖、prompt 不自包含、验收标准含糊）效果会明显下降。

### 拆解质量要求（写给调用模型）

- 2–8 个任务；硬上限 16 个，超过会报错。
- 每个 prompt 自包含：重复所有相关背景。
- 每个任务 2–5 条可核验的验收标准（要交付什么文件/行为/结果）。
- 不共用临时路径：插件把每个 worker 限制在各自的 `<task-id>-work` 子目录；共享事实放 `context`，原始指令放 `goal`。
- 拆解要在调用 `split_solve` 之前完成。

## 流水线

1. **拆解**：调用模型（lead）在拥有完整用户上下文的情况下产出 `tasks`；插件不替模型拆解。
2. **并行执行**：每个任务交给一个全新的 worker 子代理，最多 `maxWorkers` 个并发；每个 worker 只写自己的 `<task-id>-work` 子目录。
3. **独立审查**：结果交给新的 reviewer 子代理，按 `acceptance` 逐条核验真实文件/产物，输出 `{"verdict":"pass"|"fail","issues":[...],"summary":"..."}`。worker 未正常结束（`stopReason !== 'completed'`）时按失败处理。
4. **带反馈返修**：失败任务携带 reviewer 的 `issues` 重新起一个 worker 执行；最多 `maxRounds` 个额外轮次（即总尝试次数最多 `maxRounds + 1`）。
5. **整合**：integrator 子代理把各任务结果按裁决合并为一份最终交付物。

行为细节：

- 单任务调用（`tasks` 只有 1 项）跳过整合，直接把该 worker 的输出作为 `final`。
- 整合代理抛错或返回空内容时，降级为把每个任务结果连同裁决拼接起来，保证不丢工作。
- 单个任务内部异常（启动或执行失败）只记为该任务 `fail`、`stopReason: "error"`，不会中断整条流水线；但 provider 不可用、`workerAgentPreset` 不被 provider 支持等前置错误会让整次调用直接报错。
- 工具声明为并发安全，单次调用的总超时由配置 `timeoutMs` 控制。

## 工作区约定

- 每个 worker 只使用 `<task-id>-work` 子目录（`task-id` 经 slug 规范化），其余路径视为只读；不得留下子目录外的临时文件。
- 审查代理只读核验，不修改交付物。
- 因为所有 worker 共享同一个工作区，拆解时必须保证任务相互独立、不共用临时路径；需要共享的事实统一放进 `context`。

## 配置

配置位置：profile 中 `@local/dsh-split-solve` 插件行的 `config`（补丁文件为 `cordis.patch.yml`）。所有键可选，未设置时使用默认值；数值会夹到允许范围内。

| 键 | 默认 | 说明 |
|---|---|---|
| `provider` | `spawn` | 子代理 provider：`spawn`（全新上下文）/ `fork`（继承上下文）。 |
| `maxWorkers` | `6` | 并行 worker 上限（1–16）。 |
| `maxRounds` | `2` | 审查失败后的额外返修轮数（0–5）。 |
| `maxDepth` | `1` | 传给 worker 子代理的递归深度上限（0–8）；reviewer/integrator 固定使用 1。 |
| `timeoutMs` | `3600000` | 单次 `split_solve` 调用总超时，毫秒（1 000–86 400 000）。 |
| `workerOutputLimit` | `40000` | 结果里每个 worker 输出保留的字符数（1 000–400 000）。 |
| `finalOutputLimit` | `120000` | 结果里最终交付物保留的字符数（1 000–1 000 000）。 |
| `renderWorkerLimit` | `900` | 渲染回复中每个 worker 信息的字符数（100–8 000）。 |
| `renderFinalLimit` | `12000` | 渲染回复中最终交付物的字符数（1 000–120 000）。 |
| `workerAgentPreset` | 未设置 | 可选：worker 使用的 agent preset 名称；provider 不支持该能力时整次调用报错。 |

示例：

```yaml
- insert:
  - id: dsh-split-solve
    name: '@local/dsh-split-solve'
    config:
      maxWorkers: 4
      maxRounds: 1
```

## 返回结果

工具返回 lossless JSON（已去除 undefined 等不可序列化值）：

- `status`：`"complete"`（全部任务通过审查）、`"partial"`（部分通过）、`"failed"`（没有任何任务通过）。
- `goal`：本次传入的 goal。
- `workers[]`：每个任务一项 `{ id, verdict, attempts, stopReason, issues, summary, output }`（异常任务还会带 `diagnostic`）。
  - `verdict`：`"pass"` 或 `"fail"`。
  - `attempts`：实际“执行 + 审查”的次数（含首次执行与每次返修）。worker 启动即失败时为 0。
  - `stopReason`：最后一次执行的子代理结束状态；执行异常时为 `"error"`。
  - `issues`：审查代理给出的具体返修意见（无需返修时为空数组）。
  - `summary`：审查摘要。
  - `output`：最后一次执行的工作输出，按 `workerOutputLimit` 截断。
- `final`：整合后的最终交付物；按 `finalOutputLimit` 截断。

渲染内容（工具结果展示给模型/用户的部分）：

1. 首行：`split_solve <status>: <passed>/<total> task(s) verified.`
2. 每个 worker 一行：`- <id>: <verdict> (end: <stopReason>, <attempts> attempt(s)) — <第一条 issue>`（`attempts` 与 issue 按情况省略，issue 按 `renderWorkerLimit / 4` 截断）。
3. 空行后是 `## Final deliverable`，以及按 `renderFinalLimit` 截断的 `final`；没有交付物时显示 `(none — every task failed verification; see the per-task issues above)`。

## 已知限制

- 需要可用的 subagent provider（默认 `spawn`，DSH 自带；`fork` 也随 DSH 提供）。provider 不可用时工具直接报错。
- 受用户/系统的 subagent 深度与并发设置影响：`maxDepth` 会经 `subagents.resolveMaxDepth` 折算为实际可用深度；并发还受用户 subagent 设置约束。
- worker 共享同一工作区：任务不独立或共用临时路径时可能互相覆盖，这也是“任务越独立效果越好”的原因。
- 紧密顺序依赖的任务不适合拆分；拆分本身消耗额外 token 与时间，任务越多、返修越多开销越大。
- 审查代理只能依据验收标准与工作区中的实际文件/产物核验：验收标准含糊时审查结论也不可靠。
- 传给审查代理的 worker 提交内容按 40 000 字符截断（审查代理被要求以实际文件为准）；传给整合代理的每个结果同样按 40 000 字符截断。
- 单任务调用时 `final` 直接取该 worker 输出，因此受 `workerOutputLimit`（而不是 `finalOutputLimit`）约束。
- 最终交付物与各 worker 输出都可能被相应上限截断，超长内容需以工作区文件为准。

## 目录

- `index.js` — 插件主体（`split_solve` 工具定义、流水线、系统提示词注入）。
- `cordis.patch.yml` — 插件行注入清单。
- `locale/en.json`、`locale/zh.json` — 标题、描述与详情文档路径。
- `docs/DETAIL.md`、`docs/DETAIL.zh.md` — 详情页的两份单图文档。
- `docs/preview.svg` — 详情页特性图（无文字，浅色/深色主题通用）。
- `icon.svg` — 插件图标。
