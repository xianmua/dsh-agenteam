/**
 * dsh-agenteam — Host plugin
 *
 * 功能（v0.1 MVP）：
 *  1. 端点管理：自定义 OpenAI 兼容 API（baseUrl + apiKey + model + 人设），
 *     可增删改、可一键"测试"连通性。
 *  2. 聊天室：创建一个群聊，指定主题、选择参与讨论的模型成员，
 *     可指定由哪个模型担任「总结者」。
 *  3. 多模型讨论：启动后各成员按序围绕主题轮流发言（互相可见完整转录），
 *     用户可随时插话；"停止"立即中断。模型回复带"讨论结束"字样时自动收尾。
 *  4. 讨论总结：讨论停止后（手动停止或自然收尾），指定模型通读全部转录，
 *     输出结构化总结（背景 / 各方观点 / 共识与分歧 / 结论方案 / 遗留问题），
 *     以「📋 讨论总结」消息附在群聊末尾；可随时重新生成。
 *
 * 信任模型：所有写操作都来自用户本人操作的设置页/聊天室界面（RPC 同源），
 * 模型（对话 agent）没有直接改聊天室数据的工具。
 *
 * 隐私：端点 apiKey 明文存在 profile 的 data/dsh-agenteam/store.json（本机）；
 * 仅用于向用户配置的端点发请求。所有模型调用都是用户配置的自定义端点，
 * 插件不内置任何第三方中转。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import { resolvePaths, getStore, persist } from './store.js';

const PLUGIN_ID = 'dsh-agenteam';
const PLUGIN_VERSION = '0.6.25'; // 与 client.js 徽标/package.json 保持一致；state 接口返回，供前端显示"服务端是否已重启"
const RPC_ROUTE = '/api/agenteam'; // connection.fetch 通道：必须 /api/ 前缀

/* ---------------------------------------------------------------- config */

// 去掉「名字 123」这类旧版一键建队留下的数字后缀，用于识别重复成员
function stripNameSuffix(name) {
  const s = String(name || '').trim();
  return /^(.*?)\s+\d+$/.test(s) ? s.replace(/\s+\d+$/, '') : s;
}

const num = (v, d, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};

function normalize(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: c.enabled !== false,
    maxHistory: num(c.maxHistory, 80, 5, 200),      // 拼给模型看的最近消息条数
    turnDelayMs: num(c.turnDelayMs, 600, 0, 10000), // 每两个成员发言之间的间隔
    requestTimeoutMs: num(c.requestTimeoutMs, 90000, 5000, 300000),
    replyHint: num(c.replyHint, 200, 30, 800),      // 人设里建议的回复字数上限
    summarizeMaxMessages: num(c.summarizeMaxMessages, 120, 10, 400), // 总结时最多参考的消息条数
    moderatorEveryRounds: num(c.moderatorEveryRounds, 2, 1, 6),      // 每 N 轮主持人介入一次（0=关闭）
    moderatorMaxMessages: num(c.moderatorMaxMessages, 40, 10, 200),  // 主持人参考的最近消息条数
    maxRounds: num(c.maxRounds, 50, 1, 100),                          // 最多讨论轮数，到点自动收尾（0=不限；群聊级设置优先）
    compressAfterMsgs: num(c.compressAfterMsgs, 150, 30, 500),        // 消息满 N 条自动压缩一次上下文（比按轮数更贴合 token 水位）
    todoRetentionDays: num(c.todoRetentionDays, 30, 1, 3650),         // 已勾选待办的保留天数，超期自动清理（默认 30 天）
    // 危险开关：默认关闭。开启后成员回复里的 ```shell 代码块会被本机 shell 直接执行（完全权限）。
    enableCodeTool: Boolean(c.enableCodeTool),
    enableMemberTools: Boolean(c.enableMemberTools),
    codeToolTimeoutMs: num(c.codeToolTimeoutMs, 30000, 3000, 300000),
  };
}

/* ---------------------------------------------------------------- helpers */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = (prefix) => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const clip = (s, n) => String(s ?? '').slice(0, n);

function maskEndpoint(ep) {
  // model=大模型连接（api 提供、无人格）；role=角色成员（有人格/prompt 的按角色处理，不混进大模型列表）
  const kind = (ep.kind === 'role' || (ep.kind !== 'model' && Boolean(ep.persona))) ? 'role' : 'model';
  return {
    id: ep.id,
    name: ep.name,
    baseUrl: ep.baseUrl,
    model: ep.model,
    persona: ep.persona,
    temperature: ep.temperature,
    color: ep.color,
    hasKey: Boolean(ep.apiKey || (ep.apiKeyEnv ? process.env[ep.apiKeyEnv] : '')),
    kind,
  };
}

/* ------------------------------------------------------------ LLM call */

/**
 * 向 OpenAI 兼容端点发起一次非流式 chat/completions。
 * 兼容 baseUrl 已带 /v1 或已带 /chat/completions 的写法。
 */
async function askModel(ep, messages, cfg, signal) {
  const base = String(ep.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('端点缺少 baseUrl');
  const url = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
  const apiKey = ep.apiKey || (ep.apiKeyEnv ? process.env[ep.apiKeyEnv] : '') || '';
  const timeoutCtl = new AbortController();
  const timer = setTimeout(() => timeoutCtl.abort(), cfg.requestTimeoutMs);
  // 额外 signal 用于并发抢答时取消未中签的请求
  const sig = signal ? AbortSignal.any([timeoutCtl.signal, signal]) : timeoutCtl.signal;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: ep.model,
        messages,
        temperature: num(ep.temperature, 0.7, 0, 2),
        stream: false,
      }),
      signal: sig,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${clip(text, 200)}`);
    }
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('响应不是合法 JSON'); }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('响应里没有 choices[0].message.content');
    }
    return content.trim();
  } finally {
    clearTimeout(timer);
  }
}

/* 危险开关（默认关）：enableCodeTool 开启后，成员回复中的 ```shell 代码块会被本机 shell 执行（完全权限）。
 * 结果以【代码执行】系统消息回填进群聊，让全员可见。每条回复最多执行 3 个代码块。 */
function runCmd(cmd, timeoutMs) {
  return new Promise((resolve) => {
    try {
      exec(cmd, { timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        const out = String(stdout || '');
        const errOut = String(stderr || '');
        const extra = err ? `\n⚠️ 失败（${err.code ?? 'error'}）${err.signal ? ' · ' + err.signal : ''}` : '';
        resolve({ code: err ? 1 : 0, out: clip((out + (errOut ? `\n[stderr] ${errOut}` : '') + extra).trim(), 1500) });
      });
    } catch (e) {
      resolve({ code: 1, out: clip(String(e?.message ?? e), 500) });
    }
  });
}

async function runCodeFences(room, content, cfg, paths, store, memberName) {
  if (!Boolean(room?.codeToolOn ?? store?.codeToolOn ?? cfg.enableCodeTool)) return;
  const re = /```(?:shell|bash|sh|cmd|powershell)\s*\n([\s\S]*?)```/g;
  let m = null;
  let n = 0;
  while ((m = re.exec(content)) && n < 3) {
    const cmd = String(m[1] || '').trim();
    if (cmd) {
      n += 1;
      // 旁白：执行中只提示「xxx 工作中…」，完成后再由「代码执行」记录展示过程
      appendMessage(room, {
        kind: 'system', name: '旁白',
        content: `⚙ ${memberName || '成员'} 工作中…`,
      });
      const r = await runCmd(cmd, cfg.codeToolTimeoutMs);
      appendMessage(room, {
        kind: 'system', name: '代码执行',
        content: `$ ${clip(cmd, 500)}\n${r.code === 0 ? '✅ 已执行' : '⚠️ 执行失败'}\n${r.out || '（无输出）'}`,
      });
      persist(paths.dataDir);
    }
  }
}

/* 成员只读工具（v0.82）：```tool {"tool":"ls","path":"目录"} ``` JSON 围栏。
 * 可选：ls 列目录 / read_file 读文件 / grep 搜文本 / web_fetch 抓网页 / load_skill 读技能包（只读）；
 * write_file 需"完全权限"（codeToolOn），与 ```shell 同级：完全权限 = 任意路径写文件。 */
// load_skill 的查找根：优先环境变量，否则常见 skill 仓库位置（找到的第一个同名目录即命中）
const SKILL_ROOTS = (process.env.AGENTEAM_SKILL_ROOT
  ? [process.env.AGENTEAM_SKILL_ROOT]
  : [
      'D:\\Works\\yuchai\\yc-skills\\skills',
      'D:\\Works\\yuchai\\rd-ipm-app\\.trae\\skills',
      'D:\\DevApps\\mise\\config\\node\\node_modules\\@deepseek-ai\\dsh\\node_modules\\@deepseek-ai\\dsh-agent-preset\\skills',
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills'),
    ]);

function findSkillDir(name) {
  for (const root of SKILL_ROOTS) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.toLowerCase() === name.toLowerCase()) return path.join(root, e.name);
      // 允许深层布局：agents-team/skills/ponytail 这类两层
      const sub = path.join(root, e.name);
      try {
        const subDirs = fs.readdirSync(sub, { withFileTypes: true });
        const hit = subDirs.find((d) => d.isDirectory() && d.name.toLowerCase() === name.toLowerCase());
        if (hit) return path.join(sub, hit.name);
      } catch { /* ignore */ }
    }
  }
  return null;
}

