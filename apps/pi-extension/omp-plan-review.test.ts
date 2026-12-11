import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerOmpPlanReview } from "./omp-plan-review.ts";
import type { PlanReviewDecision } from "./plannotator-browser.ts";

const PLAN = "# Plan\n\n- [ ] Before\n";
const EDIT = "# Plan\n\n- [ ] Revise\n";
const keys = ["PLANNOTATOR_DATA_DIR", "PLANNOTATOR_OMP_PLAN_REVIEW"] as const;
let dir: string;
let env: Array<string | undefined>;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "plannotator-native-"));
	env = keys.map(key => process.env[key]);
	process.env.PLANNOTATOR_DATA_DIR = dir;
	process.env.PLANNOTATOR_OMP_PLAN_REVIEW = "1";
});
afterEach(() => {
	for (const [i, key] of keys.entries()) {
		if (env[i] === undefined) delete process.env[key];
		else process.env[key] = env[i];
	}
	rmSync(dir, { recursive: true, force: true });
});

async function until(predicate: () => boolean) {
	for (let i = 0; i < 25 && !predicate(); i++) await Bun.sleep(1);
	expect(predicate()).toBe(true);
}

function fixture(options: { ui?: boolean; idle?: boolean; html?: boolean; legacy?: boolean; launch?: Promise<void> } = {}) {
	const request = { reviewId: "native-1", sessionId: "omp-1" };
	let pending: typeof request | undefined;
	let content = PLAN;
	let hidden = false;
	let accept = true;
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const decisions: Array<{ choice: string; input: unknown }> = [];
	const notices: string[] = [];
	const browsers: Array<{ content: string; decision: ReturnType<typeof Promise.withResolvers<PlanReviewDecision>>; signal?: AbortSignal; stopped: boolean }> = [];
	const ctx = {
		hasUI: options.ui ?? true,
		getPendingPlanReview: () => pending,
		ui: { notify: (message: string) => notices.push(message) },
		resolvePlanReview(id: string, choice: string, input: unknown) {
			if (!accept || pending?.reviewId !== id) return false;
			decisions.push({ choice, input });
			finish();
			return true;
		},
		openPlanReview: async () => {
			hidden = false;
			if (!pending) start();
			return true;
		},
		...(options.legacy ? {} : {
			readPlanReviewContent: async () => pending ? content : undefined,
			hidePlanReview: () => { hidden = true; return true; },
		}),
	};
	function start() {
		pending = request;
		handlers.get("plan_review_requested")?.(request, ctx);
	}
	function finish() {
		pending = undefined;
		hidden = false;
		handlers.get("plan_review_resolved")?.(request, ctx);
	}
	registerOmpPlanReview({
		on: (event: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(event, handler),
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, command.handler),
	} as never, {
		isIdlePhase: () => options.idle ?? true,
		hasBrowserHtml: () => options.html ?? true,
		startBrowser: async (_ctx, text, signal) => {
			const decision = Promise.withResolvers<PlanReviewDecision>();
			const browser = { content: text, decision, signal, stopped: false };
			browsers.push(browser);
			await options.launch;
			return {
				url: "http://localhost:21000", reviewId: "browser-1",
				waitForDecision: () => decision.promise,
				stop: () => { browser.stopped = true; },
				onDecision: () => () => undefined,
				updatePlan: () => null,
			};
		},
	});
	return {
		start, finish, browsers, notices, decisions, commands,
		get hidden() { return hidden; },
		get content() { return content; },
		changeContent: (text: string) => { content = text; },
		refuse: () => { accept = false; },
		reopen: () => commands.get("plannotator-plan-review")?.("", ctx),
		switchSession: () => { pending = undefined; handlers.get("session_switch")?.({}, ctx); },
		async show() { start(); await until(() => hidden); },
	};
}

const execution = (planContent: string) => ({ choice: "execute", input: { planContent } });

test("hides the picker and submits exactly the displayed plan once", async () => {
	const f = fixture();
	await f.show();
	const browser = f.browsers[0]!;
	browser.decision.resolve({ approved: true, plan: PLAN });
	await until(() => browser.stopped);
	expect(f.decisions).toEqual([execution(PLAN)]);
});

test("native edits invalidate an older browser decision", async () => {
	const f = fixture();
	await f.show();
	f.changeContent(EDIT);
	f.browsers[0]!.decision.resolve({ approved: true, plan: PLAN + "stale edit" });
	await until(() => f.browsers.length === 2);
	expect(f.decisions).toEqual([]);
	expect(f.browsers[1]!.content).toBe(EDIT);
	f.browsers[1]!.decision.resolve({ approved: true, plan: EDIT });
	await until(() => f.decisions.length === 1);
	expect(f.decisions).toEqual([execution(EDIT)]);
});

