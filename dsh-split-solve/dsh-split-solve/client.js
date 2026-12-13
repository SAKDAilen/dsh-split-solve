// Browser half of @local/dsh-split-solve.
// Adds the plugin's configuration panel to the DSH Plugins page. The panel edits
// the host plugin's Config through the configForms service; ordinary config
// writes restart the host plugin row so the new defaults apply immediately.
window.__ModuleLoader__.load({
  id: '@local/dsh-split-solve',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const BUNDLE = '@local/dsh-split-solve';
    const FORM_ENTRY = 'dsh-split-solve';
    const EFFORTS = ['off', 'low', 'high', 'max'];
    const HINT = { fontSize: 12, opacity: 0.68, lineHeight: 1.45, margin: '2px 0 0' };
    const LABEL = { display: 'grid', gap: 4, fontSize: 13, marginBottom: 12 };
    const INPUT = {
      font: 'inherit',
      fontSize: 13,
      padding: '6px 8px',
      borderRadius: 6,
      border: '1px solid var(--dsh-border, #c8ccd4)',
      background: 'var(--dsh-input-bg, transparent)',
      color: 'inherit',
      minWidth: 0,
    };
    const SECTION = {
      border: '1px solid var(--dsh-border, #d8dce3)',
      borderRadius: 8,
      padding: '12px 14px',
      marginBottom: 12,
    };
    const CHECK_GRID = {
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))',
      gap: '6px 10px',
      maxHeight: 190,
      overflow: 'auto',
      padding: '4px 0',
    };
    const CHECK = { display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' };
    const BUTTON = {
      font: 'inherit',
      fontSize: 13,
      padding: '7px 14px',
      borderRadius: 6,
      border: '1px solid var(--dsh-border, #c8ccd4)',
      background: 'var(--dsh-accent, #2f6feb)',
      color: '#fff',
      cursor: 'pointer',
    };
    const BUTTON_GHOST = { ...BUTTON, background: 'transparent', color: 'inherit' };

    function text(value) {
      return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
    }

    function asGroups(result) {
      if (!result) return [];
      const value = result.value !== undefined ? result.value : result;
      if (Array.isArray(value.groups)) return value.groups;
      if (Array.isArray(result.groups)) return result.groups;
      return [];
    }

    function asPresets(result) {
      if (!result) return [];
      const value = result.value !== undefined ? result.value : result;
      const list = Array.isArray(value.presets) ? value.presets : Array.isArray(result.presets) ? result.presets : [];
      return list.filter((row) => row && typeof row.id === 'string' && !row.broken);
    }

    function splitList(value) {
      return text(value)
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    function toggle(list, id) {
      return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
    }

    function toDraft(value) {
      const v = value && typeof value === 'object' ? value : {};
      const modes = Array.isArray(v.allowedAgentPresets) ? v.allowedAgentPresets.map(String) : null;
      const models = Array.isArray(v.allowedModels)
        ? v.allowedModels.map((m) => (typeof m === 'string' ? m : `${m.provider}/${m.model}`))
        : null;
      const efforts = Array.isArray(v.allowedEfforts) ? v.allowedEfforts.map(String) : null;
      return {
        agentPreset: text(v.agentPreset),
        restrictModes: modes !== null,
        modes: modes ?? [],
        restrictModels: models !== null,
        models: models ?? [],
        restrictEfforts: efforts !== null,
        efforts: efforts ?? [],
        maxTokens: v.maxTokens === undefined || v.maxTokens === null ? '' : String(v.maxTokens),
        maxWorkers: v.maxWorkers === undefined ? '6' : String(v.maxWorkers),
        maxRounds: v.maxRounds === undefined ? '2' : String(v.maxRounds),
        optimizePrompts: v.optimizePrompts !== false,
        modelSelection: v.modelSelection !== false,
        permissionPresets: Array.isArray(v.allowedPermissionPresets) ? v.allowedPermissionPresets.join(', ') : '',
      };
    }

    function CheckList(props) {
      if (!props.options.length) {
        return h('div', { style: HINT }, props.empty || '没有读取到可选项。');
      }
      return h(
        'div',
        { style: CHECK_GRID },
        props.options.map((option) =>
          h(
            'label',
            { key: option.id, style: CHECK, title: option.description || option.name || option.id },
            h('input', {
              type: 'checkbox',
              checked: props.selected.includes(option.id),
              onChange: () => props.onToggle(option.id),
            }),
            h('span', null, option.name || option.id)
          )
        )
      );
    }

    function makePanel(ctx) {
      return function SplitSolveConfigPanel() {
        const form = React.useMemo(() => {
          try {
            return ctx.configForms && typeof ctx.configForms.get === 'function' ? ctx.configForms.get(FORM_ENTRY) : null;
          } catch {
            return null;
          }
        }, []);
        const [snapshot, setSnapshot] = React.useState(() => (form ? form.getSnapshot() : null));
        const [draft, setDraft] = React.useState(null);
        const [presets, setPresets] = React.useState([]);
        const [groups, setGroups] = React.useState([]);
        const [loadError, setLoadError] = React.useState('');
        const [saving, setSaving] = React.useState(false);
        const [saved, setSaved] = React.useState(false);
        const [saveError, setSaveError] = React.useState('');

        React.useEffect(() => {
          if (!form) return undefined;
          let alive = true;
          const update = () => {
            if (alive) setSnapshot(form.getSnapshot());
          };
          update();
          const unsubscribe = form.subscribe(update);
          return () => {
            alive = false;
            if (typeof unsubscribe === 'function') unsubscribe();
          };
        }, [form]);

        React.useEffect(() => {
          if (snapshot && snapshot.status === 'ready') {
            setDraft(toDraft(snapshot.value));
            setSaved(false);
          }
        }, [snapshot && snapshot.status, snapshot && snapshot.revision]);

        React.useEffect(() => {
          let alive = true;
          (async () => {
            try {
              const [presetResult, catalogResult] = await Promise.all([
                ctx.remote && ctx.remote.agentPresets ? ctx.remote.agentPresets.list() : [],
                ctx.remote && ctx.remote.session ? ctx.remote.session.modelCatalog() : [],
              ]);
              if (!alive) return;
              setPresets(asPresets(presetResult));
              setGroups(asGroups(catalogResult));
            } catch (error) {
              if (alive) setLoadError(String(error && error.message ? error.message : error));
            }
          })();
          return () => {
            alive = false;
          };
        }, []);

        if (!form) {
          return h('div', { style: { fontSize: 13, opacity: 0.75 } }, '配置表单不可用：宿主插件没有加载 Config 架构。');
        }
        if (!snapshot || snapshot.status === 'loading') {
          return h('div', { style: { fontSize: 13, opacity: 0.75 } }, '正在读取配置…');
        }
        if (snapshot.status === 'unavailable') {
          return h('div', { style: { fontSize: 13, opacity: 0.75 } }, '配置不可用：插件行当前不可编辑。');
        }
        if (!draft) return null;

        const modelOptions = [];
        for (const group of groups) {
          const models = Array.isArray(group.models) ? group.models : [];
          for (const model of models) {
            if (!model || typeof model.id !== 'string') continue;
            modelOptions.push({
              id: `${group.id}/${model.id}`,
              name: `${group.name || group.id} / ${model.name || model.id}`,
            });
          }
        }

        const update = (patch) => setDraft((current) => ({ ...current, ...patch }));
        const save = async () => {
          if (!form || !snapshot || snapshot.status !== 'ready') return;
          setSaving(true);
          setSaveError('');
          const ops = [];
          const put = (field, value) => {
            if (value === undefined || value === null || value === '') {
              ops.push({ op: 'unset', path: [field] });
            } else {
              ops.push({ op: 'set', path: [field], value });
            }
          };
          put('agentPreset', draft.agentPreset.trim());
          if (draft.restrictModes) put('allowedAgentPresets', draft.modes);
          else ops.push({ op: 'unset', path: ['allowedAgentPresets'] });
          if (draft.restrictModels) put('allowedModels', draft.models.map((s) => s.trim()).filter(Boolean));
          else ops.push({ op: 'unset', path: ['allowedModels'] });
          if (draft.restrictEfforts) put('allowedEfforts', draft.efforts);
          else ops.push({ op: 'unset', path: ['allowedEfforts'] });
          put('maxTokens', draft.maxTokens === '' ? undefined : Number(draft.maxTokens));
          put('maxWorkers', Number(draft.maxWorkers));
          put('maxRounds', Number(draft.maxRounds));
          put('optimizePrompts', draft.optimizePrompts);
          put('modelSelection', draft.modelSelection);
          const permissions = splitList(draft.permissionPresets);
          if (permissions.length) put('allowedPermissionPresets', permissions);
          else ops.push({ op: 'unset', path: ['allowedPermissionPresets'] });
          try {
            await form.mutate(ops, snapshot.revision);
            setSaved(true);
          } catch (error) {
            setSaveError(String(error && error.message ? error.message : error));
          } finally {
            setSaving(false);
          }
        };

        const reset = () => {
          if (snapshot && snapshot.status === 'ready') {
            setDraft(toDraft(snapshot.value));
            setSaveError('');
            setSaved(false);
          }
        };

        return h(
          'div',
          { style: { fontSize: 13, lineHeight: 1.5 } },
          h(
            'p',
            { style: { ...HINT, fontSize: 12.5, margin: '0 0 12px' } },
            '这些设置是 split_solve 的默认值与白名单。每个子对话仍可在调用时用 mode / provider / model / reasoning_effort / max_tokens 单独覆盖；配置里的白名单优先。'
          ),
          loadError ? h('p', { style: { color: '#b42318', fontSize: 12 } }, `读取模式/模型列表失败：${loadError}`) : null,

          h(
            'section',
            { style: SECTION },
            h('h3', { style: { margin: '0 0 10px', fontSize: 14 } }, '默认模式与可用模式'),
            h(
              'label',
              { style: LABEL },
              h('span', null, '默认 Agent 模式（留空 = 继承主对话）'),
              h(
                'select',
                { style: INPUT, value: draft.agentPreset, onChange: (e) => update({ agentPreset: e.target.value }) },
                h('option', { value: '' }, '继承主对话'),
                presets.map((preset) =>
                  h('option', { key: preset.id, value: preset.id }, `${preset.name || preset.id} (${preset.id})`)
                )
              )
            ),
            h(
              'label',
              { style: { ...CHECK, marginBottom: 8 } },
              h('input', {
                type: 'checkbox',
                checked: draft.restrictModes,
                onChange: (e) => update({ restrictModes: e.target.checked }),
              }),
              '限制可选的模式（不勾选 = 所有已安装且可用的模式，含插件扩展模式）'
            ),
            draft.restrictModes
              ? h(CheckList, {
                  options: presets.map((p) => ({ id: p.id, name: p.name || p.id, description: p.description })),
                  selected: draft.modes,
                  onToggle: (id) => update({ modes: toggle(draft.modes, id) }),
                  empty: '没有读取到模式；可在宿主插件配置中手动填写 allowedAgentPresets。',
                })
              : null,
            draft.restrictModes && draft.modes.length === 0
              ? h('p', { style: { ...HINT, color: '#b42318' } }, '未选择任何模式：这会禁用显式 mode 选择。')
              : null
          ),

          h(
            'section',
            { style: SECTION },
            h('h3', { style: { margin: '0 0 10px', fontSize: 14 } }, '模型与推理等级'),
            h(
              'label',
              { style: CHECK },
              h('input', {
                type: 'checkbox',
                checked: draft.modelSelection,
                onChange: (e) => update({ modelSelection: e.target.checked }),
              }),
              '允许调用时选择 provider / model / reasoning_effort'
            ),
            h(
              'div',
              { style: { ...LABEL, marginTop: 8 } },
              h('span', null, '允许的模型（不勾选 = 不限制，使用 DSH 当前可用路由）'),
              h(
                'label',
                { style: CHECK },
                h('input', {
                  type: 'checkbox',
                  checked: draft.restrictModels,
                  onChange: (e) => update({ restrictModels: e.target.checked }),
                }),
                '限制可用模型'
              ),
              draft.restrictModels
                ? h(CheckList, {
                    options: modelOptions,
                    selected: draft.models,
                    onToggle: (id) => update({ models: toggle(draft.models, id) }),
                    empty: '没有读取到模型目录；请在下方手动填写 provider/model。',
                  })
                : null,
              draft.restrictModels
                ? h('input', {
                    style: { ...INPUT, marginTop: 6 },
                    value: draft.models.join(', '),
                    placeholder: 'provider/model, provider/model',
                    onChange: (e) => update({ models: splitList(e.target.value) }),
                  })
                : null
            ),
            h(
              'div',
              { style: { ...LABEL, marginTop: 8 } },
              h('span', null, '允许的推理等级（不勾选 = 不限制）'),
              h(
                'label',
                { style: CHECK },
                h('input', {
                  type: 'checkbox',
                  checked: draft.restrictEfforts,
                  onChange: (e) => update({ restrictEfforts: e.target.checked }),
                }),
                '限制推理等级'
              ),
              draft.restrictEfforts
                ? h(CheckList, {
                    options: EFFORTS.map((id) => ({ id, name: id })),
                    selected: draft.efforts,
                    onToggle: (id) => update({ efforts: toggle(draft.efforts, id) }),
                  })
                : null
            )
          ),

          h(
            'section',
            { style: SECTION },
            h('h3', { style: { margin: '0 0 10px', fontSize: 14 } }, 'Token 与并行度'),
            h(
              'label',
              { style: LABEL },
              h('span', null, '全局输出 token 上限（留空或 0 = 不限制）'),
              h('input', {
                style: INPUT,
                type: 'number',
                min: 0,
                value: draft.maxTokens,
                placeholder: '例如 8000',
                onChange: (e) => update({ maxTokens: e.target.value }),
              }),
              h('span', { style: HINT }, '这是硬上限；任务或调用参数只能设得更低。子对话仍受所选模型自身输出上限约束。')
            ),
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 } },
              h(
                'label',
                { style: LABEL },
                h('span', null, '最大并行 worker 数'),
                h('input', {
                  style: INPUT,
                  type: 'number',
                  min: 1,
                  max: 16,
                  value: draft.maxWorkers,
                  onChange: (e) => update({ maxWorkers: e.target.value }),
                })
              ),
              h(
                'label',
                { style: LABEL },
                h('span', null, '默认最大重试轮数'),
                h('input', {
                  style: INPUT,
                  type: 'number',
                  min: 0,
                  max: 5,
                  value: draft.maxRounds,
                  onChange: (e) => update({ maxRounds: e.target.value }),
                })
              )
            ),
            h(
              'label',
              { style: CHECK },
              h('input', {
                type: 'checkbox',
                checked: draft.optimizePrompts,
                onChange: (e) => update({ optimizePrompts: e.target.checked }),
              }),
              '默认启用提示词优化子代理'
            )
          ),

          h(
            'section',
            { style: SECTION },
            h('h3', { style: { margin: '0 0 10px', fontSize: 14 } }, '插件、工具与权限'),
            h(
              'p',
              { style: { ...HINT, margin: '0 0 10px' } },
              '子对话能用哪些插件/工具，由所选 Agent 模式决定（每个模式自带一组插件与工具）。权限与沙箱继承主对话，DSH 子对话接口不支持单独放宽；子对话的审批一律为 never。'
            ),
            h(
              'label',
              { style: LABEL },
              h('span', null, '允许的父权限预设（留空 = 不限制）'),
              h('input', {
                style: INPUT,
                value: draft.permissionPresets,
                placeholder: '例如 default, auto（逗号分隔）',
                onChange: (e) => update({ permissionPresets: e.target.value }),
              }),
              h('span', { style: HINT }, '只允许在这些权限预设下调用 split_solve；不是给子对话单独授权。')
            )
          ),

          saveError ? h('p', { style: { color: '#b42318', fontSize: 12 } }, `保存失败：${saveError}`) : null,
          saved ? h('p', { style: { color: '#18794e', fontSize: 12 } }, '已保存。宿主插件会重启以应用新配置。') : null,
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h('button', { type: 'button', style: BUTTON, disabled: saving, onClick: save }, saving ? '保存中…' : '保存'),
            h('button', { type: 'button', style: BUTTON_GHOST, disabled: saving, onClick: reset }, '重置'),
            h('span', { style: HINT }, `配置版本 ${snapshot.revision}`)
          )
        );
      };
    }

    return {
      inject: ['slots', 'configForms', 'remote.agentPresets', 'remote.session'],
      apply(ctx) {
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            {
              name: 'plugins.bundle.config',
              key: BUNDLE,
            },
            makePanel(ctx)
          )
        );
      },
    };
  },
});
