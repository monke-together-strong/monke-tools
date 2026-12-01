import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { decideSessionCleanupEligibility } from "../src/session-cleanup-eligibility.ts";
import type { SessionCleanupEvidence } from "../src/session-cleanup-eligibility.ts";
import { AuditEvidenceSchema } from "./cleanup-audit-fixtures.ts";
import cases from "./fixtures/session-cleanup-eligibility-audit.json";

const SnapshotSchema = z.object({
  blockers: z.array(
    z.enum([
      "invalid-state",
      "invalid-state-overlap",
      "ownership-conflict",
      "member-identity-unverified",
      "source-missing",
      "held",
      "operation-lock-present",
      "state-changed-during-inspection",
      "member-changed-during-inspection"
    ])
  ),
  filePath: z.string(),
  members: z.array(
    z.object({
      evidence: AuditEvidenceSchema.extend({
        candidate: AuditEvidenceSchema.shape.candidate.partial({ role: true })
      }).nullable(),
      mode: z.enum(["live", "gone", "stale", "unverified"]),
      sourceRoot: z.string(),
      worktreePath: z.string()
    })
  ),
  rootSourceRoot: z.string().nullable(),
  session: z.string().nullable()
}) satisfies z.ZodType<SessionCleanupEvidence>;

// An independent ownership audit supplied the expected decisions.
// The anonymized fixture preserves which repos and worktrees belong to each Session.
const inventory = z
  .array(z.object({ expected: z.boolean(), id: z.string(), snapshot: SnapshotSchema }))
  .parse(cases);

describe("local whole-Session evidence, 2026-09-06", () => {
  it.each(inventory)("returns $expected for Session $id", ({ expected, snapshot }) => {
    expect(decideSessionCleanupEligibility(snapshot).eligible).toBe(expected);
  });
});
