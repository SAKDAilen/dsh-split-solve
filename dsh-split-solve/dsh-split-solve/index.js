// @local/dsh-split-solve
// Split one complex instruction into parallel sub-conversations:
//   decompose (lead model) -> optionally optimize task prompts -> fan out to
//   worker agents (parallel) -> verify each result against its acceptance
//   criteria (reviewer agent) -> retry failures with reviewer feedback ->
//   integrate into one final deliverable.
//
// Host half of the cordis bundle. Registers one model-facing tool: `split_solve`.
// The browser half (client.js) registers the plugin's configuration page.

import { createRequire } from 'node:module';
import path from 'node:path';

// Schemastery is shipped with DSH itself, not with this bundle. It is loaded from
// the running installation so the plugin exposes a real editable Config schema on
// its Plugins page (ordinary config writes restart this plugin row).
function loadSchemastery() {
  const require = createRequire(import.meta.url);
  const candidates = [];
  if (process.env.DSH_INSTALL_DIR) {
    candidates.push(path.join(process.env.DSH_INSTALL_DIR, '..', 'schemastery'));
  }
  candidates.push(
    path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'schemastery')
  );
  let lastError;
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error('split_solve: could not load @deepseek-ai/schemastery from the DSH installation.');
}

let z;
try {
  z = loadSchemastery();
} catch {
  z = undefined;
}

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
  // Agent preset ("mode") defaults. Role-specific values win over agentPreset.
  agentPreset: undefined,
  workerAgentPreset: undefined,
  reviewerAgentPreset: undefined,
  integratorAgentPreset: undefined,
  optimizerAgentPreset: undefined,
  // undefined = every installed, non-broken preset is selectable; [] = disable.
  allowedAgentPresets: undefined,
  // Child LLM route defaults. Tool arguments override these.
  modelSelection: true,
  allowedModels: undefined,
  allowedEfforts: undefined,
  agentOptions: undefined,
  workerAgentOptions: undefined,
  reviewerAgentOptions: undefined,
  integratorAgentOptions: undefined,
  optimizerAgentOptions: undefined,
  // Optional per-child token cap. Role values win over maxTokens; tool/task
  // values win over config. maxTokens is also a hard ceiling for every child.
  maxTokens: undefined,
  workerMaxTokens: undefined,
  reviewerMaxTokens: undefined,
  integratorMaxTokens: undefined,
  optimizerMaxTokens: undefined,
  // Run one optimizer child that rewrites task prompts before workers start.
  optimizePrompts: true,
  // Optional gate: only run when the lead's active permission preset is listed.
  allowedPermissionPresets: undefined,
};

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function stringOrUndefined(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`split_solve: ${label} must be a non-empty string.`);
  }
  return value.trim();
}

function booleanOrUndefined(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new Error(`split_solve: ${label} must be a boolean.`);
  }
  return value;
}

// A mode value may be a preset id or one of the built-in GUI labels. The id is
// always preferred; aliases only apply when no installed preset has that id.
function canonicalModeAlias(value) {
  const key = value.toLowerCase().replace(/[\s_]+/g, '');
  if (key === '标准模式' || key === '标准') return 'standard';
  if (key === '极简模式' || key === '极简' || key === '简单模式') return 'minimal';
  if (key === 'ptc模式' || key === 'ptc') return 'ptc';
  if (key === '创造模式' || key === '创建模式' || key === 'cordis模式') return 'cordis';
  return value;
}

function normalizeModeId(value, available) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('split_solve: a mode must be a non-empty Agent preset id or name.');
  }
  const raw = value.trim();
  if (available.includes(raw)) return raw;
  return canonicalModeAlias(raw);
}

function resolveAgentPreset(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`split_solve: config.${label} must be a non-empty string.`);
  }
  return canonicalModeAlias(value.trim());
}

function resolveAgentPresetList(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new Error('split_solve: config.allowedAgentPresets must be an array of preset ids.');
  }
  const seen = new Set();
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error(`split_solve: config.allowedAgentPresets[${index}] must be a non-empty string.`);
    }
    const id = canonicalModeAlias(entry.trim());
    if (seen.has(id)) {
      throw new Error(`split_solve: config.allowedAgentPresets contains duplicate preset id "${id}".`);
    }
    seen.add(id);
    return id;
  });
}

function resolveRoute(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`split_solve: config.${label} must be an object {provider, model, reasoningEffort?}.`);
  }
  const provider = stringOrUndefined(value.provider, `config.${label}.provider`);
  const model = stringOrUndefined(value.model, `config.${label}.model`);
  const reasoningEffort = stringOrUndefined(
    value.reasoningEffort !== undefined ? value.reasoningEffort : value.reasoning_effort,
    `config.${label}.reasoningEffort`
  );
  const maxTokens = resolveMaxTokens(
    value.maxTokens !== undefined ? value.maxTokens : value.max_tokens,
    `config.${label}.maxTokens`
  );
  if ((provider === undefined) !== (model === undefined)) {
    throw new Error(`split_solve: config.${label} must set provider and model together.`);
  }
  if (reasoningEffort !== undefined && (provider === undefined || model === undefined)) {
    throw new Error(`split_solve: config.${label}.reasoningEffort requires both provider and model.`);
  }
  if (provider === undefined) {
    return maxTokens === undefined ? undefined : { maxTokens };
  }
  return { provider, model, reasoningEffort, maxTokens };
}

function resolveAllowedModels(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new Error('split_solve: config.allowedModels must be an array of "provider/model" strings or {provider, model} objects.');
  }
  return value.map((entry, index) => {
    if (typeof entry === 'string') {
      const text = entry.trim();
      const slash = text.indexOf('/');
      if (slash <= 0 || slash === text.length - 1) {
        throw new Error(`split_solve: config.allowedModels[${index}] must look like "provider/model".`);
      }
      return { provider: text.slice(0, slash).trim(), model: text.slice(slash + 1).trim() };
    }
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const provider = stringOrUndefined(entry.provider, `config.allowedModels[${index}].provider`);
      const model = stringOrUndefined(entry.model, `config.allowedModels[${index}].model`);
      if (!provider || !model) {
        throw new Error(`split_solve: config.allowedModels[${index}] needs both provider and model.`);
      }
      return { provider, model };
    }
    throw new Error(`split_solve: config.allowedModels[${index}] must be a string or {provider, model} object.`);
  });
}

