'use strict';
// Agent team for connector "A" (ported from AI-VC, trimmed). Own file: nothing existing is touched.
//  - Agents (name, provider, model, role, API key) live in ONE encrypted file on branch `agents-data` of the store repo.
//    Key = derived from ACCESS_KEY (AES-256-GCM). Changing ACCESS_KEY makes the file unreadable (agents must be re-added).
//  - Store repo = env AGENTS_STORE ("owner/name"), else the repo this site is deployed from (Vercel system env). Keep it PRIVATE.
//  - Engine: one agent answers, or a lead splits work with <delegate to="Name">…</delegate>; teammates may delegate again
//    (depth/rounds/call limits + a time limit under Vercel's 30 s). Delegates run in parallel; only their <summary> goes back up.

const crypto = require('crypto');
const { accessKey } = require('./auth');
const { GhError } = require('./gh');

const BRANCH = 'agents-data';
const FILE = 'agents.enc';
const MAXDEL = 4;
const COMPAT = {
  openrouter: 'https://openrouter.ai/api/v1',
  deepseek: 'https://api.deepseek.com',
  groq: 'https://api.groq.com/openai/v1',
  xai: 'https://api.x.ai/v1',
  mistral: 'https://api.mistral.ai/v1',
  together: 'https://api.together.xyz/v1',
  zai: 'https://api.z.ai/api/paas/v4',
};
const HEADROOM = { groq: 8192, zai: 8192 }; // models that think first count thinking tokens inside max_tokens
const ZAI_MODELS = ['glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-5.1', 'glm-5', 'glm-4.7', 'glm-4.6', 'glm-4.5', 'glm-4.5-air', 'glm-4.5-flash'];
const PROVIDERS = ['anthropic', 'openai', 'google', ...Object.keys(COMPAT), 'custom'];
const NAME_RE = /^[A-Za-z0-9_.\u0E00-\u0E7F-]{1,24}$/;

// ---------- encrypted store ----------
function sealKey() {
  const k = accessKey();
  if (!k) throw new GhError('ACCESS_KEY is not set on the server', 500);
  return Buffer.from(crypto.hkdfSync('sha256', k, 'gh-mcp-salt', 'gh-mcp-agents-v1', 32));
}
function pack(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return 'ag1.' + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64url');
}
function unpack(str) {
  try {
    const raw = Buffer.from(String(str).trim().slice(4), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', sealKey(), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    const o = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
    return o && Array.isArray(o.agents) ? o : null;
  } catch { return null; }
}
function storeRepo() {
  const s = process.env.AGENTS_STORE || (process.env.VERCEL_GIT_REPO_OWNER && process.env.VERCEL_GIT_REPO_SLUG ? `${process.env.VERCEL_GIT_REPO_OWNER}/${process.env.VERCEL_GIT_REPO_SLUG}` : '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(s)) throw new GhError('Agent store repo unknown: set AGENTS_STORE=owner/name (a private repo) in Vercel and redeploy', 500);
  return s;
}
/** -> array of agents ([] when nothing saved yet) */
async function load(c) {
  try {
    const r = await c.readFile(storeRepo(), FILE, BRANCH);
    const o = unpack(r.buf.toString('utf8'));
    if (!o) throw new GhError('agents.enc cannot be decrypted (ACCESS_KEY changed?) - add the agents again', 500);
    return o.agents;
  } catch (e) {
    if (e instanceof GhError && e.status === 404) return [];
    throw e;
  }
}
async function save(c, agents) {
  const repo = storeRepo();
  const bs = await c.listBranches(repo);
  if (!bs.branches.includes(BRANCH)) await c.createBranch(repo, BRANCH);
  await c.writeFiles(repo, BRANCH, [{ path: FILE, content: pack({ v: 1, agents }) }], 'agents');
}
const pub = a => ({ name: a.name, provider: a.provider, model: a.model, role: a.role || '', models: a.models || [] });

// ---------- providers ----------
function checkBase(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new GhError('base URL ไม่ถูกต้อง (เช่น https://api.example.com/v1)', 400); }
  const h = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new GhError('base URL ต้องเป็น https และห้ามมี user:password ? #', 400);
  if (h === 'localhost' || /\.(localhost|local|internal)$/.test(h) || h.startsWith('[')) throw new GhError('ไม่อนุญาต host ภายใน', 400);
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const a = +m[1], b = +m[2];
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) throw new GhError('ไม่อนุญาต IP ภายใน', 400);
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}
const baseOf = (p, custom) => (p === 'custom' ? checkBase(custom) : COMPAT[p]);