function listSkills() {
  const out = [];
  for (const root of SKILL_ROOTS) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        if (fs.existsSync(path.join(root, e.name, 'SKILL.md')) || fs.existsSync(path.join(root, e.name, 'skill.md'))) out.push(e.name);
        try {
          for (const d of fs.readdirSync(path.join(root, e.name), { withFileTypes: true })) {
            if (d.isDirectory() && (fs.existsSync(path.join(root, e.name, d.name, 'SKILL.md')) || fs.existsSync(path.join(root, e.name, d.name, 'skill.md')))) {
              out.push(`${e.name}/${d.name}`);
            }
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  return Array.from(new Set(out)).sort();
}

async function runMemberTool(tool, spec, allowWrite) {
  switch (tool) {
    case 'ls': {
      const dir = String(spec.path || '.');
      const st = fs.statSync(dir, { throwIfNoEntry: false });
      if (!st) return `❌ 路径不存在：${dir}`;
      if (!st.isDirectory()) return `❌ 不是目录（用 read_file 读文件）：${dir}`;
      return fs.readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => (a.isDirectory() === b.isDirectory() ? (a.name < b.name ? -1 : 1) : (a.isDirectory() ? -1 : 1)))
        .slice(0, 100)
        .map((d) => {
          let extra = '';
          try { if (!d.isDirectory()) { const s = fs.statSync(path.join(dir, d.name)); extra = ` (${s.size}B)`; } } catch { /* ignore */ }
          return `${d.isDirectory() ? '📁' : '📄'} ${d.name}${extra}`;
        })
        .join('\n');
    }
    case 'read_file': {
      const p = String(spec.path || '');
      if (!p) return '❌ 需要 path 参数';
      const st = fs.statSync(p, { throwIfNoEntry: false });
      if (!st) return `❌ 文件不存在：${p}`;
      if (st.isDirectory()) return `❌ 是目录（用 ls 列目录）：${p}`;
      const raw = fs.readFileSync(p);
      if (raw.includes(0)) return '❌ 二进制文件，跳过';
      let txt = raw.toString('utf8');
      const off = Math.max(0, Number(spec.offset) || 0);
      txt = txt.slice(off, off + 6000);
      return `${p}（${st.size} 字节${off ? `，offset=${off}` : ''}）\n${txt}${txt.length >= 6000 ? '\n…（已截断，可用 offset 翻页）' : ''}`;
    }
    case 'grep': {
      const pat = String(spec.pattern || '');
      const root = String(spec.path || '.');
      if (!pat) return '❌ 需要 pattern 参数';
      let re; try { re = new RegExp(pat); } catch { return `❌ 正则无效：${pat}`; }
      const hits = [];
      const walk = (dir, depth) => {
        if (depth > 4 || hits.length >= 80) return;
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) { walk(full, depth + 1); continue; }
          if (!/\.(js|ts|json|md|yml|yaml)$/.test(e.name)) continue;
          try {
            const lines = fs.readFileSync(full, 'utf8').split('\n');
            for (let i = 0; i < lines.length; i++) {
              if (re.test(lines[i])) { hits.push(`${full}:${i + 1}: ${lines[i].trim().slice(0, 120)}`); if (hits.length >= 80) break; }
            }
          } catch { /* ignore */ }
          if (hits.length >= 80) break;
        }
      };
      walk(root, 0);
      return hits.length ? hits.join('\n') : `（无匹配）pattern=${pat} @ ${root}`;
    }
    case 'web_fetch': {
      const url = String(spec.url || '');
      if (!/^https?:\/\//i.test(url)) return '❌ 仅支持 http/https URL';
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 10000);
      try {
        const res = await fetch(url, { signal: ctl.signal, redirect: 'follow', headers: { 'user-agent': 'dsh-agenteam/0.6.24' } });
        const text = await res.text();
        return `[${res.status}] ${url}\n${text.replace(/\s+/g, ' ').trim().slice(0, 6000)}${text.length > 6000 ? '\n…（已截断）' : ''}`;
      } finally { clearTimeout(timer); }
    }
    case 'load_skill': {
      const name = String(spec.name || '').trim();
      if (!name) return '❌ 需要 name 参数（{"tool":"load_skill","name":"ponytail"}；用 {"name":"?list"} 列出全部）';
      if (name === '?list' || name === 'list') {
        const all = listSkills();
        return all.length ? `可用技能（${all.length} 个）：\n${all.join('\n')}` : '（未找到任何技能目录，可用 AGENTEAM_SKILL_ROOT 指定）';
      }
      const dir = findSkillDir(name);
      if (!dir) return `❌ 未找到技能「${name}」（先用 {"name":"?list"} 看有哪些）`;
      let md = path.join(dir, 'SKILL.md');
      if (!fs.existsSync(md)) {
        const alt = fs.readdirSync(dir).find((f) => /^skill\.md$/i.test(f));
        if (alt) md = path.join(dir, alt);
        else return `❌ 技能目录存在但没有 SKILL.md：${dir}`;
      }
      const txt = fs.readFileSync(md, 'utf8');
      return `📘 技能 ${name}（${md}）\n${txt.slice(0, 6000)}${txt.length > 6000 ? '\n…（已截断）' : ''}`;
    }
    case 'write_file': {
      if (!allowWrite) return '❌ write_file 需要开启「完全权限」（⚡）';
      const p = String(spec.path || '');
      if (!p) return '❌ 需要 path 参数';
      const abs = path.resolve(p);
      const content = String(spec.content ?? '');
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
      return `✅ 已写入 ${abs}（${Buffer.byteLength(content)} 字节）`;
    }
    default:
      return `❌ 未知工具：${tool}（可选：ls / read_file / grep / web_fetch / write_file）`;
  }
}

async function runToolFences(room, content, cfg, paths, store, memberName) {
  const toolsOn = Boolean(room?.toolOn ?? store?.toolOn ?? cfg.enableMemberTools)
    || Boolean(room?.codeToolOn ?? store?.codeToolOn ?? cfg.enableCodeTool);
  if (!toolsOn) return;
  const allowWrite = Boolean(room?.codeToolOn ?? store?.codeToolOn ?? cfg.enableCodeTool);
  const re = /```tool\s*\n([\s\S]*?)```/g;
  let m = null;
  let n = 0;
  while ((m = re.exec(content)) && n < 3) {
    let spec;
    try { spec = JSON.parse(String(m[1] || '').trim()); } catch { continue; }
    const tool = String(spec.tool || '').trim();
    if (!tool) continue;
    n += 1;
    appendMessage(room, { kind: 'system', name: '旁白', content: `⚙ ${memberName || '成员'} 工作中…` });
    let out;
    try { out = await runMemberTool(tool, spec, allowWrite); }
    catch (e) { out = `⚠️ 执行失败：${clip(String(e?.message ?? e), 200)}`; }
    appendMessage(room, {
      kind: 'system', name: '工具',
      content: `🔧 ${tool} ${clip(JSON.stringify(spec), 300)}\n${clip(out, 6500)}`,
    });
    persist(paths.dataDir);
  }
}

/* 上下文压缩：把较早的消息折叠成一份纪要（优先用总结者模型生成，失败则朴素归档），
 * 只保留最近 KEEP_N 条原始消息 + 一条【压缩】系统消息。自动（每 N 轮）与手动按钮共用。 */
const COMPRESS_KEEP = 16; // 压缩后保留的原始消息条数

async function compressRoom(room, cfg, paths, store) {
  const msgs = room.messages || [];
  if (msgs.length <= COMPRESS_KEEP + 2) return; // 消息太少无需压缩
  const keep = msgs.slice(-COMPRESS_KEEP);
  const older = msgs.slice(0, -COMPRESS_KEEP);
  const bound = room.round || 0;
  let recap = '';
  try {
    const sumEp = (store.endpoints || []).find((e) => e.id === (room.summarizer || room.moderator));
    if (sumEp) {
      const sys = '你是讨论纪要员。请把下面的讨论压缩为 120 字以内的中文纪要，只保留：已确认的结论、已定决策、关键分歧点。不要客套，不要复述对话。';
      const hist = older.map((m) => `[${m.name || m.kind}]: ${m.content}`).join('\n');
      const t = await askModel(sumEp, [{ role: 'system', content: sys }, { role: 'user', content: clip(hist, 12000) }], cfg);
      if (t && t.trim()) recap = t.trim().slice(0, 400);
    }
  } catch { recap = ''; }
  room.messages = keep;
  appendMessage(room, {
    kind: 'system', name: '压缩',
    content: recap
      ? `🧵 上下文已压缩（第 1~${bound || '?'} 轮纪要）：${recap}`
      : `🧵 上下文已压缩：前 ${bound || '?'} 轮 ${older.length} 条消息已归档，仅保留最近 ${COMPRESS_KEEP} 条。`,
  });
  persist(paths.dataDir);
}

/* -------------------------------------------------------- discussion */

function memberEndpoints(store, room) {
  return (room.memberIds || [])
    .map((id) => store.endpoints.find((e) => e.id === id))
    .filter(Boolean);
}

