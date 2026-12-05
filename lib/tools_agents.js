'use strict';
// Agent tools for the AI that uses this connector: agent_list, agent_ask, agent_run.
// An agent is only an API key (added by the user on the setup page). The calling AI picks the role and model per call.
// Own file; tools_ext.js loads it in try/catch, so a problem here cannot take the server down.

const { GhError } = require('./gh');
const A = require('./agents');
const F = require('./agent_files');

const MAX_OUT = 100000;
const text = s => ({ content: [{ type: 'text', text: String(s).length > MAX_OUT ? String(s).slice(0, MAX_OUT) + '\n…[output cut]' : String(s) }] });
const S = d => ({ type: 'string', description: d });
const N = d => ({ type: 'integer', description: d });
const MAP = d => ({ type: 'object', additionalProperties: { type: 'string' }, description: d });
const WINDOW_MS = 26000; // Vercel stops api/*.js at 30 s

const clamp = (v, def, lo, hi) => (Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : def);
const find = (list, name) => list.find(a => a.name.toLowerCase() === String(name || '').trim().toLowerCase());
const NONE = 'No agents yet. The user adds one (just an API key) in the "AI Agent" card of the connector setup page.';
/** copy of an agent with this call's role / model */
const tune = (a, role, model) => ({ ...a, role: role || a.role || '', model: model || F.modelOf(a) });
const FILES = { type: 'array', items: { type: 'string' }, description: 'Files the server reads and gives to the agents, so you do not paste them: "owner/repo:path" or "owner/repo@branch:path:10-80" (max 8, 16000 characters total). Their content is sent to the agent\'s provider.' };
const FILES_ACCOUNT = S('Account used to read files. Default: the first.');
const FALLBACK = { type: 'boolean', description: 'If an agent fails, another one takes over (default true).' };
const note = r => (r.failed && r.failed.length ? `\nfallback: ${r.failed.join(', ')}` : '');
const pick = (m, n) => (m && typeof m === 'object' ? m[n] : undefined);