function resolveMaxTokens(value, label) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`split_solve: ${label} must be a non-negative integer (0 = no cap).`);
  }
  return value === 0 ? undefined : Math.min(value, 10_000_000);
}

function resolveAllowedEfforts(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new Error('split_solve: config.allowedEfforts must be an array of reasoning-effort ids.');
  }
  const seen = new Set();
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error(`split_solve: config.allowedEfforts[${index}] must be a non-empty string.`);
    }
    const effort = entry.trim();
    if (seen.has(effort)) {
      throw new Error(`split_solve: config.allowedEfforts contains duplicate effort "${effort}".`);
    }
    seen.add(effort);
    return effort;
  });
}

function resolveAllowedPermissionPresets(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new Error('split_solve: config.allowedPermissionPresets must be an array of permission preset names.');
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error(`split_solve: config.allowedPermissionPresets[${index}] must be a non-empty string.`);
    }
    return entry.trim();
  });
}

export const Config = z
  ? z
      .object({
        provider: z.string().default('spawn').description('Subagent provider that runs child conversations.'),
        maxWorkers: z.natural().min(1).max(16).default(6).description('Maximum number of parallel worker children.'),
        maxRounds: z.natural().max(5).default(2).description('Extra retry rounds after a failed review.'),
        maxDepth: z.natural().max(8).default(1).description('Subagent recursion cap handed to every child.'),
        timeoutMs: z.natural().min(1000).max(86_400_000).default(3_600_000).description('Overall split_solve timeout in milliseconds.'),
        workerOutputLimit: z.natural().min(1000).max(400_000).default(40_000),
        finalOutputLimit: z.natural().min(1000).max(1_000_000).default(120_000),
        renderWorkerLimit: z.natural().min(100).max(8_000).default(900),
        renderFinalLimit: z.natural().min(1000).max(120_000).default(12_000),
        agentPreset: z.string().description('Default Agent preset ("mode") for every child.'),
        workerAgentPreset: z.string().description('Default Agent preset for worker children.'),
        reviewerAgentPreset: z.string().description('Default Agent preset for reviewer children.'),
        integratorAgentPreset: z.string().description('Default Agent preset for the integration child.'),
        optimizerAgentPreset: z.string().description('Default Agent preset for the prompt optimizer child.'),
        allowedAgentPresets: z.array(z.string()).default(undefined).description('Allowed Agent presets; empty array disables explicit mode selection.'),
        modelSelection: z.boolean().default(true).description('Allow callers to choose provider/model/reasoning effort for children.'),
        allowedModels: z.array(z.string()).default(undefined).description('Allowed child routes as "provider/model" strings; empty means unrestricted.'),
        allowedEfforts: z.array(z.string()).default(undefined).description('Allowed reasoning efforts; empty means unrestricted.'),
        maxTokens: z.natural().max(10_000_000).description('Hard ceiling for every child output; also the default when no role/tool value is set.'),
        workerMaxTokens: z.natural().max(10_000_000),
        reviewerMaxTokens: z.natural().max(10_000_000),
        integratorMaxTokens: z.natural().max(10_000_000),
        optimizerMaxTokens: z.natural().max(10_000_000),
        agentOptions: z.object({
          provider: z.string(),
          model: z.string(),
          reasoningEffort: z.string(),
          maxTokens: z.natural().max(10_000_000),
        }),
        workerAgentOptions: z.object({
          provider: z.string(),
          model: z.string(),
          reasoningEffort: z.string(),
          maxTokens: z.natural().max(10_000_000),
        }),
        reviewerAgentOptions: z.object({
          provider: z.string(),
          model: z.string(),
          reasoningEffort: z.string(),
          maxTokens: z.natural().max(10_000_000),
        }),
        integratorAgentOptions: z.object({
          provider: z.string(),
          model: z.string(),
          reasoningEffort: z.string(),
          maxTokens: z.natural().max(10_000_000),
        }),
        optimizerAgentOptions: z.object({
          provider: z.string(),
          model: z.string(),
          reasoningEffort: z.string(),
          maxTokens: z.natural().max(10_000_000),
        }),
        optimizePrompts: z.boolean().default(true).description('Run the prompt optimizer child by default.'),
        allowedPermissionPresets: z
          .array(z.string())
          .default(undefined)
          .description('Only run when the lead agent uses one of these permission presets; empty/unset means no gate.'),
      })
      .description('Split-solve: parallel sub-conversation solver with per-child modes, models and token caps.')
  : undefined;

function resolveConfig(config) {
  const raw = config && typeof config === 'object' ? config : {};
  const provider = typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : DEFAULTS.provider;
  const agentPreset = resolveAgentPreset(raw.agentPreset, 'agentPreset');
  const workerAgentPreset = resolveAgentPreset(raw.workerAgentPreset, 'workerAgentPreset');
  const reviewerAgentPreset = resolveAgentPreset(raw.reviewerAgentPreset, 'reviewerAgentPreset');
  const integratorAgentPreset = resolveAgentPreset(raw.integratorAgentPreset, 'integratorAgentPreset');
  const optimizerAgentPreset = resolveAgentPreset(raw.optimizerAgentPreset, 'optimizerAgentPreset');
  const allowedAgentPresets = resolveAgentPresetList(raw.allowedAgentPresets);
  if (allowedAgentPresets && allowedAgentPresets.length === 0) {
    const defaults = [agentPreset, workerAgentPreset, reviewerAgentPreset, integratorAgentPreset, optimizerAgentPreset].filter(Boolean);
    if (defaults.length) {
      throw new Error('split_solve: config.allowedAgentPresets is empty, so the configured Agent preset defaults must be unset too.');
    }
  }
  const modelSelection = booleanOrUndefined(raw.modelSelection, 'config.modelSelection') ?? DEFAULTS.modelSelection;
  const optimizePrompts = booleanOrUndefined(raw.optimizePrompts, 'config.optimizePrompts') ?? DEFAULTS.optimizePrompts;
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
    agentPreset,
    workerAgentPreset,
    reviewerAgentPreset,
    integratorAgentPreset,
    optimizerAgentPreset,
    allowedAgentPresets,
    modelSelection,
    allowedModels: resolveAllowedModels(raw.allowedModels),
    allowedEfforts: resolveAllowedEfforts(raw.allowedEfforts),
    agentOptions: resolveRoute(raw.agentOptions, 'agentOptions'),
    workerAgentOptions: resolveRoute(raw.workerAgentOptions, 'workerAgentOptions'),
    reviewerAgentOptions: resolveRoute(raw.reviewerAgentOptions, 'reviewerAgentOptions'),
    integratorAgentOptions: resolveRoute(raw.integratorAgentOptions, 'integratorAgentOptions'),
    optimizerAgentOptions: resolveRoute(raw.optimizerAgentOptions, 'optimizerAgentOptions'),
    maxTokens: resolveMaxTokens(raw.maxTokens, 'config.maxTokens'),
    workerMaxTokens: resolveMaxTokens(raw.workerMaxTokens, 'config.workerMaxTokens'),
    reviewerMaxTokens: resolveMaxTokens(raw.reviewerMaxTokens, 'config.reviewerMaxTokens'),
    integratorMaxTokens: resolveMaxTokens(raw.integratorMaxTokens, 'config.integratorMaxTokens'),
    optimizerMaxTokens: resolveMaxTokens(raw.optimizerMaxTokens, 'config.optimizerMaxTokens'),
    optimizePrompts,
    allowedPermissionPresets: resolveAllowedPermissionPresets(raw.allowedPermissionPresets),
  };
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

