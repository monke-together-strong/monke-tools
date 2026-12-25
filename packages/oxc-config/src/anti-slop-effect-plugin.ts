/*!
 * Vendored Effect rules from anti-slop (https://github.com/dmmulroy/anti-slop)
 * at commit 13909c9e07590f5a85d93c62712259fe14a883f7. Unlike upstream, no-service-constructor-imports
 * skips type-only imports, no-manual-tagged-construction also exempts nested Match and
 * toMatchObject/objectContaining pattern objects, and prefer-effect-match reports chains nested
 * inside another conditional.
 *
 * MIT License — Copyright (c) 2026 Dillon Mulroy.
 * See THIRD_PARTY_LICENSES.md for the full license text.
 */

/**
 * Oxlint loads this file directly. Keep it free of runtime dependencies and of TypeScript syntax
 * that Node's type stripping cannot erase.
 */

import type { ESTree, Rule } from "vite-plus/lint/plugins";

type AstNode = ESTree.Node;

const equalityOperators = new Set(["==", "===", "!=", "!=="]);
const broadEffectCatchMethods = new Set(["catch", "catchAll", "catchIf"]);
const partialMatcherMethods = new Set(["objectContaining", "toMatchObject"]);

const SERVICE_CONSTRUCTOR_NAME = /^make[A-Z]/u;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

function isStringLiteral(node: AstNode | null | undefined): node is ESTree.StringLiteral {
  return node?.type === "Literal" && typeof node.value === "string";
}

function isTagMember(node: AstNode | null | undefined): node is ESTree.MemberExpression {
  return (
    node?.type === "MemberExpression" &&
    ((!node.computed && node.property.type === "Identifier" && node.property.name === "_tag") ||
      (node.computed && isStringLiteral(node.property) && node.property.value === "_tag"))
  );
}

function tagMemberFromComparison(
  node: ESTree.BinaryExpression
): ESTree.MemberExpression | undefined {
  if (!equalityOperators.has(node.operator)) {
    return undefined;
  }

  if (isTagMember(node.left) && isStringLiteral(node.right)) {
    return node.left;
  }

  if (isTagMember(node.right) && isStringLiteral(node.left)) {
    return node.right;
  }

  return undefined;
}

function isBroadEffectCatchCall(node: AstNode | null | undefined): node is ESTree.CallExpression {
  return (
    node?.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "Effect" &&
    !node.callee.computed &&
    node.callee.property.type === "Identifier" &&
    broadEffectCatchMethods.has(node.callee.property.name)
  );
}

function isInsideBroadEffectHandler(node: AstNode): boolean {
  let current: AstNode | null | undefined = node.parent;

  while (current !== null && current !== undefined) {
    if (current.type === "ArrowFunctionExpression" || current.type === "FunctionExpression") {
      return isBroadEffectCatchCall(current.parent) && current.parent.arguments.includes(current);
    }

    current = current.parent;
  }

  return false;
}

function isReasonTagMember(node: ESTree.MemberExpression): boolean {
  return (
    node.object.type === "MemberExpression" &&
    ((!node.object.computed &&
      node.object.property.type === "Identifier" &&
      node.object.property.name === "reason") ||
      (node.object.computed &&
        isStringLiteral(node.object.property) &&
        node.object.property.value === "reason"))
  );
}

function propertyName(
  property: ESTree.ObjectMethodProperty | ESTree.ObjectProperty
): string | undefined {
  if (!property.computed && property.key.type === "Identifier") {
    return property.key.name;
  }

  if (isStringLiteral(property.key)) {
    return property.key.value;
  }

  return undefined;
}

function isPatternObject(node: ESTree.ObjectExpression): boolean {
  let current: AstNode = node;

  while (current.parent !== null && current.parent !== undefined) {
    const parent: AstNode = current.parent;

    if (parent.type === "Property" && parent.value === current) {
      current = parent;
      continue;
    }

    if (parent.type === "ObjectExpression" || parent.type === "ArrayExpression") {
      current = parent;
      continue;
    }

    break;
  }

  const call = current.parent;

  if (call?.type !== "CallExpression" || !call.arguments.some((argument) => argument === current)) {
    return false;
  }

  const { callee } = call;

  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.property.type !== "Identifier"
  ) {
    return false;
  }

  if (
    callee.object.type === "Identifier" &&
    callee.object.name === "Match" &&
    (callee.property.name === "when" || callee.property.name === "not")
  ) {
    return true;
  }

  return partialMatcherMethods.has(callee.property.name);
}

function isProjectLocalImport(source: string): boolean {
  return source.startsWith("./") || source.startsWith("../");
}

function getImportedName(specifier: ESTree.ImportSpecifier): string {
  return specifier.imported.type === "Identifier"
    ? specifier.imported.name
    : specifier.imported.value;
}

const noManualEffectErrorTagRule: Rule = {
  createOnce(context) {
    return {
      BinaryExpression(node) {
        const tagMember = tagMemberFromComparison(node);

        if (tagMember === undefined || !isInsideBroadEffectHandler(node)) {
          return;
        }

        context.report({
          messageId: isReasonTagMember(tagMember) ? "reason" : "tag",
          node
        });
      },
      SwitchStatement(node) {
        if (!isTagMember(node.discriminant) || !isInsideBroadEffectHandler(node)) {
          return;
        }

        context.report({
          messageId: isReasonTagMember(node.discriminant) ? "reason" : "tag",
          node
        });
      }
    };
  },
  meta: {
    docs: {
      description:
        "Use Effect tagged error handlers instead of manually branching on `_tag` in a catch handler."
    },
    messages: {
      reason:
        "Use Effect.catchReason or Effect.catchReasons instead of manually discriminating a tagged `reason` in a broad Effect catch handler.",
      tag: "Use Effect.catchTag or Effect.catchTags instead of manually discriminating a tagged error in a broad Effect catch handler."
    },
    type: "problem"
  }
};