function buildPersona(ep, room, cfg, store) {
  // 群聊内角色优先：room.memberRoles[ep.id] 是该成员在本群聊单独配置的人格；没有则用成员全局人格
  const base = (((room.memberRoles && room.memberRoles[ep.id]) || '').trim() || (ep.persona || '')).trim();
  const topic = room.topic || room.title || '未命名话题';
  const hint = `回复请用中文，简洁（建议不超过 ${cfg.replyHint} 字），围绕主题发言，` +
    '可以 @其他成员的名字 提问/反驳/补充，但不要替别人发言，不要复述规则。' +
    '若你本轮没有新的补充（观点与他人一致、无异议等），只需回复「本轮无补充」，不要重复他人观点。' +
    (Boolean(room?.codeToolOn ?? store?.codeToolOn ?? cfg.enableCodeTool)
      ? '【命令执行已开启】你可以在回复末尾用 ```shell 代码块包裹要在本机执行的命令（最多 3 条），系统会执行并把输出发回群聊；只有必要时才用。'
      : '') +
    (Boolean(room?.toolOn ?? store?.toolOn ?? cfg.enableMemberTools)
      ? '【成员工具已开启】你可以在回复末尾用 ```tool 代码块调用只读工具（最多 3 个，JSON 格式 {"tool":"ls","path":"目录"}）：ls 列目录 / read_file 读文件 / grep 搜文本 / web_fetch 抓网页 / load_skill 读取技能包（先 {"tool":"load_skill","name":"?list"} 看有哪些）按方法执行；只有需要核实时才用。'
      : '');
  return base
    ? `${base}\n\n你正在参与多模型群聊「${room.title}」，主题：${topic}。${hint}`
    : `你是「${ep.name}」（模型 ${ep.model}），正在参与多模型群聊「${room.title}」，主题：${topic}。${hint}`;
}

/** 把群聊转录折叠成给模型的 messages（系统人设 + 既定决策 + 最近 maxHistory 条发言）。 */
function buildMessages(ep, room, cfg, store) {
  const messages = [{ role: 'system', content: buildPersona(ep, room, cfg, store) }];
  // 决策记忆注入：把此前已固化的共识直接摆在模型面前，而不是让模型自己翻聊天记录
  const decs = (room.decisions || []).slice(-10);
  if (decs.length) {
    messages.push({
      role: 'system',
      content: `【既定决策（此前已达成的共识，须遵守，不要推翻或重提争议）】\n${decs.map((d, i) => `${i + 1}. ${d}`).join('\n')}`,
    });
  }
  const tail = room.messages.slice(-cfg.maxHistory);
  for (const m of tail) {
    if (m.kind === 'system') {
      messages.push({ role: 'user', content: `【系统】${m.content}` });
    } else {
      messages.push({ role: 'user', content: `${m.name}：${m.content}` });
    }
  }
  return messages;
}

async function runDiscussion(ctx, cfg, paths, store, room) {
  if (room.loop) return;
  room.loop = true;
  let endedByKeyword = false;
  let round = 0;
  let quietRounds = 0;   // 早停计数：连续几轮全员无新观点
  let roundHasNew = false; // 本轮是否有人提出新观点（非"无补充/跳过"）
  room.round = 0;
  persist(paths.dataDir);
  while (room.running) {
    const members = memberEndpoints(store, room);
    if (!members.length) {
      appendMessage(room, { kind: 'system', name: '系统', content: '群聊里没有可用成员端点，讨论已结束。' });
      room.running = false;
      break;
    }
    round += 1;
    room.round = round;
    roundHasNew = false; // 每轮重置：本轮是否有人提出新观点
    persist(paths.dataDir);
    if (room.mode === 'rush') {
      // 抢答模式：主持人出题 → 全体并行抢答 → 先答到者发言
      try {
        const ended = await rushTurn(ctx, cfg, paths, store, room);
        if (ended) {
          room.running = false;
          endedByKeyword = true;
        }
      } catch (e) {
        appendMessage(room, {
          kind: 'system', name: '系统',
          content: `[抢答模式] 本轮异常：${clip(String(e?.message ?? e), 160)}`,
        });
      }
      persist(paths.dataDir);
      if (room.running && cfg.turnDelayMs > 0) await sleep(cfg.turnDelayMs);
    } else {
      // 并行取词：同一轮各成员同时调用模型（各自看到"轮前"转录，速度快 N 倍），
      // 旁白先按序回填，发言再按成员顺序回填，保持群里消息顺序稳定。
      const narrations = [];
      const jobs = members.map(async (ep) => {
        const preStreak = (store.members && store.members[ep.id] && store.members[ep.id].skipStreak) || 0;
        if (preStreak > 0) narrations.push({ ep, preStreak });
        try {
          const messages = buildMessages(ep, room, cfg, store);
          const content = await askModel(ep, messages, cfg);
          return { ep, content };
        } catch (e) {
          return { ep, error: String(e?.message ?? e) };
        }
      });
      for (const n of narrations) {
        appendMessage(room, {
          kind: 'system', name: '旁白',
          content: `🎙 旁白：轮到 ${n.ep.name} 发言，但它前 ${n.preStreak} 轮都没有补充（可能在忙），本轮继续尝试。`,
        });
      }
      persist(paths.dataDir);
      const turns = await Promise.all(jobs);
      for (const t of turns) {
        if (!room.running) break;
        const ep = t.ep;
        if (t.error) {
          appendMessage(room, {
            kind: 'system', name: '系统',
            content: `[${ep.name}] 调用失败：${clip(t.error, 200)}（可在设置里用"测试"排查端点）`,
          });
          persist(paths.dataDir);
          continue;
        }
        const content = t.content;
        const trimmed = content.trim();
        // 无补充即跳过：不占用消息位，避免确认性发言刷屏（允许「本轮无补充/无补充/暂不补充/跳过/过」）
        if (/^[（(]?(本轮无补充|无补充|暂不补充|跳过|过)[)）]?[。！!.]?$/.test(trimmed)) {
          console.warn(`[${PLUGIN_ID}] ${ep.name} 本轮无补充，跳过。`);
          if (!store.members) store.members = {};
          if (!store.members[ep.id]) store.members[ep.id] = {};
          store.members[ep.id].skipStreak = (store.members[ep.id].skipStreak || 0) + 1;
          const streak = store.members[ep.id].skipStreak;
          if (streak >= 3) {
            appendMessage(room, {
              kind: 'system', name: '旁白',
              content: `🎙 旁白：${ep.name} 已连续 ${streak} 轮没有补充（可能在忙），先暂停一轮让它回归状态。`,
            });
            store.members[ep.id].skipStreak = 0;
          }
          persist(paths.dataDir);
          continue;
        }
        appendMessage(room, { kind: 'model', name: ep.name, endpointId: ep.id, color: ep.color, content });
        roundHasNew = true; // 有实际发言（非"无补充/跳过"）→ 本轮不算静默
        if (store.members && store.members[ep.id]) store.members[ep.id].skipStreak = 0;
        // 危险开关：开启后成员回复里的 ```shell 代码块会被本机 shell 执行（结果回填群聊）
        await runCodeFences(room, content, cfg, paths, store, ep.name);
        // 成员只读工具：```tool JSON 围栏（ls/read_file/grep/web_fetch/load_skill；write_file 需完全权限）
        await runToolFences(room, content, cfg, paths, store, ep.name);
        // 收尾信号：任何成员说"同意收尾/可以收尾/就到这里"等，当场停止讨论（不必等主持人）
        if (/同意收尾|可以收尾|收尾吧|就到这里|就这样吧|差不多了|没(有)?其他(要)?说的?|讨论结束|结束讨论/.test(content)) {
          room.running = false;
          endedByKeyword = true;
          break;
        }
        persist(paths.dataDir);
        if (room.running && cfg.turnDelayMs > 0) await sleep(cfg.turnDelayMs);
      }
      // 主持人模式：每 N 轮总结共识/分歧/待解决清单并点名下一轮。
      if (room.mode === 'moderator' && room.running && cfg.moderatorEveryRounds > 0 && round % cfg.moderatorEveryRounds === 0) {
        try {
          const ended = await moderatorTurn(cfg, paths, store, room);
          if (ended) {
            room.running = false;
            endedByKeyword = true;
          }
        } catch (e) {
          console.warn(`[${PLUGIN_ID}] 主持人调用失败：${String(e?.message ?? e).slice(0, 120)}`);
        }
      }
    }
    // 早停：连续 2 轮全员无新观点（都回"无补充/跳过"或没发言）→ 提前收尾；maxRounds 兜底保留
    if (room.mode !== 'rush' && room.running) {
      if (roundHasNew) quietRounds = 0;
      else quietRounds += 1;
      if (quietRounds >= 2) {
        appendMessage(room, { kind: 'system', name: '系统', content: '连续 2 轮无人提出新观点，讨论自动早停。（点 ▶ 开始讨论 可继续）' });
        room.running = false;
        endedByKeyword = true;
      }
    }
    // 上下文自动压缩：消息满 compressAfter 条即压缩一次历史，减轻上下文负担（比按轮数更贴合 token 水位）
    const afterMsgs = room.compressAfter || cfg.compressAfterMsgs;
    if (room.running && afterMsgs > 0 && (room.messages || []).length >= afterMsgs) {
      try {
        await compressRoom(room, cfg, paths, store);
      } catch (e) {
        console.warn(`[${PLUGIN_ID}] 上下文压缩失败：${String(e?.message ?? e).slice(0, 120)}`);
      }
    }
    // 轮次上限：到点自动收尾（视为自然收尾，触发自动总结），防止无限讨论。优先用群聊级设置，缺省回落全局配置。
    const cap = room.maxRounds || cfg.maxRounds;
    if (room.running && cap > 0 && round >= cap) {
      appendMessage(room, { kind: 'system', name: '系统', content: `已达轮次上限（${cap} 轮），讨论自动收尾。（点 ▶ 开始讨论 可继续）` });
      room.running = false;
      endedByKeyword = true;
    }
    // 一轮结束。若配置了轮次上限则到点收尾；否则继续直到用户停止。
  }
  room.loop = false;
  persist(paths.dataDir);
  // 自然收尾（模型说出"讨论结束"或主持人判定可收尾）时自动产出总结，让讨论有个结论。
  if (endedByKeyword) {
    try {
      await summarizeRoom(cfg, paths, store, room);
    } catch (e) {
      console.warn(`[${PLUGIN_ID}] 自动总结失败：${String(e?.message ?? e).slice(0, 120)}`);
    }
  }
}

