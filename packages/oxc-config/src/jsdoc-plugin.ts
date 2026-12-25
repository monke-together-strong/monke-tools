import upstream from "eslint-plugin-jsdoc";

type UpstreamRule = NonNullable<typeof upstream.rules>[string];

type UpstreamContext = Parameters<UpstreamRule["create"]>[0];

interface RuleContext extends UpstreamContext {
  readonly sourceCode: UpstreamContext["sourceCode"] & {
    readonly getAllComments: () => readonly { readonly value: string }[];
  };
}

const upstreamRule = upstream.rules?.["no-undefined-types"];

if (!upstreamRule) {
  throw new Error("eslint-plugin-jsdoc no longer provides no-undefined-types.");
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

    return mayHaveTag ? visitor : {};
  },
  // Copy only `meta`: Oxlint would run an inherited `createOnce` instead of this `create`.
  meta: upstreamRule.meta
};

const jsdocPlugin = {
  ...upstream,
  rules: { ...upstream.rules, "no-undefined-types": noUndefinedTypes }
};

export default jsdocPlugin;