const TOOLS = [
  {
    name: 'agent_list',
    description: 'List the AI agents (API keys) the user added: name, provider, default model and the models you can choose from. Agents have no fixed role: you set role and model per call. No keys are shown.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async c => {
      const list = await A.load(c);
      if (!list.length) return text(NONE);
      return text(list.map(a => {
        const ms = a.models || [];
        return `- ${a.name} (${a.provider}) default: ${F.modelOf(a)}` + (ms.length ? `\n  models: ${ms.slice(0, 15).join(', ')}${ms.length > 15 ? ` …(+${ms.length - 15})` : ''}` : '');
      }).join('\n'));
    },
  },
  {
    name: 'agent_ask',
    description: 'Ask ONE agent to do part of the work (draft, translate, summarize, review). Cheapest agent tool: prefer it over agent_run. Pass files instead of pasting content. Not worth it for small edits you can do yourself. It has no memory: give a complete task. Its answer can be wrong: check it. Costs the user\'s API credit.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: S('Agent name (see agent_list).'),
        task: S('Complete instructions for the agent.'),
        role: S('Role for this call, e.g. "code reviewer", "planner". Optional.'),
        model: S('Model from the agent\'s list. Optional (default model otherwise).'),
        context: S('Optional short notes (cut at 6000 characters; use files for code).'),
        files: FILES,
        files_account: FILES_ACCOUNT,
        fallback: FALLBACK,
        max_tokens: N('Max output tokens (default 1500, max 4000).'),
      },
      required: ['agent', 'task'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (c, a, accounts) => {
      const t0 = Date.now();
      if (!a.task) throw new GhError('task is required', 400);
      const list = await A.load(c);
      if (!list.length) return text(NONE);
      const base = find(list, a.agent);
      if (!base) throw new GhError(`No agent "${a.agent}". Available: ${list.map(x => x.name).join(', ')}`, 404);
      const ag = tune(base, a.role, a.model);
      const files = await F.readSpecs(F.clientFor(c, accounts, a.files_account), a.files);
      const backups = a.fallback === false ? [] : list.filter(x => x !== base).map(x => tune(x, a.role));
      const r = await A.runTeam([ag], { lead: ag, goal: String(a.task), context: a.context, files, backups, maxDepth: 0, rounds: 0, maxCalls: 3, maxTokens: clamp(a.max_tokens, 1500, 100, 4000), deadline: t0 + WINDOW_MS });
      if (r.stopped) return text(`STOPPED: ${r.stopped}`);
      return text(`[${r.by.name} · ${r.by.provider}/${r.by.model} · ${r.tin}+${r.tout} tokens]${note(r)}\n\n${r.text}`);
    },
  },
  {
    name: 'agent_run',
    description: 'Let several agents work on a goal by themselves: the lead splits it by role, teammates do their parts in parallel and may hand work to each other, then the lead returns one final answer. ' +
      'You decide each agent\'s role (roles) and model (models). Limits keep cost and time bounded (~26 s total); if it stops early it returns the finished parts: call again with them as context and a narrower goal.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: S('What the team must achieve, complete and self-contained.'),
        roles: MAP('Role per agent, e.g. {"gpt":"planner","gemini":"reviewer"}. Teammates are chosen by these roles.'),
        models: MAP('Optional model per agent, e.g. {"gpt":"gpt-5"}.'),
        lead: S('Lead agent name. Default: the first agent.'),
        team: { type: 'array', items: { type: 'string' }, description: 'Only these agents work (names). Default: all.' },
        context: S('Optional short notes or earlier partial results (cut at 6000 characters; use files for code).'),
        files: FILES,
        files_account: FILES_ACCOUNT,
        fallback: FALLBACK,
        max_calls: N('Max model calls in total (default 8, max 20).'),
        max_depth: N('How deep agents may hand work on (default 2, max 3).'),
        max_tokens: N('Max output tokens per call (default 1500, max 4000).'),
      },
      required: ['goal'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (c, a, accounts) => {
      const t0 = Date.now();
      if (!a.goal) throw new GhError('goal is required', 400);
      let list = await A.load(c);
      if (!list.length) return text(NONE);
      if (Array.isArray(a.team) && a.team.length) {
        list = a.team.map(n => { const x = find(list, n); if (!x) throw new GhError(`No agent "${n}"`, 404); return x; });
      }
      list = list.map(x => tune(x, pick(a.roles, x.name), pick(a.models, x.name)));
      const lead = a.lead ? find(list, a.lead) : list[0];
      if (!lead) throw new GhError(`Lead "${a.lead}" is not in the team: ${list.map(x => x.name).join(', ')}`, 404);
      const files = await F.readSpecs(F.clientFor(c, accounts, a.files_account), a.files);
      const r = await A.runTeam(list, {
        lead, goal: String(a.goal), context: a.context, files, backups: a.fallback === false ? [] : list,
        maxDepth: clamp(a.max_depth, 2, 0, 3), rounds: 2,
        maxCalls: clamp(a.max_calls, 8, 1, 20), maxTokens: clamp(a.max_tokens, 1500, 100, 4000), deadline: t0 + WINDOW_MS,
      });
      const head = `[agent_run · lead ${lead.name} · ${r.calls} call(s) · ${r.tin}+${r.tout} tokens]`;
      if (r.stopped) {
        return text(`${head}\nSTOPPED: ${r.stopped}.\nFinished parts:\n${r.log.length ? r.log.map(l => `- ${l.name}: ${l.summary}`).join('\n') : '(none)'}\n` +
          'Call agent_run again with these parts as context and a narrower goal (or a faster model / fewer agents).');
      }
      return text(`${head}${note(r)}\n\n${r.text}`);
    },
  },
];

module.exports = { TOOLS };
