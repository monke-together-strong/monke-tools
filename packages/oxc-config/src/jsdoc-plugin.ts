import { createRequire } from "node:module";

import type upstreamPlugin from "eslint-plugin-jsdoc";

type UpstreamRule = NonNullable<typeof upstreamPlugin.rules>[string];

type UpstreamContext = Parameters<UpstreamRule["create"]>[0];

interface RuleContext extends UpstreamContext {
  readonly sourceCode: UpstreamContext["sourceCode"] & {
    readonly getAllComments: () => readonly { readonly value: string }[];
  };
}

type Visitor = ReturnType<UpstreamRule["create"]>;

interface AstNode {
  readonly type: string;
}

/** A comment node. Upstream also accepts the comment as a string, which has no `value`. */
interface CommentInput {
  readonly value?: string;
}

interface ParsedComment {
  readonly tags: readonly { readonly tag: string }[];
}

interface CommentParser {
  readonly parseComment: (comment: CommentInput, indent?: string) => ParsedComment;
}

const localRequire = createRequire(import.meta.url);
const requirePlugin: (id: "eslint-plugin-jsdoc") => typeof upstreamPlugin = localRequire;

const requireParser: (id: "@es-joy/jsdoccomment") => CommentParser = createRequire(
  localRequire.resolve("eslint-plugin-jsdoc")
);

// Upstream's CommonJS build looks up `parseComment` on every call, so it can be replaced below.
const upstream = requirePlugin("eslint-plugin-jsdoc");
const upstreamRule = upstream.rules?.["no-undefined-types"];

if (!upstreamRule) {
  throw new Error("eslint-plugin-jsdoc no longer provides no-undefined-types.");
}

const commentParser = requireParser("@es-joy/jsdoccomment");
const { parseComment } = commentParser;

/** Comments parsed so far in the current file. Set only while `no-undefined-types` runs. */
let parsedComments: Map<string, ParsedComment> | undefined;

/**
 * For each JSDoc block, upstream parses every JSDoc comment in the file twice. Parse each one once.
 *
 * The key is the comment text because Oxlint reuses comment objects between files. Other rules get
 * the original parser because their fixers edit the parsed comment.
 */
function parseCommentOnce(comment: CommentInput, indent = "") {
  if (!parsedComments || comment.value === undefined || indent !== "") {
    return parseComment(comment, indent);
  }

  const parsed = parsedComments.get(comment.value) ?? parseComment(comment);

  parsedComments.set(comment.value, parsed);

  return parsed;
}

// If a later release makes this export read-only, `Reflect.set` leaves linting slow but correct.
Reflect.set(commentParser, "parseComment", parseCommentOnce);

function withParsedComments(visitor: Visitor): Visitor {
  const fileComments = new Map<string, ParsedComment>();

  return Object.fromEntries(
    Object.entries(visitor).map(([selector, handler]) => [
      selector,
      (node: AstNode) => {
        parsedComments = fileComments;

        try {
          handler?.(node);
        } finally {
          parsedComments = undefined;
        }
      }
    ])
  );
}

/**
 * Upstream looks up the JSDoc comment of every AST node, but reports only names inside JSDoc tags
 * and inline links. Skip the walk in files where no JSDoc comment contains `@`.
 */
const noUndefinedTypes = {
  create(context: RuleContext) {
    // Creating the visitor also reports invalid `structuredTags` settings, so do it before skipping.
    const visitor = upstreamRule.create(context);

    // `checkUsedTypedefs` also reads line comments such as `//* @typedef`, so accept any comment type.
    const mayHaveTag = context.sourceCode
      .getAllComments()
      .some(({ value }) => value.startsWith("*") && value.includes("@"));

    return mayHaveTag ? withParsedComments(visitor) : {};
  },
  // Copy only `meta`: Oxlint would run an inherited `createOnce` instead of this `create`.
  meta: upstreamRule.meta
};

const jsdocPlugin = {
  ...upstream,
  rules: { ...upstream.rules, "no-undefined-types": noUndefinedTypes }
};

export default jsdocPlugin;