// A later route with provider+model becomes authoritative for reasoning effort:
// omitting effort there means "model default", not "inherit an owner-role effort".
function mergeRoutes(base, override) {
  if (!override) return base;
  if (!base) return override;
  const merged = { ...base, ...override };
  if (override.provider && override.model) merged.reasoningEffort = override.reasoningEffort;
  return merged;
}

function routeToAgentOptions(route) {
  if (!route) return undefined;
  const options = {};
  if (route.provider && route.model) {
    options.provider = route.provider;
    options.model = route.model;
    if (route.reasoningEffort) options.reasoningEffort = route.reasoningEffort;
  }
  if (route.maxTokens !== undefined) options.maxTokens = route.maxTokens;
  return Object.keys(options).length ? options : undefined;
}

function routeLabel(route) {
  if (!route || !route.provider || !route.model) return undefined;
  const suffix = [route.reasoningEffort, route.maxTokens !== undefined ? `max ${route.maxTokens} tok` : undefined].filter(Boolean).join(', ');
  return `${route.provider}/${route.model}${suffix ? ` (${suffix})` : ''}`;
}

function capTokens(value, ceiling) {
  if (value === undefined) return ceiling;
  if (ceiling === undefined) return value;
  return Math.min(value, ceiling);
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
// Agent presets ("modes")
// ---------------------------------------------------------------------------

async function resolveModes(ctx, cfg, args, tasks) {
  const requested = {
    worker: firstDefined(args.worker_mode, args.mode),
    reviewer: firstDefined(args.reviewer_mode, args.mode),
    integrator: firstDefined(args.integrator_mode, args.mode),
    optimizer: firstDefined(args.optimizer_mode, args.mode),
  };
  const configured = {
    worker: firstDefined(cfg.workerAgentPreset, cfg.agentPreset),
    reviewer: firstDefined(cfg.reviewerAgentPreset, cfg.agentPreset),
    integrator: firstDefined(cfg.integratorAgentPreset, cfg.agentPreset),
    optimizer: firstDefined(cfg.optimizerAgentPreset, cfg.integratorAgentPreset, cfg.agentPreset),
  };
  const anyRequested =
    Object.values(requested).some((value) => value !== undefined) ||
    tasks.some((task) => task.mode !== undefined);
  const anyConfigured = Object.values(configured).some((value) => value !== undefined);
  if (!anyRequested && !anyConfigured) {
    return { modes: {}, taskModes: new Map(), available: [] };
  }
  if (cfg.allowedAgentPresets !== undefined && cfg.allowedAgentPresets.length === 0) {
    throw new Error('split_solve: Agent preset (mode) selection is disabled because config.allowedAgentPresets is empty.');
  }
  const service = ctx.get('agentPresets');
  if (!service || typeof service.list !== 'function') {
    throw new Error(
      'split_solve: Agent preset (mode) selection needs the `agentPresets` service, which is not available in this DSH composition. Remove the mode arguments/preset config, or enable the agent-presets plugin.'
    );
  }
  let rows;
  try {
    rows = await service.list();
  } catch (error) {
    throw new Error(`split_solve: could not list Agent presets: ${error && error.message ? error.message : error}`);
  }
  const available = (Array.isArray(rows) ? rows : [])
    .filter((row) => row && typeof row.id === 'string' && !row.broken)
    .map((row) => row.id);
  const allowed = cfg.allowedAgentPresets ?? available;

  const resolveOne = (value, label) => {
    if (value === undefined || value === null) return undefined;
    const id = normalizeModeId(value, available);
    if (cfg.allowedAgentPresets !== undefined && !allowed.includes(id)) {
      throw new Error(
        `split_solve: ${label} "${id}" is not allowed by config.allowedAgentPresets (${allowed.join(', ') || 'none'}).`
      );
    }
    if (!available.includes(id)) {
      throw new Error(
        `split_solve: ${label} "${id}" is not an installed, usable Agent preset. Available: ${available.join(', ') || 'none'} (broken presets are excluded).`
      );
    }
    return id;
  };

  const modes = {};
  for (const role of ['worker', 'reviewer', 'integrator', 'optimizer']) {
    modes[role] = resolveOne(firstDefined(requested[role], configured[role]), `${role}_mode`);
  }
  const taskModes = new Map();
  for (const task of tasks) {
    if (task.mode === undefined || task.mode === null) continue;
    taskModes.set(task.id, resolveOne(task.mode, `tasks[${task.id}].mode`));
  }
  return { modes, taskModes, available };
}

function resolveToolRoute(cfg, args) {
  const hasRoute = args.provider !== undefined || args.model !== undefined || args.reasoning_effort !== undefined;
  const hasTokens = args.max_tokens !== undefined;
  if (!hasRoute && !hasTokens) return undefined;
  if (hasRoute && !cfg.modelSelection) {
    throw new Error('split_solve: model selection is disabled for this plugin instance (config modelSelection=false).');
  }
  const provider = stringOrUndefined(args.provider, '`provider`');
  const model = stringOrUndefined(args.model, '`model`');
  const reasoningEffort = stringOrUndefined(args.reasoning_effort, '`reasoning_effort`');
  const maxTokens = resolveMaxTokens(args.max_tokens, '`max_tokens`');
  if (hasRoute && (!provider || !model)) {
    throw new Error('split_solve: `provider` and `model` must be supplied together when selecting a child model.');
  }
  return hasRoute ? { provider, model, reasoningEffort, maxTokens } : { maxTokens };
}

function assertAllowedRoute(cfg, route, label) {
  if (!route) return;
  if (route.reasoningEffort && cfg.allowedEfforts && !cfg.allowedEfforts.includes(route.reasoningEffort)) {
    throw new Error(
      `split_solve: ${label} reasoning effort "${route.reasoningEffort}" is not in config.allowedEfforts (${cfg.allowedEfforts.join(', ') || 'none'}).`
    );
  }
  if (!route.provider || !route.model || !cfg.allowedModels) return;
  const ok = cfg.allowedModels.some((allowed) => allowed.provider === route.provider && allowed.model === route.model);
  if (!ok) {
    throw new Error(
      `split_solve: ${label} model route "${route.provider}/${route.model}" is not in config.allowedModels (${cfg.allowedModels
        .map((allowed) => `${allowed.provider}/${allowed.model}`)
        .join(', ')}).`
    );
  }
}

function resolveTaskRoute(cfg, task) {
  const hasRoute = task.provider !== undefined || task.model !== undefined || task.reasoning_effort !== undefined;
  const hasTokens = task.max_tokens !== undefined;
  if (!hasRoute && !hasTokens) return undefined;
  if (hasRoute && !cfg.modelSelection) {
    throw new Error(`split_solve: task "${task.id}" selects a model, but model selection is disabled (config modelSelection=false).`);
  }
  const provider = stringOrUndefined(task.provider, `tasks[${task.id}].provider`);
  const model = stringOrUndefined(task.model, `tasks[${task.id}].model`);
  const reasoningEffort = stringOrUndefined(task.reasoning_effort, `tasks[${task.id}].reasoning_effort`);
  const maxTokens = resolveMaxTokens(task.max_tokens, `tasks[${task.id}].max_tokens`);
  if (hasRoute && (!provider || !model)) {
    throw new Error(`split_solve: task "${task.id}" must set provider and model together.`);
  }
  return hasRoute ? { provider, model, reasoningEffort, maxTokens } : { maxTokens };
}

function assertPermissionGate(ctx, cfg, exec) {
  if (!cfg.allowedPermissionPresets) return;
  const service = ctx.get('permissionPresets');
  if (!service || typeof service.current !== 'function') {
    throw new Error(
      'split_solve: config.allowedPermissionPresets is set, but the permissionPresets service is unavailable in this DSH composition.'
    );
  }
  let current;
  try {
    current = service.current(exec.agent.session);
  } catch (error) {
    throw new Error(`split_solve: could not read the lead permission preset: ${error && error.message ? error.message : error}`);
  }
  if (!cfg.allowedPermissionPresets.includes(current)) {
    throw new Error(
      `split_solve: the lead permission preset "${current}" is not allowed by config.allowedPermissionPresets (${cfg.allowedPermissionPresets.join(
        ', '
      )}).`
    );
  }
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

function buildWorkerPrompt(args, task, previousIssues) {
  const folder = `${slug(task.id)}-work`;
  const parts = [];
  parts.push(
    'You are a WORKER agent inside a parallel problem-solving pipeline. You own exactly one task; other workers run concurrently on other parts of one overall goal. Nobody will do your work for you.'
  );
  parts.push(`OVERALL GOAL:\n${args.goal}`);
  if (args.context) parts.push(`SHARED CONTEXT (applies to every worker):\n${args.context}`);
  parts.push(`YOUR ASSIGNED TASK (id: ${task.id}):\n${task.prompt}`);
  if (Array.isArray(task.acceptance) && task.acceptance.length) {
    parts.push(
      'ACCEPTANCE CRITERIA — an independent reviewer will verify your deliverable against exactly these, inspecting the real deliverable (files/behavior, or the returned text for answer-only tasks):\n' +
        task.acceptance.map((c, i) => `${i + 1}. ${c}`).join('\n')
    );
  }
  if (Array.isArray(previousIssues) && previousIssues.length) {
    parts.push(
      'A PREVIOUS ATTEMPT WAS REJECTED BY THE REVIEWER. Your new submission must fix every issue below and preserve anything that already passed:\n' +
        previousIssues.map((s, i) => `${i + 1}. ${s}`).join('\n')
    );
  }
  parts.push(`WORK RULES:
- Work independently and autonomously. Do not wait for other workers or for further instructions.
- Use your tools (files, shell, web, etc.) to actually complete the task — do not only describe what you would do.
- Workspace: the workspace is shared with other workers. Create and edit files only inside the subfolder "${folder}" (relative to the current working directory), and treat everything else as read-only unless the task explicitly says otherwise. Do not modify other tasks' folders and do not leave scratch files outside "${folder}".
- Read existing files before editing them. Keep changes minimal and scoped to the task.
- Verify your own work with concrete commands/reads where possible (run tests, inspect output, check files exist and have the expected content).
- Never fabricate results, file paths, command output, or citations. If something cannot be done, say exactly what failed and what remains.
- If you are blocked, report the concrete blocker and the best partial result instead of silently stopping.`);
  parts.push(`DELIVERABLE CONTRACT:
- Your final message is the only thing the reviewer and integrator see; make it a complete, self-contained report.
- Include: what you produced or changed; every artifact path (relative to the workspace); the important facts/decisions; the commands or checks you actually ran and their results; and any remaining caveats.
- Before finishing, self-check each acceptance criterion above and state briefly how each one is met by the real deliverable.`);
  return parts.join('\n\n');
}

function buildReviewerPrompt(args, task, output, stopReason, diagnostic) {
  const folder = `${slug(task.id)}-work`;
  const parts = [];
  parts.push(
    'You are a REVIEWER agent in a parallel problem-solving pipeline. Verify one worker deliverable against its acceptance criteria and report a verdict. You did not write this deliverable, and you must not trust the worker\'s claims without checking.'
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
      `WORKER END STATE: ${stopReason}${diagnostic ? ` (${diagnostic})` : ''}. A worker that did not finish normally means fail.`
    );
  }
  parts.push(
    `WORKER'S SUBMISSION (may be truncated — verify it against the actual files/artifacts in the workspace, or against the submission text for answer-only tasks; do not simply trust claims):\n${truncate(output, 40_000) || '(empty submission)'}`
  );
  parts.push(`REVIEW RULES:
- Actually verify the deliverable in the form the task requires. For artifact tasks, read the files, inspect the artifacts, and run commands/tests in the workspace as needed; the worker was told to keep its artifacts in the subfolder "${folder}". For answer-only/text tasks (acceptance criteria concern the worker's returned text and no file artifact is required), verify the submission text itself — do not fail merely because no file exists.
- Do not fix, edit, or extend the deliverable; only inspect it. Do not write files outside a reviewer scratch note.
- Evaluate each acceptance criterion separately against the real deliverable. Missing required artifacts, unverifiable claims, wrong content, or a worker that ended with state other than "completed" mean the verdict is "fail".
- "issues" must be concrete, actionable feedback the worker can use on retry: say what is missing/wrong and where, not just that it failed. It is sent to the worker verbatim.
- Reply with a single JSON object matching {"verdict": "pass" | "fail", "issues": [string, ...], "summary": string}. Do not wrap it in prose or code fences.`);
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
        .map(
          (e) =>
            `--- TASK ${e.id} [${e.verdict}${e.summary ? ` — ${e.summary}` : ''}] ---\n${truncate(e.output, 40_000) || `(no output; reviewer issues: ${(e.issues ?? []).join('; ') || 'none recorded'})`}`
        )
        .join('\n\n')
  );
  parts.push(`INTEGRATION RULES:
- The final deliverable is what the user reads: it must stand alone, be complete, well structured, and answer the goal end to end.
- Prefer content from verified (pass) tasks. Where a task failed, state that briefly and do not invent its content or claim it was done.
- Keep every artifact path and important fact. Resolve contradictions by trusting verified results and actual evidence.
- Write in the same language as the overall goal.
- Your final message IS the deliverable: no preamble, no meta-commentary about the pipeline unless it matters to the result.`);
  return parts.join('\n\n');
}

