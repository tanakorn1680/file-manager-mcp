'use strict';
// Agent tools for the AI that uses this connector: agent_list, agent_ask, agent_run.
// Agents are added by the user on the site's /agents.html page (API keys never go through the AI chat).
// Own file; tools_ext.js loads it in try/catch, so a problem here cannot take the server down.

const { GhError } = require('./gh');
const A = require('./agents');

const MAX_OUT = 100000;
const text = s => ({ content: [{ type: 'text', text: String(s).length > MAX_OUT ? String(s).slice(0, MAX_OUT) + '\n…[output cut]' : String(s) }] });
const S = d => ({ type: 'string', description: d });
const N = d => ({ type: 'integer', description: d });
const WINDOW_MS = 26000; // Vercel stops api/*.js at 30 s

const clamp = (v, def, lo, hi) => (Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : def);
const find = (list, name) => list.find(a => a.name.toLowerCase() === String(name || '').trim().toLowerCase());
const NONE = 'No agents yet. The user adds them on the Agents page of this connector site (/agents.html) with an API key.';

const TOOLS = [
  {
    name: 'agent_list',
    description: 'List the AI agents the user added (name, provider/model, role). Use before agent_ask / agent_run. No API keys are shown.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async c => {
      const list = await A.load(c);
      return text(list.length ? list.map(a => `- ${a.name} (${a.provider}/${a.model})${a.role ? ': ' + a.role : ''}`).join('\n') : NONE);
    },
  },
  {
    name: 'agent_ask',
    description: 'Ask ONE agent to think or do a part of the work (second opinion, review, draft, research). The agent has no memory: give a complete, self-contained task. Costs the user\'s API credit.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: S('Agent name (see agent_list).'),
        task: S('Complete instructions for the agent.'),
        context: S('Optional text the agent needs (code, notes). Keep it short.'),
        max_tokens: N('Max output tokens (default 1500, max 4000).'),
      },
      required: ['agent', 'task'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (c, a) => {
      const t0 = Date.now();
      if (!a.task) throw new GhError('task is required', 400);
      const list = await A.load(c);
      if (!list.length) return text(NONE);
      const ag = find(list, a.agent);
      if (!ag) throw new GhError(`No agent "${a.agent}". Available: ${list.map(x => x.name).join(', ')}`, 404);
      const r = await A.runTeam([ag], { lead: ag, goal: String(a.task), context: a.context, maxDepth: 0, rounds: 0, maxCalls: 1, maxTokens: clamp(a.max_tokens, 1500, 100, 4000), deadline: t0 + WINDOW_MS });
      if (r.stopped) return text(`STOPPED: ${r.stopped}`);
      return text(`[${ag.name} · ${ag.provider}/${ag.model} · ${r.tin}+${r.tout} tokens]\n\n${r.text}`);
    },
  },
  {
    name: 'agent_run',
    description: 'Let the agent team work on a goal by itself: the lead splits it by role, teammates do their parts in parallel and may hand work to each other, then the lead returns one final answer. ' +
      'Limits keep cost and time bounded (~26 s total). If it stops early it returns the finished parts: call again with context set to them and a narrower goal.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: S('What the team must achieve, complete and self-contained.'),
        lead: S('Lead agent name. Default: the first agent.'),
        team: { type: 'array', items: { type: 'string' }, description: 'Only these agents work (names). Default: all.' },
        context: S('Optional text the team needs (code, notes, earlier partial results).'),
        max_calls: N('Max model calls in total (default 8, max 20).'),
        max_depth: N('How deep agents may hand work on (default 2, max 3).'),
        max_tokens: N('Max output tokens per call (default 1500, max 4000).'),
      },
      required: ['goal'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (c, a) => {
      const t0 = Date.now();
      if (!a.goal) throw new GhError('goal is required', 400);
      let list = await A.load(c);
      if (!list.length) return text(NONE);
      if (Array.isArray(a.team) && a.team.length) {
        list = a.team.map(n => { const x = find(list, n); if (!x) throw new GhError(`No agent "${n}"`, 404); return x; });
      }
      const lead = a.lead ? find(list, a.lead) : list[0];
      if (!lead) throw new GhError(`Lead "${a.lead}" is not in the team: ${list.map(x => x.name).join(', ')}`, 404);
      const r = await A.runTeam(list, {
        lead, goal: String(a.goal), context: a.context,
        maxDepth: clamp(a.max_depth, 2, 0, 3), rounds: 2,
        maxCalls: clamp(a.max_calls, 8, 1, 20), maxTokens: clamp(a.max_tokens, 1500, 100, 4000), deadline: t0 + WINDOW_MS,
      });
      const head = `[agent_run · lead ${lead.name} · ${r.calls} call(s) · ${r.tin}+${r.tout} tokens]`;
      if (r.stopped) {
        return text(`${head}\nSTOPPED: ${r.stopped}.\nFinished parts:\n${r.log.length ? r.log.map(l => `- ${l.name}: ${l.summary}`).join('\n') : '(none)'}\n` +
          'Call agent_run again with these parts as context and a narrower goal (or a faster model / fewer agents).');
      }
      return text(`${head}\n\n${r.text}`);
    },
  },
];

module.exports = { TOOLS };
