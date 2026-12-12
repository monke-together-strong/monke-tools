import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { decideCleanupEligibility } from "../src/cleanup-eligibility.ts";
import { AuditEvidenceSchema } from "./cleanup-audit-fixtures.ts";
import auditCases from "./fixtures/cleanup-eligibility-audit.json";

// Keep one example per local blocker, ancestry and PR match pattern from 0d9cd37.
// These anonymized cases come from an independent Git and GitHub audit.
// The fixture preserves identifier equality, which the eligibility decision uses.
const AuditCaseSchema = z.object({
  expected: z.boolean(),
  id: z.string(),
  snapshot: AuditEvidenceSchema
});

describe("independently labeled local worktree inventory, 2026-09-06", () => {
  it.each(z.array(AuditCaseSchema).parse(auditCases))(
    "returns $expected for worktree $id",
    ({ expected, snapshot }) => {
      expect(decideCleanupEligibility(snapshot).eligible).toBe(expected);
    }
  );
});
