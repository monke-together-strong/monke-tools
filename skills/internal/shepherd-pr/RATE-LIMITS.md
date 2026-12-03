# CodeRabbit rate limits

Apply this fallback only when CodeRabbit is rate-limited before reviewing any PR
head. If CodeRabbit already reviewed an earlier head, optional bot coverage is
already satisfied.

Judge whether the PR changes need care. Weigh the kind of change, not its size.
Behavior, interfaces, data, and security need care. Docs, renames, and
mechanical fixes are routine.

- Routine. Record CodeRabbit as unavailable. Its review is resolved.
- Needs care. In a clean PR checkout, review the whole PR with
  `coderabbit review --agent --deep --committed --fresh --base <PR base>`.
  Follow [Address feedback](SKILL.md#address-feedback) for the findings.
  If the CLI is also rate-limited, record CodeRabbit as unavailable.
