import { createHash } from "node:crypto";

export type ReviewSnapshot =
  | { kind: "vcs"; sha256: string; diffType: string; verified: "source" }
  | { kind: "patch"; sha256: string; verified: "bytes" }
  | { kind: "pr"; headSha: string; verified: "head" };

type ReviewSnapshotSource =
  | { kind: "vcs"; patch: string; diffType: string; recompute: () => Promise<string | null | undefined> }
  | { kind: "patch"; patch: string; sha256?: string }
  | { kind: "pr"; headSha: string };

export const SNAPSHOT_STALE = {
  reason: "snapshot-stale",
  error: "The changes moved since this review loaded. Refresh to review the current diff before approving.",
} as const;
export const SNAPSHOT_UNVERIFIED = {
  reason: "snapshot-unverified",
  error: "The source diff could not be verified. Resolve any diff errors, then refresh before approving.",
} as const;
export const DECISION_IN_PROGRESS = { reason: "decision-in-progress" } as const;

/** Use the upstream display encoding; keep the original bytes for the receipt. */
export function decodeStaticReviewPatch(bytes: Uint8Array): string {
  let patch: string;
  try {
    patch = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Static patch review requires valid UTF-8.");
  }
  if (!patch.trim()) throw new Error("Static patch review requires non-empty unified-diff content.");
  return patch;
}

export function reviewPatchSha256(patch: string | Uint8Array): string {
  return createHash("sha256").update(patch).digest("hex");
}

export function withReviewedSnapshot(text: string, snapshot?: ReviewSnapshot): string {
  if (!snapshot) return text;
  const id = snapshot.kind === "pr" ? snapshot.headSha : snapshot.sha256;
  const line = `Reviewed snapshot: ${snapshot.kind} ${id} (verified: ${snapshot.verified})`;
  return text ? `${text}\n\n${line}` : line;
}

/** Keeps the current served identity and settles approved decisions within the same lock as verification. */
export function createReviewApproval(currentId: () => string, isDecided: () => boolean) {
  let served: { id: string; snapshot: ReviewSnapshot; recompute?: () => Promise<string | null | undefined> } | undefined;
  let decisionInFlight = false;

  return {
    isInProgress: () => decisionInFlight,
    serve(source: () => ReviewSnapshotSource): string {
      const id = currentId();
      if (served?.id === id) return id;
      const view = source();
      if (view.kind === "vcs") {
        served = {
          id,
          snapshot: { kind: "vcs", sha256: reviewPatchSha256(view.patch), diffType: view.diffType, verified: "source" },
          recompute: view.recompute,
        };
      } else {
        const snapshot: ReviewSnapshot = view.kind === "pr"
          ? { kind: "pr", headSha: view.headSha, verified: "head" }
          : { kind: "patch", sha256: view.sha256 ?? reviewPatchSha256(view.patch), verified: "bytes" };
        served = { id, snapshot };
      }
      return id;
    },
    async approve(
      id: unknown,
      ready: () => Promise<boolean>,
      settle: (snapshot: ReviewSnapshot) => void,
    ): Promise<"stale" | "unverified" | "decided" | "in-progress" | "refused" | undefined> {
      if (decisionInFlight) return "in-progress";
      const view = served;
      if (!view || id !== view.id || id !== currentId()) return "stale";
      decisionInFlight = true;
      try {
        const canDeliver = await ready();
        if (isDecided()) return "decided";
        if (!canDeliver) return "refused";
        if (id !== currentId()) return "stale";
        if (view.recompute && view.snapshot.kind === "vcs") {
          let patch: string | null | undefined;
          try { patch = await view.recompute(); } catch { patch = null; }
          if (isDecided()) return "decided";
          if (id !== currentId() || patch === null) return "stale";
          if (patch === undefined) return "unverified";
          if (reviewPatchSha256(patch) !== view.snapshot.sha256) return "stale";
        }
        settle(view.snapshot);
      } finally {
        decisionInFlight = false;
      }
    },
  };
}