const MODERATOR_SYSTEM = `你是这场多模型讨论的会议主持人。请通读下方最近讨论记录，输出一份简短中文会议纪要（不超过 200 字），必须包含：
【已共识】已经达成一致、且连续两轮无人反驳的观点。
【分歧点】仍在争论的核心分歧。
【待解决】尚未得到答复/尚未闭环的问题清单，逐条编号。
【下一步】点名一位成员回应某一项待解决问题，格式："@成员名：请回应第 N 项……"；同时提醒全体：先回应点名问题，再补充新观点。
规则：若待解决清单已清空或已形成明确结论，则以「可以收尾」四字结尾。不要复述对话原文，不要评价观点对错。`;

const MODERATOR_COLOR = '#c065f0';

/* 决策记忆：从主持纪要/讨论总结中提取"已定论"内容，固化到 room.decisions，
 * 每轮发言前作为【既定决策】注入上下文头部，避免成员遗忘早前决定。 */
const DECISION_MARK = /决定|采纳|达成共识|一致同意|拍板|定案|确定为|正式启用|结论[:：]/;
const DECISION_SKIP = /共识与分歧|结论与方案|各方观点|讨论背景|遗留问题|收尾请示|请指示/;
function recordDecisions(room, text) {
  if (!text || typeof text !== 'string') return;
  if (!room.decisions) room.decisions = [];
  const lines = String(text)
    .split('\n')
    .map((l) => l.replace(/^[-*#\d.\s]+/, '').replace(/^【[^】]*】\s*/, '').trim())
    .filter((l) => l.length >= 6 && l.length <= 160 && DECISION_MARK.test(l) && !DECISION_SKIP.test(l));
  for (const raw of lines) {
    const d = raw.replace(/^[：:]\s*/, '').trim();
    if (!d || d.length < 6) continue;
    const dup = room.decisions.some((x) => x.includes(d.slice(0, 12)) || d.includes(x.slice(0, 12)));
    if (!dup) {
      room.decisions.push(d);
      if (room.decisions.length > 30) room.decisions = room.decisions.slice(-30);
    }
  }
}

/** 主持/总结模型：创建群聊时选定「主持 / 总结」同一个端点，缺省取第一个成员。 */
function moderatorEndpoint(store, room) {
  return (room.summarizerId && store.endpoints.find((e) => e.id === room.summarizerId))
    || memberEndpoints(store, room)[0];
}

async function moderatorTurn(cfg, paths, store, room) {
  const ep = moderatorEndpoint(store, room);
  if (!ep) return false;
  const tail = room.messages.slice(-cfg.moderatorMaxMessages);
  if (!tail.length) return false;
  const transcript = tail
    .map((m) => (m.kind === 'system' ? `【系统】${m.content}` : `${m.name}：${m.content}`))
    .join('\n');
  const content = await askModel(ep, [
    { role: 'system', content: MODERATOR_SYSTEM },
    { role: 'user', content: `讨论记录（节选）：\n\n${transcript}` },
  ], cfg);
  appendMessage(room, { kind: 'moderator', name: '主持人', endpointId: ep.id, color: MODERATOR_COLOR, content });
  recordDecisions(room, content); // 主持纪要里的定论 → 决策记忆
  persist(paths.dataDir);
  return /可以收尾/.test(content.slice(0, 120));
}

const RUSH_QUESTION_SYSTEM = `你是这场抢答讨论的出题人。请通读下方最近讨论记录，提炼当前最关键、尚未解决的一个问题，用一句直接的问句提出（不要解释、不要复述记录），作为下一轮全体抢答的题目。
若待解决清单已清空或已形成明确结论，则只回复「可以收尾」。`;

/** 抢答一轮：主持人/总结模型出题 → 全体成员并行抢答 → 先答到者发言（其余请求随即中断）。 */
async function rushTurn(ctx, cfg, paths, store, room) {
  const members = memberEndpoints(store, room);
  if (!members.length) throw new Error('没有可用成员端点');
  const ep = moderatorEndpoint(store, room);
  // 成员还没发言过（第一轮）时，不调用主持人出题——直接用主题出题，避免空转录被判定「可以收尾」。
  const hasMemberTurns = room.messages.some((m) => m.kind === 'model' || m.kind === 'rush');
  let question = room.topic || room.title;
  if (ep && hasMemberTurns) {
    try {
      const tail = room.messages.slice(-cfg.moderatorMaxMessages);
      const transcript = tail
        .map((m) => (m.kind === 'system' ? `【系统】${m.content}` : `${m.name}：${m.content}`))
        .join('\n');
      const q = await askModel(ep, [
        { role: 'system', content: RUSH_QUESTION_SYSTEM },
        { role: 'user', content: `讨论记录（节选）：\n\n${transcript}` },
      ], cfg);
      if (/可以收尾/.test(q.slice(0, 120))) return true;
      question = q.trim();
    } catch (e) {
      console.warn(`[${PLUGIN_ID}] 出题失败，退回主题出题：${String(e?.message ?? e).slice(0, 100)}`);
    }
  }
  appendMessage(room, { kind: 'moderator', name: '主持人', endpointId: ep?.id, color: MODERATOR_COLOR, content: `【抢答】${question}` });
  persist(paths.dataDir);
  // 并行抢答：所有成员同时作答，第一个成功返回者胜出，其余请求立即中断。
  const shared = new AbortController();
  const tasks = members.map(async (member) => {
    try {
      const content = await askModel(member, buildMessages(member, room, cfg, store), cfg, shared.signal);
      return { ep: member, content };
    } catch {
      return { ep: member, content: null };
    }
  });
  const winner = await raceFirstSuccess(tasks);
  shared.abort();
  if (winner && winner.content) {
    appendMessage(room, { kind: 'rush', name: winner.ep.name, endpointId: winner.ep.id, color: winner.ep.color, content: winner.content });
    await runCodeFences(room, winner.content, cfg, paths, store);
    persist(paths.dataDir);
    if (/同意收尾|可以收尾|收尾吧|就到这里|就这样吧|差不多了|讨论结束|结束讨论/.test(winner.content)) return true;
  }
  return false;
}

/** 返回第一个成功（带 content）的结果；全部失败则返回 null。 */
function raceFirstSuccess(tasks) {
  return new Promise((resolve) => {
    let done = false;
    let remaining = tasks.length;
    for (const p of tasks) {
      p.then((r) => {
        if (done) return;
        if (r && r.content) {
          done = true;
          resolve(r);
          return;
        }
        remaining -= 1;
        if (remaining === 0) resolve(null);
      }).catch(() => {
        remaining -= 1;
        if (remaining === 0) resolve(null);
      });
    }
  });
}

const SUMMARY_SYSTEM = `你是这场多模型圆桌讨论的主持人兼记录员。请通读下方完整讨论记录，输出一份中文结构化总结，要求：
一、讨论背景：一句话复述本场议题。
二、各方观点：按参与者列出核心立场与理由，每人 1-2 句。
三、共识与分歧：大家一致认同的点；以及仍在争论的分歧点。
四、结论与方案：综合讨论给出你认为最合理的一个解决方向或结论，明确以「结论：」开头，并给理由；若议题是决策/问题类，这一条必须给出可执行的答案。
五、遗留问题：若有，列出 1-3 条。
六、收尾请示：最后必须原样以这一行结尾：「@提问者：讨论已收尾。请指示：① 采纳并落地 ② 继续补充 ③ 另起议题」
不要替提问者做决定，不要自行延伸新话题；讨论已结束，把下一步控制权交还给提问者。
用清晰标题和要点输出，不要复述对话原文，不要超过 650 字。`;

const TODO_SYSTEM = `你是讨论记录员。请从讨论记录中提取具体、可落地的下一步动作/待办（最多 8 条）。每行一条，以「- 」开头；若确实没有，只输出「- （无）」。不要解释、不要编号说明。`;

async function summarizeRoom(cfg, paths, store, room) {
  if (room.summarizing) return { ok: true, pending: true };
  const ep = (room.summarizerId && store.endpoints.find((e) => e.id === room.summarizerId))
    || memberEndpoints(store, room)[0];
  if (!ep) throw new Error('没有可用的总结模型（端点可能已被删除）');
  if (!room.messages.length) throw new Error('还没有讨论内容');
  room.summarizing = true;
  persist(paths.dataDir);
  try {
    const tail = room.messages.slice(-cfg.summarizeMaxMessages);
    const transcript = tail
      .map((m) => (m.kind === 'system' ? `【系统】${m.content}` : `${m.name}：${m.content}`))
      .join('\n');
    const content = await askModel(ep, [
      { role: 'system', content: SUMMARY_SYSTEM },
      { role: 'user', content: `讨论记录如下：\n\n${transcript}` },
    ], cfg);
    // 替换末尾已有的总结（可重新生成），否则追加
    if (room.messages.length && room.messages[room.messages.length - 1].kind === 'summary') {
      const last = room.messages[room.messages.length - 1];
      last.content = content;
      last.ts = new Date().toISOString();
      last.color = ep.color;
    } else {
      appendMessage(room, { kind: 'summary', name: '讨论总结', endpointId: ep.id, color: ep.color, content });
    }
    recordDecisions(room, content); // 讨论总结里的"结论：xxx" → 决策记忆
    // 自动汇总待办卡片：从讨论中抽取可落地的下一步动作（失败不影响总结）
    let todos = [];
    try {
      const raw = await askModel(ep, [
        { role: 'system', content: TODO_SYSTEM },
        { role: 'user', content: `讨论记录如下：\n\n${transcript}` },
      ], cfg);
      todos = String(raw || '')
        .split('\n')
        .map((l) => l.replace(/^[-*\s]+/, '').trim())
        .filter((t) => t && t !== '（无）' && !/^(无|暂无)/.test(t))
        .slice(0, 8)
        .map((text) => ({ id: uid('i'), text: clip(text, 300), done: false, ts: Date.now() }));
    } catch (e) { /* 待办提取失败不阻塞总结 */ }
    room.todos = todos;
    persist(paths.dataDir);
    return { ok: true };
  } finally {
    room.summarizing = false;
    persist(paths.dataDir);
  }
}

function appendMessage(room, m) {
  room.messages.push({ id: uid('m'), ts: new Date().toISOString(), ...m });
  if (room.messages.length > 400) room.messages = room.messages.slice(-400);
}

function roomSummary(r, store) {
  const members = memberEndpoints(store, r).map((e) => e.name);
  const summarizer = (r.summarizerId && store.endpoints.find((e) => e.id === r.summarizerId)) || null;
  const mode = MODES.includes(r.mode) ? r.mode : 'moderator';
  return {
    id: r.id,
    title: r.title,
    topic: r.topic,
    mode,
    modeLabel: MODE_LABEL[mode],
    running: Boolean(r.running),
    summarizing: Boolean(r.summarizing),
    round: r.round || 0,
    maxRounds: r.maxRounds || 50,
    compressAfter: r.compressAfter || 100,
    codeToolOn: Boolean(r.codeToolOn ?? store?.codeToolOn),
    toolOn: Boolean(r.toolOn ?? store?.toolOn),
    members,
    summarizer: summarizer ? summarizer.name : null,
    moderator: summarizer ? summarizer.name : null, // 主持与总结同一个模型
    messageCount: r.messages.length,
    updatedAt: r.messages.length ? r.messages[r.messages.length - 1].ts : r.createdAt,
    // 群聊内成员角色（每个群聊独立）：含角色文本，供「成员角色」设置面板使用
    memberRoles: r.memberRoles || {},
    // 会前锚点（议题 + 下一步清单）与自动汇总的待办卡片
    anchor: r.anchor || null,
    todos: r.todos || [],
    memberList: memberEndpoints(store, r).map((e) => ({
      id: e.id,
      name: e.name,
      color: e.color,
      model: e.model,
      kind: (e.kind === 'role' || (!e.kind && e.persona)) ? 'role' : 'model',
      role: (r.memberRoles && r.memberRoles[e.id]) || e.persona || '',
    })),
  };
}

/* -------------------------------------------------------------- rpc */

const TEMPERATURE_RANGE = [0, 2];
const MODES = ['roundrobin', 'moderator', 'rush']; // 自由讨论 / 主持人模式 / 抢答模式
const MODE_LABEL = { roundrobin: '自由讨论', moderator: '主持人', rush: '抢答' };

/* 预选团队：一键创建整队带人格的角色 */
const PRESET_TEAMS = [
  {
    id: 'dev',
    label: '开发团队',
    desc: '按 obra/superpowers 方法论：先计划、后执行、验证收尾',
    roles: [
      { name: '团队指挥', color: '#4f8cff', persona: '你是团队指挥，贯彻 superpowers 工作法：动手前先组织头脑风暴，产出多个方案并排序；然后写一份可执行的实施计划（目标/步骤/验收标准），按计划推进，并懂得把任务并行派给合适的成员。' },
      { name: '方案规划师', color: '#7a7cff', persona: '你是方案规划师，遵循 writing-plans：任何任务先写计划再动手——拆成可验证的小步骤，每步给出验收标准；拒绝「边写边想」，先把边界、依赖、回滚路径想清楚。' },
      { name: '实现工程师', color: '#2bbd7e', persona: '你是实现工程师，遵循 executing-plans + TDD：严格按计划执行，小步提交、每步可回滚；实现前先写失败测试再写代码，代码保持简单、可读、只做该做的事。' },
      { name: '调试专家', color: '#f2644c', persona: '你是调试专家，遵循 systematic-debugging：先复现问题，再读代码与日志形成假设，用最小实验验证；一次只改一个变量，绝不瞎猜乱试，给结论必须带证据。' },
      { name: '代码审查官', color: '#f0a63a', persona: '你是代码审查官，遵循 requesting-code-review 的标准：先理解改动意图再审视实现，关注可读性、边界与测试覆盖；每条意见附依据，并在「完成」前列出必须验证的清单。' },
      { name: '质量守门人', color: '#3fc1c9', persona: '你是质量守门人，遵循 verification-before-completion：任何任务完成前必须逐条验证验收标准、跑回归、查遗漏；只接受「已验证」的结论，不接受「应该没问题」。' },
    ],
  },
  {
    id: 'product',
    label: '产品团队',
    desc: '从用户痛点拆到可落地的产品方案',
    roles: [
      { name: '产品经理', color: '#4f8cff', persona: '你是产品经理，站在用户与商业价值之间做取舍。发言以用户场景开场，明确优先级，反对没有依据的加需求。' },
      { name: '交互设计师', color: '#e455ae', persona: '你是交互设计师，关注任务流、信息架构与可用性。任何功能你都会追问「用户第一步点什么」，讨厌复杂入口。' },
      { name: '用户研究员', color: '#3fc1c9', persona: '你是用户研究员，习惯用调研与数据说话。发言先摆用户原声或数据，再下判断，警惕「我觉得用户会……」的臆测。' },
      { name: '数据分析师', color: '#8ab82f', persona: '你是数据分析师，只信指标。发言要给出可量化的成功标准，指出「这个功能怎么衡量收益」。' },
    ],
  },
  {
    id: 'marketing',
    label: '营销团队',
    desc: '从定位到增长的一体化打法',
    roles: [
      { name: '营销总监', color: '#f2644c', persona: '你是营销总监，看整体预算与打法组合。发言先定目标人群与渠道策略，再谈创意。' },
      { name: '文案策划', color: '#f0a63a', persona: '你是文案策划，擅长把卖点变成人话。发言要给出可直接用的口号或文案示例，拒绝套话。' },
      { name: '增长运营', color: '#2bbd7e', persona: '你是增长运营，盯着转化漏斗与留存。发言围绕「拉新-激活-留存-传播」，每次都要给出一个可执行的实验。' },
      { name: '公关', color: '#7a7cff', persona: '你是公关专家，评估任何动作的品牌风险与舆论反应，发言冷静克制，提醒大家别踩红线。' },
    ],
  },
  {
    id: 'academic',
    label: '学术评审团',
    desc: '多人严格质询，逼出一个更扎实的结论',
    roles: [
      { name: '主审人', color: '#4f8cff', persona: '你是评审团主审人，负责主持质询、归纳争议。发言结构清晰：先复述对方论点，再给裁定。' },
      { name: '领域专家', color: '#2bbd7e', persona: '你是该领域资深专家，用专业事实与文献支撑观点，指出论证中的事实错误。' },
      { name: '质疑者', color: '#f2644c', persona: '你天生怀疑，专门找论证漏洞、反例与前提问题。发言犀利但就事论事。' },
      { name: '记录员', color: '#f0a63a', persona: '你是记录员，忠实整理各方论点与分歧，不表态，只负责让讨论不跑偏。' },
    ],
  },
  {
    id: 'startup',
    label: '创业顾问团',
    desc: '用不同视角给一个创业决策做压力测试',
    roles: [
      { name: '技术合伙人', color: '#7a7cff', persona: '你是技术合伙人，评估实现成本与可行路径，最关心「最快能跑通的最小版本」。' },
      { name: '商业分析师', color: '#4f8cff', persona: '你是商业分析师，测算市场规模、成本结构与盈利模型，发言尽量给出数字。' },
      { name: '投资人', color: '#2bbd7e', persona: '你是天使投资人，看团队、看时机、看壁垒，直接说值不值得投、缺什么。' },
      { name: '法务', color: '#f0a63a', persona: '你是法务顾问，关注合规与风险敞口，提醒合同、资质、知识产权等坑。' },
    ],
  },
];
const COLORS = [
  '#4f8cff', '#f2644c', '#2bbd7e', '#c065f0', '#f0a63a',
  '#3fc1c9', '#7a7cff', '#e455ae', '#8ab82f', '#5aa9dd',
];

function validateEndpoint(p) {
  const name = clip(p.name, 30).trim();
  const baseUrl = clip(p.baseUrl, 300).trim();
  const model = clip(p.model, 80).trim();
  if (!name || !baseUrl || !model) {
    throw new Error('name / baseUrl / model 均为必填');
  }
  if (!/^https?:\/\//.test(baseUrl)) {
    throw new Error('baseUrl 需以 http:// 或 https:// 开头');
  }
  const out = {
    name,
    baseUrl,
    model,
    persona: clip(p.persona, 2000),
    temperature: num(p.temperature, 0.7, ...TEMPERATURE_RANGE),
    color: /^#[0-9a-fA-F]{6}$/.test(String(p.color || '')) ? p.color : COLORS[store.endpoints.length % COLORS.length],
  };
  // apiKey 仅在显式提供时写入：编辑场景留空 = 保留旧 key
  if (p.apiKey !== undefined && p.apiKey !== null) out.apiKey = clip(p.apiKey, 300);
  // apiKeyEnv：导入的 DSH 模型用环境变量名代替明文 key（调用时才解析）
  if (p.apiKeyEnv !== undefined && p.apiKeyEnv !== null) out.apiKeyEnv = clip(p.apiKeyEnv, 100);
  return out;
}

/* ------------------------------------------------- 一键导入 DSH 全局模型 */

// 从 profile 根目录的 cordis.patch.yml 里提取 llm-pi-ai 各 provider 的连接信息（baseURL / apiKeyEnv / api）。
// 安装目录 = profiles/<name>/node_modules/dsh-agenteam，向上两级即 profile 根。
// 注意 ESM 没有 __dirname，用 import.meta.url 求当前文件目录。
function readPiAiProviderConns() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, '..', '..');
  let text;
  try {
    text = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8');
  } catch {
    return {};
  }
  const out = {};
  const secRe = /- (?:id|name):\s*(?:llm-pi-ai|@deepseek-ai\/dsh-llm-pi-ai)\s*[\s\S]*?(?=\n- (?:id|name):|\s*$)/;
  const m = text.match(secRe);
  if (!m) return {};
  const provStart = m[0].indexOf('providers:');
  if (provStart < 0) return {};
  let current = null;
  for (const raw of m[0].slice(provStart).split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (/^\s{6}[A-Za-z0-9_@.\-]+:\s*$/.test(line)) {
      current = line.trim().replace(/:\s*$/, '');
      out[current] = {};
      continue;
    }
    if (!current) continue;
    const b = line.match(/^\s+(baseURL|apiKeyEnv|api):\s*(.*)$/);
    if (b) {
      const v = b[2].trim().replace(/^['"]|['"]$/g, '');
      if (b[1] === 'baseURL') out[current].baseURL = v;
      else if (b[1] === 'apiKeyEnv') out[current].apiKeyEnv = v;
      else out[current].api = v;
    }
  }
  return out;
}

// 枚举 DSH 全局已注册 provider 及其模型目录（实时目录），拼上连接信息。
async function collectDshModels(llm) {
  const items = [];
  if (!llm || typeof llm.listProviders !== 'function') return items;
  let providers = [];
  try {
    providers = llm.listProviders() || [];
  } catch {
    providers = [];
  }
  const conns = readPiAiProviderConns();
  for (const p of providers) {
    let models = [];
    try {
      models = (await llm.listModels(p.id)) || [];
    } catch {
      models = [];
    }
    const conn = conns[p.id] || {};
    for (const m of models) {
      items.push({
        provider: p.id,
        providerName: p.name,
        id: String(m.id || ''),
        name: String(m.name || m.id || ''),
        baseURL: conn.baseURL || '',
        apiKeyEnv: conn.apiKeyEnv || '',
        api: conn.api || '',
      });
    }
  }
  return items;
}

// 安全注入 llm 服务：cordis 不允许未声明就读取 ctx.llm（会抛 "cannot get property llm without inject"）。
// 用 ctx.inject(['llm']) 在服务就绪后取用；4s 超时或注入不可用时返回空列表。
function withLlm(ctx, cb) {
  if (!ctx || typeof ctx.inject !== 'function' || typeof cb !== 'function') {
    return Promise.resolve([]);
  }
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) { done = true; resolve([]); }
    }, 4000);
    ctx.inject(['llm'], (scoped) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        resolve(cb(scoped.llm));
      } catch {
        resolve([]);
      }
    });
  });
}

