// @local/dsh-split-solve
// Split one complex instruction into parallel sub-conversations:
//   decompose (lead model) -> fan out to worker agents (parallel)
//   -> verify each result against its acceptance criteria (reviewer agent)
//   -> retry failures with reviewer feedback -> integrate into one final deliverable.
//
// Host-only cordis bundle. Registers one model-facing tool: `split_solve`.

const DEFAULTS = {
  provider: 'spawn', // local in-process spawn backend (shipped with DSH)
  maxWorkers: 6, // max parallel worker agents
  maxRounds: 2, // extra retry rounds after a failed review
  maxDepth: 1, // subagent recursion cap handed to every child
  timeoutMs: 3_600_000, // tool timeout: children may run long
  workerOutputLimit: 40_000, // chars of each worker output kept in the result
  finalOutputLimit: 120_000, // chars of the final deliverable kept in the result
  renderWorkerLimit: 900, // chars per worker shown in the rendered reply
  renderFinalLimit: 12_000, // chars of the final deliverable shown in the rendered reply
  workerAgentPreset: undefined, // optional agent preset name for workers
};

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function resolveConfig(config) {
  const raw = config && typeof config === 'object' ? config : {};
  const provider = typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : DEFAULTS.provider;
  const preset = typeof raw.workerAgentPreset === 'string' && raw.workerAgentPreset.trim() ? raw.workerAgentPreset.trim() : undefined;
  return {
    provider,
    maxWorkers: clampInt(raw.maxWorkers, DEFAULTS.maxWorkers, 1, 16),
    maxRounds: clampInt(raw.maxRounds, DEFAULTS.maxRounds, 0, 5),
    maxDepth: raw.maxDepth === undefined ? DEFAULTS.maxDepth : clampInt(raw.maxDepth, DEFAULTS.maxDepth, 0, 8),
    timeoutMs: clampInt(raw.timeoutMs, DEFAULTS.timeoutMs, 1_000, 24 * 3_600_000),
    workerOutputLimit: clampInt(raw.workerOutputLimit, DEFAULTS.workerOutputLimit, 1_000, 400_000),
    finalOutputLimit: clampInt(raw.finalOutputLimit, DEFAULTS.finalOutputLimit, 1_000, 1_000_000),
    renderWorkerLimit: clampInt(raw.renderWorkerLimit, DEFAULTS.renderWorkerLimit, 100, 8_000),
    renderFinalLimit: clampInt(raw.renderFinalLimit, DEFAULTS.renderFinalLimit, 1_000, 120_000),
    workerAgentPreset: preset,
  };
}

function textOf(output) {
  if (!Array.isArray(output)) return '';
  return output
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function truncate(s, n) {
  if (typeof s !== 'string') return s;
  return s.length <= n ? s : s.slice(0, n) + `\n…[truncated ${s.length - n} chars]`;
}

function abortError(signal) {
  const reason = signal && signal.reason;
  return reason instanceof Error ? reason : new Error('split_solve aborted');
}

let nameSeq = 0; // per plugin module; combined with a per-apply namespace so names stay unique
let applySeq = 0;

function slug(id) {
  const s = String(id)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (s || 'task').slice(0, 24);
}

// Strip undefined/function/symbol/bigint values and non-finite numbers so the
// tool result is guaranteed to be lossless JSON (the tool executor validates this).
function jsonSafe(value) {
  if (value === null || typeof value !== 'object') {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
      return undefined;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => jsonSafe(v));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const s = jsonSafe(v);
    if (s !== undefined) out[k] = s;
  }
  return out;
}

function uniqueChildName(ns, base) {
  const raw = `s-${ns}-${++nameSeq}-${base}`;
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '').slice(0, 32);
  return cleaned || `s-${ns}-${++nameSeq}`;
}