test("browser edits require a separate approval without writing the native plan", async () => {
	const f = fixture();
	await f.show();
	f.browsers[0]!.decision.resolve({ approved: true, plan: EDIT });
	await until(() => f.browsers.length === 2);
	expect(f.content).toBe(PLAN);
	expect(f.decisions).toEqual([]);
	expect(f.browsers[1]!.content).toBe(EDIT);
	f.browsers[1]!.decision.resolve({ approved: true, plan: EDIT });
	await until(() => f.decisions.length === 1);
	expect(f.decisions).toEqual([execution(EDIT)]);
});

test.each([true, false])("feedback with approved=%s uses native refine", async approved => {
	const f = fixture();
	await f.show();
	f.browsers[0]!.decision.resolve({ approved, feedback: "  Revise risks.  " });
	await until(() => f.decisions.length === 1);
	expect(f.decisions).toEqual([{ choice: "refine", input: { feedback: "Revise risks." } }]);
});

test.each([{ approved: false }, { approved: true, plan: PLAN }])("Close or host refusal restores the same picker", async decision => {
	const f = fixture();
	await f.show();
	f.refuse();
	f.browsers[0]!.decision.resolve(decision);
	await until(() => !f.hidden);
	expect(f.decisions).toEqual([]);
	await f.reopen();
	await until(() => f.hidden);
	expect(f.browsers).toHaveLength(2);
});

test("failed browser launch leaves the picker usable", async () => {
	const launch = Promise.withResolvers<void>();
	const f = fixture({ launch: launch.promise });
	f.start();
	await until(() => f.browsers.length === 1);
	expect(f.hidden).toBe(false);
	launch.reject(new Error("port occupied"));
	await until(() => f.notices.some(n => n.includes("port occupied")));
	expect(f.hidden).toBe(false);
});

test("restores the picker when browser HTML disappears before revision reopen", async () => {
	const options = { html: true };
	const f = fixture(options);
	await f.show();
	options.html = false;
	f.browsers[0]!.decision.resolve({ approved: true, plan: EDIT });
	await until(() => f.browsers[0]!.stopped);
	expect(f.browsers).toHaveLength(1);
	expect(f.decisions).toEqual([]);
	expect(f.hidden).toBe(false);
});

test("restores the picker when native review availability changes during replacement startup", async () => {
	const options: { idle: boolean; launch?: Promise<void> } = { idle: true };
	const f = fixture(options);
	await f.show();
	const launch = Promise.withResolvers<void>();
	options.launch = launch.promise;
	await f.reopen();
	await until(() => f.browsers.length === 2);
	options.idle = false;
	launch.resolve();
	await until(() => f.browsers[1]!.stopped);
	expect(f.browsers[0]!.stopped).toBe(true);
	expect(f.decisions).toEqual([]);
	expect(f.hidden).toBe(false);
});

test("switching sessions cancels an in-flight browser launch", async () => {
	const launch = Promise.withResolvers<void>();
	const f = fixture({ launch: launch.promise });
	f.start();
	await until(() => f.browsers.length === 1);
	f.switchSession();
	expect(f.browsers[0]!.signal?.aborted).toBe(true);
	launch.resolve();
	await until(() => f.browsers[0]!.stopped);
	expect(f.decisions).toEqual([]);
});

test.each(["reopen", "finish", "switchSession"] as const)("late browser decisions after %s cannot approve", async action => {
	const f = fixture();
	await f.show();
	await f[action]();
	const old = f.browsers[0]!;
	old.decision.resolve({ approved: true, plan: EDIT });
	await old.decision.promise;
	expect(old.stopped).toBe(true);
	expect(f.decisions).toEqual([]);
	expect(f.content).toBe(PLAN);
});

test.each([{ ui: false }, { idle: false }, { html: false }, { legacy: true }])("leaves the native picker alone without prerequisites (%o)", options => {
	const f = fixture(options);
	f.start();
	expect(f.browsers).toEqual([]);
	expect(f.hidden).toBe(false);
});

test("disabling the bridge does not add its command", () => {
	process.env.PLANNOTATOR_OMP_PLAN_REVIEW = "0";
	const f = fixture();
	f.start();
	expect(f.commands.has("plannotator-plan-review")).toBe(false);
	expect(f.browsers).toEqual([]);
});
