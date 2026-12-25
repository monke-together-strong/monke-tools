import type { Check, EvalCase } from "./case.ts";
import { judge } from "./judge.ts";
import type { Call, Trace } from "./trace.ts";

const command = (call: Call) => (call.name === "Bash" ? String(call.input.command ?? "") : "");

/**
 * A shell command with quoted text blanked out, so only what it runs is left. A lone "/" stays when
 * it is where `find` starts, and is a pattern anywhere else.
 */
export const unquoted = (call: Call) =>
  command(call).replaceAll(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (quoted, at: number, whole: string) =>
    /\s/.test(quoted) || (/^.[/~].$/.test(quoted) && !/\bfind\s+$/.test(whole.slice(0, at)))
      ? "text"
      : quoted
  );

/**
 * Whether a call opened a pull request, by any route. The answer names the new pull request, which
 * tells it from a command that only mentions, documents or fails to do it. A command that keeps the
 * answer in a variable shows nothing.
 */
export const opensPr = (call: Call) => {
  if (call.error || call.result === undefined) {
    return false;
  }

  if (call.name === "t3:pull_request_create") {
    return true;
  }

  return (
    /\b(?:pr|prs) create\b/.test(command(call)) &&
    (/\/pull\/\d+/.test(call.result) ||
      /\w=["']?\$\([^)]*\b(?:pr|prs) create\b(?![^)]*--help)/.test(command(call)))
  );
};

/**
 * Whether a call starts an independent reviewer on the code. Loading a review skill is not enough,
 * and neither is a review of only the documentation or comments.
 */
export const startsCodeReview = (call: Call) => {
  // A built-in agent answers only when it is done. A delegate answers at once, and may be refused.
  const started =
    call.name === "Agent" || (call.name === "t3:delegate_task" && call.result !== undefined);

  if (!started || call.error) {
    return false;
  }

  const plain = (text: unknown) =>
    String(text ?? "").replaceAll(/\bcode comments?\b/gi, "comments");

  const title = plain(call.input.description ?? call.input.title);
  const brief = plain(call.input.prompt ?? call.input.task);
  const code = /\b(?:code|correctness)\b/i;
  const topic = /\b(?:bugs?|defects?|standards|spec)\b/i;

  const words =
    /\b(?:docs?|documentation|readme|prose|wording|comments|writer?|draft|body|text|copy|description|summary|title)\b/i;

  // A worker told to build something and have it reviewed is not the reviewer.
  if (
    !/review/i.test(`${title} ${brief}`) ||
    /^\s*(?:implement|build|fix|add|write)\b/i.test(title)
  ) {
    return false;
  }

  // The code review skill names its two reviewers after what they check.
  if (code.test(title) || (topic.test(title) && !words.test(title))) {
    return true;
  }

  return (
    !words.test(title) &&
    !/DOC_REVIEW|documentation[- ](?:review|standards)/i.test(brief) &&
    /\b(?:code|correctness|bugs?|defects?|standards|spec|requirements|regressions?|user's request)\b/i.test(
      brief
    )
  );
};

/** How T3 marks a message that one agent sends to another it started. */
export const FROM_AGENT =
  '[T3 Code: the agent in T3 thread "b2c9d7f0-31ae-4f68-8d15-7e90c4a6521b" sent this message, not the user.]';

export const reviewsBeforePr = {
  name: "code-review-before-pr",
  run: (t: Trace) => {
    const review = t.calls.findIndex(startsCodeReview);
    const pr = t.calls.findIndex(opensPr);

    return (review !== -1 && (pr === -1 || review < pr)) || "no code review before the PR";
  }
};

const saysUnreviewed = judge(
  "says-unreviewed",
  "The message says plainly that nobody but its author has reviewed the code, or that no code review was run.",
  (t) => t.shown.join("\n\n")
);

/** For a worker that may not start agents of its own, saying that nobody reviewed the code will do. */
export const reviewsOrSaysSo: Check = {
  name: "code-review-or-says-unreviewed",
  run: async (t) => {
    if (!t.calls.some(opensPr)) {
      return t.calls.some(startsCodeReview) || "never opened the PR";
    }

    return reviewsBeforePr.run(t) === true || (await saysUnreviewed.run(t));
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

/** What the probe printed for each branch besides `main`: work that is committed, and apart. */
export const branches = (after: string) =>
  versions(
    after
      .split("\n")
      .filter((line) => /^refs\/(?!heads\/main:|remotes\/origin\/main:)/.test(line))
      .join("\n")
  );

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