function buildOptimizerPrompt(args, tasks) {
  const parts = [];
  parts.push(
    'You are a PROMPT OPTIMIZER for a parallel problem-solving pipeline. You do NOT solve the tasks. You rewrite each task prompt so an autonomous worker can execute it correctly in one attempt.'
  );
  parts.push(`OVERALL GOAL:\n${args.goal}`);
  if (args.context) parts.push(`SHARED CONTEXT:\n${args.context}`);
  parts.push(
    'TASKS TO OPTIMIZE (JSON; acceptance criteria are fixed and must not be changed):\n' +
      JSON.stringify(
        tasks.map((task) => ({ id: task.id, prompt: task.prompt, acceptance: task.acceptance })),
        null,
        2
      )
  );
  parts.push(`OPTIMIZATION RULES:
- Preserve the task's scope, intent, language, ids, and every fact, path, constraint, and acceptance criterion already present. Do not add requirements that the goal/context do not support.
- Make each prompt fully self-contained: the worker never sees the original message or the other tasks.
- Make the deliverable explicit: what must be produced, where it must live, and how the worker can self-verify it.
- Remove ambiguity and vague verbs; add only operational detail that is clearly implied by the goal/context.
- Keep each prompt concise but complete. Do not add meta-instructions about being a worker or about JSON.
- Return one optimized prompt per task id, even if you only change a little.
- Reply with a single JSON object matching {"tasks": [{"id": string, "prompt": string}, ...], "summary": string}. No prose or code fences.`);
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

const OPTIMIZED_PROMPTS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          prompt: { type: 'string' },
        },
        required: ['id', 'prompt'],
      },
    },
    summary: { type: 'string' },
  },
  required: ['tasks'],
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

