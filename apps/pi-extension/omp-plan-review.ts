import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isBrowserSessionStoppedError } from "./browser-session-error.ts";
import { loadConfig, resolveOmpPlanReview } from "./generated/config.ts";
import { launchFailureText } from "./package-version.ts";
import type { PlanReviewBrowserSession, PlanReviewDecision } from "./plannotator-browser.ts";
import type { startPlanReviewBrowserSession } from "./plannotator-events.ts";

// Pi's SDK does not declare these OMP-only native review controls.
interface NativePlanRequest {
	reviewId: string;
	sessionId: string;
}

interface NativePlanContext extends ExtensionContext {
	getPendingPlanReview?: () => NativePlanRequest | undefined;
	openPlanReview?: () => Promise<boolean>;
	resolvePlanReview?: (id: string, choice: "execute" | "refine", input: { planContent: string } | { feedback: string }) => boolean;
	hidePlanReview?: (id: string, status: string) => boolean;
	readPlanReviewContent?: (id: string) => Promise<string | undefined>;
}

interface NativePlanHooks {
	on(event: "plan_review_requested" | "plan_review_resolved", handler: (request: NativePlanRequest, ctx: NativePlanContext) => void): void;
}

interface BrowserReview {
	request: NativePlanRequest;
	controller: AbortController;
	browser?: PlanReviewBrowserSession;
}

export function registerOmpPlanReview(pi: ExtensionAPI, options: {
	isIdlePhase: () => boolean;
	hasBrowserHtml: () => boolean;
	startBrowser: typeof startPlanReviewBrowserSession;
}): void {
	if (!resolveOmpPlanReview(loadConfig(), process.env)) return;
	const omp = pi as ExtensionAPI & NativePlanHooks;
	let current: BrowserReview | undefined;

	function close(review = current): void {
		if (!review) return;
		if (current === review) current = undefined;
		const browser = review.browser;
		if (!browser) {
			review.controller.abort();
			return;
		}
		try {
			try { browser.closeKeepingDraft?.(); }
			finally { browser.stop(); }
		} catch (error) {
			console.error(launchFailureText("Could not close Plannotator plan review", error));
		}
	}

	function pending(ctx: NativePlanContext, request: NativePlanRequest): boolean {
		const active = ctx.getPendingPlanReview?.();
		return active?.reviewId === request.reviewId && active.sessionId === request.sessionId;
	}

	function available(ctx: NativePlanContext): boolean {
		return ctx.hasUI && options.isIdlePhase() && options.hasBrowserHtml()
			&& !!(ctx.getPendingPlanReview && ctx.openPlanReview && ctx.resolvePlanReview && ctx.hidePlanReview && ctx.readPlanReviewContent);
	}

	const unavailable = "Plannotator plan review is unavailable here; review it in the terminal.";

	async function restore(ctx: NativePlanContext, request: NativePlanRequest, message: string, level: "info" | "warning") {
		if (!pending(ctx, request)) return;
		await ctx.openPlanReview?.();
		ctx.ui.notify(message, level);
	}

	async function open(request: NativePlanRequest, ctx: NativePlanContext, revision?: { source: string; shown: string }): Promise<void> {
		if (!pending(ctx, request) || current?.request.reviewId === request.reviewId) return;
		if (!available(ctx)) {
			if (revision) await restore(ctx, request, unavailable, "warning");
			return;
		}
		close();
		const review: BrowserReview = { request, controller: new AbortController() };
		current = review;
		try {
			const source = revision?.source ?? await ctx.readPlanReviewContent?.(request.reviewId);
			if (current !== review) return;
			if (!source?.trim() || !pending(ctx, request)) {
				close(review);
				await restore(ctx, request, "Could not read the native plan. Review it in the terminal.", "warning");
				return;
			}
			const shown = revision?.shown ?? source;
			const browser = await options.startBrowser(ctx, shown, review.controller.signal, { planRevisions: true });
			review.browser = browser;
			if (current !== review || !pending(ctx, request)) { close(review); return; }
			if (!available(ctx) || !ctx.hidePlanReview?.(request.reviewId, "Plan review open in Plannotator")) {
				close(review);
				await restore(ctx, request, unavailable, "warning");
				return;
			}
			const decision = await browser.waitForDecision();
			if (current !== review) return;
			if (!pending(ctx, request)) {
				close(review);
				return;
			}
			await answer(ctx, review, decision, source, shown);
		} catch (error) {
			if (current !== review) return;
			close(review);
			const stopped = isBrowserSessionStoppedError(error);
			await restore(ctx, request, stopped ? closedMessage : launchFailureText("Plannotator plan review failed", error), stopped ? "info" : "warning");
		}
	}

	const closedMessage = "Browser review closed without a decision. /plannotator-plan-review reopens it; /plan-review reviews in the terminal.";

	async function answer(ctx: NativePlanContext, review: BrowserReview, decision: PlanReviewDecision, source: string, shown: string) {
		const { request } = review;
		if (!available(ctx)) {
			close(review);
			await restore(ctx, request, unavailable, "warning");
			return;
		}
		const feedback = decision.feedback?.trim();
		if (!feedback && !decision.approved) {
			close(review);
			await restore(ctx, request, closedMessage, "info");
			return;
		}
		if (!feedback) {
			const latest = await ctx.readPlanReviewContent?.(request.reviewId);
			if (current !== review) return;
			if (!pending(ctx, request)) { close(review); return; }
			if (!available(ctx)) {
				close(review);
				await restore(ctx, request, unavailable, "warning");
				return;
			}
			const edited = decision.plan ?? shown;
			if (!latest?.trim() || !edited.trim()) {
				close(review);
				await restore(ctx, request, "A blank or missing plan cannot be approved.", "warning");
				return;
			}
			if (latest !== source || edited !== shown) {
				close(review);
				const changed = latest !== source;
				ctx.ui.notify(changed ? "Native plan changed; reopened with the current plan." : "Review and approve the edited plan to use it.", changed ? "warning" : "info");
				void open(request, ctx, { source: latest, shown: changed ? latest : edited });
				return;
			}
		}
		const accepted = feedback
			? ctx.resolvePlanReview?.(request.reviewId, "refine", { feedback })
			: ctx.resolvePlanReview?.(request.reviewId, "execute", { planContent: shown });
		close(review);
		if (!accepted) await restore(ctx, request, "OMP did not accept the browser decision; review it in the terminal.", "warning");
	}

	omp.on("plan_review_requested", (request, ctx) => { void open(request, ctx); });
	omp.on("plan_review_resolved", (request) => {
		const review = current;
		if (review?.request.reviewId === request.reviewId && review.request.sessionId === request.sessionId) close(review);
	});
	pi.on("session_shutdown", () => { close(); });
	pi.on("session_switch" as "session_start", () => { close(); });

	pi.registerCommand("plannotator-plan-review", {
		description: "Open the native OMP plan review in Plannotator",
		handler: async (_args, context) => {
			const ctx = context as NativePlanContext;
			const request = ctx.getPendingPlanReview?.();
			if (!available(ctx)) {
				if (request && current?.request.reviewId === request.reviewId && current.request.sessionId === request.sessionId) {
					close();
					await restore(ctx, request, unavailable, "warning");
				} else {
					ctx.ui.notify(unavailable, "warning");
				}
				return;
			}
			if (request) {
				close();
				void open(request, ctx);
			} else if (!await ctx.openPlanReview?.()) {
				ctx.ui.notify("Plan review needs an idle session in Plan mode with a non-empty plan.", "warning");
			}
		},
	});
}
