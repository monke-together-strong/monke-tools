import upstream from "eslint-plugin-jsdoc";

type UpstreamRule = NonNullable<typeof upstream.rules>[string];

type UpstreamContext = Parameters<UpstreamRule["create"]>[0];

interface RuleContext extends UpstreamContext {
  readonly sourceCode: UpstreamContext["sourceCode"] & {
    readonly getAllComments: () => readonly { readonly type: string; readonly value: string }[];
  };
}

const upstreamRule = upstream.rules?.["no-undefined-types"];

if (!upstreamRule) {
  throw new Error("eslint-plugin-jsdoc no longer provides no-undefined-types.");
}

/**
 * Upstream looks up the JSDoc comment of every AST node, but reports only names inside JSDoc tags
 * and inline links. Skip the walk in files where no JSDoc comment has one.
 */
const noUndefinedTypes = {
  ...upstreamRule,
  create(context: RuleContext) {
    // Creating the visitor also reports invalid `settings.jsdoc`, so do it before skipping.
    const visitor = upstreamRule.create(context);

    const hasTag = context.sourceCode
      .getAllComments()
      .some(({ type, value }) => type === "Block" && value.startsWith("*") && value.includes("@"));

    return hasTag ? visitor : {};
  }
};

const jsdocPlugin = {
  ...upstream,
  rules: { ...upstream.rules, "no-undefined-types": noUndefinedTypes }
};

export default jsdocPlugin;