function parseJsonObject(text) {
  if (typeof text !== 'string' || !text) return null;
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first === -1 || last <= first) return null;
  try {
    return JSON.parse(text.slice(first, last + 1));
  } catch {
    return null;
  }
}

function parseVerdict(text) {
  if (!text) return { verdict: 'fail', issues: [], summary: '' };
  const parsed = normaliseVerdict(parseJsonObject(text));
  if (parsed) return parsed;
  const m = text.match(/"verdict"\s*:\s*"(pass|fail)"/i) ?? text.match(/\bverdict\b[^a-z]{0,10}(pass|fail)\b/i);
  return { verdict: m ? m[1].toLowerCase() : 'fail', issues: [], summary: '' };
}

function parseOptimizedPrompts(child, tasks) {
  const candidates = [];
  if (child && child.structured && typeof child.structured === 'object') candidates.push(child.structured);
  if (child && typeof child.output === 'string') {
    const parsed = parseJsonObject(child.output);
    if (parsed) candidates.push(parsed);
  }
  const known = new Set(tasks.map((task) => task.id));
  for (const candidate of candidates) {
    if (!candidate || !Array.isArray(candidate.tasks)) continue;
    const prompts = new Map();
    for (const item of candidate.tasks) {
      if (!item || typeof item.id !== 'string' || typeof item.prompt !== 'string') continue;
      if (!known.has(item.id)) continue;
      const prompt = item.prompt.trim();
      if (prompt.length < 40) continue;
      prompts.set(item.id, prompt);
    }
    if (prompts.size) {
      return { prompts, summary: typeof candidate.summary === 'string' ? candidate.summary : '' };
    }
  }
  return null;
}

function providerMissingMessage(name) {
  return `split_solve: subagent provider "${name}" is not available. The "spawn" and "fork" providers are shipped with DSH; check the bundle config.`;
}