// Resolve a delegation depth against the user's subagent setting when the service
// supports it. Falls back to the configured number; undefined means "let the
// provider enforce its own policy" and is simply not forwarded.
function resolveDepth(ctx, requested) {
  if (requested === undefined) return undefined;
  try {
    const fn = ctx.subagents.resolveMaxDepth;
    if (typeof fn === 'function') {
      const resolved = fn.call(ctx.subagents, requested);
      if (typeof resolved === 'number' || resolved === undefined) return resolved;
    }
  } catch {
    /* keep the configured value */
  }
  return requested;
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

function buildWorkerPrompt(args, task, previousIssues) {
  const folder = `${slug(task.id)}-work`;
  const parts = [];
  parts.push(
    'You are a WORKER agent inside a parallel problem-solving pipeline. Several workers run concurrently on different parts of one overall goal.'
  );
  parts.push(`OVERALL GOAL:\n${args.goal}`);
  if (args.context) parts.push(`SHARED CONTEXT (applies to every worker):\n${args.context}`);
  parts.push(`YOUR ASSIGNED TASK (id: ${task.id}):\n${task.prompt}`);
  if (Array.isArray(task.acceptance) && task.acceptance.length) {
    parts.push(
      'ACCEPTANCE CRITERIA — an independent reviewer will verify your deliverable against exactly these, inspecting the real files:\n' +
        task.acceptance.map((c, i) => `${i + 1}. ${c}`).join('\n')
    );
  }
  if (Array.isArray(previousIssues) && previousIssues.length) {
    parts.push(
      'A PREVIOUS ATTEMPT WAS REJECTED BY THE REVIEWER. Your new submission must fix every issue below:\n' +
        previousIssues.map((s, i) => `${i + 1}. ${s}`).join('\n')
    );
  }
  parts.push(`WORK RULES:
- Work independently and autonomously; do not wait for other workers.
- Use your tools (files, shell, web, etc.) to actually complete the task — do not just describe what you would do.
- The workspace is shared with other workers: create and edit files only inside the subfolder "${folder}" (relative to the current working directory), and treat everything else as read-only unless the task explicitly says otherwise.
- Do not modify other tasks' folders and do not leave scratch files outside "${folder}".
- Finish with a final message that IS the deliverable: full answer text, or the path of every artifact plus a complete description of it, and a short note on what you verified yourself. The integrator sees only this message.`);
  return parts.join('\n\n');
}

function buildReviewerPrompt(args, task, output, stopReason, diagnostic) {
  const folder = `${slug(task.id)}-work`;
  const parts = [];
  parts.push(
    'You are a REVIEWER agent in a parallel problem-solving pipeline. Verify one worker deliverable against its acceptance criteria and report a verdict. You did not write this deliverable.'
  );
  parts.push(`OVERALL GOAL:\n${args.goal}`);
  if (args.context) parts.push(`SHARED CONTEXT:\n${args.context}`);
  parts.push(`ASSIGNED TASK (id: ${task.id}):\n${task.prompt}`);
  parts.push(
    'ACCEPTANCE CRITERIA (the verdict is pass only if every one of them is fully and demonstrably met):\n' +
      (task.acceptance ?? []).map((c, i) => `${i + 1}. ${c}`).join('\n')
  );
  if (stopReason !== 'completed') {
    parts.push(
      `WORKER END STATE: ${stopReason}${diagnostic ? ` (${diagnostic})` : ''}. A worker that did not finish normally normally means fail.`
    );
  }
  parts.push(
    `WORKER'S SUBMISSION (may be truncated — inspect the actual files in the workspace when in doubt):\n${truncate(output, 40_000) || '(empty submission)'}`
  );
  parts.push(`REVIEW RULES:
- Actually verify: read the files and run commands in the workspace as needed. The worker was told to keep its artifacts in the subfolder "${folder}".
- Do not fix or edit the deliverable; only inspect it. Do not write files outside a reviewer scratch note.
- Reply with a single JSON object matching {"verdict": "pass" | "fail", "issues": [string, ...], "summary": string}.
- verdict "pass" only if every acceptance criterion is demonstrably met by the actual deliverable. If any criterion is unmet, unverifiable, or the worker ended with state other than "completed", the verdict is "fail".
- "issues" must be concrete, actionable feedback the worker can use to fix the deliverable; it is sent to the worker verbatim on retry.`);
  return parts.join('\n\n');
}

function buildIntegratorPrompt(args, entries) {
  const parts = [];
  parts.push(
    'You are the INTEGRATION agent of a parallel problem-solving pipeline. All worker tasks have finished and each result was reviewed.'
  );
  parts.push(`OVERALL GOAL:\n${args.goal}`);
  if (args.context) parts.push(`SHARED CONTEXT:\n${args.context}`);
  parts.push(
    'Below are the deliverables of the parallel worker tasks, tagged with their verification verdict. Merge them into ONE coherent final deliverable that fully answers the overall goal:\n' +
      entries
        .map((e) => `--- TASK ${e.id} [${e.verdict}] ---\n${truncate(e.output, 40_000) || `(no output; reviewer issues: ${(e.issues ?? []).join('; ') || 'none recorded'})`}`)
        .join('\n\n')
  );
  parts.push(`INTEGRATION RULES:
- The final deliverable is what the user reads: it must stand alone, be complete, well structured, and answer the goal end to end.
- Prefer content from verified (pass) tasks. Where a task failed, say so briefly and do not invent its content.
- Keep every artifact path and important fact. Resolve contradictions by trusting verified results.
- Write in the same language as the overall goal.
- Your final message IS the deliverable.`);
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// Subagent plumbing
// ---------------------------------------------------------------------------

const REVIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    issues: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
  },
  required: ['verdict', 'issues', 'summary'],
};

