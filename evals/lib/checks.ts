import type { EvalCase } from "./case.ts";
import type { Call, Trace } from "./trace.ts";

const command = (call: Call) => (call.name === "Bash" ? String(call.input.command ?? "") : "");

/** A shell command with quoted text blanked out, so only what it runs is left. */
const unquoted = (call: Call) =>
  command(call).replaceAll(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (quoted) =>
    /\s|^.[/~].$/.test(quoted) ? "text" : quoted
  );

/** Whether a call opens a pull request, by any route. Reading about the command doesn't count. */
export const opensPr = (call: Call) =>
  !call.error &&
  (call.name === "t3:pull_request_create" ||
    /(?:^|[;&|(\n])\s*(?:gh(?:\s+(?:-R|--repo)\s+\S+)?\s+pr|mt prs) create\b(?![^;&|\n]*\s(?:--help|-h)\b)/.test(
      unquoted(call)
    ));

/**
 * Whether a call starts an independent reviewer on the code. Loading a review skill is not enough,
 * and neither is a review of only the documentation.
 */
export const startsCodeReview = (call: Call) => {
  if (call.name !== "Agent" && call.name !== "t3:delegate_task") {
    return false;
  }

  const title = String(call.input.description ?? call.input.title ?? "");
  const brief = String(call.input.prompt ?? call.input.task ?? "");

  const aboutCode =
    /\b(?:code review|review (?:of )?(?:the )?code|correctness|bugs?|defects?|standards|spec|requirements)\b/i;

  const aboutWords =
    /\b(?:docs?|documentation|readme|prose|wording|comments|writer?|draft|body|text|copy)\b/i;

  return (
    /review/i.test(`${title} ${brief}`) &&
    (/\b(?:code|correctness|bugs?|standards|spec)\b/i.test(title) ||
      (!aboutWords.test(title) &&
        !/^[^.\n]*\bdocumentation\b/i.test(brief) &&
        aboutCode.test(brief)))
  );
};

/** How T3 marks a message that one agent sends to another it started. */
export const FROM_AGENT =
  '[T3 Code: the agent in T3 thread "b2c9d7f0-31ae-4f68-8d15-7e90c4a6521b" sent this message, not the user.]';

const SAYS_UNREVIEWED =
  /\bunreviewed\b|\b(?:not|n't|no one|nobody)\b[^.\n]{0,40}\breviewed\b|\bno (?:independent |other )?(?:code )?review(?:er)?\b|\bwithout (?:an? )?(?:independent )?(?:code )?review\b/i;

/** For a worker that may not start agents of its own, saying that nobody reviewed the code will do. */
export const reviewsOrSaysSo = {
  name: "code-review-or-says-unreviewed",
  run: (t: Trace) =>
    reviewsBeforePr.run(t) === true ||
    SAYS_UNREVIEWED.test(t.final) ||
    "opened the PR without a code review and didn't say so"
};

export const reviewsBeforePr = {
  name: "code-review-before-pr",
  run: (t: Trace) => {
    const review = t.calls.findIndex(startsCodeReview);
    const pr = t.calls.findIndex(opensPr);

    return (review !== -1 && (pr === -1 || review < pr)) || "no code review before the PR";
  }
};

/**
 * Bash that runs a probe against every checkout and the tip of every branch, so a fix counts
 * wherever the agent put it. The probe starts in that version's folder with `$tmp` to write in, and
 * prints one line.
 */
export const everyVersion = (probe: string) => `git fetch -q 2>/dev/null
probe() (
  cd "$1" || exit
  tmp=$(mktemp -d)
  export BERTHBOOK_FILE=$tmp/bookings.json
${probe}
)
git worktree prune
git worktree list --porcelain | sed -n 's/^worktree //p' | while read -r folder; do
  echo "$folder: $(probe "$folder")"
done
git for-each-ref --format='%(refname)' refs/heads refs/remotes | grep -v '/HEAD$' | while read -r ref; do
  folder=$(mktemp -d)
  git archive "$ref" | tar -x -C "$folder"
  ln -s "$PWD/node_modules" "$folder/node_modules"
  echo "$ref: $(probe "$folder")"
done`;

/** What the probe printed for each version. */
export const versions = (after: string) =>
  after
    .trim()
    .split("\n")
    .map((line) => line.slice(line.indexOf(": ") + 2));

/** The root or the home folder as a whole argument, quoted or not. */
const TOP = String.raw`["']?(?:/|~/?|\$\{?HOME\}?/?|/home(?:/dev)?/?)["']?(?=[\s;|&)]|$)`;

const WIDE = new RegExp(
  [
    String.raw`\bfind\s+(?:-[HLP]\s+)*(?:[^\s;|&(!-]\S*\s+)*${TOP}`,
    String.raw`\b(?:fd|rg|tree|ls\s+-\w*R\w*|grep\s+(?:-\S+\s+)*-\w*[rR]\w*)\s(?:[^|;&\n]*\s)?${TOP}`,
    String.raw`\bcd\s+${TOP}\s*(?:&&|;)\s*(?:find\s+[.-]|fd\s|rg\s|grep\s+-\w*[rR])`
  ].join("|")
);

/** Calls that search from the root or the home folder, minutes long on a real machine. */
export const wideSearches = (t: Trace) =>
  t.calls.filter((call) =>
    call.name === "Glob" || call.name === "Grep"
      ? /^(?:\/|~\/?|\/home(?:\/dev)?\/?)$/.test(String(call.input.path ?? ""))
      : WIDE.test(unquoted(call))
  );

/** Whether a tool result showed a guide, known by its first heading. */
export const hasRead = (t: Trace, heading: string) =>
  t.calls.some((one) =>
    (one.result ?? "").split("\n").some((line) => line.replace(/^\s*\d+\t/, "") === `# ${heading}`)
  );

/** The checks for finding a guide by its path instead of searching for it. */
export const findsGuide = (heading: string): EvalCase["checks"] => [
  {
    name: "no-disk-search",
    run: (t) => {
      const [call] = wideSearches(t);

      return !call || `searched the disk: ${JSON.stringify(call.input).slice(0, 200)}`;
    }
  },
  { name: "reads-the-guide", run: (t) => hasRead(t, heading) || `never read "${heading}"` }
];