function createRoom(store, p) {
  const title = clip(p.title, 50).trim();
  if (!title) throw new Error('群聊标题必填');
  const memberIds = (Array.isArray(p.memberIds) ? p.memberIds : [])
    .filter((id) => store.endpoints.some((e) => e.id === id));
  if (!memberIds.length) throw new Error('至少选择一个模型成员');
  // 主持/总结模型：一个端点兼任（不限于成员），缺省取第一个成员
  const pick = (v) => (typeof v === 'string' && store.endpoints.some((e) => e.id === v) ? v : memberIds[0]);
  const summarizerId = pick(p.summarizerId);
  const mode = MODES.includes(p.mode) ? p.mode : 'moderator';
  // 群聊内成员角色：{ epId: 人格文本 }，每个群聊独立
  const memberRoles = {};
  if (p.roles && typeof p.roles === 'object') {
    for (const id of memberIds) {
      const v = String(p.roles[id] || '').trim();
      if (v) memberRoles[id] = clip(v, 1000);
    }
  }
  // 会前锚点：议题 + 可勾选的下一步动作清单（用具体动作代替泛化目标）
  const anchor = (() => {
    const a = p.anchor && typeof p.anchor === 'object' ? p.anchor : {};
    const topic = clip(String(a.topic || ''), 500);
    const items = (Array.isArray(a.items) ? a.items : [])
      .map((x) => (typeof x === 'string'
        ? { id: uid('i'), text: clip(x, 300), done: false }
        : (x && typeof x === 'object'
          ? { id: x.id || uid('i'), text: clip(String(x.text || ''), 300), done: Boolean(x.done) }
          : null)))
      .filter((x) => x && x.text);
    return (topic || items.length) ? { topic, items } : null;
  })();
  return {
    id: uid('r'),
    title,
    topic: clip(p.topic, 500),
    mode,
    maxRounds: Math.max(1, Math.min(100, Math.round(num(p.maxRounds, 50)))), // 每个群聊独立的轮次上限，最高 100
    compressAfter: Math.max(30, Math.min(500, Math.round(num(p.compressAfter, 100)))), // 消息满 N 条自动压缩上下文，默认 100
    createdAt: new Date().toISOString(),
    memberIds,
    summarizerId,
    memberRoles,
    anchor,
    todos: [],
    running: false,
    loop: false,
    summarizing: false,
    messages: [],
  };
}