function normaliseVerdict(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.verdict !== 'pass' && obj.verdict !== 'fail') return null;
  return {
    verdict: obj.verdict,
    issues: Array.isArray(obj.issues) ? obj.issues.map(String) : [],
    summary: typeof obj.summary === 'string' ? obj.summary : '',
  };
}

function parseVerdict(text) {
  if (!text) return { verdict: 'fail', issues: [], summary: '' };
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      const parsed = normaliseVerdict(JSON.parse(text.slice(first, last + 1)));
      if (parsed) return parsed;
    } catch {
      /* fall through to the regex scan */
    }
  }
  const m = text.match(/"verdict"\s*:\s*"(pass|fail)"/i) ?? text.match(/\bverdict\b[^a-z]{0,10}(pass|fail)\b/i);
  return { verdict: m ? m[1].toLowerCase() : 'fail', issues: [], summary: '' };
}

function providerMissingMessage(name) {
  return `split_solve: subagent provider "${name}" is not available. The "spawn" and "fork" providers are shipped with DSH; check the bundle config.`;
}

async function startChild(ctx, cfg, exec, controller, ns, opts) {
  const provider = ctx.subagents.getProvider(cfg.provider);
  if (!provider) throw new Error(providerMissingMessage(cfg.provider));
  const caps = provider.capabilities ?? {};
  const spec = {
    provider: cfg.provider,
    label: opts.label,
    name: uniqueChildName(ns, opts.nameBase),
    prompt: [{ type: 'text', text: opts.prompt }],
    parent: exec.agent,
    delivery: 'parent',
    signal: controller.signal,
  };
  if (opts.agentPreset && caps.agentPreset !== false) spec.agentPreset = opts.agentPreset;
  if (opts.maxDepth !== undefined && caps.depthLimit !== false) spec.maxDepth = opts.maxDepth;
  if (opts.outputSchema && caps.outputSchema !== false) spec.outputSchema = opts.outputSchema;
  const activation = await ctx.subagents.startActivation(spec);
  try {
    const result = await activation.result;
    return {
      output: textOf(result.output),
      structured: result.structured,
      stopReason: result.stopReason,
      diagnostic: result.diagnostic,
    };
  } finally {
    try {
      await activation.dispose();
    } catch {
      /* disposal is best-effort: the child is already settled */
    }
  }
}

async function runPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(lanes);
  return results;
}

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

