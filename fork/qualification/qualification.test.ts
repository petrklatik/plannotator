import { expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { lastMessage, startScriptedModel, type ScriptedRequest, type ScriptedTurn } from './scripted-model.ts';

type Frame = { type: string; id?: string; toolName?: string; success?: boolean; data?: unknown };

function state(data: unknown) {
  if (!data || typeof data !== 'object' || !('sessionId' in data) || typeof data.sessionId !== 'string' || !('sessionFile' in data) || typeof data.sessionFile !== 'string') {
    throw new Error(`expected a file-backed RPC session: ${JSON.stringify(data)}`);
  }
  return { sessionId: data.sessionId, sessionFile: data.sessionFile };
}
const q = import.meta.dir;
function input(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return realpathSync(value);
}
const pkg = input('PLANNOTATOR_PACKAGE');
const cliBin = input('PLANNOTATOR_CLI');
const omp = input('PLANNOTATOR_OMP_BIN');
const configPath = process.env.PLANNOTATOR_SMOKE_CONFIG;
const settingNames = ['PLANNOTATOR_AGENT_TOOL', 'PLANNOTATOR_REVIEW_WAIT', 'PLANNOTATOR_PLAN_AUTO_APPROVE'];
const plannotatorEnv = configPath
  ? Object.fromEntries(settingNames.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]))
  : { PLANNOTATOR_AGENT_TOOL: '1', PLANNOTATOR_REVIEW_WAIT: '1', PLANNOTATOR_PLAN_AUTO_APPROVE: '0' };