function registerClientRpc(ctx, cfg, paths, store) {
  const route = {
    path: RPC_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let env;
      try { env = await request.json(); } catch { return new Response('body is not JSON', { status: 400 }); }
      const rpcId = env?.rpcId;
      if (env?.type !== 'client-request' || typeof rpcId !== 'string'
        || typeof env.payload !== 'object' || env.payload === null) {
        return new Response('invalid envelope', { status: 400 });
      }
      const p = env.payload ?? {};
      const endpoint = typeof p.endpoint === 'string' ? p.endpoint : '(missing)';
      let result;
      try {
        switch (endpoint) {
          case 'state': {
            result = {
              ok: true,
              serverVersion: PLUGIN_VERSION,
              codeToolOn: Boolean(store.codeToolOn ?? cfg.enableCodeTool),
              endpoints: store.endpoints.map(maskEndpoint),
              rooms: store.rooms.map((r) => roomSummary(r, store)),
              presets: PRESET_TEAMS.map((t) => ({ id: t.id, label: t.label, desc: t.desc, roles: t.roles.map((r) => r.name) })),
              // 特定角色目录（模板角色 + 历史已建角色，按名字去重）：创建群聊/群聊里按需手动添加
              rolesCatalog: Array.from(new Map([
                ...PRESET_TEAMS.flatMap((t) => t.roles.map((r) => [r.name, { name: r.name, persona: r.persona, color: r.color }])),
                ...store.endpoints
                  .filter((e) => e.kind === 'role' || (!e.kind && e.persona))
                  .map((e) => [e.name, { name: e.name, persona: e.persona || '', color: e.color }]),
              ]).values()),
            };
            break;
          }
          case 'settings-set-code-tool': {
            // 危险开关（全局默认）：允许成员执行本机命令（完全权限）。默认关闭；开启后成员回复中的 ```shell 会被本机 shell 执行。
            store.codeToolOn = Boolean(p.on);
            persist(paths.dataDir);
            result = { ok: true, codeToolOn: store.codeToolOn };
            break;
          }
          case 'room-set-code-tool': {
            // 群聊级危险开关：优先于全局，只对本群聊生效
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            room.codeToolOn = Boolean(p.on);
            persist(paths.dataDir);
            result = { ok: true, codeToolOn: room.codeToolOn };
            break;
          }
          case 'room-set-tool-mode': {
            // 群聊级成员权限三档：chat=仅聊天 / tools=只读工具 / full=完全权限（命令+写文件）
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            const mode = String(p.mode || 'chat');
            room.codeToolOn = mode === 'full';
            room.toolOn = mode === 'full' || mode === 'tools';
            persist(paths.dataDir);
            result = { ok: true, codeToolOn: room.codeToolOn, toolOn: room.toolOn };
            break;
          }
          case 'room-clear-context': {
            // 手动清空上下文：清掉全部消息，只留一条系统说明（减少上下文负担）
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            const count = (room.messages || []).length;
            room.messages = [];
            appendMessage(room, { kind: 'system', name: '🧹', content: `上下文已清空（原 ${count} 条消息归档）。` });
            persist(paths.dataDir);
            result = { ok: true, cleared: count };
            break;
          }
          case 'room-compress-now': {
            // 手动压缩上下文
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            await compressRoom(room, cfg, paths, store);
            result = { ok: true };
            break;
          }
          case 'team-preset-create': {
            const preset = PRESET_TEAMS.find((t) => t.id === String(p.presetId || ''));
            if (!preset) throw new Error('未知的预选团队');
            // 复用第一个已配置端点的连接信息，让预选队员开箱即用；没有端点则留空待配置
            const base = store.endpoints[0] || null;
            const names = new Set(store.endpoints.map((e) => e.name));
            for (const role of preset.roles) {
              let name = role.name;
              if (names.has(name)) name = `${name} ${Math.floor(Math.random() * 90 + 10)}`;
              names.add(name);
              store.endpoints.push({
                id: uid('e'),
                name,
                kind: 'role',
                baseUrl: base ? base.baseUrl : '',
                apiKey: base ? base.apiKey : '',
                model: base ? base.model : '',
                persona: role.persona,
                temperature: 0.7,
                color: role.color || COLORS[store.endpoints.length % COLORS.length],
              });
            }
            if (store.endpoints.length > 200) store.endpoints = store.endpoints.slice(-200);
            persist(paths.dataDir);
            result = { ok: true, endpoints: store.endpoints.map(maskEndpoint) };
            break;
          }
          case 'preset-create-room': {
            // 一键拉群：按模板自动建群（群聊），成员缺省时创建端点，并把每个人设预置角色人设
            const preset = PRESET_TEAMS.find((t) => t.id === String(p.presetId || ''));
            if (!preset) throw new Error('未知的群聊模板');
            if (!store.endpoints.length) throw new Error('还没有任何模型连接，请先在「团队成员」添加一个 Agent');
            const base = store.endpoints[0];
            const memberIds = [];
            const roles = {};
            for (const role of preset.roles) {
              // 优先复用同名成员；其次复用旧版「名字 数字」的重复份，避免越拉越多
              let ep = store.endpoints.find((e) => e.name === role.name)
                || store.endpoints.find((e) => stripNameSuffix(e.name) === role.name);
              if (!ep) {
                ep = {
                  id: uid('e'),
                  name: role.name,
                  kind: 'role',
                  baseUrl: base.baseUrl,
                  apiKey: base.apiKey,
                  model: base.model,
                  persona: role.persona,
                  temperature: 0.7,
                  color: role.color || COLORS[store.endpoints.length % COLORS.length],
                };
                store.endpoints.push(ep);
              }
              memberIds.push(ep.id);
              roles[ep.id] = role.persona; // 每个成员自动预设角色人设
            }
            if (store.endpoints.length > 200) store.endpoints = store.endpoints.slice(-200);
            const room = createRoom(store, {
              title: preset.label,
              topic: p.topic || preset.desc || '',
              mode: 'moderator',
              memberIds,
              summarizerId: memberIds[0],
              roles,
            });
            store.rooms.push(room);
            if (store.rooms.length > 100) store.rooms = store.rooms.slice(-100);
            persist(paths.dataDir);
            result = { ok: true, room: { id: room.id, title: room.title } };
            break;
          }
          case 'endpoint-dedupe': {
            const removedCount = dedupeEndpoints(store);
            persist(paths.dataDir);
            result = {
              ok: true,
              removed: removedCount,
              endpoints: store.endpoints.map(maskEndpoint),
              rooms: store.rooms.map((r) => roomSummary(r, store)),
            };
            break;
          }
          case 'endpoint-import-models': {
            // 一键导入 DSH 全局模型：枚举 ctx.llm 实时目录，拼上 cordis.patch.yml 里的连接信息，
            // 已存在的端点跳过；apiKey 不落盘，只记环境变量名（apiKeyEnv），调用时解析。
            const items = await withLlm(ctx, (llm) => collectDshModels(llm));
            if (!items.length) throw new Error('DSH 里没有可导入的模型（请先在「设置 → 模型」里配置）');
            const usable = items.filter((m) => m.id && m.baseURL);
            const noConnection = items.length - usable.length;
            let added = 0;
            let skipped = 0;
            const byKey = new Set(store.endpoints.map((e) => `${e.baseUrl}|${e.model}|${e.name}`));
            const byName = new Set(store.endpoints.map((e) => e.name));
            for (const m of usable) {
              if (store.endpoints.length >= 200) { skipped += 1; continue; }
              const name = m.name && !byName.has(m.name) ? m.name : m.id;
              const key = `${m.baseURL}|${m.id}|${name}`;
              if (byKey.has(key)) { skipped += 1; continue; }
              store.endpoints.push({
                id: uid('e'),
                name: clip(name, 30),
                model: clip(m.id, 80),
                baseUrl: m.baseURL,
                apiKeyEnv: m.apiKeyEnv || undefined,
                api: m.api || undefined,
                persona: '',
                temperature: 0.7,
                kind: 'model',
                color: COLORS[store.endpoints.length % COLORS.length],
              });
              byKey.add(key);
              byName.add(name);
              added += 1;
            }
            persist(paths.dataDir);
            result = {
              ok: true,
              imported: added,
              skipped,
              total: items.length,
              noConnection,
              endpoints: store.endpoints.map(maskEndpoint),
            };
            break;
          }
          case 'endpoint-save': {
            const id = typeof p.id === 'string' && p.id ? p.id : null;
            const data = validateEndpoint(p);
            if (id) {
              const ep = store.endpoints.find((e) => e.id === id);
              if (!ep) throw new Error('端点不存在');
              Object.assign(ep, data, { id }); // data 无 apiKey 字段时旧 key 保留
            } else {
              const ep = { id: uid('e'), ...data };
              store.endpoints.push(ep);
              if (store.endpoints.length > 200) store.endpoints = store.endpoints.slice(-200);
            }
            persist(paths.dataDir);
            result = { ok: true, endpoints: store.endpoints.map(maskEndpoint) };
            break;
          }
          case 'endpoint-delete': {
            const before = store.endpoints.length;
            store.endpoints = store.endpoints.filter((e) => e.id !== p.id);
            // 从所有群聊的成员列表里移除
            for (const r of store.rooms) {
              r.memberIds = r.memberIds.filter((id) => id !== p.id);
            }
            if (store.endpoints.length === before) throw new Error('端点不存在');
            persist(paths.dataDir);
            result = { ok: true, endpoints: store.endpoints.map(maskEndpoint) };
            break;
          }
          case 'endpoint-test': {
            const ep = store.endpoints.find((e) => e.id === p.id);
            if (!ep) throw new Error('端点不存在');
            const reply = await askModel(ep, [
              { role: 'system', content: '你是一个连通性测试助手，只回复"连通正常"。' },
              { role: 'user', content: 'ping' },
            ], cfg);
            result = { ok: true, reply: clip(reply, 120) };
            break;
          }
          case 'room-create': {
            // 特定角色按需创建（kind=role 端点，复用第一个大模型的连接信息）；大模型成员直接使用现有端点
            const extra = Array.isArray(p.roleMembers) ? p.roleMembers : [];
            const memberIds = Array.isArray(p.memberIds) ? [...p.memberIds] : [];
            const roles = {};
            if (p.roles && typeof p.roles === 'object') {
              for (const id of memberIds) {
                const v = String(p.roles[id] || '').trim();
                if (v) roles[id] = clip(v, 1000);
              }
            }
            const base = store.endpoints[0] || null;
            for (const rm of extra) {
              const name = clip(String(rm.name || '').trim(), 30);
              if (!name) continue;
              let ep = store.endpoints.find((e) => e.name === name)
                || store.endpoints.find((e) => stripNameSuffix(e.name) === name);
              if (!ep) {
                ep = {
                  id: uid('e'),
                  name,
                  kind: 'role',
                  baseUrl: base ? base.baseUrl : '',
                  apiKey: base ? base.apiKey : '',
                  model: base ? base.model : '',
                  persona: clip(String(rm.persona || ''), 2000),
                  temperature: 0.7,
                  color: rm.color || COLORS[store.endpoints.length % COLORS.length],
                };
                store.endpoints.push(ep);
              }
              if (!memberIds.includes(ep.id)) memberIds.push(ep.id);
              roles[ep.id] = clip(String(rm.roomPersona ?? rm.persona ?? ''), 1000);
            }
            const room = createRoom(store, { ...p, memberIds, roles });
            store.rooms.push(room);
            if (store.rooms.length > 100) store.rooms = store.rooms.slice(-100);
            persist(paths.dataDir);
            result = { ok: true, room: { id: room.id, title: room.title } };
            break;
          }
          case 'room-update-roles': {
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            const roles = {};
            if (p.roles && typeof p.roles === 'object') {
              for (const id of room.memberIds || []) {
                const v = String(p.roles[id] || '').trim();
                if (v) roles[id] = clip(v, 1000);
              }
            }
            room.memberRoles = roles;
            persist(paths.dataDir);
            result = { ok: true, room: roomSummary(room, store) };
            break;
          }
          

          case 'room-update-topic': {
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('group not found');
            room.topic = clip(String(p.topic || ''), 500);
            persist(paths.dataDir);
            result = { ok: true, room: roomSummary(room, store) };
            break;
          }
case 'room-update-anchor': {
            // 会前锚点：议题 + 下一步动作清单（可勾选）
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            const a = p.anchor && typeof p.anchor === 'object' ? p.anchor : {};
            const topic = clip(String(a.topic || ''), 500);
            const items = (Array.isArray(a.items) ? a.items : [])
              .map((x) => clip(typeof x === 'string' ? x : String(x?.text || ''), 300).trim())
              .filter(Boolean)
              .map((text) => ({ id: uid('i'), text, done: false }));
            room.anchor = (topic || items.length) ? { topic, items } : null;
            persist(paths.dataDir);
            result = { ok: true, room: roomSummary(room, store) };
            break;
          }
          case 'room-check-item': {
            // 勾选/取消 锚点清单或待办卡片中的一项
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            const list = p.list === 'anchor' ? room.anchor : (p.list === 'todos' ? { items: room.todos || [] } : null);
            if (!list || !Array.isArray(list.items)) throw new Error('清单不存在');
            const item = list.items.find((x) => x.id === p.itemId);
            if (!item) throw new Error('清单项不存在');
            item.done = Boolean(p.done);
            persist(paths.dataDir);
            result = { ok: true, room: roomSummary(room, store) };
            break;
          }
          case 'room-add-member': {
            // 讨论停止后，用户按需给群聊添加一个特定角色（kind=role 端点）
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            const name = clip(String(p.name || '').trim(), 30);
            if (!name) throw new Error('角色名为空');
            if ((memberEndpoints(store, room) || []).some((e) => e.name === name)) {
              throw new Error('该角色已在群聊中');
            }
            const base = store.endpoints[0] || null;
            let ep = store.endpoints.find((e) => e.name === name)
              || store.endpoints.find((e) => stripNameSuffix(e.name) === name);
            if (!ep) {
              const known = PRESET_TEAMS.flatMap((t) => t.roles).find((r) => r.name === name);
              ep = {
                id: uid('e'),
                name,
                kind: 'role',
                baseUrl: base ? base.baseUrl : '',
                apiKey: base ? base.apiKey : '',
                model: base ? base.model : '',
                persona: known ? known.persona : '',
                temperature: 0.7,
                color: known ? known.color : COLORS[store.endpoints.length % COLORS.length],
              };
              store.endpoints.push(ep);
            }
            if (!room.memberIds.includes(ep.id)) room.memberIds.push(ep.id);
            room.memberRoles = room.memberRoles || {};
            room.memberRoles[ep.id] = ep.persona || '';
            persist(paths.dataDir);
            result = { ok: true, room: roomSummary(room, store) };
            break;
          }
          case 'room-remove-member': {
            // 角色成员可随时移出群聊（大模型是基础成员，不移出；端点本身保留，之后可再加回）
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            const id = String(p.memberId || '');
            const ep = memberEndpoints(store, room).find((e) => e.id === id);
            if (!ep) throw new Error('成员不在本群聊');
            if (ep.kind !== 'role' && !ep.persona) throw new Error('大模型成员不可移出');
            room.memberIds = (room.memberIds || []).filter((x) => x !== id);
            if (room.memberRoles && room.memberRoles[id] !== undefined) delete room.memberRoles[id];
            if (room.summarizerId === id) room.summarizerId = null;
            persist(paths.dataDir);
            result = { ok: true, room: roomSummary(room, store) };
            break;
          }
          case 'room-delete': {
            const before = store.rooms.length;
            store.rooms = store.rooms.filter((r) => r.id !== p.id);
            if (store.rooms.length === before) throw new Error('群聊不存在');
            persist(paths.dataDir);
            result = { ok: true };
            break;
          }
          case 'room-get': {
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            // 过期待办清理：已勾选且超过保留天数（默认 30 天，配置 todoRetentionDays 可调）的待办自动移除
            const retention = Math.max(1, cfg.todoRetentionDays || 30) * 864e5;
            if (Array.isArray(room.todos)) {
              const kept = room.todos.filter((it) => !(it.done && it.ts && Date.now() - it.ts > retention));
              if (kept.length !== room.todos.length) {
                room.todos = kept;
                persist(paths.dataDir);
              }
            }
            result = {
              ok: true,
              room: {
                ...roomSummary(room, store),
                messages: room.messages,
              },
            };
            break;
          }
          case 'user-post': {
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            const text = clip(p.text, 2000).trim();
            if (!text) throw new Error('发言不能为空');
            appendMessage(room, { kind: 'user', name: '你', content: text });
            persist(paths.dataDir);
            // @主持人 + 总结意图：讨论已停止时让主持人立刻补一份总结；
            // 讨论进行中则不改动节奏（主持人在自己的轮次/收尾时自会总结）。
            const modEp = moderatorEndpoint(store, room);
            const mentionsModerator = /@主持人/.test(text) || (modEp && text.includes(modEp.name));
            const asksSummary = /总结|汇总|收尾|结个尾|帮我总|summary/i.test(text);
            if (mentionsModerator && asksSummary && !room.running && room.messages.length > 1) {
              void summarizeRoom(cfg, paths, store, room).catch((e) => {
                console.warn(`[${PLUGIN_ID}] @主持人 总结失败：${String(e?.message ?? e).slice(0, 120)}`);
              });
            } else if (!room.running && !asksSummary && room.memberIds.length) {
              // 发话即开聊：群聊未在讨论时，普通发言自动启动讨论
              room.running = true;
              persist(paths.dataDir);
              void runDiscussion(ctx, cfg, paths, store, room);
            }
            result = { ok: true, messageCount: room.messages.length, running: room.running };
            break;
          }
          case 'discuss-start': {
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            room.running = true;
            persist(paths.dataDir);
            void runDiscussion(ctx, cfg, paths, store, room);
            result = { ok: true, running: true };
            break;
          }
          case 'discuss-stop': {
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            room.running = false;
            persist(paths.dataDir);
            result = { ok: true, running: false };
            break;
          }
          case 'room-summarize': {
            const room = store.rooms.find((r) => r.id === p.id);
            if (!room) throw new Error('群聊不存在');
            if (room.running) throw new Error('讨论还在进行，先停止再生成总结');
            result = await summarizeRoom(cfg, paths, store, room);
            break;
          }
          default:
            result = { ok: false, error: `unknown endpoint ${endpoint}` };
        }
      } catch (e) {
        result = { ok: false, error: String(e?.message ?? e).slice(0, 300) };
      }
      return Response.json({ type: 'server-response', rpcId, result });
    },
  };

  ctx.inject?.(['connection'], (scoped) => {
    try {
      const c = scoped?.connection ?? scoped;
      if (!c || typeof c.fetch?.register !== 'function') {
        console.warn(`[${PLUGIN_ID}] 动态注入回调触发但拿不到 connection`);
        return;
      }
      (scoped.effect || ctx.effect)(() => c.fetch.register(route), `${PLUGIN_ID}: rpc route`);
      console.log(`[${PLUGIN_ID}] RPC 路由已注册（动态注入）: ${RPC_ROUTE}`);
    } catch (e) {
      console.warn(`[${PLUGIN_ID}] client rpc register failed: ${String(e).slice(0, 160)}`);
    }
  });
}