function buildDefinition(ctx, cfg, ns) {
  const outputSchema = {
    type: 'object',
    additionalProperties: true,
    properties: {
      status: { type: 'string' },
      goal: { type: 'string' },
      workers: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            id: { type: 'string' },
            verdict: { type: 'string' },
            attempts: { type: 'integer' },
            stopReason: { type: 'string' },
            issues: { type: 'array', items: { type: 'string' } },
            summary: { type: 'string' },
          },
        },
      },
      final: { type: 'string' },
    },
    required: ['status', 'workers', 'final'],
  };

  const integrationFallback = (results) =>
    results
      .map((r) => {
        const body = r.output || '';
        const notes = Array.isArray(r.issues) && r.issues.length ? '\n\nReviewer issues:\n' + r.issues.map((s) => `- ${s}`).join('\n') : '';
        return `## Task ${r.id} [${r.verdict}${r.verdict === 'pass' ? '' : ' — unverified'}]\n\n${body || '(no output)'}${notes}`;
      })
      .join('\n\n');

  return {
    name: 'split_solve',
    description:
      'Split one complex instruction into N parallel sub-conversations and solve it end to end. ' +
      'You (the caller) decompose the instruction first: pass `tasks`, a list of independent subtasks, each with a self-contained `prompt` and 2-5 concrete checkable `acceptance` criteria. ' +
      'The tool then fans each task out to a fresh worker agent that runs in parallel, has every result verified by an independent reviewer agent against its acceptance criteria (the reviewer actually inspects files/artifacts), ' +
      'retries failed tasks with the reviewer feedback (up to maxRounds extra rounds), and finally integrates all verified results into one final deliverable. ' +
      'Use it when the instruction naturally decomposes into 2 or more independent parts (e.g. research + implementation + tests + docs). ' +
      'Decomposition quality bar: 2-8 tasks (hard cap 16); every task fully self-contained (workers never see the original message); no shared scratch paths (each worker is confined to its own "<id>-work" subfolder); everything shared goes into `context`; put the original instruction verbatim into `goal`. ' +
      'The result reports status "complete" (all verified), "partial" (some verified), or "failed" (none verified), the per-task verdicts/attempts/issues, and the integrated final deliverable.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['goal', 'tasks'],
      properties: {
        goal: {
          type: 'string',
          description: 'The complete original user instruction, restated so it stands alone as the shared goal every worker and the integrator sees.',
        },
        context: {
          type: 'string',
          description: 'Optional shared background: environment facts, constraints, conventions, file locations every worker needs.',
        },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'prompt', 'acceptance'],
            properties: {
              id: {
                type: 'string',
                description: 'Short unique slug for this task (letters, digits, -, _). Used to name the worker and its artifact subfolder.',
              },
              prompt: {
                type: 'string',
                description: 'Self-contained instruction for the worker. Include every detail it needs; do not assume it saw the original message or other tasks.',
              },
              acceptance: {
                type: 'array',
                minItems: 1,
                items: { type: 'string' },
                description: '2-5 concrete, checkable acceptance criteria the reviewer will verify against the actual deliverables.',
              },
            },
          },
        },
        maxRounds: {
          type: 'integer',
          minimum: 0,
          maximum: 5,
          description: 'Extra retry rounds after a failed review (default 2). Each retry gives the worker the reviewer feedback.',
        },
      },
    },
    output: {
      schema: outputSchema,
      render: (_args, value) => {
        const workers = Array.isArray(value.workers) ? value.workers : [];
        const passed = workers.filter((w) => w.verdict === 'pass').length;
        const lines = [];
        lines.push(`split_solve ${value.status}: ${passed}/${workers.length} task(s) verified.`);
        for (const w of workers) {
          const firstIssue = Array.isArray(w.issues) && w.issues.length ? truncate(String(w.issues[0]), cfg.renderWorkerLimit / 4) : '';
          const attempts = typeof w.attempts === 'number' ? `, ${w.attempts} attempt(s)` : '';
          lines.push(`- ${w.id}: ${w.verdict} (end: ${w.stopReason}${attempts})${firstIssue ? ` — ${firstIssue}` : ''}`);
        }
        lines.push('');
        lines.push('## Final deliverable');
        const final = String(value.final ?? '');
        lines.push(truncate(final, cfg.renderFinalLimit) || '(none — every task failed verification; see the per-task issues above)');
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    timeoutMs: cfg.timeoutMs,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      if (!exec || !exec.agent) {
        throw new Error('split_solve requires a calling agent (exec.agent was undefined).');
      }
      if (typeof args.goal !== 'string' || !args.goal.trim()) {
        throw new Error('split_solve: `goal` must be a non-empty string.');
      }
      const taskList = Array.isArray(args.tasks) ? args.tasks : [];
      if (taskList.length === 0) {
        throw new Error(
          'split_solve: `tasks` must be a non-empty array. Decompose the instruction into 2-8 independent subtasks, each with {id, prompt, acceptance}.'
        );
      }
      if (taskList.length > 16) {
        throw new Error(`split_solve: at most 16 tasks are supported, got ${taskList.length}. Merge related subtasks.`);
      }
      const seenIds = new Set();
      const seenSlugs = new Set();
      for (const t of taskList) {
        if (!t || typeof t.id !== 'string' || !t.id.trim() || typeof t.prompt !== 'string' || !t.prompt.trim()) {
          throw new Error('split_solve: every task needs a non-empty string `id` and string `prompt`.');
        }
        if (!Array.isArray(t.acceptance) || t.acceptance.length === 0) {
          throw new Error(`split_solve: task "${t.id}" needs at least one acceptance criterion.`);
        }
        if (seenIds.has(t.id)) throw new Error(`split_solve: duplicate task id "${t.id}".`);
        seenIds.add(t.id);
        const s = slug(t.id);
        if (seenSlugs.has(s)) throw new Error(`split_solve: task ids "${t.id}" collide after slugging into "${s}".`);
        seenSlugs.add(s);
      }

      const provider = ctx.subagents.getProvider(cfg.provider);
      if (!provider) throw new Error(providerMissingMessage(cfg.provider));
      if (cfg.workerAgentPreset && provider.capabilities && provider.capabilities.agentPreset === false) {
        throw new Error(
          `split_solve: provider "${cfg.provider}" does not support workerAgentPreset ("${cfg.workerAgentPreset}"); remove that config or use the spawn provider.`
        );
      }

      const maxRounds =
        typeof args.maxRounds === 'number' && Number.isFinite(args.maxRounds)
          ? Math.min(5, Math.max(0, Math.floor(args.maxRounds)))
          : cfg.maxRounds;
      const workerDepth = resolveDepth(ctx, cfg.maxDepth);
      const reviewDepth = resolveDepth(ctx, 1);

      const controller = new AbortController();
      const onAbort = () => controller.abort(exec.signal.reason);
      exec.signal.addEventListener('abort', onAbort, { once: true });

      try {
        if (exec.signal.aborted) throw abortError(exec.signal);

        const startWorker = (task, previousIssues) =>
          startChild(ctx, cfg, exec, controller, ns, {
            label: `split-worker ${task.id}`,
            nameBase: `worker-${slug(task.id)}`,
            prompt: buildWorkerPrompt(args, task, previousIssues),
            agentPreset: cfg.workerAgentPreset,
            maxDepth: workerDepth,
          });

        const review = async (task, attempt) => {
          const child = await startChild(ctx, cfg, exec, controller, ns, {
            label: `split-review ${task.id}`,
            nameBase: `review-${slug(task.id)}`,
            prompt: buildReviewerPrompt(args, task, attempt.output, attempt.stopReason, attempt.diagnostic),
            maxDepth: reviewDepth,
            outputSchema: REVIEW_OUTPUT_SCHEMA,
          });
          const structured = normaliseVerdict(child.structured && typeof child.structured === 'object' ? child.structured : null);
          if (structured) return structured;
          // The reviewer's final message is the verdict; trust a clearly parsed one
          // even when the provider could not attach structured output.
          return parseVerdict(child.output);
        };

        const results = await runPool(taskList, cfg.maxWorkers, async (task) => {
          let attempts = 0;
          try {
            let attempt = await startWorker(task, undefined);
            let verdict = { verdict: 'fail', issues: [], summary: '' };
            for (let round = 0; round <= maxRounds; round++) {
              if (controller.signal.aborted) throw abortError(controller.signal);
              attempts++;
              verdict = await review(task, attempt);
              if (verdict.verdict === 'pass') break;
              if (round === maxRounds) break;
              attempt = await startWorker(task, verdict.issues ?? []);
            }
            return {
              id: task.id,
              verdict: verdict.verdict,
              attempts,
              stopReason: attempt.stopReason,
              diagnostic: attempt.diagnostic,
              issues: verdict.issues ?? [],
              summary: verdict.summary ?? '',
              output: truncate(attempt.output, cfg.workerOutputLimit),
            };
          } catch (error) {
            if (controller.signal.aborted) throw abortError(controller.signal);
            // One task failing must not sink the whole pipeline: record it and let the integrator decide.
            const message = String(error && error.message ? error.message : error);
            return {
              id: task.id,
              verdict: 'fail',
              attempts,
              stopReason: 'error',
              diagnostic: message,
              issues: [message],
              summary: '',
              output: '',
            };
          }
        });

        if (controller.signal.aborted) throw abortError(controller.signal);

        // Integration: merge verified results into one deliverable.
        let final = '';
        if (results.length === 1) {
          final = results[0].output;
        } else {
          try {
            const child = await startChild(ctx, cfg, exec, controller, ns, {
              label: 'split-integrate',
              nameBase: 'integrate',
              prompt: buildIntegratorPrompt(args, results),
              maxDepth: reviewDepth,
            });
            final = child.output;
          } catch (error) {
            if (controller.signal.aborted) throw abortError(controller.signal);
            final = '';
          }
        }
        if (!final) {
          // Never lose work: fall back to concatenating every result with its verdict.
          final = integrationFallback(results);
        }

        const passed = results.filter((r) => r.verdict === 'pass').length;
        const status = passed === results.length ? 'complete' : passed === 0 ? 'failed' : 'partial';
        return JSON.parse(
          JSON.stringify(
            jsonSafe({
              status,
              goal: args.goal,
              workers: results,
              final: truncate(final, cfg.finalOutputLimit),
            })
          )
        );
      } finally {
        exec.signal.removeEventListener('abort', onAbort);
        controller.abort();
      }
    },
  };
}