const scratch = mkdtempSync(join(tmpdir(), 'pn-q-'));
console.log(`Qualification traces: ${scratch}`);
const review = (options?: Record<string, unknown>) => ({ name: 'plannotator', arguments: { action: 'review', gate: true, ...(options && { options }) } });
const read = { name: 'read', arguments: { path: 'demo.txt' } };
const sibling = { name: 'bash', arguments: { command: `printf 'sibling marker\\n' >> demo.txt` } };
const correction = { name: 'bash', arguments: { command: `printf 'revised change\\n' > demo.txt` } };
const post = (url: string, route: string, body?: unknown) => fetch(url + route, { method: 'POST', headers: { 'content-type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(6000) });
const diff = async (url: string) => {
  const res = await fetch(url + '/api/diff', { signal: AbortSignal.timeout(6000) });
  expect(res.status).toBe(200);
  const v = await res.json() as { rawPatch: string; snapshotId: string; diffType: string; base?: string; hideWhitespace?: boolean };
  expect(v.snapshotId).toBeTruthy();
  return v;
};
const decide = (url: string, snapshotId: string, approved: boolean, feedback = '') => post(url, '/api/feedback', { snapshotId, approved, feedback, annotations: [] });
const sha = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex');

function fixture(name: string, script: (req: ScriptedRequest) => ScriptedTurn, vcs = 'git', models = ['scripted']) {
  const root = mkdtempSync(join(scratch, `${name}-`));
  const agent = join(root, 'agent'), repo = join(root, 'repo'), home = join(root, 'home'), sessions = join(root, 'sessions');
  const env = {
    PATH: `${dirname(cliBin)}:${process.env.PATH}`, HOME: home, PI_CODING_AGENT_DIR: agent,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'), XDG_STATE_HOME: join(home, '.local/state'),
    TMPDIR: join(root, 'tmp'), TERM: 'xterm-256color', GIT_CONFIG_NOSYSTEM: '1', HGRCPATH: '/dev/null', HGPLAIN: '1', HGUSER: 'test',
    PLANNOTATOR_DATA_DIR: join(root, 'plannotator'), PLANNOTATOR_BROWSER: '/usr/bin/true', PLANNOTATOR_RELAY_URL: 'http://127.0.0.1:9', PLANNOTATOR_PORT: '0',
    PLANNOTATOR_AI: 'disabled', PLANNOTATOR_SHARE: 'disabled', PLANNOTATOR_UPDATE_CHECK: '0', PLANNOTATOR_INBOX_TOOL: '0', NO_ANON_PING: '1',
    ...plannotatorEnv, PI_OFFLINE: '1',
  };
  for (const dir of [agent, repo, home, sessions, env.TMPDIR]) mkdirSync(dir);
  if (configPath) {
    mkdirSync(env.PLANNOTATOR_DATA_DIR);
    const config = readFileSync(configPath);
    const dest = join(env.PLANNOTATOR_DATA_DIR, 'config.json');
    writeFileSync(dest, config, { mode: 0o600 });
    expect(readFileSync(dest)).toEqual(config);
  }
  const run = (bin: string, ...args: string[]) => {
    const p = Bun.spawnSync([bin, ...args], { cwd: repo, env });
    if (p.exitCode) throw new Error(p.stderr.toString());
    return p.stdout.toString();
  };
  const put = (path: string, text: string) => writeFileSync(join(repo, path), text);
  const contents = () => readFileSync(join(repo, 'demo.txt'), 'utf8');
  run(vcs, 'init');
  if (vcs === 'git') {
    put('demo.txt', 'original\n'); run('git', 'add', 'demo.txt');
    run('git', '-c', 'user.name=fixture', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
    put('demo.txt', 'reviewed change\n');
  }
  const scriptErrors: unknown[] = [];
  const model = startScriptedModel(req => {
    appendFileSync(join(root, 'model.jsonl'), JSON.stringify(lastMessage(req)) + '\n');
    try { return script(req); } catch (error) {
      scriptErrors.push(error);
      return { text: 'FIXTURE ASSERTION FAILED' };
    }
  });
  const settings = { baseUrl: model.baseUrl, api: 'openai-completions', apiKey: 'fixture', models: models.map(id => ({ id, name: 'Scripted', reasoning: false, input: ['text'], contextWindow: 200_000, maxTokens: 8192 })) };
  writeFileSync(join(agent, 'models.yml'), Bun.YAML.stringify({ providers: { scripted: settings } }));
  const children: (() => Promise<void>)[] = [];
  function start(resume?: string, extra: string[] = [], nativeOnly = false) {
    const index = children.length;
    const p = Bun.spawn([omp, '--model', 'scripted/scripted', '--offline', '--approval-mode', 'yolo', '--no-title', '--no-lsp', '--no-rules', '--mode', 'rpc', '--no-extensions', '--no-skills', ...(nativeOnly ? [] : ['-e', join(pkg, 'index.ts')]), '--session-dir', sessions, ...(resume ? ['--resume', resume] : []), ...extra], { cwd: repo, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    const frames: Frame[] = [], events = new EventTarget();
    const stderr = new Response(p.stderr).text().then(text => writeFileSync(join(root, `rpc-${index}.stderr`), text));
    const drain = (async () => {
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of p.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let n = buffer.indexOf('\n'); n >= 0; n = buffer.indexOf('\n')) {
          const line = buffer.slice(0, n); buffer = buffer.slice(n + 1);
          appendFileSync(join(root, `rpc-${index}.jsonl`), line + '\n');
          try {
            const data: unknown = JSON.parse(line);
            if (data && typeof data === 'object' && 'type' in data && typeof data.type === 'string') {
              frames.push({ ...data, type: data.type }); events.dispatchEvent(new Event('frame'));
            }
          } catch { /* not an RPC frame */ }
        }
      }
    })();
    const waitFor = async <T>(label: string, find: () => T | undefined): Promise<T> => {
      const ready = Promise.withResolvers<T>();
      const update = () => { const found = find(); if (found !== undefined) ready.resolve(found); };
      const deadline = AbortSignal.timeout(12000);
      const timeout = () => ready.reject(new Error(`${label}: ${root}\n${JSON.stringify(frames.slice(-6))}`));
      deadline.addEventListener('abort', timeout, { once: true });
      events.addEventListener('frame', update);
      const exit = () => ready.reject(new Error(`host exited before ${label}: ${root}`));
      void p.exited.then(exit);
      try { update(); return await ready.promise; } finally { deadline.removeEventListener('abort', timeout); events.removeEventListener('frame', update); }
    };
    let next = 0;
    const rpc = async (type: string, args: Record<string, unknown> = {}) => {
      const id = `canary-${++next}`;
      p.stdin.write(JSON.stringify({ type, id, ...args }) + '\n'); p.stdin.flush();
      const result = await waitFor(type, () => frames.find(f => f.type === 'response' && f.id === id));
      if (!result.success) throw new Error(`${type}: ${JSON.stringify(result)}`);
      return result.data;
    };
    const end = (from: number, reply?: string) => waitFor('agent_end', () => frames.slice(from).find(f => f.type === 'agent_end' && (!reply || JSON.stringify(f).includes(reply))));
    const tool = (name: string, from: number) => waitFor(`${name} result`, () => frames.slice(from).find(f => f.type === 'tool_execution_end' && f.toolName === name)).then(JSON.stringify);
    const url = (from: number) => waitFor('review URL', () => {
      for (const f of frames.slice(from)) if (f.type === 'tool_execution_update' && f.toolName === 'plannotator') {
        const u = /Waiting for your decision: (http:\/\/(?:localhost|127\.0\.0\.1):\d+)/.exec(JSON.stringify(f));
        if (u) return u[1];
      }
    });
    const stop = async (signal?: number) => { if (p.exitCode === null) p.kill(signal); await p.exited; await Promise.all([drain, stderr]); };
    children.push(stop);
    return { rpc, frames, url, tool, end, stop, waitFor };
  }
  return { root, repo, env, run, put, contents, model, sessions, start, stop: async () => {
    await Promise.all(children.map(stop => stop()));
    model.stop();
    if (scriptErrors.length) throw new AggregateError(scriptErrors, `${root}: model fixture assertions failed`);
  } };
}

for (const order of ['BEFORE', 'AFTER']) test(`gated sibling admission and renewal: ${order}`, async () => {
  let phase = 0;
  const f = fixture(`batch-${order}`, req => {
    const last = lastMessage(req);
    switch (++phase) {
      case 1: return { toolCalls: order === 'BEFORE' ? [read, sibling, review()] : [read, review(), sibling] };
      case 2: {
        const received = JSON.stringify(req.messages);
        expect(received).toContain('Adjust the example.');
        expect(received).toContain('Address the requested changes');
        return { toolCall: correction };
      }
      case 3: return { toolCall: review() };
      case 4: expect(last.text).toContain('Approved'); return { text: 'MILESTONE REACHED' };
      default: throw new Error(`unexpected model call ${phase}`);
    }
  });
  if (order === 'BEFORE') delete (f.env as Partial<typeof f.env>).PLANNOTATOR_AI;
  try {
    const host = f.start();
    await host.rpc('prompt', { message: `OPEN-MANDATORY ${order}` });
    const url = await host.url(0);
    expect(await host.tool('read', 0)).toContain('reviewed change');
    expect(await host.tool('bash', 0)).toContain('mandatory review');
    expect(f.contents()).toBe('reviewed change\n');
    expect(f.model.requests).toHaveLength(1);
    if (order === 'BEFORE') {
      const opened = await post(url, '/api/ai/session', {
        providerId: 'session-bridge', context: { mode: 'code-review', review: { patch: 'fixture' } },
      });
      expect(opened.status).toBe(200);
      const { sessionId } = await opened.json() as { sessionId: string };
      const asked = await post(url, '/api/ai/query', { sessionId, prompt: 'Can I interrupt this review?', busyPolicy: 'interrupt' });
      expect(await asked.text()).toContain('"code":"agent_busy"');
      expect(f.model.requests).toHaveLength(1);
    }
    const view = await diff(url), renewal = host.frames.length;
    expect((await decide(url, view.snapshotId, false, 'Adjust the example.')).status).toBe(200);
    const corrected = await host.url(renewal), revised = await diff(corrected);
    expect(revised.rawPatch).toContain('+revised change');
    expect(revised.snapshotId).not.toBe(view.snapshotId);
    expect(f.model.requests).toHaveLength(3);
    const from = host.frames.length;
    expect((await decide(corrected, revised.snapshotId, true)).status).toBe(200);
    expect(await host.tool('plannotator', from)).toContain('Approved');
    await host.end(from);
    expect(f.model.requests).toHaveLength(4);
  } finally { await f.stop(); }
}, 45000);

test('request changes → inherited fork → resume → approve', async () => {
  const feedback = 'INHERITED-FORK: adjust the example';
  let phase = 0;
  const f = fixture('fork', req => {
    const last = lastMessage(req);
    switch (++phase) {
      case 1: return { toolCall: review() };
      case 2: expect(last.text).toContain(feedback); return { text: 'FEEDBACK ACKNOWLEDGED' };
      case 3: expect(last.text).toContain('APPLY CORRECTION'); return { toolCall: correction };
      case 4: return { toolCall: review() };
      case 5: expect(last.text).toContain('Approved'); return { text: 'APPROVAL RECEIVED' };
      case 6: expect(last.text).toContain('ORDINARY PROMPT'); return { text: 'ORDINARY RESPONSE' };
      default: throw new Error(`unexpected model call ${phase}`);
    }
  });
  try {
    const parent = f.start();
    await parent.rpc('prompt', { message: 'OPEN FOR INHERITANCE' });
    const url = await parent.url(0), after = parent.frames.length;
    expect((await decide(url, (await diff(url)).snapshotId, false, feedback)).status).toBe(200);
    expect(await parent.tool('plannotator', after)).not.toContain('Approved');
    await parent.end(after);
    expect(f.contents()).toBe('reviewed change\n');
    expect(f.model.requests).toHaveLength(2);
    const before = state(await parent.rpc('get_state'));
    await parent.rpc('fork');
    const child = state(await parent.rpc('get_state'));
    expect(child.sessionId).not.toBe(before.sessionId);
    expect(child.sessionFile).not.toBe(before.sessionFile);
    expect(JSON.stringify(await parent.rpc('get_messages'))).toContain(feedback);
    await parent.stop();
    const resumed = f.start(child.sessionFile);
    expect(state(await resumed.rpc('get_state')).sessionId).toBe(child.sessionId);
    expect(JSON.stringify(await resumed.rpc('get_messages'))).toContain(feedback);
    expect(f.model.requests).toHaveLength(2);
    await resumed.rpc('prompt', { message: 'APPLY CORRECTION then reopen review' });
    const reopened = await resumed.url(0), v = await diff(reopened), from = resumed.frames.length;
    expect(v.rawPatch).toContain('+revised change');
    expect(f.model.requests).toHaveLength(4);
    expect((await decide(reopened, v.snapshotId, true)).status).toBe(200);
    expect(await resumed.tool('plannotator', from)).toContain('Approved');
    await resumed.end(from);
    const next = resumed.frames.length;
    await resumed.rpc('prompt', { message: 'ORDINARY PROMPT' });
    expect(JSON.stringify(await resumed.end(next))).toContain('ORDINARY RESPONSE');
    expect(f.model.requests).toHaveLength(6);
  } finally { await f.stop(); }
}, 50000);

test('static review receipt verifies bytes', async () => {
  const f = fixture('bytes', req => lastMessage(req).role === 'user' ? { toolCall: review({ patchFile: 'review.diff' }) } : { text: 'DONE' });
  try {
    const bytes = f.run('git', 'diff'); f.put('review.diff', bytes);
    const host = f.start();
    await host.rpc('prompt', { message: 'OPEN STATIC PATCH' });
    const url = await host.url(0), v = await diff(url), from = host.frames.length;
    expect((await decide(url, v.snapshotId, true)).status).toBe(200);
    expect(await host.tool('plannotator', from)).toContain(`Reviewed snapshot: patch ${sha(bytes)} (verified: bytes)`);
    await host.end(from);
  } finally { await f.stop(); }
}, 30000);

for (const surface of ['plugin', 'cli']) for (const scenario of ['refresh', 'parent', 'range', 'untracked']) {
  test(`scoped Hg ${surface}: ${scenario}`, async () => {
    const selected = ' selected[1].txt', untracked = ' untracked[2].txt';
    const paths = [scenario === 'untracked' ? untracked : selected];
    let diffType: string | undefined;
    const f = fixture(`hg-${surface}-${scenario}`, req => lastMessage(req).role === 'user'
      ? { toolCall: review({ hg: { paths, ...(diffType && { diffType }) } }) }
      : { text: 'DONE' }, 'hg');
    let cli: Pick<Bun.Subprocess, 'kill' | 'exitCode' | 'exited'> | undefined;
    try {
      const hg = (...args: string[]) => f.run('hg', ...args);
      f.put(selected, 'base\n'); f.put('outside.txt', 'outside base\n');
      hg('add'); hg('commit', '-m', 'base');
      const base = hg('log', '-r', '.', '-T', '{node}');
      f.put(selected, 'historical\n'); hg('commit', '-m', 'history');
      const tip = hg('log', '-r', '.', '-T', '{node}');
      if (scenario === 'range') diffType = `hg-range:${base}..${tip}`;
      f.put(selected, 'work A\n'); f.put('outside.txt', 'outside initial change\n');
      if (scenario === 'untracked') f.put(untracked, 'new selected contents\n');
      let url: string;
      let receipt: () => Promise<string>;
      let waiting: () => void;
      if (surface === 'plugin') {
        const host = f.start();
        await host.rpc('prompt', { message: 'OPEN SCOPED HG' });
        url = await host.url(0);
        receipt = async () => { const result = await host.tool('plannotator', 0); await host.end(0); return result; };
        waiting = () => { expect(host.frames.some(f => f.type === 'tool_execution_end' && f.toolName === 'plannotator')).toBe(false); expect(f.model.requests).toHaveLength(1); };
      } else {
        const dir = join(f.env.PLANNOTATOR_DATA_DIR, 'sessions'); mkdirSync(dir, { recursive: true });
        const child = Bun.spawn([cliBin, 'review', '--gate', '--hg-path', paths[0], ...(diffType ? ['--diff-type', diffType] : [])], { cwd: f.repo, env: f.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
        cli = child;
        const stdout = new Response(child.stdout).text();
        const stderr = new Response(child.stderr).text();
        const file = join(dir, `${child.pid}.json`), ready = Promise.withResolvers<string>();
        const check = () => {
          if (!existsSync(file)) return;
          const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
          if (value && typeof value === 'object' && 'url' in value && typeof value.url === 'string' && /^http:\/\/(?:localhost|127\.0\.0\.1):\d+\/?$/.test(value.url)) ready.resolve(value.url.replace(/\/$/, ''));
          else ready.reject(new Error(`unexpected CLI registry record: ${JSON.stringify(value)}`));
        };
        const watcher = watch(dir, check), deadline = AbortSignal.timeout(12000);
        deadline.addEventListener('abort', () => ready.reject(new Error(`CLI review not registered: ${f.root}`)), { once: true });
        void child.exited.then(async code => ready.reject(new Error(`CLI exited ${code}: ${await stderr}`)));
        try { check(); url = await ready.promise; } finally { watcher.close(); }
        receipt = async () => { expect(await child.exited).toBe(0); return (await stdout) + (await stderr); };
        waiting = () => expect(child.exitCode).toBe(null);
      }
      const view = await diff(url);
      expect(view.rawPatch).toContain(paths[0]);
      expect(view.rawPatch).not.toContain('outside.txt');
      expect(view.rawPatch).toContain(scenario === 'range' ? '+historical' : scenario === 'untracked' ? '+new selected contents' : '+work A');
      const switchBody = { diffType: view.diffType, ...(view.base && { base: view.base }), hideWhitespace: view.hideWhitespace ?? false };
      if (scenario === 'parent') {
        hg('commit', '-m', 'only outside scope', 'outside.txt');
        const stale = await decide(url, view.snapshotId, true);
        expect(stale.status).toBe(409); expect(await stale.json()).toMatchObject({ reason: 'snapshot-stale' });
        expect((await post(url, '/api/diff/switch', switchBody)).status).toBe(409);
        waiting();
        expect((await post(url, '/api/exit')).status).toBe(200);
        return;
      }
      let current = view;
      if (scenario === 'refresh') {
        f.put(selected, 'work B\n');
        const stale = await decide(url, view.snapshotId, true);
        expect(stale.status).toBe(409); expect(await stale.json()).toMatchObject({ reason: 'snapshot-stale' });
        waiting();
        const refreshed = await post(url, '/api/diff/switch', switchBody);
        expect(refreshed.status).toBe(200);
        current = await diff(url);
        expect(current.rawPatch).toContain('+work B'); expect(current.rawPatch).not.toContain('outside.txt');
        expect(current.snapshotId).not.toBe(view.snapshotId);
        expect((await decide(url, view.snapshotId, true)).status).toBe(409);
        waiting();
        f.put('outside.txt', 'outside later change\n');
      } else if (scenario === 'range') f.put(selected, 'working bytes are irrelevant\n');
      expect((await decide(url, current.snapshotId, true)).status).toBe(200);
      expect(await receipt()).toContain(`Reviewed snapshot: vcs ${sha(current.rawPatch)} (verified: source)`);
    } finally {
      if (cli && cli.exitCode === null) cli.kill();
      await cli?.exited; await f.stop();
    }
  }, 35000);
}

for (const [title, mode, result] of [
  ['cannot approve without an interactive UI', 'allow', 'The plan is NOT approved'],
  ['submit is blocked by user policy', 'deny', 'Tool "plannotator_submit_plan" is blocked by user policy.'],
  ['submit is unavailable outside planning mode', 'idle', 'Tool plannotator_submit_plan not found'],
] as const) {
  test(`legacy Plan ${title}`, async () => {
    const tool = 'plannotator_submit_plan';
    const f = fixture(`legacy-headless-${mode}`, req => {
      const last = lastMessage(req);
      if (JSON.stringify(req.messages).includes('SUBMIT SYNTHETIC PLAN') &&
          (mode === 'idle' ? last.role === 'user' : last.text.includes('[PLANNOTATOR - PLANNING PHASE]'))) {
        if (mode === 'allow') expect(req.tools).toContain(tool);
        if (mode === 'idle') expect(req.tools).not.toContain(tool);
        return { toolCall: { name: tool, arguments: { filePath: 'synthetic-plan.md' } } };
      }
      if (last.role === 'tool' && last.text.includes(result)) return { text: 'WAITING FOR HUMAN PLAN REVIEW' };
      throw new Error(`unexpected legacy Plan execution: ${JSON.stringify(last)}`);
    });
    try {
      // Only the synthetic RPC child gets this policy; the live deny stays in place.
      writeFileSync(join(f.env.PI_CODING_AGENT_DIR, 'config.yml'), Bun.YAML.stringify({
        tools: { approval: { [tool]: mode === 'deny' ? 'deny' : 'allow' } },
      }));
      f.put('synthetic-plan.md', '# Synthetic plan\n\n- [ ] Never write before approval.\n');
      const host = f.start(undefined, ['--no-ui']);
      if (mode !== 'idle') {
        await host.rpc('prompt', { message: '/plannotator-plan-mode' });
        const prompt = await host.waitFor('legacy Plan command completion', () =>
          host.frames.find(frame => frame.type === 'prompt_result' && frame.id === 'canary-1'));
        expect(prompt).toMatchObject({ status: 'completed', agentInvoked: false });
      }
      const from = host.frames.length;
      await host.rpc('prompt', { message: 'SUBMIT SYNTHETIC PLAN' });
      expect(JSON.parse(await host.tool(tool, from))).toMatchObject({
        isError: mode !== 'allow',
        result: { content: [{ text: expect.stringContaining(result) }] },
      });
      await host.end(from, 'WAITING FOR HUMAN PLAN REVIEW');
      expect(f.model.requests).toHaveLength(2);
      expect(f.contents()).toBe('reviewed change\n');
    } finally { await f.stop(); }
  }, 30000);
}

function linkedPty(f: { root: string; repo: string; sessions: string; run: (bin: string, ...args: string[]) => string }, nativeOnly = false) {
  const profile = ['--profile', 'plannotator-canary'];
  const inventory = JSON.parse(f.run(omp, ...profile, 'plugin', 'list', '--json'));
  expect(inventory).toEqual({ npm: [], marketplace: [] });
  if (!nativeOnly) {
    f.run(omp, ...profile, 'plugin', 'link', pkg);
    const linked = f.run(omp, ...profile, 'plugin', 'list', '--json');
    const expected = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
    const item = JSON.parse(linked).npm[0] as { name: string; version: string; path: string; enabled: boolean };
    expect(item).toMatchObject({ name: expected.name, version: expected.version, enabled: true });
    expect(f.run('readlink', '-f', item.path).trim()).toBe(pkg);
    const checks = JSON.parse(f.run(omp, ...profile, 'plugin', 'doctor', '--json')) as { name: string; status: string; message: string }[];
    // A freshly linked profile has no npm dependency manifest; this does not
    // affect the linked package or its native loader check.
    expect(checks.filter(c => c.status !== 'ok')).toEqual([{ name: 'package_manifest', status: 'warning', message: 'Not created yet' }]);
    expect(checks.find(c => c.name === `plugin:${expected.name}`)?.status).toBe('ok');
    writeFileSync(join(f.root, 'plugin-doctor.json'), JSON.stringify(checks));
    writeFileSync(join(f.root, 'linked-plugin.json'), linked);
  }
  const profileAgent = join(f.root, 'home/.omp/profiles/plannotator-canary/agent');
  mkdirSync(profileAgent, { recursive: true });
  writeFileSync(join(profileAgent, 'models.yml'), readFileSync(join(f.root, 'agent/models.yml')));
  const socket = join(f.root, 'tmux.sock');
  const config = join(f.root, 'config.yml'), events = join(f.root, 'pty-events.jsonl'), consolePath = join(f.root, 'pty-output.log');
  writeFileSync(events, ''); writeFileSync(consolePath, '');
  const tmux = (...args: string[]) => f.run('tmux', '-S', socket, ...args);
  function start(flags: { bridge?: boolean; advisor?: boolean; autoWake?: boolean; resume?: string } = {}) {
    writeFileSync(config, 'composer:\n  predictions: false\nupdate:\n  auto: false\n' +
      (flags.bridge ? 'tools:\n  approval:\n    plannotator_submit_plan: deny\nmodelRoles:\n  plan: scripted/scripted-plan\n  default: scripted/scripted\n' : '') +
      (flags.advisor ? '  advisor: scripted/scripted-advisor\nadvisor:\n  enabled: true\n  reviewMode: agent-end\n  continueSeverity: concern\n  syncBacklog: strict\n' : ''));
    tmux('new-session', '-d', '-x', '140', '-y', '42', '-s', 'qualify', '-c', f.repo,
      'env', 'OMP_SKIP_SETUP=1', `PN_SMOKE_TRACE=${events}`, `PN_SMOKE_AUTOWAKE=${flags.autoWake ? 1 : 0}`,
      omp, ...profile, '--offline', '--approval-mode', 'yolo', '--config', config, '--no-title', '--no-lsp', '--no-rules',
      '--model', 'scripted/scripted', '--session-dir', f.sessions,
      '-e', join(q, 'trace-probe.ts'),
      ...(flags.bridge ? ['-e', input('PLANNOTATOR_BRIDGE')] : []),
      ...(flags.resume ? ['--resume', flags.resume] : []));
    tmux('pipe-pane', '-t', 'qualify', `cat >> ${consolePath}`);
  }
  const capture = () => tmux('capture-pane', '-p', '-t', 'qualify', '-S', '-100');
  const send = (text: string) => { tmux('send-keys', '-t', 'qualify', '-l', text); tmux('send-keys', '-t', 'qualify', 'Enter'); };
  const stop = () => { try { tmux('kill-session', '-t', 'qualify'); } catch { /* session already ended */ } };
  function observe<T>(label: string, match: () => T | undefined): Promise<T> {
    const done = Promise.withResolvers<T>();
    const check = () => { try { const value = match(); if (value !== undefined) done.resolve(value); } catch (error) { done.reject(error); } };
    const watches = [watch(events, check), watch(consolePath, check)];
    const deadline = AbortSignal.timeout(15000);
    const timeout = () => {
      try { done.reject(new Error(`${label}: ${f.root}\n${capture()}`)); }
      catch (error) { done.reject(new Error(`${label}: ${f.root}`, { cause: error })); }
    };
    deadline.addEventListener('abort', timeout, { once: true });
    check();
    return done.promise.finally(() => {
      deadline.removeEventListener('abort', timeout);
      watches.forEach(w => w.close());
    });
  }
  const eventTrace = () => readFileSync(events, 'utf8');
  const terminal = (label: string, substring: string) => observe(label, () => { const text = capture(); return text.includes(substring) ? text : undefined; });
  return { start, send, stop, tmux, terminal, eventTrace, observe };
}

test('linked TUI Escape cancels the real review without approval', async () => {
  const f = fixture('pty-esc', request => {
    const last = lastMessage(request);
    if (last.text.includes('EXPLICIT TAKEOVER')) return { text: 'ESC RECOVERY CONFIRMED' };
    if (last.role === 'user' && last.text.includes('OPEN WAIT')) return { toolCall: review() };
    throw new Error(`unsolicited model continuation: ${JSON.stringify(last)}`);
  });
  const pty = linkedPty(f);
  try {
    pty.start();
    await pty.terminal('model ready', 'Scripted');
    pty.send('OPEN WAIT');
    await pty.terminal('waiting review', 'Waiting for your decision');
    expect(f.model.requests).toHaveLength(1);
    pty.tmux('send-keys', '-t', 'qualify', 'Escape');
    await pty.observe('cancelled tool event', () => pty.eventTrace().split('\n').find(line => line.includes('"kind":"tool_execution_end"') && line.includes('Review closed without a decision')));
    await pty.terminal('visible cancellation', 'Review closed without a decision');
    expect(f.model.requests).toHaveLength(1);
    expect(pty.eventTrace()).not.toContain('Reviewed snapshot:');
    pty.send('EXPLICIT TAKEOVER');
    await pty.terminal('explicit recovery', 'ESC RECOVERY CONFIRMED');
    expect(f.model.requests).toHaveLength(2);
  } finally { pty.stop(); await f.stop(); }
}, 50000);

test('linked native Plan refines, approves once, then reaches gated Work', async () => {
  const planPath = 'local://canary-plan.md';
  const initial = '# Canary Plan A\n\n- [ ] Edit the demonstration file.\n';
  const revised = '# Canary Plan B\n\n- [ ] Edit the approved demonstration file.\n';
  const propose = { name: 'bash', arguments: { command: 'propose canary' } };
  const deny = 'CANARY REFINE: specify approved contents.';
  const refinement = 'WORK REFINE: correct the marker';
  const note = 'WORK ANNOTATION: document the sample';
  const withPreamble = (last: string) => `${Array.from({ length: 18 }, (_, i) => `Check example ${i + 1}.`).join('\n')}\n${last}`;
  let phase = 0;
  const f = fixture('pty-plan', req => {
    const last = lastMessage(req);
    switch (++phase) {
      case 1: return { toolCall: { name: 'write', arguments: { path: 'pre-approval.txt', content: 'must not run' } } };
      case 2: return { toolCall: { name: 'write', arguments: { path: planPath, content: initial } } };
      case 3: return { toolCall: propose };
      case 4: expect(JSON.stringify(req.messages)).toContain(deny); return { toolCall: { name: 'write', arguments: { path: planPath, content: revised } } };
      case 5: return { toolCall: propose };
      case 6: {
        const context = JSON.stringify(req.messages);
        expect(context).toContain('Canary Plan B');
        expect(context).toContain('Draft the canary plan');
        expect(context).toContain(deny);
        return { toolCall: { name: 'bash', arguments: { command: `printf 'approved edit\n' >> demo.txt` } } };
      }
      case 7: expect(req.tools).toContain('plannotator'); return { toolCall: review() };
      case 8:
        expect(last.role).toBe('tool');
        expect(last.text).toContain(refinement);
        expect(JSON.stringify(req.messages).split(refinement)).toHaveLength(2);
        return { toolCall: correction };
      case 9: expect(req.tools).toContain('plannotator'); return { toolCall: review() };
      case 10:
        expect(last.role).toBe('tool');
        expect(last.text).toContain('Approved with notes · 1 comment');
        expect(last.text).toContain(note);
        expect(JSON.stringify(req.messages).split(note)).toHaveLength(2);
        return { text: 'NATIVE PLAN WORK FINISHED' };
      case 11:
        expect(last.text).toContain('RECHECK WITHOUT NOTES');
        return { toolCall: review() };
      case 12:
        expect(last.role).toBe('tool');
        expect(last.text).toContain('— Approved.');
        expect(JSON.stringify(req.messages).split('— Approved.')).toHaveLength(2);
        return { text: 'BARE APPROVAL CONSUMED' };
      default: throw new Error(`unexpected native plan model call ${phase}: ${JSON.stringify(last)}`);
    }
  }, 'git', ['scripted', 'scripted-plan']);
  const pty = linkedPty(f);
  const urls = () => {
    const pid = pty.tmux('display-message', '-p', '-t', 'qualify', '#{pane_pid}').trim();
    return f.run('ss', '-H', '-ltnp').split('\n').filter(line => line.includes(`pid=${pid},`))
      .map(line => /(?:127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d+)\s/.exec(line)?.[1]).filter(port => port !== undefined)
      .map(port => `http://127.0.0.1:${port}`);
  };
  const getPlan = async (label: string, marker: string) => {
    await pty.observe(label, () => {
      const trace = pty.eventTrace().split('\n');
      return trace.find(line => line.includes('"kind":"plan_review_requested"') && line.includes(marker));
    });
    // The bridge opens a real socket asynchronously after the native event. Wait for
    // its actual listening socket and served revision, not for an assumed delay.
    const deadline = AbortSignal.timeout(10000);
    while (!deadline.aborted) {
      for (const url of urls()) {
        try {
          const response = await fetch(url + '/api/plan', { signal: AbortSignal.timeout(500) });
          if (!response.ok) continue;
          const page = await response.json() as { plan?: string; serverSession?: string; planRevision?: number };
          if (page.plan?.includes(marker)) return { url, page };
        } catch { /* listener opened or changed between discovery and the request */ }
      }
      // PTY and kernel listener discovery are external; the fixture cannot advance their clocks.
      await Bun.sleep(75);
    }
    throw new Error(`${label}: no browser served ${marker} at ${f.root}`);
  };
  async function browserSmoke(url: string, marker: string, name: string, annotation?: string) {
    const { chromium } = await import(input('PLANNOTATOR_PLAYWRIGHT'));
    const browser = await chromium.launch({ executablePath: input('PLANNOTATOR_CHROME'), headless: true, env: { ...f.env, TMPDIR: scratch }, timeout: 10000 });
    try {
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 });
      await page.getByText(marker, { exact: false }).first().waitFor({ state: 'visible', timeout: 10000 });
      if (annotation === undefined) {
        await page.getByRole('button', { name: /approve/i }).first().waitFor({ state: 'visible', timeout: 10000 });
      } else {
        await page.getByRole('button', { name: 'Open comments, AI and agents' }).click();
        await page.getByRole('button', { name: '+ Global comment' }).click();
        await page.getByPlaceholder('Add a global comment...').fill(annotation);
        await page.getByRole('button', { name: 'Add comment', exact: true }).click();
        await page.getByRole('button', { name: 'More decisions' }).click();
        const [response] = await Promise.all([
          page.waitForResponse(item => new URL(item.url()).pathname === '/api/feedback' && item.request().method() === 'POST', { timeout: 8000 }),
          page.getByRole('menuitem', { name: /^Approve with notes/ }).click({ timeout: 8000 }),
        ]);
        expect(response.status()).toBe(200);
      }
      await page.screenshot({ path: join(f.root, `${name}.png`) });
      await page.close();
    } finally { await browser.close(); }
  }
  try {
    pty.start({ bridge: true });
    await pty.terminal('model ready', 'Scripted');
    pty.send('/plan');
    pty.send('Draft the canary plan');
    const a = await getPlan('revision A', 'Canary Plan A');
    await browserSmoke(a.url, 'Canary Plan A', 'plan');
    expect(existsSync(join(f.repo, 'pre-approval.txt'))).toBe(false);
    expect(f.contents()).toBe('reviewed change\n');
    expect((await post(a.url, '/api/deny', { feedback: deny, annotations: [], serverSession: a.page.serverSession, planRevision: a.page.planRevision })).status).toBe(200);
    const b = await getPlan('revision B', 'Canary Plan B');
    expect(pty.eventTrace()).toContain('"choice":"refine"');
    expect(f.contents()).toBe('reviewed change\n');
    expect((await post(b.url, '/api/approve', { feedback: '', annotations: [], serverSession: b.page.serverSession, planRevision: b.page.planRevision, planSave: { enabled: false } })).status).toBe(200);
    const work = await pty.observe('first work URL', () => /Waiting for your decision: (http:\/\/(?:localhost|127\.0\.0\.1):\d+)/.exec(pty.eventTrace())?.[1]);
    const planEvents = pty.eventTrace().trim().split('\n').map(line => JSON.parse(line));
    const requested = planEvents.filter(event => event.kind === 'plan_review_requested').map(event => event.data);
    expect(requested).toHaveLength(2);
    expect(requested[0].reviewId).not.toBe(requested[1].reviewId);
    expect(requested[0].sessionId).toBe(requested[1].sessionId);
    expect(planEvents.filter(event => event.kind === 'plan_review_resolved').map(event => event.data)).toEqual(
      requested.map(({ reviewId, sessionId }, index) => expect.objectContaining({
        reviewId, sessionId, by: 'extension', choice: index === 0 ? 'refine' : 'keep',
      })),
    );
    expect(f.contents()).toBe('reviewed change\napproved edit\n');
    await browserSmoke(work, 'approved edit', 'review');
    expect(f.model.requests).toHaveLength(7);
    expect((await decide(work, (await diff(work)).snapshotId, false, withPreamble(refinement))).status).toBe(200);
    await pty.terminal('visible change request feedback', refinement);
    const renewal = await pty.observe('renewed work URL', () => {
      const urls = [...pty.eventTrace().matchAll(/Waiting for your decision: (http:\/\/(?:localhost|127\.0\.0\.1):\d+)/g)];
      return urls.find(m => m[1] !== work)?.[1];
    });
    const changed = await diff(renewal);
    expect(changed.rawPatch).toContain('+revised change');
    expect(f.model.requests).toHaveLength(9);
    await browserSmoke(renewal, 'revised change', 'annotated-review', withPreamble(note));
    await pty.terminal('visible approval annotation', note);
    await pty.terminal('visible approval outcome', 'Approved with notes · 1 comment');
    await pty.terminal('one Work continuation', 'NATIVE PLAN WORK FINISHED');
    expect(f.model.requests).toHaveLength(10);
    const from = pty.eventTrace().length;
    pty.send('RECHECK WITHOUT NOTES');
    const bare = await pty.observe('bare review URL', () => /Waiting for your decision: (http:\/\/(?:localhost|127\.0\.0\.1):\d+)/.exec(pty.eventTrace().slice(from))?.[1]);
    expect((await decide(bare, (await diff(bare)).snapshotId, true)).status).toBe(200);
    await pty.terminal('visible bare approval', '— Approved.');
    await pty.terminal('one bare approval continuation', 'BARE APPROVAL CONSUMED');
    expect(f.model.requests).toHaveLength(12);
    expect(f.model.requests.map(req => req.model)).toEqual([
      ...Array(5).fill('scripted-plan'), ...Array(7).fill('scripted'),
    ]);
  } finally { pty.stop(); await f.stop(); }
}, 70000);

test('native Plan strict catch-up completes Advisor refinement before a queued proposal', async () => {
  const planPath = 'local://advisor-canary-plan.md';
  const original = '# Advisor canary\n\n- [ ] Review the first draft.\n';
  const revised = '# Advisor canary revised\n\n- [ ] Address the Advisor concern.\n';
  const note = 'ADVISOR-CANARY: revise the draft before showing it.';
  const release = Promise.withResolvers<void>();
  let adviceRequests = 0;
  let refining = false;
  const f = fixture('advisor-catchup', req => {
    const last = lastMessage(req);
    if (req.model === 'scripted-advisor') {
      if (++adviceRequests === 1) return { toolCall: { name: 'advise', arguments: { note, severity: 'concern' } }, hold: release.promise };
      return { text: '' };
    }
    if (last.text.includes('DRAFT WITHOUT PROPOSING')) return { toolCall: { name: 'write', arguments: { path: planPath, content: original } } };
    if (refining && last.role === 'tool' && last.text.includes(planPath)) {
      return { toolCall: { name: 'bash', arguments: { command: 'propose advisor-canary' } } };
    }
    if (JSON.stringify(req.messages).includes(note)) {
      refining = true;
      return { toolCall: { name: 'write', arguments: { path: planPath, content: revised } } };
    }
    return { text: 'DRAFT READY FOR ADVISOR' };
  }, 'git', ['scripted', 'scripted-plan', 'scripted-advisor']);
  const pty = linkedPty(f);
  try {
    pty.start({ bridge: true, advisor: true });
    await pty.terminal('model ready', 'Scripted');
    pty.send('/plan');
    pty.send('DRAFT WITHOUT PROPOSING');
    await pty.terminal('held Advisor boundary', 'Waiting for advisor review');
    pty.send('QUEUE THE PROPOSAL');
    await pty.terminal('proposal queued behind Advisor', 'Steering · 1');
    expect(pty.eventTrace()).not.toContain('"kind":"plan_review_requested"');
    release.resolve();
    const opened = await pty.observe('native review after Advisor refinement', () => pty.eventTrace().split('\n').find(line => line.includes('"kind":"plan_review_requested"')));
    expect(JSON.parse(opened).data.planContent).toBe(revised);
    expect(f.contents()).toBe('reviewed change\n');
    pty.tmux('send-keys', '-t', 'qualify', 'Escape');
    const closed = await pty.observe('native review cancelled', () => pty.eventTrace().split('\n').find(line => line.includes('"kind":"plan_review_resolved"')));
    expect(JSON.parse(closed).data.choice).toBeUndefined();
    expect(f.contents()).toBe('reviewed change\n');
  } finally { release.resolve(); pty.stop(); await f.stop(); }
}, 35000);

test('interrupted wait holds autonomous wake until explicit takeover', async () => {
  let phase = 0;
  const f = fixture('interrupted', req => {
    const last = lastMessage(req);
    switch (++phase) {
      case 1: expect(last.text).toContain('OPEN INTERRUPTED'); return { toolCall: review() };
      case 2: expect(last.text).toContain('MANUAL RELEASE'); return { text: 'TAKEOVER FINISHED' };
      case 3: expect(last.text).toContain('AUTONOMOUS-CANARY'); return { text: 'AUTOMATIC WAKE FINISHED' };
      default: throw new Error(`unexpected resumed model call: ${JSON.stringify(last)}`);
    }
  });
  const pty = linkedPty(f);
  try {
    const original = f.start();
    await original.rpc('prompt', { message: 'OPEN INTERRUPTED' });
    await original.url(0);
    const open = state(await original.rpc('get_state'));
    await original.stop(9);
    expect(f.model.requests).toHaveLength(1);
    pty.start({ autoWake: true, resume: open.sessionFile });
    await pty.observe('wake dispatched', () => pty.eventTrace().includes('"kind":"auto-wake"') ? true : undefined);
    await pty.terminal('restored hold notification', 'stopped an automatic continuation');
    expect(f.model.requests).toHaveLength(1);
    expect(pty.eventTrace()).not.toContain('Reviewed snapshot:');
    pty.send('MANUAL RELEASE');
    await pty.terminal('manual release', 'TAKEOVER FINISHED');
    expect(f.model.requests).toHaveLength(2);
    pty.stop();
    pty.start({ autoWake: true, resume: open.sessionFile });
    await pty.terminal('released wake', 'AUTOMATIC WAKE FINISHED');
    expect(f.model.requests).toHaveLength(3);
  } finally { pty.stop(); await f.stop(); }
}, 60000);

const blockingBash = { name: 'bash', arguments: { command: `printf 'NATIVE TOOL BLOCKED\\n'; sleep 45`, timeout: 55 } };
const queuedMarker = 'CANARY QUEUED INPUT';
const consumedMarker = 'QUEUED INPUT ANSWERED ONCE';

for (const mode of ['native-abort', 'native-restore', 'native-deliver', 'plugin-exit'] as const) {
  test(`cancellation control RPC: ${mode}`, async () => {
    const f = fixture(`rpc-control-${mode}`, request => {
      const last = lastMessage(request);
      if (f.model.requests.length === 1) {
        if (mode !== 'plugin-exit') expect(request.tools).not.toContain('plannotator');
        return { toolCall: mode === 'plugin-exit' ? review() : blockingBash };
      }
      const delivered = request.messages.filter(message => message.role === 'user' && JSON.stringify(message.content).includes(queuedMarker));
      if (!delivered.length && last.text.includes('Continue.') && f.model.requests.length === 2) {
        return { text: 'EXPLICIT RESUME ACKNOWLEDGED' };
      }
      expect(delivered).toHaveLength(1);
      expect(last.text).not.toContain('Approved');
      return { text: consumedMarker };
    });
    try {
      const host = f.start(undefined, [], mode !== 'plugin-exit');
      await host.rpc('prompt', { message: 'RUN BLOCKING CONTROL' });
      const reviewUrl = mode === 'plugin-exit' ? await host.url(0) : undefined;
      if (!reviewUrl) await host.waitFor('native Bash is running', () => host.frames.find(frame =>
        frame.type === 'tool_execution_update' && frame.toolName === 'bash' && JSON.stringify(frame).includes('NATIVE TOOL BLOCKED')));
      await host.rpc('follow_up', { message: queuedMarker });
      expect(await host.rpc('get_state')).toMatchObject({ queuedMessageCount: 1, isStreaming: true });
      expect(f.model.requests).toHaveLength(1);
      const from = host.frames.length;
      if (mode === 'native-restore') {
        const restored = await host.rpc('abort_and_restore_queue');
        expect(JSON.stringify(restored)).toContain(queuedMarker);
        expect(await host.rpc('get_state')).toMatchObject({ queuedMessageCount: 0, isStreaming: false });
        expect(f.model.requests).toHaveLength(1);
        return;
      }
      if (mode === 'native-deliver') {
        expect(await host.rpc('abort_and_deliver_queue')).toMatchObject({ aborted: true });
      } else {
        if (reviewUrl) {
          expect((await post(reviewUrl, '/api/exit')).status).toBe(200);
          expect(await host.tool('plannotator', from)).toContain('Nothing was approved');
        } else await host.rpc('abort');
        await host.end(from);
        expect(await host.rpc('get_state')).toMatchObject({ queuedMessageCount: 1, isStreaming: false });
        expect(f.model.requests).toHaveLength(1);
        await host.rpc('resume');
      }
      await host.end(from, consumedMarker);
      expect(await host.rpc('get_state')).toMatchObject({ queuedMessageCount: 0, isStreaming: false });
      const observed = f.model.requests.slice(1).map(lastMessage);
      expect(observed.filter(message => message.text.includes(queuedMarker))).toHaveLength(1);
      expect(observed.filter(message => message.text.includes('Continue.')).length).toBeLessThanOrEqual(1);
    } finally { await f.stop(); }
  }, 35000);
}

for (const mode of ['native-escape', 'plugin-escape', 'plugin-exit'] as const) {
  test(`cancellation control TUI: ${mode}`, async () => {
    const f = fixture(`tui-control-${mode}`, request => {
      if (f.model.requests.length === 1) {
        if (mode === 'native-escape') expect(request.tools).not.toContain('plannotator');
        return { toolCall: mode === 'native-escape' ? blockingBash : review() };
      }
      const delivered = request.messages.filter(message => message.role === 'user' && JSON.stringify(message.content).includes(queuedMarker));
      if (!delivered.length && lastMessage(request).text.includes('Continue.') && f.model.requests.length === 2) {
        return { text: 'EXPLICIT RESUME ACKNOWLEDGED' };
      }
      expect(delivered).toHaveLength(1);
      return { text: consumedMarker };
    });
    const pty = linkedPty(f, mode === 'native-escape');
    try {
      pty.start();
      await pty.terminal('model ready', 'Scripted');
      pty.send('RUN BLOCKING CONTROL');
      const url = mode === 'native-escape' ? undefined : await pty.observe('review is waiting', () =>
        /Waiting for your decision: (http:\/\/(?:localhost|127\.0\.0\.1):\d+)/.exec(pty.eventTrace())?.[1]);
      if (!url) await pty.terminal('native Bash is blocking', 'NATIVE TOOL BLOCKED');
      pty.send(`=> ${queuedMarker}`);
      await pty.terminal('follow-up accepted by interactive composer', queuedMarker);
      expect(f.model.requests).toHaveLength(1);
      if (mode === 'plugin-exit') {
        expect((await post(url!, '/api/exit')).status).toBe(200);
        await pty.terminal('browser cancellation', 'Nothing was approved');
        expect(f.model.requests).toHaveLength(1);
        pty.send('c');
      } else {
        pty.tmux('send-keys', '-t', 'qualify', 'Escape');
        await pty.observe('cancellation completes', () => pty.eventTrace().split('\n').find(line =>
          line.includes('"kind":"tool_execution_end"') && (mode === 'native-escape' ? line.includes('"toolName":"bash"') : line.includes('Nothing was approved'))));
        const pane = await pty.terminal('queue returned to the editor', `╰─ ${queuedMarker}`);
        expect(pane).toContain(queuedMarker);
        expect(f.model.requests).toHaveLength(1);
        pty.tmux('send-keys', '-t', 'qualify', 'Enter');
      }
      await pty.terminal('explicit continuation delivers once', consumedMarker);
      const observed = f.model.requests.slice(1).map(lastMessage);
      expect(observed.filter(message => message.text.includes(queuedMarker))).toHaveLength(1);
      expect(observed.filter(message => message.text.includes('Continue.')).length).toBeLessThanOrEqual(1);
    } finally { pty.stop(); await f.stop(); }
  }, 55000);
}