const noManualTagComparisonRule: Rule = {
  createOnce(context) {
    return {
      BinaryExpression(node) {
        if (tagMemberFromComparison(node) === undefined || isInsideBroadEffectHandler(node)) {
          return;
        }

        context.report({ messageId: "manualComparison", node });
      },
      SwitchStatement(node) {
        if (!isTagMember(node.discriminant) || isInsideBroadEffectHandler(node)) {
          return;
        }

        context.report({ messageId: "manualSwitch", node });
      }
    };
  },
  meta: {
    docs: {
      description: "Use Effect Match or Predicate helpers instead of manually branching on `_tag`."
    },
    messages: {
      manualComparison:
        "Use Match.tag/Match.tags for tagged-value branching, or Predicate.isTagged for a simple reusable predicate.",
      manualSwitch:
        "Use Match.value(value).pipe(Match.tag/Match.tags/Match.tagsExhaustive) or the tagged enum `$match` helper instead of switching on `_tag`."
    },
    type: "problem"
  }
};

const noManualTaggedConstructionRule: Rule = {
  createOnce(context) {
    return {
      ObjectExpression(node) {
        if (isPatternObject(node)) {
          return;
        }

        const tag = node.properties.find(
          (property) =>
            property.type === "Property" &&
            propertyName(property) === "_tag" &&
            isStringLiteral(property.value)
        );

        if (tag !== undefined) {
          context.report({ messageId: "manualConstruction", node: tag });
        }
      }
    };
  },
  meta: {
    docs: {
      description:
        "Construct tagged values with their existing Effect constructor instead of writing `_tag` manually."
    },
    messages: {
      manualConstruction:
        "Use the existing Schema tagged `.make`, tagged class/error constructor, or Data.taggedEnum variant constructor instead of writing a literal `_tag` object."
    },
    type: "problem"
  }
};

const noServiceConstructorImportsRule: Rule = {
  create(context) {
    const isTestFile = TEST_FILE.test(context.filename.replaceAll("\\", "/"));

    return {
      ImportDeclaration(node) {
        if (isTestFile || node.importKind === "type" || !isProjectLocalImport(node.source.value)) {
          return;
        }

        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") {
            continue;
          }

          const importedName = getImportedName(specifier);

          if (!SERVICE_CONSTRUCTOR_NAME.test(importedName)) {
            continue;
          }

          context.report({
            data: { name: importedName },
            messageId: "serviceConstructorImport",
            node: specifier
          });
        }
      }
    };
  },
  meta: {
    docs: {
      description:
        "Disallow relative named value imports of make<CapabilityName> outside test and spec files."
    },
    messages: {
      serviceConstructorImport:
        'Do not import Effect service constructor "{{name}}" into runtime code. Import the owning Layer, yield the contextual service, and allow its requirements to propagate to the composition root.'
    },
    type: "problem"
  }
};

function isStaticLiteral(node: AstNode): boolean {
  return (
    node.type === "Literal" || (node.type === "TemplateLiteral" && node.expressions.length === 0)
  );
}

const preferEffectMatchRule: Rule = {
  createOnce(context) {
    function comparedValue(node: AstNode): string | undefined {
      if (node.type !== "BinaryExpression" || !equalityOperators.has(node.operator)) {
        return undefined;
      }

      if (isStaticLiteral(node.left)) {
        return context.sourceCode.getText(node.right);
      }

      if (isStaticLiteral(node.right)) {
        return context.sourceCode.getText(node.left);
      }

      return undefined;
    }

    return {
      ConditionalExpression(node) {
        const value = comparedValue(node.test);

        if (value === undefined) {
          return;
        }

        // The parent's visit walks this node when it continues the parent's same-value chain.
        const { parent } = node;

        if (
          parent.type === "ConditionalExpression" &&
          parent.alternate === node &&
          comparedValue(parent.test) === value
        ) {
          return;
        }

        let { alternate } = node;
        let literalChecks = 1;

        while (alternate.type === "ConditionalExpression") {
          if (comparedValue(alternate.test) !== value) {
            return;
          }

          literalChecks += 1;
          ({ alternate } = alternate);
        }

        if (literalChecks > 1) {
          context.report({ messageId: "preferMatch", node });
        }
      }
    };
  },
  meta: {
    docs: {
      description: "Use Match from Effect for chained literal ternaries over the same value."
    },
    messages: {
      preferMatch: "Use Match from Effect instead of a chained literal ternary."
    },
    type: "problem"
  }
};

const antiSlopEffectPlugin = {
  meta: { name: "anti-slop-effect" },
  rules: {
    "no-manual-effect-error-tag": noManualEffectErrorTagRule,
    "no-manual-tag-comparison": noManualTagComparisonRule,
    "no-manual-tagged-construction": noManualTaggedConstructionRule,
    "no-service-constructor-imports": noServiceConstructorImportsRule,
    "prefer-effect-match": preferEffectMatchRule
  }
};

export default antiSlopEffectPlugin;