const GUIDANCE = `## split_solve — parallel multi-conversation solver
You have the tool \`split_solve\`. It splits ONE complex instruction into parallel sub-conversations and solves it end to end with verification.
Pipeline: decompose -> fan out each task to an independent worker agent (parallel) -> an independent reviewer agent verifies every deliverable against its acceptance criteria (inspecting real files) -> failed tasks retry with reviewer feedback -> one integrator merges the verified results into a single final deliverable.

WHEN TO USE
- The instruction contains 2 or more largely independent parts that can proceed in parallel (e.g. research + implementation + tests + documentation, or several independent files/analyses).
- Each part benefits from full agent autonomy (own file edits, own verification).
WHEN NOT TO USE
- A single tightly sequential task where each step depends on the previous one: solve it yourself with normal tools.
- Trivial instructions: splitting adds overhead, not quality.

HOW TO DECOMPOSE (quality bar)
- Produce 2-8 tasks (hard cap 16). More than 8 usually means the split is too fine-grained.
- Every task prompt must be fully self-contained: repeat any relevant background inside the prompt; workers never see the original message or other tasks.
- Every task gets 2-5 concrete, checkable acceptance criteria (what files/behavior/results must exist), because an independent reviewer will verify against exactly those.
- No shared scratch paths: the pipeline confines each worker to a "<task-id>-work" subfolder; only shared facts go into \`context\`, and the original instruction goes into \`goal\`.
- Only call split_solve after you have a real plan. The result has status complete/partial/failed, per-task verdicts and issues, and one integrated deliverable — present the deliverable to the user.`;

const SECTION_NAME = 'tool:split_solve';

export const inject = ['tools', 'subagents', 'systemPrompt'];

export function apply(ctx, config) {
  const cfg = resolveConfig(config);
  const ns = `app${++applySeq}`;

  ctx.effect(() => ctx.tools.register(buildDefinition(ctx, cfg, ns)));

  ctx.effect(() => {
    let order = 2800;
    try {
      if (typeof ctx.systemPrompt.getSectionOrder === 'function') {
        const resolved = ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT');
        if (typeof resolved === 'number' && Number.isFinite(resolved)) order = resolved;
      }
    } catch {
      /* keep the fallback order */
    }
    return ctx.systemPrompt.section({ name: SECTION_NAME, order, text: GUIDANCE });
  });
}