/** guess the provider from the look of the key (ordered candidates; the real check is a successful call) */
function candidates(key) {
  const k = key.trim();
  if (k.startsWith('sk-ant-')) return ['anthropic'];
  if (k.startsWith('sk-or-')) return ['openrouter'];
  if (k.startsWith('gsk_')) return ['groq'];
  if (k.startsWith('AIza')) return ['google'];
  if (k.startsWith('xai-')) return ['xai'];
  if (k.startsWith('sk-')) return /^sk-[0-9a-f]{32}$/i.test(k) ? ['deepseek', 'openai'] : ['openai', 'deepseek'];
  return [];
}

function hdr(p, key) {
  if (p === 'anthropic') return { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  if (p === 'google') return { 'content-type': 'application/json', 'x-goog-api-key': key };
  return { 'content-type': 'application/json', authorization: 'Bearer ' + key };
}

async function http(url, { method = 'GET', headers, body, timeoutMs = 15000 } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new Error('ช้าเกินเวลาที่เหลือ (ใช้โมเดลที่เร็วกว่า หรือลด max_tokens)');
    throw new Error('เรียก provider ไม่ได้: ' + (e && e.message));
  }
  if (res.ok) return res.json();
  const t = await res.text().catch(() => '');
  if (res.status === 401 || res.status === 403 || (res.status === 400 && /API key not valid|API_KEY_INVALID/i.test(t))) {
    const e = new Error('API key ไม่ถูกต้องหรือไม่มีสิทธิ์ (' + res.status + ': ' + t.replace(/\s+/g, ' ').slice(0, 160) + ')');
    e.kind = 'invalid_key';
    throw e;
  }
  if (res.status === 429) throw new Error('rate limit (429) - รอสักครู่ หรือใช้ key/โมเดลอื่น');
  throw new Error(`provider ${res.status}: ${t.slice(0, 300)}`);
}