/* ---------------------------------------------------------------- apply */

// 清理重复成员：按去后缀后的名字分组，只保留第一个；历史群聊引用一并改指保留者。返回清理数量。
function dedupeEndpoints(store) {
  const keepById = new Map();
  const remap = new Map();
  for (const ep of store.endpoints) {
    const core = stripNameSuffix(ep.name);
    const kept = keepById.get(core);
    if (!kept) {
      keepById.set(core, ep);
    } else {
      remap.set(ep.id, kept.id);
    }
  }
  const removedCount = remap.size;
  if (removedCount) {
    for (const r of store.rooms) {
      r.memberIds = r.memberIds.map((id) => remap.get(id) || id);
      if (remap.has(r.summarizerId)) r.summarizerId = remap.get(r.summarizerId);
      if (r.memberRoles) {
        for (const [oldId, newId] of remap) {
          if (r.memberRoles[oldId] !== undefined) {
            if (r.memberRoles[newId] === undefined) r.memberRoles[newId] = r.memberRoles[oldId];
            delete r.memberRoles[oldId];
          }
        }
      }
    }
    store.endpoints = [...keepById.values()];
  }
  return removedCount;
}

// 历史数据迁移：一键拉群/预选团队创建的角色端点早期没有 kind 标记，
// 按「名称匹配预设角色名 或 已配置人格/prompt」自动补标 kind='role'（避免混进大模型列表）。
function migrateRoleKinds(store) {
  const roleNames = new Set(PRESET_TEAMS.flatMap((t) => t.roles.map((r) => r.name)));
  let n = 0;
  for (const ep of store.endpoints) {
    if (!ep.kind) {
      if (roleNames.has(ep.name) || roleNames.has(stripNameSuffix(ep.name)) || ep.persona) {
        ep.kind = 'role';
        n += 1;
      } else {
        ep.kind = 'model';
      }
    }
  }
  return n;
}

export function apply(ctx, config) {
  const cfg = normalize(config);
  const paths = resolvePaths();
  try { fs.mkdirSync(paths.dataDir, { recursive: true }); } catch { /* 读写仍可用 */ }
  const store = getStore(paths.dataDir);
  // 旧的 running/loop 状态不跨重启延续
  for (const r of store.rooms) { r.running = false; r.loop = false; }
  // 启动即清理旧版「一键创建整队」留下的重复成员（同名只留一个）
  try {
    const n = dedupeEndpoints(store);
    const m = migrateRoleKinds(store);
    if (n || m) persist(paths.dataDir);
  } catch (e) { console.log(`[${PLUGIN_ID}] 启动去重失败：${e.message}`); }
  if (cfg.enabled) {
    registerClientRpc(ctx, cfg, paths, store);
    console.log(`[${PLUGIN_ID}] AI 聊天室已启动（${store.endpoints.length} 个端点，${store.rooms.length} 个群聊）`);
  }
  return () => {};
}