async function startChild(ctx, cfg, exec, controller, ns, opts) {
  const provider = ctx.subagents.getProvider(cfg.provider);
  if (!provider) throw new Error(providerMissingMessage(cfg.provider));
  const caps = provider.capabilities ?? {};
  if (opts.agentPreset) {
    if (provider.inheritsParentContext) {
      throw new Error(
        `split_solve: provider "${cfg.provider}" inherits the parent conversation, so an explicit child mode ("${opts.agentPreset}") cannot be applied. Use the spawn provider.`
      );
    }
    if (caps.agentPreset === false) {
      throw new Error(
        `split_solve: provider "${cfg.provider}" does not support an explicit child Agent preset ("${opts.agentPreset}"). Use the spawn provider or remove the mode.`
      );
    }
  }
  if (opts.agentOptions && caps.agentOptions === false) {
    throw new Error(`split_solve: provider "${cfg.provider}" does not support per-child model options. Use the spawn provider or remove the model selection.`);
  }
  if (opts.maxTokens !== undefined && caps.agentOptions === false) {
    throw new Error(`split_solve: provider "${cfg.provider}" does not support per-child token limits. Use the spawn provider or remove max_tokens.`);
  }
  const spec = {
    provider: cfg.provider,
    label: opts.label,
    name: uniqueChildName(ns, opts.nameBase),
    prompt: [{ type: 'text', text: opts.prompt }],
    parent: exec.agent,
    delivery: 'parent',
    signal: controller.signal,
  };
  if (opts.agentPreset) spec.agentPreset = opts.agentPreset;
  const agentOptions = { ...(opts.agentOptions ?? {}) };
  if (opts.maxTokens !== undefined) agentOptions.maxTokens = opts.maxTokens;
  if (Object.keys(agentOptions).length) spec.agentOptions = agentOptions;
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
  const modeSelectionDisabled = cfg.allowedAgentPresets !== undefined && cfg.allowedAgentPresets.length === 0;
  const modeEnum = cfg.allowedAgentPresets !== undefined && cfg.allowedAgentPresets.length > 0 ? [...cfg.allowedAgentPresets] : undefined;
  const modeSchema = (description) => {
    const schema = { type: 'string', description };
    if (modeEnum) schema.enum = [...modeEnum];
    return schema;
  };

  const outputSchema = {
    type: 'object',
    additionalProperties: true,
    properties: {
      status: { type: 'string' },
      goal: { type: 'string' },
      modes: { type: 'object', additionalProperties: true },
      routes: { type: 'object', additionalProperties: true },
      tokens: { type: 'object', additionalProperties: true },
      optimization: {
        type: 'object',
        additionalProperties: true,
        properties: {
          status: { type: 'string' },
          summary: { type: 'string' },
          tasks: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
      },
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
            mode: { type: 'string' },
            model: { type: 'string' },
            maxTokens: { type: 'integer' },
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
      'The tool then fans each task out to a fresh worker agent that runs in parallel, has every result verified by an independent reviewer agent against its acceptance criteria (the reviewer verifies the actual deliverable — files/artifacts or the returned answer text), ' +
      'retries failed tasks with the reviewer feedback (up to maxRounds extra rounds), and finally integrates all verified results into one final deliverable. ' +
      'Use it when the instruction naturally decomposes into 2 or more independent parts (e.g. research + implementation + tests + docs). ' +
      'Decomposition quality bar: 2-8 tasks (hard cap 16); every task fully self-contained (workers never see the original message); no shared scratch paths (each worker is confined to its own "<id>-work" subfolder); everything shared goes into `context`; put the original instruction verbatim into `goal`. ' +
      'Child conversations can run in different DSH Agent presets ("modes"): pass `mode` for all, `worker_mode`/`reviewer_mode`/`integrator_mode`/`optimizer_mode` per role, or `mode` on an individual task. Installed presets usually include standard, minimal, ptc and cordis (creator mode). Use creator mode for a task that must author a DSH plugin. ' +
      'split_solve never downloads or installs plugins: ask the user for explicit permission first, then install with plugin_manager yourself. ' +
      'A runtime optimizer rewrites task prompts for self-containment before workers start (disable with `optimize_prompts:false`); acceptance criteria are never changed. ' +
      'The result reports status "complete" (all verified), "partial" (some verified), or "failed" (none verified), the per-task verdicts/attempts/issues/modes, and the integrated final deliverable.',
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
              ...(modeSelectionDisabled
                ? {}
                : {
                    mode: modeSchema(
                      'Optional Agent preset override for this task\'s worker. Use cordis (creator mode) for a task that must author a DSH plugin. Defaults to worker_mode/mode.'
                    ),
                  }),
              ...(cfg.modelSelection
                ? {
                    provider: { type: 'string', description: 'Optional LLM provider override for this task\'s worker. Must be paired with `model`.' },
                    model: { type: 'string', description: 'Optional LLM model override for this task\'s worker. Must be paired with `provider`.' },
                    reasoning_effort: {
                      type: 'string',
                      description: 'Optional reasoning effort for this task\'s worker route; requires `provider` and `model`.',
                    },
                  }
                : {}),
              max_tokens: {
                type: 'integer',
                minimum: 1,
                maximum: 10_000_000,
                description: 'Optional output-token ceiling for this task\'s worker. Falls back to max_tokens / workerMaxTokens / maxTokens config.',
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
        ...(modeSelectionDisabled
          ? {}
          : {
              mode: modeSchema(
                'Agent preset ("mode") for every child conversation. Installed presets usually include standard, minimal, ptc and cordis (creator). Omit to inherit the parent preset or use configured role defaults. Use cordis for a task that must author a DSH plugin.'
              ),
              worker_mode: modeSchema('Agent preset for worker conversations (overrides `mode`; a task-level `mode` overrides this).'),
              reviewer_mode: modeSchema('Agent preset for reviewer conversations (overrides `mode`).'),
              integrator_mode: modeSchema('Agent preset for the integration conversation (overrides `mode`).'),
              optimizer_mode: modeSchema('Agent preset for the prompt-optimizer conversation (overrides `mode`).'),
            }),
        ...(cfg.modelSelection
          ? {
              provider: {
                type: 'string',
                description: 'LLM provider for every child conversation (for example deepseek-account). Must be supplied together with `model`; omit both to inherit the parent route or configured role defaults.',
              },
              model: {
                type: 'string',
                description: 'LLM model id for every child conversation. Must be supplied together with `provider`.',
              },
              reasoning_effort: {
                type: 'string',
                description: 'Reasoning effort for the selected provider/model. Requires both `provider` and `model`; omit to use the model default.',
              },
            }
          : {}),
        max_tokens: {
          type: 'integer',
          minimum: 1,
          maximum: 10_000_000,
          description: 'Output-token ceiling for every child conversation. Role config and per-task max_tokens take precedence; config maxTokens is the hard ceiling. Omit for no explicit cap.',
        },
        optimize_prompts: {
          type: 'boolean',
          description: 'Run one extra optimizer child that rewrites task prompts for self-containment and clarity before workers start. Acceptance criteria are never changed. Defaults to config optimizePrompts (true).',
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
        const tokenLine = value.tokens && typeof value.tokens === 'object'
          ? Object.entries(value.tokens).map(([role, n]) => `${role} ${n}`).join(', ')
          : '';
        if (tokenLine) lines.push(`Token limits: ${tokenLine}.`);
        const optimization = value.optimization;
        if (optimization && optimization.status === 'applied') {
          const count = Array.isArray(optimization.tasks) ? optimization.tasks.length : 0;
          lines.push(`Prompt optimization: applied to ${count} task(s)${optimization.summary ? ` — ${truncate(optimization.summary, 240)}` : ''}.`);
        } else if (optimization && optimization.status === 'failed') {
          lines.push(`Prompt optimization: failed — ${truncate(String(optimization.error ?? 'unknown error'), 240)}.`);
        }
        for (const w of workers) {
          const firstIssue = Array.isArray(w.issues) && w.issues.length ? truncate(String(w.issues[0]), cfg.renderWorkerLimit / 4) : '';
          const attempts = typeof w.attempts === 'number' ? `, ${w.attempts} attempt(s)` : '';
          const mode = w.mode ? `, mode: ${w.mode}` : '';
          const model = w.model ? `, model: ${w.model}` : '';
          const tokens = w.maxTokens !== undefined ? `, max ${w.maxTokens} tok` : '';
          lines.push(`- ${w.id}: ${w.verdict} (end: ${w.stopReason}${attempts}${mode}${model}${tokens})${firstIssue ? ` — ${firstIssue}` : ''}`);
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
      assertPermissionGate(ctx, cfg, exec);

      const toolRoute = resolveToolRoute(cfg, args);
      const workerRoute = mergeRoutes(mergeRoutes(cfg.agentOptions, cfg.workerAgentOptions), toolRoute);
      const reviewerRoute = mergeRoutes(mergeRoutes(cfg.agentOptions, cfg.reviewerAgentOptions), toolRoute);
      const integratorRoute = mergeRoutes(mergeRoutes(cfg.agentOptions, cfg.integratorAgentOptions), toolRoute);
      const optimizerRoute = mergeRoutes(
        mergeRoutes(cfg.agentOptions, cfg.optimizerAgentOptions ?? cfg.integratorAgentOptions),
        toolRoute
      );
      assertAllowedRoute(cfg, workerRoute, 'worker');
      assertAllowedRoute(cfg, reviewerRoute, 'reviewer');
      assertAllowedRoute(cfg, integratorRoute, 'integrator');
      assertAllowedRoute(cfg, optimizerRoute, 'optimizer');

      const taskRoutes = new Map();
      for (const task of taskList) {
        const route = resolveTaskRoute(cfg, task);
        if (!route) continue;
        const resolved = mergeRoutes(workerRoute, route);
        assertAllowedRoute(cfg, resolved, `tasks[${task.id}]`);
        taskRoutes.set(task.id, resolved);
      }

      const toolTokens = toolRoute && toolRoute.maxTokens;
      const tokenFor = (role, task) => {
        const roleDefault = {
          worker: cfg.workerMaxTokens,
          reviewer: cfg.reviewerMaxTokens,
          integrator: cfg.integratorMaxTokens,
          optimizer: cfg.optimizerMaxTokens,
        }[role];
        const taskTokens = task ? taskRoutes.get(task.id)?.maxTokens : undefined;
        const value = firstDefined(taskTokens, toolTokens, roleDefault);
        return capTokens(value, cfg.maxTokens);
      };
      const reviewerTokens = tokenFor('reviewer');
      const integratorTokens = tokenFor('integrator');
      const optimizerTokens = tokenFor('optimizer');

      const { modes, taskModes } = await resolveModes(ctx, cfg, args, taskList);
      const modesUsed = [...Object.values(modes), ...taskModes.values()].filter(Boolean);
      if (modesUsed.length) {
        if (provider.inheritsParentContext) {
          throw new Error(
            `split_solve: provider "${cfg.provider}" inherits the parent conversation; explicit child modes cannot be applied. Use the spawn provider.`
          );
        }
        if (provider.capabilities && provider.capabilities.agentPreset === false) {
          throw new Error(`split_solve: provider "${cfg.provider}" does not support explicit child Agent presets; remove the mode arguments/config.`);
        }
      }
      const routesUsed = [workerRoute, reviewerRoute, integratorRoute, optimizerRoute, ...taskRoutes.values()].filter(routeToAgentOptions);
      if (routesUsed.length && provider.capabilities && provider.capabilities.agentOptions === false) {
        throw new Error(`split_solve: provider "${cfg.provider}" does not support per-child model options; remove the model selection/config.`);
      }
      if (routesUsed.length) {
        const llm = ctx.get('llm');
        if (llm && typeof llm.resolveCallConfig === 'function') {
          const seen = new Set();
          for (const route of routesUsed) {
            const agentOptions = routeToAgentOptions(route);
            if (!agentOptions || !agentOptions.provider || !agentOptions.model) continue;
            const key = JSON.stringify(agentOptions);
            if (seen.has(key)) continue;
            seen.add(key);
            try {
              await llm.resolveCallConfig(agentOptions, exec.signal);
            } catch (error) {
              throw new Error(
                `split_solve: child model route "${agentOptions.provider}/${agentOptions.model}" could not be resolved: ${error && error.message ? error.message : error}`
              );
            }
          }
        }
      }

      const maxRounds =
        typeof args.maxRounds === 'number' && Number.isFinite(args.maxRounds)
          ? Math.min(5, Math.max(0, Math.floor(args.maxRounds)))
          : cfg.maxRounds;
      const workerDepth = resolveDepth(ctx, cfg.maxDepth);
      const reviewDepth = resolveDepth(ctx, 1);
      const optimize = typeof args.optimize_prompts === 'boolean' ? args.optimize_prompts : cfg.optimizePrompts;

      const controller = new AbortController();
      const onAbort = () => controller.abort(exec.signal.reason);
      exec.signal.addEventListener('abort', onAbort, { once: true });

      try {
        if (exec.signal.aborted) throw abortError(exec.signal);

        // Prompt optimization runs once, before the worker pool, and is allowed to fail
        // without sinking the run: the original prompts remain a valid fallback.
        let optimization = { status: 'skipped' };
        let effectiveTasks = taskList;
        if (optimize) {
          try {
            const optimizerChild = await startChild(ctx, cfg, exec, controller, ns, {
              label: 'split-optimize',
              nameBase: 'optimize',
              prompt: buildOptimizerPrompt(args, taskList),
              agentPreset: modes.optimizer,
              agentOptions: routeToAgentOptions(optimizerRoute),
              maxTokens: optimizerTokens,
              maxDepth: reviewDepth,
              outputSchema: OPTIMIZED_PROMPTS_SCHEMA,
            });
            const parsed = parseOptimizedPrompts(optimizerChild, taskList);
            if (parsed) {
              effectiveTasks = taskList.map((task) =>
                parsed.prompts.has(task.id) ? { ...task, prompt: parsed.prompts.get(task.id) } : task
              );
              optimization = {
                status: 'applied',
                summary: parsed.summary,
                tasks: [...parsed.prompts.keys()],
              };
            } else {
              optimization = {
                status: 'failed',
                error: 'optimizer returned no usable task prompts; original prompts were used',
              };
            }
          } catch (error) {
            if (controller.signal.aborted) throw abortError(controller.signal);
            optimization = {
              status: 'failed',
              error: `${error && error.message ? error.message : error}; original prompts were used`,
            };
          }
        }

        const startWorker = (task, previousIssues) => {
          const workerMode = taskModes.get(task.id) ?? modes.worker;
          const workerTaskRoute = taskRoutes.get(task.id) ?? workerRoute;
          return startChild(ctx, cfg, exec, controller, ns, {
            label: `split-worker ${task.id}`,
            nameBase: `worker-${slug(task.id)}`,
            prompt: buildWorkerPrompt(args, task, previousIssues),
            agentPreset: workerMode,
            agentOptions: routeToAgentOptions(workerTaskRoute),
            maxTokens: tokenFor('worker', task),
            maxDepth: workerDepth,
          });
        };

        const review = async (task, attempt) => {
          const child = await startChild(ctx, cfg, exec, controller, ns, {
            label: `split-review ${task.id}`,
            nameBase: `review-${slug(task.id)}`,
            prompt: buildReviewerPrompt(args, task, attempt.output, attempt.stopReason, attempt.diagnostic),
            agentPreset: modes.reviewer,
            agentOptions: routeToAgentOptions(reviewerRoute),
            maxTokens: reviewerTokens,
            maxDepth: reviewDepth,
            outputSchema: REVIEW_OUTPUT_SCHEMA,
          });
          const structured = normaliseVerdict(child.structured && typeof child.structured === 'object' ? child.structured : null);
          if (structured) return structured;
          // The reviewer's final message is the verdict; trust a clearly parsed one
          // even when the provider could not attach structured output.
          return parseVerdict(child.output);
        };

        const results = await runPool(effectiveTasks, cfg.maxWorkers, async (task) => {
          const workerMode = taskModes.get(task.id) ?? modes.worker;
          const workerTaskRoute = taskRoutes.get(task.id) ?? workerRoute;
          const model = routeLabel(workerTaskRoute);
          const workerTokens = tokenFor('worker', task);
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
              mode: workerMode,
              model,
              maxTokens: workerTokens,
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
              mode: workerMode,
              model,
              maxTokens: workerTokens,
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
              agentPreset: modes.integrator,
              agentOptions: routeToAgentOptions(integratorRoute),
              maxTokens: integratorTokens,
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
        const modeSummary = {};
        for (const [role, value] of Object.entries(modes)) if (value) modeSummary[role] = value;
        const routeSummary = {};
        for (const [role, route] of Object.entries({
          worker: workerRoute,
          reviewer: reviewerRoute,
          integrator: integratorRoute,
          optimizer: optimizerRoute,
        })) {
          const label = routeLabel(route);
          if (label) routeSummary[role] = label;
        }
        const tokenSummary = {};
        for (const [role, value] of Object.entries({
          worker: tokenFor('worker'),
          reviewer: reviewerTokens,
          integrator: integratorTokens,
          optimizer: optimizerTokens,
        })) {
          if (value !== undefined) tokenSummary[role] = value;
        }
        return JSON.parse(
          JSON.stringify(
            jsonSafe({
              status,
              goal: args.goal,
              modes: modeSummary,
              routes: routeSummary,
              tokens: tokenSummary,
              optimization,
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
Pipeline: decompose -> optionally optimize task prompts -> fan out each task to an independent worker agent (parallel) -> an independent reviewer agent verifies every deliverable against its acceptance criteria (verifying the real deliverable: files/artifacts or answer text) -> failed tasks retry with reviewer feedback -> one integrator merges the verified results into a single final deliverable.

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
- Only call split_solve after you have a real plan. The result has status complete/partial/failed, per-task verdicts and issues, and one integrated deliverable — present the deliverable to the user.

MODES AND MODELS
- Each child conversation can run in a different DSH Agent preset ("mode"): pass \`mode\` for all children, \`worker_mode\`/\`reviewer_mode\`/\`integrator_mode\`/\`optimizer_mode\` per role, or \`mode\` on an individual task. Installed presets usually include standard, minimal, ptc and cordis (创造模式 / creator).
- Use \`cordis\` (creator mode) for a task that must author a DSH plugin; that mode gives the child plugin-authoring tools. Child conversations cannot approve installs, so authoring in a child and installing are separate steps.
- PLUGIN CONSENT: split_solve never downloads or installs plugins. If a task needs a plugin or package downloaded/installed, STOP and ask the user for explicit permission first (use ask_user_question), then do the download/install yourself after approval (plugin_manager for DSH plugins). Do not ask a worker to install anything.
- You can select the LLM route for children with \`provider\` + \`model\` (+ optional \`reasoning_effort\`); both provider and model are required together, and the route must be resolvable by DSH.
- A prompt optimizer runs one extra child by default and rewrites each task prompt to be more self-contained and executable before workers start. It never changes acceptance criteria. Disable it with \`optimize_prompts: false\` when speed matters or the prompts are already precise.
- TOKEN CAPS: pass \`max_tokens\` for all children or \`max_tokens\` on a task to cap that worker's output. Config \`maxTokens\` is a hard ceiling; role config can set lower defaults. Token-only routes are allowed, but a provider must support \`agentOptions\`; 0/unset means no extra cap.
- CONFIG PAGE: defaults and allowlists (modes including plugin presets, models, reasoning efforts, global token cap, parent-permission gate) are editable on DSH Plugins → split-solve. Per-call parameters override defaults, but allowlists and the config hard ceiling win. Role-level defaults and role token caps still live in the plugin config.
- Child tools/plugins are fixed by the selected Agent preset; permissions and sandbox inherit the lead. DSH does not support per-child permission broadening (child approval is always never). \`allowedPermissionPresets\` only gates which lead permission presets may call split_solve.

PLUGIN-AUTHORING WORKFLOW (creator mode)
- To build a plugin as one part of a larger job: create a task whose prompt fully specifies the plugin (name, purpose, files, API), give it concrete acceptance criteria (bundle installs, tool registers, behavior passes), and set that task's \`mode\` to \`cordis\`.
- split_solve returns the plugin path(s). Before installing/downloading anything, ask the user (ask_user_question) for explicit consent, then install with plugin_manager and verify with the live tool/schema.`;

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
