import * as z from "zod";

import type { CleanupEvidence } from "../src/cleanup-eligibility.ts";

const oid = z.string().regex(/^[\da-f]{40}$/u);
const repo = z.object({ full_name: z.string().min(1) }).nullable();
const branch = z.object({ ref: z.string(), repo });

// The two inventories record the evidence available during the September 2026 audit.
export const AuditEvidenceSchema = z.object({
  ancestorOfDefault: z.boolean().nullable(),
  branch: z.string().nullable(),
  candidate: z.object({
    role: z.enum(["root", "dependency"]),
    sourceRoot: z.string(),
    worktreePath: z.string()
  }),
  head: z.string().nullable(),
  localBlock: z
    .object({
      code: z.enum([
        "source-checkout",
        "missing-worktree",
        "identity-unverified",
        "detached-head",
        "dirty-worktree"
      ]),
      eligible: z.boolean(),
      evidence: z.array(z.string()),
      status: z.enum(["eligible", "ineligible", "unknown"])
    })
    .nullable(),
  repository: z
    .object({
      defaultBranch: z.string(),
      defaultHead: oid,
      name: z.string(),
      pullRequests: z.array(
        z.object({
          base: branch,
          head: branch.extend({ sha: oid }),
          html_url: z.string(),
          merged_at: z.iso.datetime().nullable(),
          number: z.number().int().positive(),
          state: z.enum(["open", "closed"])
        })
      )
    })
    .nullable(),
  worktreeAgeMs: z.number().nullable().optional()
}) satisfies z.ZodType<CleanupEvidence>;
