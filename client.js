/**
 * dsh-agenteam — Client half (web)
 *
 * 侧边栏独立入口「Agenteam」（sidebar.panellist + main 键控面板）：
 *   - 主页合一：讨论群聊 + 团队成员两个区块同页展示，不再分页签。
 *   - 团队成员：全部 Agent 遍历展示，默认折叠为 2 行，点「更多 ›」展开全部；
 *     每张卡片可独立编辑人格 prompt（及名称/地址/key/模型/温度/颜色），可测试、删除。
 *   - 讨论群聊：创建群聊（标题/主题 + 模式 + 勾选成员 + 指定「主持 / 总结」同一个模型），
 *     模式可选自由讨论 / 主持人模式 / 抢答模式：主持人模式每 2 轮出会议纪要并点名回应，
 *     抢答模式由主持人出题、全体并行抢答、先答到者发言；判定可收尾时自动结束并出结论。
 * 轮询 room-get（1s）取新消息；样式只用宿主主题 token（--dsw-alias-*）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-agenteam',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const ROUTE = '/api/agenteam';
    let rpcSeq = 0;
    let layoutApi = null;

    async function rpc(endpoint, payload = {}) {
      const rpcId = `cr-${Date.now()}-${++rpcSeq}`;
      const res = await fetch(ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, payload: { endpoint, ...payload } }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const env = await res.json();
      if (!env || env.type !== 'server-response' || !env.result || env.result.ok !== true) {
        throw new Error((env && env.result && env.result.error) || 'bad envelope');
      }
      return env.result;
    }

    /* ---------------------------------------------------------- styles */

    const card = {
      display: 'flex', flexDirection: 'column', gap: 6,
      padding: '10px 12px',
      background: 'var(--dsw-alias-bg-layer-1)',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: 10, fontSize: 12, lineHeight: '18px',
      color: 'var(--dsw-alias-label-primary)',
    };
    const muted = { color: 'var(--dsw-alias-label-secondary)' };
    const inputStyle = {
      flex: 1, minWidth: 0, padding: '3px 8px',
      background: 'var(--dsw-alias-bg-layer-2)',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: 6, color: 'var(--dsw-alias-label-primary)', fontSize: 12,
    };
    const btnStyle = {
      padding: '4px 14px', borderRadius: 6, cursor: 'pointer',
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-2)',
      color: 'var(--dsw-alias-label-primary)', fontSize: 12,
    };
    const miniBtn = { ...btnStyle, padding: '2px 9px', fontSize: 11, borderRadius: 5 };
    const primaryBtn = { ...btnStyle, background: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-label-primary-inverted)' };
    const rowStyle = { display: 'flex', alignItems: 'center', gap: 8, margin: '5px 0' };
    const sectionTitle = { fontWeight: 700, fontSize: 14, margin: '16px 0 8px', display: 'flex', alignItems: 'center', gap: 6 };

    function Field({ label, children, wide }) {
      return h('div', { style: wide ? { display: 'flex', flexDirection: 'column', gap: 3, margin: '5px 0' } : rowStyle },
        h('span', { style: wide ? { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } : { width: 84, flexShrink: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, label),
        children,
      );
    }

    /* -------------------------------------------------------- shared */

    function Avatar({ color, name, size = 26, glyph = null }) {
      return h('div', {
        style: {
          width: size, height: size, borderRadius: size / 2, flexShrink: 0,
          background: color || '#4f8cff', color: '#fff',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: Math.round(size * 0.42), fontWeight: 700,
        },
      }, glyph || (name || '?').trim().charAt(0).toUpperCase());
    }

    function ModelBadge({ model }) {
      return h('span', {
        style: {
          padding: '0 6px', borderRadius: 5, fontSize: 10, lineHeight: '16px',
          background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)',
          color: 'var(--dsw-alias-state-business-primary)', whiteSpace: 'nowrap',
        },
      }, model || '?');
    }

    /* ------------------------------------------------------ agent editor */

    function AgentEditor({ draft, editing, testing, addKind, onChange, onSave, onCancel, onTest, msg }) {
      const set = (k) => (e) => onChange(k, e.target.value);
      const roleMode = addKind === 'role';
      return h('div', { style: { ...card, gap: 8 } },
        h('div', { style: rowStyle, margin: 0 },
          h('span', { style: { fontWeight: 700, fontSize: 13 } }, editing ? (editing && (draft.persona ? '编辑角色' : '编辑成员')) : (roleMode ? '创建角色' : '添加成员')),
          h('span', { style: muted }, editing ? '修改后保存即生效' : (roleMode ? '角色=带人设的成员，可被创建和删除' : '成员=大模型连接，人格可留空')),
        ),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0 12px' } },
          h(Field, { label: '名称' }, h('input', { style: inputStyle, value: draft.name, placeholder: '如 辩论家·小深', onChange: set('name') })),
          h(Field, { label: '模型 ID' }, h('input', { style: inputStyle, value: draft.model, placeholder: 'deepseek-v3 / glm-5.2 …', onChange: set('model') })),
          h(Field, { label: 'Base URL' }, h('input', { style: inputStyle, value: draft.baseUrl, placeholder: 'https://api.example.com/v1', onChange: set('baseUrl') })),
          h(Field, { label: 'API Key' }, h('input', { style: inputStyle, value: draft.apiKey, type: 'password', placeholder: editing ? '留空则保持不变' : 'sk-...', onChange: set('apiKey') })),
          h(Field, { label: '温度 0-2' }, h('input', { style: { ...inputStyle, maxWidth: 90, flex: 'none' }, type: 'number', step: 0.1, min: 0, max: 2, value: draft.temperature, onChange: set('temperature') })),
          h(Field, { label: '颜色' }, h('input', { style: { ...inputStyle, maxWidth: 44, flex: 'none', padding: 1 }, type: 'color', value: draft.color, onChange: set('color') })),
        ),
        h(Field, { label: roleMode ? '人格 Prompt（角色必填）' : '人格 Prompt（可选，留空=纯模型成员）', wide: true },
          h('textarea', {
            style: { ...inputStyle, minHeight: 56, resize: 'vertical', width: '100%' },
            value: draft.persona,
            placeholder: '给这个 Agent 设定独立人格/立场/说话风格，例如："你是一位毒舌但靠谱的科技评论员，发言犀利、爱用比喻。"',
            onChange: set('persona'),
          }),
        ),
        h('div', { style: rowStyle, margin: 0 },
          h('button', { style: primaryBtn, onClick: onSave }, '保存'),
          h('button', { style: btnStyle, onClick: onCancel }, '取消'),
          editing ? h('button', { style: btnStyle, onClick: onTest }, testing ? '测试中…' : '测试') : null,
          msg ? h('span', { style: muted }, msg) : null,
        ),
      );
    }

    /* -------------------------------------------------------- home */

    function Home({ onOpen }) {
      const [state, setState] = React.useState({ endpoints: [], rooms: [] });
      const [expanded, setExpanded] = React.useState(false);
      const [editingId, setEditingId] = React.useState(null);
      const [adding, setAdding] = React.useState(false);
      const [addKind, setAddKind] = React.useState('model');
      const [draft, setDraft] = React.useState({ name: '', baseUrl: '', apiKey: '', model: '', persona: '', temperature: 0.7, color: '#4f8cff' });
      const [testing, setTesting] = React.useState(null);
      const [importing, setImporting] = React.useState(false);
      const [msg, setMsg] = React.useState('');
      const [showCreate, setShowCreate] = React.useState(false);
      const [showMembers, setShowMembers] = React.useState(false);
      const [roomDraft, setRoomDraft] = React.useState({ title: '', topic: '', mode: 'moderator', memberIds: [], summarizerId: '', roles: {}, extraRoles: [], anchorTopic: '', anchorItems: '', maxRounds: 50 });
      const [rolePickerOpen, setRolePickerOpen] = React.useState(false);
      const [roomMsg, setRoomMsg] = React.useState('');
      const [presetMsg, setPresetMsg] = React.useState('');

      const load = React.useCallback(() => {
        rpc('state').then((s) => setState(s)).catch((e) => setMsg(`读取失败：${String(e).slice(0, 60)}`));
      }, []);
      React.useEffect(() => { load(); }, [load]);

      const createPreset = async (t) => {
        setPresetMsg('');
        try {
          // 一键拉群：直接创建群聊（群聊），自动带出整队成员并预设每个人的角色人设
          const r = await rpc('preset-create-room', { presetId: t.id });
          onOpen(r.room.id);
        } catch (e) { setPresetMsg(`拉群失败：${String(e).slice(0, 80)}`); }
      };

      const setDraftField = (k, v) => setDraft((d) => {
        const next = { ...d, [k]: v };
        // 新增 Agent 时：默认拿模型同款——名称自动跟随模型，并配一份同款默认人格
        if (k === 'model' && adding) {
          if (!next.name || next.name === d.model) next.name = v;
          if (!next.persona) {
            next.persona = `你是「${v}」，一位知识渊博、观点鲜明的 AI 专家。发言简洁、逻辑清晰、敢于提出不同看法，用中文交流。`;
          }
        }
        return next;
      });

      const beginEdit = (ep) => {
        setEditingId(ep.id);
        setAdding(false);
        setDraft({
          name: ep.name, baseUrl: ep.baseUrl, apiKey: '', model: ep.model,
          persona: ep.persona || '', temperature: ep.temperature ?? 0.7, color: ep.color || '#4f8cff',
        });
        setMsg('');
      };
      const beginAdd = (kind = 'model') => {
        setAdding(true);
        setEditingId(null);
        setAddKind(kind);
        // 角色复用第一个大模型的连接信息（与一键建队一致）；成员则从空开始
        const first = (state.endpoints || []).find((e) => !isRole(e));
        setDraft({
          name: '', baseUrl: first?.baseUrl || '', apiKey: '', model: first?.model || '',
          persona: kind === 'role' ? '你是「新角色」，一位有自己立场和说话风格的 AI。发言简洁、逻辑清晰。' : '',
          temperature: 0.7, color: '#4f8cff',
        });
        setMsg('');
      };
      const saveAgent = async () => {
        const body = { ...draft };
        if (editingId) {
          body.id = editingId;
          if (!body.apiKey) delete body.apiKey;
        }
        // 角色必须有人格；成员（大模型）人格可留空
        if (!editingId && addKind === 'role' && !(draft.persona || '').trim()) {
          setMsg('角色必须填写人格 Prompt');
          return;
        }
        try {
          const r = await rpc('endpoint-save', body);
          setState((s) => ({ ...s, endpoints: r.endpoints || s.endpoints }));
          setEditingId(null); setAdding(false);
          setMsg('已保存 ✓'); setTimeout(() => setMsg(''), 1800);
        } catch (e) { setMsg(`保存失败：${String(e).slice(0, 80)}`); }
      };
      const testAgent = async () => {
        if (!editingId) return;
        setTesting(editingId);
        try {
          const r = await rpc('endpoint-test', { id: editingId });
          setMsg(`测试成功：${r.reply}`);
        } catch (e) { setMsg(`测试失败：${String(e).slice(0, 120)}`); }
        setTesting(null);
      };
      const deleteAgent = async (id) => {
        if (!window.confirm('删除该 Agent？相关群聊会自动移除这个成员。')) return;
        try {
          const r = await rpc('endpoint-delete', { id });
          setState((s) => ({ ...s, endpoints: r.endpoints || s.endpoints }));
          if (editingId === id) { setEditingId(null); setAdding(false); }
        } catch (e) { setMsg(`删除失败：${String(e).slice(0, 80)}`); }
      };
      const dedupeAgents = async () => {
        setMsg('');
        try {
          const r = await rpc('endpoint-dedupe');
          setState((s) => ({ ...s, endpoints: r.endpoints, rooms: r.rooms }));
          setMsg(r.removed ? `已清理 ${r.removed} 个重复成员 ✓（同名只保留一个）` : '没有发现重复成员 ✓');
          setTimeout(() => setMsg(''), 4000);
        } catch (e) { setMsg(`清理失败：${String(e).slice(0, 80)}`); }
      };
      // 一键导入 DSH 全局模型：枚举 DSH 设置里配置的模型，自动补进成员库（密钥走环境变量，不落盘）
      const importModels = async () => {
        setMsg('');
        setImporting(true);
        try {
          const r = await rpc('endpoint-import-models');
          setState((s) => ({ ...s, endpoints: r.endpoints || s.endpoints }));
          const conn = r.noConnection ? `，${r.noConnection} 个缺连接信息跳过` : '';
          setMsg(r.imported ? `已导入 ${r.imported} 个模型 ✓（跳过 ${r.skipped}${conn}）` : `没有新模型可导入（已有 ${r.total} 个模型全覆盖${conn}）`);
          setTimeout(() => setMsg(''), 5000);
        } catch (e) { setMsg(`导入失败：${String(e).slice(0, 100)}`); }
        setImporting(false);
      };

      const toggleMember = (id) => {
        setRoomDraft((d) => {
          const on = !d.memberIds.includes(id);
          const ep = (state.endpoints || []).find((e) => e.id === id);
          return {
            ...d,
            memberIds: on ? [...d.memberIds, id] : d.memberIds.filter((x) => x !== id),
            // 选中成员时自动带入其全局人格作为该群聊默认角色（可在本群聊单独改）
            roles: on && ep ? { ...d.roles, [id]: ep.persona || '' } : d.roles,
          };
        });
      };
      const addRole = (name) => {
        const r = (state.rolesCatalog || []).find((x) => x.name === name);
        if (!r || roomDraft.extraRoles.some((x) => x.name === name)) return;
        const id = `role:${name}`;
        setRoomDraft((d) => ({
          ...d,
          extraRoles: [...d.extraRoles, { id, name: r.name, persona: r.persona, color: r.color }],
          roles: { ...d.roles, [id]: r.persona || '' },
        }));
      };
      const removeRole = (id) => {
        setRoomDraft((d) => {
          const roles = { ...d.roles };
          delete roles[id];
          return { ...d, extraRoles: d.extraRoles.filter((x) => x.id !== id), roles };
        });
      };
      const isRoleOn = (name) => roomDraft.extraRoles.some((x) => x.name === name);
      // 打开创建弹窗：成员一个都不预选（默认不选上），由用户自己勾选大模型、按需添加角色
      const openCreate = () => {
        setRoomDraft({ title: '', topic: '', mode: 'moderator', memberIds: [], summarizerId: '', roles: {}, extraRoles: [], anchorTopic: '', anchorItems: '', maxRounds: 50 });
        setRoomMsg('');
        setShowCreate(true);
      };
      const createRoom = async () => {
        setRoomMsg('');
        try {
          const roles = {};
          roomDraft.memberIds.forEach((id) => { const v = roomDraft.roles[id]; if (v) roles[id] = v; });
          const roleMembers = roomDraft.extraRoles.map((r) => ({
            name: r.name, persona: r.persona, color: r.color,
            roomPersona: roomDraft.roles[r.id] ?? r.persona,
          }));
          const anchorItems = roomDraft.anchorItems.split('\n').map((s) => s.trim()).filter(Boolean);
          const r = await rpc('room-create', {
            title: roomDraft.title.trim(), topic: roomDraft.topic, mode: roomDraft.mode,
            memberIds: roomDraft.memberIds, roles, roleMembers, summarizerId: roomDraft.summarizerId,
            anchor: { topic: roomDraft.anchorTopic.trim(), items: anchorItems },
            maxRounds: roomDraft.maxRounds,
          });
          setRoomDraft({ title: '', topic: '', mode: 'moderator', memberIds: [], summarizerId: '', roles: {}, extraRoles: [], anchorTopic: '', anchorItems: '', maxRounds: 50 });
          setShowCreate(false);
          onOpen(r.room.id);
        } catch (e) { setRoomMsg(`创建失败：${String(e).slice(0, 80)}`); }
      };
      const deleteRoom = async (id) => {
        if (!window.confirm('删除该群聊及全部聊天记录？')) return;
        try { await rpc('room-delete', { id }); load(); }
        catch (e) { setMsg(`删除失败：${String(e).slice(0, 80)}`); }
      };

      const eps = state.endpoints || [];
      const rooms = state.rooms || [];
      const presets = state.presets || [];
      const COLS = 3;
      const VISIBLE = COLS * 2;
      // 成员=大模型（无人格）；角色=带人设，可创建可删除
      const isRole = (e) => e.kind === 'role' || Boolean(e.persona);
      const memberEps = eps.filter((e) => !isRole(e));
      const roleEps = eps.filter((e) => isRole(e));
      const shownMembers = expanded ? memberEps : memberEps.slice(0, VISIBLE);
      const shownRoles = expanded ? roleEps : roleEps.slice(0, VISIBLE);
      const renderEpCard = (ep) => h('div', {
        key: ep.id,
        style: {
          ...card, gap: 4, padding: '8px 10px', minHeight: 66,
          display: 'flex', flexDirection: 'row', alignItems: 'center',
        },
      },
        h(Avatar, { color: ep.color, name: ep.name, size: 28 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 } },
            h('span', { style: { fontWeight: 700, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, ep.name),
            isRole(ep)
              ? h('span', { style: { fontSize: 9, lineHeight: '14px', padding: '0 5px', borderRadius: 999, border: '1px solid var(--dsw-alias-state-warn-primary)', color: 'var(--dsw-alias-state-warn-primary)', flexShrink: 0 } }, '角色')
              : null,
            h(ModelBadge, { model: ep.model }),
          ),
          h('div', { style: { ...muted, fontSize: 11, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 2 } },
            ep.persona || '（未配置人格）',
          ),
        ),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, flexShrink: 0 } },
          h('div', { style: { display: 'flex', gap: 4 } },
            h('button', { style: miniBtn, onClick: () => beginEdit(ep) }, '编辑'),
            h('button', { style: { ...miniBtn, color: 'var(--dsw-alias-state-error-primary)' }, onClick: () => deleteAgent(ep.id) }, '删除'),
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'flex-end' } },
            ep.hasKey
              ? h('span', { style: { color: 'var(--dsw-alias-state-success-primary)', fontSize: 10 } }, '● 已配置')
              : h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 10 } }, '● 无 key'),
          ),
        ),
      );
      const addTile = (kind, label) => h('button', {
        type: 'button',
        onClick: () => beginAdd(kind),
        style: {
          ...card, gap: 6, minHeight: 66,
          borderStyle: 'dashed',
          background: 'transparent', cursor: 'pointer',
          alignItems: 'center', justifyContent: 'center',
          color: 'var(--dsw-alias-label-secondary)', fontSize: 12,
        },
      }, h('span', { style: { fontSize: 18, lineHeight: 1 } }, '+'), h('span', {}, label));
      const moreBtn = (list) => list.length > VISIBLE
        ? h('button', { type: 'button', onClick: () => setExpanded(!expanded), style: { ...miniBtn, fontWeight: 600 } }, expanded ? '收起 ↑' : `更多 ›（还有 ${list.length - VISIBLE} 位）`)
        : null;

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '12px 16px 20px', flex: 1, minHeight: 0, height: 'calc(100vh - var(--dsh-frame-top-clearance, 0px))', maxHeight: 'calc(100vh - var(--dsh-frame-top-clearance, 0px))', boxSizing: 'border-box', overflowY: 'auto' } },
        /* 品牌头 */
        h('div', {
          style: {
            display: 'flex', flexDirection: 'column', gap: 5,
            padding: '10px 14px', borderRadius: 12,
            background: 'linear-gradient(135deg, color-mix(in srgb, var(--dsw-alias-brand-primary) 82%, #000000) 0%, color-mix(in srgb, var(--dsw-alias-brand-primary) 60%, #3a2a6b) 100%)',
            color: 'var(--dsw-alias-label-primary-inverted, #fff)', border: '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent)',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
            h('div', {
              style: {
                width: 34, height: 34, borderRadius: 10, flexShrink: 0,
                background: 'rgba(255,255,255,0.2)', display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 17,
              },
            }, '🧭'),
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: 19, fontWeight: 800, lineHeight: '24px', display: 'flex', alignItems: 'center', gap: 6 } },
                'Agenteam',
                h('span', { style: { fontSize: 10, fontWeight: 500, opacity: 0.55, background: 'rgba(255,255,255,0.12)', borderRadius: 999, padding: '0 6px', lineHeight: '15px' } }, 'v0.69'),
                state.serverVersion === '0.6.7'
                  ? h('span', { title: '服务端已加载新版（重启成功）', style: { fontSize: 10, fontWeight: 600, color: 'var(--dsw-alias-state-success-primary)', border: '1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, transparent)', borderRadius: 999, padding: '0 6px', lineHeight: '15px' } }, '服务端 ✓')
                  : h('span', { title: '服务端还是旧代码：请重启 DSH（F5 只刷新页面，不重载插件）', style: { fontSize: 10, fontWeight: 600, color: 'var(--dsw-alias-state-error-primary)', border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent)', borderRadius: 999, padding: '0 6px', lineHeight: '15px' } }, state.serverVersion ? `服务端旧版（${state.serverVersion}）⚠ 重启` : '服务端未响应 ⚠'),
              ),
              h('div', { style: { fontSize: 12, opacity: 0.85 } }, '多 AI 成员组队 · 围绕问题讨论 · 自动产出结论'),
            ),
          ),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 2, flexWrap: 'wrap' } },
            h('span', { style: statChip }, `${eps.length} 位成员`),
            h('span', { style: statChip }, `${rooms.length} 个群聊`),
            rooms.filter((r) => r.running).length
              ? h('span', { style: { ...statChip, background: 'rgba(255,255,255,0.3)' } }, '● 有讨论进行中')
              : null,
          ),
        ),

        /* 群聊：预选团队模板 + 创建群聊 */
        h('div', { style: { ...sectionTitle, justifyContent: 'space-between' } },
          h('span', {}, '群聊'),
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            h('button', { type: 'button', onClick: () => setShowMembers(true), style: miniBtn }, '⚙ 管理成员'),
            h('span', { style: { ...muted, fontSize: 11 } }, `${presets.length} 套模板 · 一键拉群`),
          ),
        ),
        presetMsg ? h('div', { style: { ...card, padding: '6px 12px', flexDirection: 'row', alignItems: 'center', gap: 8 } },
          h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, '✕'),
          h('span', { style: muted }, presetMsg),
        ) : null,
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(230px, 48%), 1fr))', gap: 8 } },
          h('button', {
            type: 'button', onClick: openCreate,
            style: {
              ...card, gap: 6, minHeight: 96, borderStyle: 'dashed',
              background: 'transparent', cursor: 'pointer',
              alignItems: 'center', justifyContent: 'center',
              color: 'var(--dsw-alias-brand-primary)', fontSize: 13,
            },
          },
            h('span', { style: { fontSize: 22, lineHeight: 1 } }, '➕'),
            h('span', { style: { fontWeight: 700 } }, '创建群聊'),
          ),
          presets.map((t) => h('div', { key: t.id, style: { ...card, gap: 5 } },
            h('div', { style: { fontWeight: 700, fontSize: 13 } }, t.label),
            h('div', { style: { ...muted, fontSize: 11 } }, t.desc),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
              t.roles.map((r) => h('span', {
                key: r, style: {
                  padding: '1px 7px', borderRadius: 999, fontSize: 10, lineHeight: '15px',
                  background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l1)',
                  color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap',
                },
              }, r)),
            ),
            h('button', { type: 'button', style: { ...miniBtn, alignSelf: 'flex-start', marginTop: 2 }, onClick: () => createPreset(t) }, '一键拉群 →'),
          )),
        ),

        /* 我的群聊 */
        h('div', { style: sectionTitle }, '我的群聊'),
        rooms.length
          ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(250px, 48%), 1fr))', gap: 8 } },
              rooms.map((r) => h('div', {
                key: r.id,
                onClick: () => onOpen(r.id),
                style: { ...card, gap: 5, padding: '10px 12px', cursor: 'pointer' },
              },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
                  h('span', { style: { fontWeight: 700, fontSize: 13, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, r.title),
                  r.running ? h('span', { style: { color: 'var(--dsw-alias-state-success-primary)', fontSize: 10, flexShrink: 0 } }, '● 讨论中') : null,
                ),
                h('div', { style: { ...muted, fontSize: 11 } }, `${r.modeLabel || '主持人'}模式 · 成员 ${r.members.length} 位 · 消息 ${r.messageCount} 条`),
                r.moderator ? h('div', { style: { ...muted, fontSize: 11 } }, `主持/总结：${r.moderator}`) : null,
                h('div', { style: { display: 'flex', gap: 6, marginTop: 2 } },
                  h('button', { style: { ...miniBtn, color: 'var(--dsw-alias-brand-primary)' }, onClick: (e) => { e.stopPropagation(); onOpen(r.id); } }, '进入 →'),
                  h('button', { style: { ...miniBtn, color: 'var(--dsw-alias-state-error-primary)' }, onClick: (e) => { e.stopPropagation(); deleteRoom(r.id); } }, '删除'),
                ),
              )))
          : h('div', { style: card }, h('span', { style: muted }, '还没有群聊。点「创建群聊」，或在一套模板上点「一键拉群」，自动建群并预设好每位成员的角色。')),

        /* 管理成员 弹窗（主页不展示成员模块，收进弹窗） */
        showMembers
          ? h('div', {
              style: {
                position: 'fixed', inset: 0, zIndex: 9999,
                background: 'rgba(0,0,0,0.55)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                padding: 16,
              },
            },
            h('div', { style: { ...card, gap: 8, maxWidth: 720, width: '100%', maxHeight: 'calc(100vh - 40px)', overflowY: 'auto' } },
              h('div', { style: { ...rowStyle, margin: 0, justifyContent: 'space-between' } },
                h('span', { style: { fontWeight: 700, fontSize: 15 } }, `成员与角色（${eps.length}）`),
                h('div', { style: { display: 'flex', gap: 5, alignItems: 'center' } },
                  h('button', {
                    type: 'button',
                    title: '一键导入 DSH「设置 → 模型」里配置的所有模型，自动补进成员库（密钥走环境变量，不落盘）',
                    onClick: importModels,
                    disabled: importing,
                    style: miniBtn,
                  }, importing ? '导入中…' : '⬇ 导入 DSH 模型'),
                  h('button', { type: 'button', onClick: dedupeAgents, style: { ...miniBtn, color: 'var(--dsw-alias-state-warn-primary)' } }, '清理重复'),
                  h('button', { style: miniBtn, onClick: () => setShowMembers(false) }, '关闭 ✕'),
                ),
              ),
              (adding || editingId) ? h(AgentEditor, {
                draft, editing: editingId, testing, msg, addKind,
                onChange: setDraftField,
                onSave: saveAgent,
                onCancel: () => { setEditingId(null); setAdding(false); setMsg(''); },
                onTest: testAgent,
              }) : null,
              /* 分区一：成员（大模型，无人格） */
              h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 2 } },
                h('span', { style: { fontWeight: 700, fontSize: 13 } }, `成员（大模型）${memberEps.length ? ` · ${memberEps.length}` : ''}`),
                moreBtn(memberEps),
              ),
              h('div', { style: { display: 'grid', gridTemplateColumns: `repeat(${COLS}, minmax(0, 1fr))`, gap: 8 } },
                shownMembers.map(renderEpCard),
                addTile('model', '添加成员'),
              ),
              /* 分区二：角色（带人设，可创建/删除） */
              h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 4 } },
                h('span', { style: { fontWeight: 700, fontSize: 13 } }, `角色（带人设）${roleEps.length ? ` · ${roleEps.length}` : ''}`),
                moreBtn(roleEps),
              ),
              h('div', { style: { display: 'grid', gridTemplateColumns: `repeat(${COLS}, minmax(0, 1fr))`, gap: 8 } },
                shownRoles.map(renderEpCard),
                addTile('role', '创建角色'),
              ),
            ),
          )
          : null,

        /* 创建群聊 弹窗 */
        showCreate
          ? h('div', {
              style: {
                position: 'fixed', inset: 0, zIndex: 9999,
                background: 'rgba(0,0,0,0.55)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                padding: 16,
              },
            },
            h('div', { style: { ...card, gap: 6, maxWidth: 620, width: '100%', maxHeight: 'calc(100vh - 40px)', overflowY: 'auto' } },
              h('div', { style: { ...rowStyle, margin: 0, justifyContent: 'space-between' } },
                h('span', { style: { fontWeight: 700, fontSize: 15 } }, '创建群聊'),
                h('button', { style: miniBtn, onClick: () => setShowCreate(false) }, '关闭 ✕'),
              ),
              h('div', { style: { fontWeight: 700 } }, '新建群聊'),
              h('div', { style: rowStyle, margin: 0 },
                h('input', { style: inputStyle, value: roomDraft.title, placeholder: '群聊标题，如：AI 会取代人类工作吗？', onChange: (e) => setRoomDraft({ ...roomDraft, title: e.target.value }) }),
                h('button', {
                  style: { ...primaryBtn, flex: 'none' },
                  disabled: (!roomDraft.memberIds.length && !roomDraft.extraRoles.length) || !roomDraft.title.trim(),
                  onClick: createRoom,
                }, '创建并进入'),
              ),
              h(Field, { label: '主题', wide: true }, h('textarea', { style: { ...inputStyle, minHeight: 34, resize: 'vertical', width: '100%' }, value: roomDraft.topic, placeholder: '可选：讨论背景 / 要解决的问题 / 期望产出的结论', onChange: (e) => setRoomDraft({ ...roomDraft, topic: e.target.value }) })),
              h(Field, { label: '锚点（会前议题 / 下一步清单）', wide: true },
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                  h('textarea', { style: { ...inputStyle, minHeight: 30, resize: 'vertical', width: '100%', fontSize: 11 }, value: roomDraft.anchorTopic, placeholder: '议题：一句话锚定本次要解决什么（如：给 Agenteam 定一套标准讨论流程）', onChange: (e) => setRoomDraft({ ...roomDraft, anchorTopic: e.target.value }) }),
                  h('textarea', { style: { ...inputStyle, minHeight: 48, resize: 'vertical', width: '100%', fontSize: 11 }, value: roomDraft.anchorItems, placeholder: '下一步动作清单（每行一条，讨论中可勾选）：\n- 先用真实小议题试跑 15 分钟\n- 产出 2 条可落地动作', onChange: (e) => setRoomDraft({ ...roomDraft, anchorItems: e.target.value }) }),
                  h('span', { style: muted }, '锚点卡片会置顶在群聊里；讨论中勾选即完成，收尾后主持人自动汇总待办。'),
                ),
              ),
              h(Field, { label: '成员', wide: true },
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                  h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '大模型（默认都不选，点击勾选要加入的成员）'),
                  eps.filter((e) => e.kind !== 'role' && !e.persona).length
                    ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                        eps.filter((e) => e.kind !== 'role' && !e.persona).map((ep) => h('button', {
                          key: ep.id, type: 'button',
                          onClick: () => toggleMember(ep.id),
                          style: {
                            display: 'inline-flex', alignItems: 'center', gap: 5,
                            padding: '3px 10px', borderRadius: 999, cursor: 'pointer', fontSize: 11, lineHeight: '16px',
                            border: roomDraft.memberIds.includes(ep.id)
                              ? '1px solid var(--dsw-alias-state-business-primary)'
                              : '1px solid var(--dsw-alias-border-l2)',
                            background: roomDraft.memberIds.includes(ep.id)
                              ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent)'
                              : 'var(--dsw-alias-bg-layer-2)',
                            color: 'var(--dsw-alias-label-primary)',
                          },
                        },
                          h('span', { style: { width: 7, height: 7, borderRadius: 4, background: ep.color, display: 'inline-block', flexShrink: 0 } }),
                          ep.name,
                        )),
                      )
                    : h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 11 } }, '还没有大模型成员，先在「⚙ 管理成员」添加。'),
                  h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '特定角色（点「＋ 添加角色」勾选，选上即进上面的成员，取消勾选即移除）'),
                  h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' } },
                    roomDraft.extraRoles.map((r) => h('button', {
                      key: r.id, type: 'button', title: `点击从成员中移除「${r.name}」`,
                      onClick: () => removeRole(r.id),
                      style: {
                        display: 'inline-flex', alignItems: 'center', gap: 5,
                        padding: '3px 10px', borderRadius: 999, cursor: 'pointer', fontSize: 11, lineHeight: '16px',
                        border: '1px solid var(--dsw-alias-state-warn-primary)',
                        background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent)',
                        color: 'var(--dsw-alias-label-primary)',
                      },
                    },
                      h('span', { style: { width: 7, height: 7, borderRadius: 4, background: r.color, display: 'inline-block', flexShrink: 0 } }),
                      r.name,
                      h('span', { style: { fontSize: 9, opacity: 0.7 } }, '✕'),
                    )),
                    h('button', {
                      type: 'button',
                      onClick: () => setRolePickerOpen(!rolePickerOpen),
                      style: {
                        display: 'inline-flex', alignItems: 'center', gap: 5,
                        padding: '3px 12px', borderRadius: 999, cursor: 'pointer', fontSize: 11, lineHeight: '16px',
                        borderStyle: 'dashed',
                        border: '1px solid var(--dsw-alias-state-warn-primary)',
                        background: 'transparent',
                        color: rolePickerOpen ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)',
                      },
                    }, rolePickerOpen ? '收起 ✕' : '＋ 添加角色'),
                  ),
                  rolePickerOpen
                    ? h('div', { style: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8, padding: 8, display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 220, overflowY: 'auto' } },
                        (state.rolesCatalog || []).length
                          ? (state.rolesCatalog || []).map((r) => h('label', { key: r.name, style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12, padding: '2px 0' } },
                              h('input', {
                                type: 'checkbox',
                                checked: isRoleOn(r.name),
                                onChange: () => { if (isRoleOn(r.name)) removeRole(`role:${r.name}`); else addRole(r.name); },
                              }),
                              h('span', { style: { width: 7, height: 7, borderRadius: 4, background: r.color, display: 'inline-block', flexShrink: 0 } }),
                              h('span', {}, r.name),
                            ))
                          : h('span', { style: muted }, '暂无可用角色（重启 DSH 服务后自动载入模板角色）。'),
                      )
                    : null,
                ),
              ),
              h(Field, { label: '本群聊角色（每个群聊独立）', wide: true },
                (() => {
                  const modelMembers = roomDraft.memberIds
                    .map((id) => (state.endpoints || []).find((e) => e.id === id))
                    .filter(Boolean)
                    .map((e) => ({ id: e.id, name: e.name, color: e.color, persona: e.persona || '' }));
                  const members = [
                    ...modelMembers,
                    ...roomDraft.extraRoles,
                  ];
                  return members.length
                    ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                        members.map((m) => h('div', { key: m.id, style: { display: 'flex', gap: 6, alignItems: 'flex-start' } },
                          h(Avatar, { color: m.color, name: m.name, size: 20 }),
                          h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 } },
                            h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, `${m.name} · 在此群聊扮演的角色`),
                            h('textarea', {
                              style: { ...inputStyle, minHeight: 30, resize: 'vertical', fontSize: 11 },
                              value: roomDraft.roles[m.id] ?? m.persona ?? '',
                              placeholder: '该成员在本群聊的人格/角色，每个群聊可以不同',
                              onChange: (e) => setRoomDraft({ ...roomDraft, roles: { ...roomDraft.roles, [m.id]: e.target.value } }),
                            }),
                          ),
                        )),
                      )
                    : h('span', { style: muted }, '先在上方勾选要加入的大模型或添加角色，可在这里为每个成员单独配置本群聊的角色/人格。')
                })(),
              ),
              h(Field, { label: '模式', wide: true },
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                  h('select', {
                    style: { ...inputStyle, maxWidth: 320, flex: 'none' },
                    value: roomDraft.mode,
                    onChange: (e) => setRoomDraft({ ...roomDraft, mode: e.target.value }),
                  },
                  h('option', { value: 'moderator' }, '主持人模式'),
                  h('option', { value: 'roundrobin' }, '自由讨论'),
                  h('option', { value: 'rush' }, '抢答模式'),
                  ),
                  h('span', { style: muted },
                    roomDraft.mode === 'moderator' ? '主持人每 2 轮出会议纪要（共识/分歧/待解决）并点名下一位，判定可收尾自动结束并出总结。'
                      : roomDraft.mode === 'rush' ? '主持人每次出题，全体成员并行抢答，先答到者发言；问题解决后自动收尾出总结。'
                        : '按顺序轮流发言，无主持人介入；停止后手动出总结。'),
                ),
              ),
              h(Field, { label: '最多讨论轮数', wide: true },
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                  h('select', {
                    style: { ...inputStyle, maxWidth: 320, flex: 'none' },
                    value: roomDraft.maxRounds,
                    onChange: (e) => setRoomDraft({ ...roomDraft, maxRounds: Number(e.target.value) }),
                  },
                  [10, 20, 30, 50, 75, 100].map((n) => h('option', { key: n, value: n }, `${n} 轮`)),
                  ),
                  h('span', { style: muted }, '到达上限自动收尾并出总结，防止无限讨论与上下文膨胀。'),
                ),
              ),
              h(Field, { label: '主持 / 总结', wide: true },
                roomDraft.memberIds.length
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                      h('select', {
                        style: { ...inputStyle, maxWidth: 320, flex: 'none' },
                        value: roomDraft.summarizerId || roomDraft.memberIds[0] || '',
                        onChange: (e) => setRoomDraft({ ...roomDraft, summarizerId: e.target.value }),
                      },
                      roomDraft.memberIds.map((id) => {
                        const ep = (state.endpoints || []).find((e) => e.id === id);
                        return ep ? h('option', { key: ep.id, value: ep.id }, ep.name) : null;
                      }),
                      ),
                      h('span', { style: muted }, '同一个模型兼任主持人（主持人/抢答模式）与总结：讨论停止后由它通读转录出结论。'),
                    )
                  : null,
              ),
              roomMsg ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, roomMsg) : null,
            ),
          )
          : null,
      );
    }

    /* ---------------------------------------------------------- chat */

    function ChatView({ roomId, onBack }) {
      const [room, setRoom] = React.useState(null);
      const [err, setErr] = React.useState('');
      const [busy, setBusy] = React.useState('');
      const [text, setText] = React.useState('');
      const [copiedId, setCopiedId] = React.useState(null);
      const [showRoles, setShowRoles] = React.useState(false);
      const [roleDraft, setRoleDraft] = React.useState({});
      const [anchorEdit, setAnchorEdit] = React.useState(false);
      const [anchorEditTopic, setAnchorEditTopic] = React.useState('');
      const [anchorEditItems, setAnchorEditItems] = React.useState('');
      // 折叠：已完成项默认收进一行（关掉即视为收尾，防止撑爆定长状态卡）
      const [anchorDoneOpen, setAnchorDoneOpen] = React.useState(false);
      const [todosDoneOpen, setTodosDoneOpen] = React.useState(false);
      const [anchorCardOpen, setAnchorCardOpen] = React.useState(true); // 锚点面板默认展开（P0）
      const [todosCardOpen, setTodosCardOpen] = React.useState(false);  // 待办面板由头部按钮开关
      // 记忆上次阅览位置：按群聊保存（localStorage，刷新后仍在）
      const listRef = React.useRef(null);
      const atBottomRef = React.useRef(true);
      const restoreDoneRef = React.useRef(false);
      const scrollTimerRef = React.useRef(null);
      // 多行输入框：随内容自动增高，Enter 发送 / Shift+Enter 换行
      const inputRef = React.useRef(null);
      const growInput = () => {
        const el = inputRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
      };
      const scrollKey = `agenteam:scroll:${roomId}`;
      const readScroll = () => { try { return JSON.parse(localStorage.getItem(scrollKey) || 'null'); } catch { return null; } };
      const onMsgScroll = () => {
        const el = listRef.current;
        if (!el) return;
        atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        if (scrollTimerRef.current) return;
        scrollTimerRef.current = setTimeout(() => {
          scrollTimerRef.current = null;
          const el2 = listRef.current;
          if (!el2) return;
          const ab = el2.scrollHeight - el2.scrollTop - el2.clientHeight < 24;
          try { localStorage.setItem(scrollKey, JSON.stringify(ab ? { bottom: true } : { top: el2.scrollTop })); } catch { /* ignore */ }
        }, 250);
      };

      const copyText = async (m) => {
        try { await navigator.clipboard.writeText(m.content); setCopiedId(m.id); }
        catch (e) { setCopiedId('fail'); }
        setTimeout(() => setCopiedId(null), 1500);
      };

      React.useEffect(() => {
        let alive = true;
        let timer;
        const tick = async () => {
          try {
            const r = await rpc('room-get', { id: roomId });
            if (alive) { setRoom(r.room); setErr(''); }
          } catch (e) {
            if (alive) setErr(String(e).slice(0, 60));
          }
        };
        tick();
        timer = setInterval(tick, 1000);
        return () => { alive = false; clearInterval(timer); };
      }, [roomId]);

      // 进入群聊：恢复到上次阅览位置（有内容后再滚）；首次进入自动滚到底
      React.useEffect(() => {
        if (restoreDoneRef.current) return;
        const el = listRef.current;
        if (!el || !room || !room.messages.length) return;
        restoreDoneRef.current = true;
        const saved = readScroll();
        atBottomRef.current = saved ? !!saved.bottom : true;
        el.scrollTop = saved ? (saved.bottom ? el.scrollHeight : saved.top) : el.scrollHeight;
        // 兜底：内容渲染晚一拍时再校准一次
        requestAnimationFrame(() => {
          const el2 = listRef.current;
          if (el2 && restoreDoneRef.current) {
            const s2 = readScroll();
            el2.scrollTop = s2 ? (s2.bottom ? el2.scrollHeight : s2.top) : el2.scrollHeight;
          }
        });
      }, [room && room.messages.length]);

      // 讨论进行中：如果用户停在底部就跟随新消息，否则保持原位
      React.useEffect(() => {
        const el = listRef.current;
        if (!el || !room || !restoreDoneRef.current) return;
        if (atBottomRef.current) el.scrollTop = el.scrollHeight;
      }, [room && room.messages.length]);

      const act = async (ep, payload) => {
        setBusy(ep);
        setErr('');
        try { await rpc(ep, { id: roomId, ...payload }); }
        catch (e) { setErr(String(e).slice(0, 80)); }
        setBusy('');
      };
      const saveRoles = async () => {
        setBusy('room-update-roles');
        setErr('');
        try {
          const r = await rpc('room-update-roles', { id: roomId, roles: roleDraft });
          setRoom(r.room);
          setShowRoles(false);
        } catch (e) { setErr(String(e).slice(0, 80)); }
        setBusy('');
      };
      const openAnchorEdit = () => {
        setAnchorEdit(true);
        setAnchorEditTopic(room?.anchor?.topic || '');
        setAnchorEditItems((room?.anchor?.items || []).map((x) => x.text).join('\n'));
      };
      const closeAnchorEdit = () => { setAnchorEdit(false); setAnchorEditTopic(''); setAnchorEditItems(''); };
      // 群聊级危险开关：只对本群聊成员生效（允许执行本机命令）
      const setRoomCodeTool = async (on) => {
        setErr('');
        try {
          const r = await rpc('room-set-code-tool', { id: roomId, on });
          setRoom((prev) => ({ ...prev, codeToolOn: Boolean(r.codeToolOn) }));
        } catch (e) { setErr(String(e).slice(0, 80)); }
      };
      // 手动压缩上下文：折叠早期消息为纪要，只留最近若干条
      const compressNow = async () => {
        setErr('');
        setBusy('room-compress-now');
        try {
          await rpc('room-compress-now', { id: roomId });
          const r = await rpc('room-get', { id: roomId });
          setRoom(r.room || r);
        } catch (e) { setErr(`压缩失败：${String(e).slice(0, 80)}`); }
        setBusy('');
      };
      // 锚点面板开关：展开时若还没设过锚点，直接进入编辑态，内容一步到位
      const toggleAnchorCard = () => {
        const next = !anchorCardOpen;
        setAnchorCardOpen(next);
        if (next && !(room?.anchor?.topic || (room?.anchor?.items || []).length)) openAnchorEdit();
      };
      // 清空上下文：删除全部消息，只留一条系统说明
      const clearContext = async () => {
        setErr('');
        setBusy('room-clear-context');
        try {
          await rpc('room-clear-context', { id: roomId });
          const r = await rpc('room-get', { id: roomId });
          setRoom(r.room || r);
        } catch (e) { setErr(`清空失败：${String(e).slice(0, 80)}`); }
        setBusy('');
      };
      const saveAnchor = async () => {
        setBusy('room-update-anchor');
        setErr('');
        try {
          const items = anchorEditItems.split('\n').map((s) => s.trim()).filter(Boolean);
          await rpc('room-update-anchor', { id: roomId, anchor: { topic: anchorEditTopic.trim(), items } });
          closeAnchorEdit();
        } catch (e) { setErr(String(e).slice(0, 80)); }
        setBusy('');
      };
      const checkItem = async (list, itemId, done) => {
        setBusy('room-check-item');
        setErr('');
        try { await rpc('room-check-item', { id: roomId, list, itemId, done }); }
        catch (e) { setErr(String(e).slice(0, 80)); }
        setBusy('');
      };
      const removeMember = async (memberId) => {
        if (!window.confirm('将该角色成员移出本群聊？（角色本身保留，之后可再加回）')) return;
        setBusy('room-remove-member');
        setErr('');
        try { await rpc('room-remove-member', { id: roomId, memberId }); }
        catch (e) { setErr(String(e).slice(0, 80)); }
        setBusy('');
      };
      const post = async () => {
        const t = text.trim();
        if (!t) return;
        setText('');
        const el = inputRef.current;
        if (el) el.style.height = '';
        await act('user-post', { text: t });
      };

      if (!room) return h('div', { style: card }, h('span', { style: muted }, err || '加载中…'));

      const fmt = (ts) => {
        const d = new Date(ts);
        const p = (x) => String(x).padStart(2, '0');
        return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
      };
      const status = room.running
        ? h('span', { style: { color: 'var(--dsw-alias-state-success-primary)' } }, '● 讨论进行中')
        : h('span', { style: muted }, '● 已暂停');

      // 定长滚动状态卡：运行态/轮次/模式/消息/锚点与待办完成度（随 1s 轮询滚动更新）
      const anchorItems = (room.anchor && room.anchor.items) || [];
      const anchorDone = anchorItems.filter((x) => x.done).length;
      const anchorActive = anchorItems.filter((x) => !x.done);
      const anchorDoneList = anchorItems.filter((x) => x.done);
      const todoItems = room.todos || [];
      const todoDone = todoItems.filter((x) => x.done).length;
      const todoActive = todoItems.filter((x) => !x.done);
      const todoDoneList = todoItems.filter((x) => x.done);
      const pct = (d, t) => (t ? Math.round((d / t) * 100) : 0);
      const bar = (color) => ({
        display: 'inline-block', width: 46, height: 4, borderRadius: 2, verticalAlign: 'middle',
        background: 'var(--dsw-alias-border-l2)', overflow: 'hidden',
      });
      const fill = (color, w) => ({ display: 'block', height: '100%', width: `${w}%`, borderRadius: 2, background: color });
      // 折叠行的通用渲染：已完成 n 项 ▸ 展开/折叠
      const doneFold = (open, setOpen, n, accent) =>
        n > 0
          ? h('button', {
              style: { ...miniBtn, alignSelf: 'flex-start', color: 'var(--dsw-alias-label-secondary)', fontSize: 11 },
              onClick: () => setOpen(!open),
            }, open ? `▾ 已完成 ${n} 项（折叠）` : `▸ 已完成 ${n} 项`)
          : null;

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 1180, width: '100%', margin: '0 auto', padding: '12px 16px 20px', flex: 1, minHeight: 0, height: 'calc(100vh - var(--dsh-frame-top-clearance, 0px))', maxHeight: 'calc(100vh - var(--dsh-frame-top-clearance, 0px))', boxSizing: 'border-box', overflowY: 'auto' } },
        h('div', { style: card },
          h('div', { style: rowStyle, margin: 0 },
            h('button', { style: btnStyle, onClick: onBack }, '← 返回'),
            h('span', { style: { fontWeight: 600, fontSize: 13 } }, room.title),
            status,
          ),
          room.topic ? h('div', { style: muted }, `主题：${room.topic}`) : null,
          h('div', { style: muted }, `成员：${room.members.length ? room.members.join('、') : '（无）'}${room.moderator ? ` · 主持/总结：${room.moderator}` : ''}`),
          h('div', { style: rowStyle, margin: 0 },
            h('button', {
              style: room.running
                ? { ...btnStyle, color: 'var(--dsw-alias-state-error-primary)', borderColor: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent)' }
                : primaryBtn,
              disabled: !!busy,
              onClick: () => act(room.running ? 'discuss-stop' : 'discuss-start'),
            }, busy ? '处理中…' : room.running ? '⏹ 停止讨论' : '▶ 开始讨论'),
            h('button', {
              style: { ...btnStyle, color: showRoles ? 'var(--dsw-alias-brand-primary)' : undefined },
              onClick: () => { setShowRoles(!showRoles); },
            }, showRoles ? '收起角色 ✕' : '⚙ 成员角色'),
            h('select', {
              title: '成员权限：仅聊天（默认）=不执行命令；完全权限=成员可用 ```shell 在本机执行任意命令（危险）',
              value: room.codeToolOn ? 'full' : 'chat',
              onChange: (e) => setRoomCodeTool(e.target.value === 'full'),
              style: {
                ...miniBtn, cursor: 'pointer', minHeight: 24, appearance: 'auto',
                color: room.codeToolOn ? 'var(--dsw-alias-state-error-primary)' : undefined,
                borderColor: room.codeToolOn ? 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent)' : undefined,
              },
            },
              h('option', { value: 'chat' }, '🔒 仅聊天'),
              h('option', { value: 'full' }, '⚡ 完全权限'),
            ),
            h('button', {
              title: '手动压缩上下文：把早期消息折叠成纪要，只留最近若干条（消息满 100 条也会自动压缩）',
              style: miniBtn,
              disabled: !!busy,
              onClick: compressNow,
            }, busy === 'room-compress-now' ? '压缩中…' : '🧵 压缩'),
            h('button', {
              title: '清空上下文：删除全部消息（不可恢复），只剩一条系统说明',
              style: { ...miniBtn, color: 'var(--dsw-alias-state-error-primary)' },
              disabled: !!busy,
              onClick: clearContext,
            }, busy === 'room-clear-context' ? '清空中…' : '🧹 清空'),
            err ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, err) : null,
          ),
          /* 按钮操作块：锚点 / 待办 面板开关 */
          h('div', { style: rowStyle, margin: 0 },
            h('button', {
              style: anchorCardOpen ? { ...miniBtn, color: 'var(--dsw-alias-brand-primary)', borderColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent)' } : miniBtn,
              onClick: toggleAnchorCard,
            }, `📍 锚点 ${anchorCardOpen ? '▾' : '▸'}`),
            h('button', {
              style: todosCardOpen ? { ...miniBtn, color: 'var(--dsw-alias-brand-primary)', borderColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent)' } : miniBtn,
              onClick: () => setTodosCardOpen(!todosCardOpen),
            }, `✅ 待办 ${todosCardOpen ? '▾' : '▸'}`),
          ),
        ),
        h('div', { style: { ...card, flexDirection: 'row', alignItems: 'center', gap: 10, padding: '7px 12px', flexWrap: 'wrap' } },
          h('span', { style: { fontWeight: 700, fontSize: 12 } }, '📊 讨论状态'),
          room.running
            ? h('span', { style: { color: 'var(--dsw-alias-state-success-primary)', fontSize: 12 } }, '● 进行中')
            : h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 12 } }, '● 已暂停'),
          room.round ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, `第 ${room.round}/${room.maxRounds || 50} 轮`) : null,
          h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, `每 ${room.compressAfter || 100} 条消息自动压缩`),
          h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, `${room.modeLabel || '主持人'}模式`),
          room.moderator ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, `主持：${room.moderator}`) : null,
          h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, `消息 ${room.messageCount}`),
          anchorItems.length
            ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                '锚点', h('span', { style: bar() }, h('span', { style: fill('var(--dsw-alias-state-warn-primary)', pct(anchorDone, anchorItems.length)) })), `${anchorDone}/${anchorItems.length}`,
              )
            : null,
          todoItems.length
            ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                '待办', h('span', { style: bar() }, h('span', { style: fill('var(--dsw-alias-state-success-primary)', pct(todoDone, todoItems.length)) })), `${todoDone}/${todoItems.length}`,
              )
            : null,
        ),
        anchorCardOpen
          ? ((!(room.anchor && (room.anchor.topic || (room.anchor.items || []).length)) && !anchorEdit)
              ? h('button', { style: btnStyle, onClick: openAnchorEdit }, '📍 设置锚点')
              : h('div', { style: { ...card, gap: 5 } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                h('span', { style: { fontWeight: 700, fontSize: 12 } }, '📍 锚点'),
                h('span', { style: { ...muted, fontSize: 11 } }, '会前议题 / 下一步清单（讨论中可勾选）'),
                h('button', { style: { ...miniBtn, marginLeft: 'auto' }, onClick: anchorEdit ? closeAnchorEdit : openAnchorEdit }, anchorEdit ? '收起' : '编辑'),
              ),
              anchorEdit
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                    h('textarea', { style: { ...inputStyle, minHeight: 30, fontSize: 11 }, value: anchorEditTopic, placeholder: '议题：一句话锚定本次要解决什么', onChange: (e) => setAnchorEditTopic(e.target.value) }),
                    h('textarea', { style: { ...inputStyle, minHeight: 52, fontSize: 11 }, value: anchorEditItems, placeholder: '下一步动作清单（每行一条）', onChange: (e) => setAnchorEditItems(e.target.value) }),
                    h('button', { style: { ...primaryBtn, alignSelf: 'flex-start' }, disabled: !!busy, onClick: saveAnchor }, busy === 'room-update-anchor' ? '保存中…' : '保存锚点'),
                  )
                : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                    room.anchor && room.anchor.topic ? h('div', { style: { fontSize: 12, fontWeight: 600 } }, room.anchor.topic) : null,
                    (room.anchor && room.anchor.items.length)
                      ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                          anchorActive.map((it) => h('label', { key: it.id, style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12 } },
                            h('input', { type: 'checkbox', checked: false, onChange: () => checkItem('anchor', it.id, true) }),
                            h('span', {}, it.text),
                          )),
                          doneFold(anchorDoneOpen, setAnchorDoneOpen, anchorDoneList.length),
                          anchorDoneOpen
                            ? anchorDoneList.map((it) => h('label', { key: it.id, style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, opacity: 0.55 } },
                                h('input', { type: 'checkbox', checked: true, onChange: () => checkItem('anchor', it.id, false) }),
                                h('span', { style: { textDecoration: 'line-through' } }, it.text),
                                h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))' } }, '已归档'),
                              ))
                            : null,
                        )
                      : null,
                  ),
            ))
          : null,
        (todosCardOpen && room.todos && room.todos.length)
          ? h('div', { style: { ...card, gap: 5 } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                h('span', { style: { fontWeight: 700, fontSize: 12 } }, '✅ 待办（讨论自动汇总）'),
                h('span', { style: { ...muted, fontSize: 11 } }, `${todoDone}/${todoItems.length} 已完成`),
                todoActive.length === 0 && todoItems.length > 0
                  ? h('span', { style: { fontSize: 10, fontWeight: 600, color: 'var(--dsw-alias-state-success-primary)', border: '1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, transparent)', borderRadius: 999, padding: '0 6px', lineHeight: '15px' } }, '已收尾')
                  : null,
              ),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                todoActive.map((it) => h('label', { key: it.id, style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12 } },
                  h('input', { type: 'checkbox', checked: false, onChange: () => checkItem('todos', it.id, true) }),
                  h('span', {}, it.text),
                )),
                doneFold(todosDoneOpen, setTodosDoneOpen, todoDoneList.length),
                    todosDoneOpen
                      ? todoDoneList.map((it) => h('label', { key: it.id, style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, opacity: 0.55 } },
                          h('input', { type: 'checkbox', checked: true, onChange: () => checkItem('todos', it.id, false) }),
                          h('span', { style: { textDecoration: 'line-through' } }, it.text),
                          h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))' } }, '已归档'),
                        ))
                      : null,
              ),
            )
          : null,
        showRoles
          ? h('div', { style: { ...card, gap: 6 } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                h('span', { style: { fontWeight: 700, fontSize: 13 } }, '成员角色（每个群聊独立）'),
                h('span', { style: { ...muted, fontSize: 11 } }, '同一模型在不同群聊可以扮演不同角色'),
              ),
              (room.memberList && room.memberList.length)
                ? room.memberList.map((mb) => h('div', { key: mb.id, style: { display: 'flex', gap: 6, alignItems: 'flex-start' } },
                    h(Avatar, { color: mb.color, name: mb.name, size: 22 }),
                    h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 } },
                      h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, mb.name),
                      h('textarea', {
                        style: { ...inputStyle, minHeight: 30, resize: 'vertical', fontSize: 11 },
                        value: roleDraft[mb.id] ?? mb.role ?? '',
                        placeholder: '该成员在本群聊的人格/角色；留空则用成员全局人格',
                        onChange: (e) => setRoleDraft((d) => ({ ...d, [mb.id]: e.target.value })),
                      }),
                    ),
                    mb.kind === 'role'
                      ? h('button', {
                          style: { ...miniBtn, flexShrink: 0, color: 'var(--dsw-alias-state-error-primary)', marginTop: 4 },
                          disabled: !!busy,
                          onClick: () => removeMember(mb.id),
                        }, '移出')
                      : null,
                  ))
                : h('span', { style: muted }, '（无成员）'),
              h('div', { style: { display: 'flex', gap: 6 } },
                h('button', { style: primaryBtn, disabled: !!busy, onClick: saveRoles }, busy === 'room-update-roles' ? '保存中…' : '保存角色'),
              ),
            )
          : null,
        h('div', { ref: listRef, onScroll: onMsgScroll, style: { ...card, maxHeight: 480, overflowY: 'auto', gap: 6 } },
          room.messages.length
            ? room.messages.map((m) => {
                const isSummary = m.kind === 'summary';
                const isMod = m.kind === 'moderator';
                const isRush = m.kind === 'rush';
                const isUser = m.kind === 'user';
                const isSys = m.kind === 'system';
                const accent = isSummary
                  ? 'var(--dsw-alias-state-business-primary)'
                  : isMod
                    ? '#c065f0'
                    : isRush
                      ? '#f0a63a'
                      : isUser
                        ? 'var(--dsw-alias-brand-primary)'
                        : isSys
                          ? 'var(--dsw-alias-state-warn-primary)'
                          : (m.color || 'var(--dsw-alias-border-l2)');
                const nameLabel = isSummary ? '📋 讨论总结' : isMod ? '🎙 主持人' : isRush ? `⚡ 抢答 ${m.name}` : (m.name || (isUser ? '你' : '模型'));
                if (isSys) {
                  return h('div', { key: m.id, style: { textAlign: 'center', ...muted, fontSize: 11, padding: '2px 8px' } }, m.content);
                }
                return h('div', { key: m.id, style: { display: 'flex', gap: 8, alignItems: 'flex-start', flexDirection: isUser ? 'row-reverse' : 'row' } },
                  h(Avatar, { color: accent, name: m.name || (isUser ? '你' : 'A'), size: 28 }),
                  h('div', { style: { maxWidth: '76%', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2, alignItems: isUser ? 'flex-end' : 'flex-start' } },
                    h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 11, color: accent, padding: '0 2px' } },
                      h('span', { style: { fontWeight: 600 } }, nameLabel),
                      h('span', { style: { ...muted, fontSize: 10 } }, fmt(m.ts)),
                    ),
                    h('div', { style: {
                      background: `color-mix(in srgb, ${accent} ${isUser ? 16 : 8}%, transparent)`,
                      border: `1px solid color-mix(in srgb, ${accent} 30%, transparent)`,
                      borderRadius: 12,
                      borderTopLeftRadius: isUser ? 12 : 4,
                      borderTopRightRadius: isUser ? 4 : 12,
                      padding: '7px 11px',
                      whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 13, lineHeight: 1.6,
                    } }, m.content),
                    isSummary ? h('div', { style: { display: 'flex', gap: 6, marginTop: 2 } },
                      h('button', { style: miniBtn, onClick: () => copyText(m) }, copiedId === m.id ? '已复制 ✓' : (copiedId === 'fail' ? '复制失败' : '复制')),
                    ) : null,
                  ),
                );
              })
            : h('span', { style: muted }, '还没有消息。在下面输入一句话即可自动开始讨论，或点「▶ 开始讨论」。'),
        ),
        h('div', { style: { ...card, flexDirection: 'row', alignItems: 'center', gap: 8, padding: '6px 12px' } },
          h('textarea', {
            ref: inputRef,
            style: { ...inputStyle, minHeight: 38, maxHeight: 132, resize: 'none', overflowY: 'auto', lineHeight: '20px' },
            value: text,
            placeholder: '输入第一句话即可开始讨论；讨论中可插话 / @主持人…（Enter 发送，Shift+Enter 换行）',
            onKeyDown: (e) => { if (e.key === 'Enter' && !e.nativeEvent.shiftKey) { e.preventDefault(); post(); } },
            onInput: growInput,
            onChange: (e) => { setText(e.target.value); growInput(); },
          }),
          h('button', { style: primaryBtn, onClick: post }, '发言'),
        ),
      );
    }

    /* ------------------------------------------------------------- app */

    const PANEL_ID = 'agenteam';
    const statChip = {
      padding: '2px 10px', borderRadius: 999, fontSize: 11, lineHeight: '18px',
      background: 'rgba(255,255,255,0.16)', color: '#fff', whiteSpace: 'nowrap',
    };

    function ChatRoomGlyph({ size = 16, active }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 20 20',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
        h('circle', { cx: 7, cy: 9, r: 3.2 }),
        h('circle', { cx: 14, cy: 6.5, r: 2.6 }),
        h('circle', { cx: 13.5, cy: 12.5, r: 2.6 }),
        h('path', { d: 'M3 17a4.5 4.5 0 0 1 4.4-4 8 8 0 0 0 2.6.4c1.6 0 3-.5 4-1.3M3.2 16.8l.4 1.2 1.2-.4' }),
      );
    }

    function ChatRoomApp() {
      const [openRoom, setOpenRoom] = React.useState(null);
      // Agenteam 是整页应用：打开时收起 DSH 右侧面板，让主页/群聊拿到全宽（不挤在窄列里）
      React.useEffect(() => {
        try { if (layoutApi) layoutApi.closeRightbar(); } catch (e) { /* noop */ }
      }, []);
      return h('div', { style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
        openRoom
          ? h(ChatView, { roomId: openRoom, onBack: () => setOpenRoom(null) })
          : h(Home, { onOpen: setOpenRoom }),
      );
    }

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        layoutApi = ctx.layout;
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, () => h(ChatRoomApp)));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 20,
          label: () => 'Agenteam',
        }, ChatRoomGlyph));
      },
    };
  },
});