async function listModels(p, key, base) {
  try {
    const h = hdr(p, key);
    if (p === 'anthropic') return ((await http('https://api.anthropic.com/v1/models?limit=100', { headers: h })).data || []).map(m => m.id);
    if (p === 'google') {
      const d = await http('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', { headers: h });
      return (d.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => String(m.name).replace(/^models\//, ''));
    }
    const d = await http((p === 'openai' ? 'https://api.openai.com/v1' : baseOf(p, base)) + '/models', { headers: h });
    let ids = (Array.isArray(d) ? d : d.data || []).map(m => m.id).filter(Boolean);
    if (p === 'openai') ids = ids.filter(id => /^(gpt|o\d|chatgpt)/.test(id) && !/embed|whisper|tts|dall|moderation|image|audio|realtime|transcribe|search/.test(id));
    return ids.sort();
  } catch (e) {
    if (p === 'zai' && e.kind !== 'invalid_key') return ZAI_MODELS;
    throw e;
  }
}

/** checks the key and lists its models in one go -> { provider, models } */
async function probe(key, provider, base) {
  key = String(key || '').trim();
  if (key.length < 8) throw new GhError('API key สั้นเกินไป', 400);
  const list = provider ? [String(provider)] : candidates(key);
  if (!list.length) throw new GhError('ดูไม่ออกว่า key เป็นของเจ้าไหน - เลือกผู้ให้บริการเอง', 400);
  const why = [];
  for (const p of list) {
    if (!PROVIDERS.includes(p)) throw new GhError('ผู้ให้บริการไม่ถูกต้อง', 400);
    try {
      return { provider: p, models: await listModels(p, key, base) };
    } catch (e) {
      if (e instanceof GhError) throw e;
      why.push(`${p}: ${e.message}`);
    }
  }
  throw new GhError(why.join(' / '), 400);
}

/** one call to an agent's model -> { text, tin, tout } */
async function complete(a, system, user, { maxTokens, timeoutMs }) {
  const p = a.provider;
  const h = hdr(p, a.key);
  const to = Math.max(1000, timeoutMs);
  if (p === 'anthropic') {
    const d = await http('https://api.anthropic.com/v1/messages', { method: 'POST', headers: h, timeoutMs: to, body: { model: a.model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] } });
    const text = (d.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    if (!text) throw new Error('ไม่ส่งข้อความกลับมา');
    return { text, tin: (d.usage && d.usage.input_tokens) || 0, tout: (d.usage && d.usage.output_tokens) || 0 };
  }
  if (p === 'google') {
    const gurl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(a.model)}:generateContent`;
    // flash models think for a long time by default and can run out the ~26 s window; cap their thinking (retry without the cap if the API rejects it)
    const think = /flash/i.test(a.model) ? { thinkingBudget: 1024 } : null;
    const gcall = tc => http(gurl, {
      method: 'POST', headers: h, timeoutMs: to,
      body: { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }], generationConfig: { maxOutputTokens: Math.min(maxTokens + 8192, 32768), ...(tc ? { thinkingConfig: tc } : {}) } },
    });
    let d;
    try { d = await gcall(think); }
    catch (e) { if (think && /^provider 400/.test(e.message) && /think/i.test(e.message)) d = await gcall(null); else throw e; }
    const c = d.candidates && d.candidates[0];
    const text = ((c && c.content && c.content.parts) || []).map(x => x.text || '').join('');
    if (!text) throw new Error('ไม่ส่งข้อความกลับมา (finishReason: ' + ((c && c.finishReason) || '?') + ')');
    const u = d.usageMetadata || {};
    return { text, tin: u.promptTokenCount || 0, tout: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) };
  }
  const url = (p === 'openai' ? 'https://api.openai.com/v1' : baseOf(p, a.base)) + '/chat/completions';
  const head = HEADROOM[p] || (p === 'openai' && /^(o\d|gpt-5)/.test(a.model) ? 4096 : 0);
  const body = { model: a.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
  body[p === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = Math.min(maxTokens + head, 32768);
  const d = await http(url, { method: 'POST', headers: h, timeoutMs: to, body });
  const ch = d.choices && d.choices[0];
  const text = (ch && ch.message && ch.message.content) || '';
  if (!text) throw new Error('ไม่ส่งข้อความกลับมา (finish_reason: ' + ((ch && ch.finish_reason) || '?') + ') - ถ้าเป็นรุ่นที่คิดก่อนตอบ ลองเพิ่ม max_tokens');
  return { text, tin: (d.usage && d.usage.prompt_tokens) || 0, tout: (d.usage && d.usage.completion_tokens) || 0 };
}

// ---------- engine ----------
class Stop extends Error {}

function parseDelegates(t) {
  const out = [];
  const re = /<delegate\s+to\s*=\s*"([^"]+)"\s*>([\s\S]*?)<\/delegate>/gi;
  let m;
  while ((m = re.exec(t)) && out.length < MAXDEL) out.push({ to: m[1].trim(), task: m[2].trim() });
  return out;
}
const stripTags = t => String(t).replace(/<delegate[\s\S]*?<\/delegate>/gi, '').trim();
function summaryOf(t) {
  const m = /<summary>([\s\S]*?)<\/summary>/i.exec(t);
  return m ? m[1].trim().slice(0, 400) : String(t).trim().slice(0, 800);
}

function system(ctx, agent, may, lead) {
  let s = `You are "${agent.name}"${agent.role ? ` (role: ${agent.role})` : ''} in an AI team that works for another AI. Answer in the language of the task. Be concrete and brief; do the work yourself.`;
  if (may) {
    s += '\nTeammates:\n' + ctx.list.filter(x => x !== agent).map(x => `- ${x.name}: ${x.role || 'general'}`).join('\n');
    s += `\nHand a part to the best-fit teammate with <delegate to="Name">complete, self-contained instructions</delegate> (max ${MAXDEL}; they run in parallel and you get their summaries back). Delegate only when it helps, otherwise answer directly.`;
    if (lead) s += ' You lead: split the goal by role, then give the final answer.';
  }
  return lead ? s : s + '\nEnd with <summary>max 300 chars: what you did or decided</summary>.'; // only teammates need it
}

async function work(ctx, agent, task, depth) {
  const full = task + ctx.files;
  let user = full;
  for (let cycle = 0; ; cycle++) {
    const may = ctx.list.length > 1 && depth < ctx.maxDepth && cycle < ctx.rounds;
    const out = await ctx.call(agent, system(ctx, agent, may, depth === 0), user);
    const dels = may ? parseDelegates(out) : [];
    if (!dels.length) {
      const final = stripTags(out);
      if (depth > 0) ctx.log.push({ name: agent.name, summary: summaryOf(final) });
      return final;
    }
    const res = await Promise.all(dels.map(async d => {
      const t = ctx.list.find(x => x.name.toLowerCase() === d.to.toLowerCase());
      if (!t || t === agent) return `[${d.to}] ERROR: no such teammate`;
      try { return `[${t.name}] ${summaryOf(await work(ctx, t, d.task, depth + 1))}`; } catch (e) { return `[${t.name}] ERROR: ${e.message}`; }
    }));
    user = `${full}\n\n--- your previous reply ---\n${stripTags(out).slice(0, 1500)}\n\n--- teammates' results ---\n${res.join('\n\n')}\n\nUse the results. Delegate again only if still needed, otherwise give the final answer.`;
  }
}

/**
 * o: { lead, goal, context, files, backups, maxDepth, rounds, maxCalls, maxTokens, deadline }
 * -> { text, stopped, calls, tin, tout, log }   (stopped = reason when a limit was hit; log = finished teammate summaries)
 */
async function runTeam(list, o) {
  const ctx = {
    list, maxDepth: o.maxDepth, rounds: o.rounds, log: [], calls: 0, tin: 0, tout: 0,
    files: o.files || '', failed: [], dead: new Set(), by: null,
    /** one answer for `agent`; if it fails, up to 2 backups (other providers first) get the same request */
    async call(agent, sys, user) {
      const others = (o.backups || []).filter(x => x.name !== agent.name).sort((x, y) => (x.provider === agent.provider) - (y.provider === agent.provider));
      const all = [agent, ...others];
      const alive = all.filter(x => !ctx.dead.has(x.name));
      const tries = (alive.length ? alive : all).slice(0, 3);
      const errors = [];
      for (let i = 0; i < tries.length; i++) {
        const t = tries[i];
        const left = o.deadline - Date.now();
        if (ctx.calls >= o.maxCalls || left < 4000) {
          if (errors.length) break;
          throw new Stop(ctx.calls >= o.maxCalls ? 'call limit reached' : 'out of time (server limit ~30 s)');
        }
        ctx.calls++;
        // leave time for a backup when there is one
        const budget = i < tries.length - 1 && left > 12000 ? Math.floor(left * 0.6) : left;
        try {
          const r = await complete(t, sys, user, { maxTokens: o.maxTokens, timeoutMs: budget - 1000 });
          ctx.tin += r.tin;
          ctx.tout += r.tout;
          ctx.by = t;
          if (t !== agent) ctx.failed.push(`${agent.name} -> ${t.name}`);
          return r.text;
        } catch (e) {
          ctx.dead.add(t.name);
          errors.push(`${t.name}: ${String(e.message).replace(/\s+/g, ' ').slice(0, 140)}`);
        }
      }
      throw new Error(errors.join(' | '));
    },
  };
  const task = o.context ? `Context from the calling AI:\n${String(o.context).slice(0, 6000)}\n\nTask:\n${o.goal}` : o.goal;
  try {
    const text = await work(ctx, o.lead, task, 0);
    return { text, stopped: null, calls: ctx.calls, tin: ctx.tin, tout: ctx.tout, log: ctx.log, by: ctx.by, failed: ctx.failed };
  } catch (e) {
    if (e instanceof Stop) return { text: '', stopped: e.message, calls: ctx.calls, tin: ctx.tin, tout: ctx.tout, log: ctx.log };
    throw e;
  }
}

const canDetect = key => candidates(String(key || '').trim()).length > 0;

/** default model of a new agent (the calling AI can pick another from `models` per call): a mid-size, current one */
function pickDefault(models, provider) {
  const ms = (models || []).filter(m => !/embed|tts|audio|image|vision|guard|moderation/i.test(m));
  const first = re => ms.find(m => re.test(m));
  const small = /mini|nano|lite|haiku|preview|exp/i;
  let m;
  if (provider === 'anthropic') m = first(/sonnet/i);
  else if (provider === 'google') m = first(/flash/i && /^(?!.*lite).*flash/i);
  else if (provider === 'openai') m = ms.filter(x => /^gpt-[\d.]+$/.test(x)).sort().reverse()[0];
  return m || ms.find(x => !small.test(x)) || ms[0] || '';
}

const SHORT = { anthropic: 'claude', openai: 'gpt', google: 'gemini' };
/** unique readable name from the provider: claude, claude2, gpt, … */
function autoName(list, provider) {
  const base = SHORT[provider] || provider;
  const used = new Set(list.map(x => x.name.toLowerCase()));
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(base + i)) return base + i;
}

module.exports = { PROVIDERS, NAME_RE, storeRepo, load, save, pub, probe, canDetect, pickDefault, autoName, runTeam };
