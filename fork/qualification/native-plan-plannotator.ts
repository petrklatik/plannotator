import type { ExtensionAPI, ExtensionContext, PlanReviewRequestedEvent } from "@oh-my-pi/pi-coding-agent";

export default function nativePlanReview(pi: ExtensionAPI) {
	let pending: { draft: PlanReviewRequestedEvent; ctx: ExtensionContext; browserId?: string } | undefined;

	pi.registerCommand("plannotator-plan-review", {
		description: "Open native Plan review with Plannotator",
		handler: async (_args, ctx) => {
			if (!(await ctx.openPlanReview())) {
				ctx.ui.notify("Plan review needs an idle session in Plan mode with a non-empty draft.", "warning");
				return;
			}
			const draft = ctx.getPendingPlanReview();
			if (draft) reviewInBrowser(draft, ctx);
		},
	});

	pi.events.on("plannotator:review-result", data => {
		const review = pending;
		if (!review?.browserId || !data || typeof data !== "object" || !("reviewId" in data) || data.reviewId !== review.browserId) return;
		if (!("approved" in data) || typeof data.approved !== "boolean") return;
		const feedback = "feedback" in data && typeof data.feedback === "string" && data.feedback.trim() ? data.feedback : undefined;
		if (!data.approved && !feedback) return;
		if (review.ctx.getPendingPlanReview()?.reviewId !== review.draft.reviewId) return;
		pending = undefined;

		const accepted = feedback
			? review.ctx.resolvePlanReview(review.draft.reviewId, "refine", { feedback })
			: review.ctx.resolvePlanReview(review.draft.reviewId, "keep");
		if (!accepted) {
			review.ctx.ui.notify(
				feedback
					? "OMP did not accept the browser decision. Check the native plan review."
					: "OMP could not approve while keeping context. No execution started. Reopen browser review when the plan is current and the Work context fits.",
				"warning",
			);
		}
	});

	pi.on("plan_review_requested", (draft, ctx) => {
		if (ctx.getPendingPlanReview()?.reviewId === draft.reviewId) reviewInBrowser(draft, ctx);
	});

	function reviewInBrowser(event: PlanReviewRequestedEvent, ctx: ExtensionContext) {
		if (pending?.draft.reviewId === event.reviewId) return;
		const previous = pending;
		const review: NonNullable<typeof pending> = { draft: event, ctx };
		pending = review;
		const openBrowser = () => pi.events.emit("plannotator:request", {
			requestId: event.reviewId,
			action: "plan-review",
			payload: { planContent: event.planContent },
			respond(result: { status: string; result?: { reviewId: string }; error?: string }) {
				if (pending !== review) return;
				if (result.status === "handled" && result.result) review.browserId = result.result.reviewId;
				else {
					pending = undefined;
					ctx.ui.notify(result.error ?? "Plannotator plan review is unavailable; native review is still open.", "warning");
				}
			},
		});
		if (!previous?.browserId || previous.draft.sessionId !== event.sessionId ||
			previous.draft.planFilePath !== event.planFilePath || previous.draft.planContent !== event.planContent) {
			openBrowser();
			return;
		}

		// Reopening the same draft can recover feedback; an earlier approval never carries over.
		pi.events.emit("plannotator:request", {
			requestId: event.reviewId,
			action: "review-status",
			payload: { reviewId: previous.browserId },
			respond(response: { status: string; result?: { status: string; approved?: boolean; feedback?: string } }) {
				if (pending !== review || ctx.getPendingPlanReview()?.reviewId !== event.reviewId) return;
				const result = response.result;
				if (response.status === "handled" && result?.status === "completed" &&
					result.approved === false && result.feedback?.trim() &&
					ctx.resolvePlanReview(event.reviewId, "refine", { feedback: result.feedback })) {
					pending = undefined;
					return;
				}
				openBrowser();
			},
		});
	}

	pi.on("plan_review_resolved", event => {
		if (event.choice !== undefined && pending?.draft.reviewId === event.reviewId) pending = undefined;
	});
}
