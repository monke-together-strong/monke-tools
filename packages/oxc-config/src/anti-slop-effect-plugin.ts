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

interface AstNode {
  readonly parent?: AstNode | null;
  readonly type: string;
}

interface Identifier extends AstNode {
  readonly name: string;
  readonly type: "Identifier";
}

interface Literal extends AstNode {
  readonly type: "Literal";
  readonly value: unknown;
}

interface StringLiteral extends AstNode {
  readonly type: "Literal";
  readonly value: string;
}

interface TemplateLiteral extends AstNode {
  readonly expressions: readonly AstNode[];
  readonly type: "TemplateLiteral";
}

interface MemberExpression extends AstNode {
  readonly computed: boolean;
  readonly object: AstNode;
  readonly property: AstNode;
  readonly type: "MemberExpression";
}

interface CallExpression extends AstNode {
  readonly arguments: readonly AstNode[];
  readonly callee: AstNode;
  readonly type: "CallExpression";
}

interface BinaryExpression extends AstNode {
  readonly left: AstNode;
  readonly operator: string;
  readonly right: AstNode;
  readonly type: "BinaryExpression";
}

interface ConditionalExpression extends AstNode {
  readonly alternate: AstNode;
  readonly consequent: AstNode;
  readonly test: AstNode;
  readonly type: "ConditionalExpression";
}

interface SwitchStatement extends AstNode {
  readonly discriminant: AstNode;
  readonly type: "SwitchStatement";
}

interface ObjectExpression extends AstNode {
  readonly properties: readonly AstNode[];
  readonly type: "ObjectExpression";
}

interface Property extends AstNode {
  readonly computed: boolean;
  readonly key: AstNode;
  readonly type: "Property";
  readonly value: AstNode;
}

interface ImportSpecifier extends AstNode {
  readonly imported: Identifier | StringLiteral;
  readonly importKind?: "type" | "value";
  readonly type: "ImportSpecifier";
}

interface ImportDeclaration extends AstNode {
  readonly importKind?: "type" | "value";
  readonly source: StringLiteral;
  readonly specifiers: readonly AstNode[];
  readonly type: "ImportDeclaration";
}

interface ReportDescriptor {
  readonly data?: Readonly<Record<string, string>>;
  readonly messageId: string;
  readonly node: AstNode;
}

interface RuleContext {
  readonly filename: string;
  readonly report: (descriptor: ReportDescriptor) => void;
  readonly sourceCode: { readonly getText: (node: AstNode) => string };
}

interface RuleVisitor {
  readonly BinaryExpression?: (node: BinaryExpression) => void;
  readonly ConditionalExpression?: (node: ConditionalExpression) => void;
  readonly ImportDeclaration?: (node: ImportDeclaration) => void;
  readonly ObjectExpression?: (node: ObjectExpression) => void;
  readonly SwitchStatement?: (node: SwitchStatement) => void;
}

interface RuleMeta {
  readonly docs: { readonly description: string };
  readonly messages: Readonly<Record<string, string>>;
  readonly type: "problem" | "suggestion";
}

type Rule =
  | { readonly create: (context: RuleContext) => RuleVisitor; readonly meta: RuleMeta }
  | { readonly createOnce: (context: RuleContext) => RuleVisitor; readonly meta: RuleMeta };

const equalityOperators = new Set(["==", "===", "!=", "!=="]);
const broadEffectCatchMethods = new Set(["catch", "catchAll", "catchIf"]);
const partialMatcherMethods = new Set(["objectContaining", "toMatchObject"]);

const SERVICE_CONSTRUCTOR_NAME = /^make[A-Z]/u;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isIdentifier(node: AstNode | null | undefined): node is Identifier {
  return node?.type === "Identifier";
}

function isLiteral(node: AstNode | null | undefined): node is Literal {
  return node?.type === "Literal";
}

function isStringLiteral(node: AstNode | null | undefined): node is StringLiteral {
  return isLiteral(node) && isString(node.value);
}

function isTemplateLiteral(node: AstNode | null | undefined): node is TemplateLiteral {
  return node?.type === "TemplateLiteral";
}

function isMemberExpression(node: AstNode | null | undefined): node is MemberExpression {
  return node?.type === "MemberExpression";
}

function isCallExpression(node: AstNode | null | undefined): node is CallExpression {
  return node?.type === "CallExpression";
}

function isBinaryExpression(node: AstNode | null | undefined): node is BinaryExpression {
  return node?.type === "BinaryExpression";
}

function isConditionalExpression(node: AstNode | null | undefined): node is ConditionalExpression {
  return node?.type === "ConditionalExpression";
}

function isProperty(node: AstNode | null | undefined): node is Property {
  return node?.type === "Property";
}

function isImportSpecifier(node: AstNode | null | undefined): node is ImportSpecifier {
  return node?.type === "ImportSpecifier";
}

function isTagMember(node: AstNode | null | undefined): node is MemberExpression {
  return (
    isMemberExpression(node) &&
    ((!node.computed && isIdentifier(node.property) && node.property.name === "_tag") ||
      (node.computed && isStringLiteral(node.property) && node.property.value === "_tag"))
  );
}

function tagMemberFromComparison(node: BinaryExpression): MemberExpression | undefined {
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

function isBroadEffectCatchCall(node: AstNode | null | undefined): node is CallExpression {
  return (
    isCallExpression(node) &&
    isMemberExpression(node.callee) &&
    isIdentifier(node.callee.object) &&
    node.callee.object.name === "Effect" &&
    !node.callee.computed &&
    isIdentifier(node.callee.property) &&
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

function isReasonTagMember(node: MemberExpression): boolean {
  return (
    isMemberExpression(node.object) &&
    ((!node.object.computed &&
      isIdentifier(node.object.property) &&
      node.object.property.name === "reason") ||
      (node.object.computed &&
        isStringLiteral(node.object.property) &&
        node.object.property.value === "reason"))
  );
}

function propertyName(property: Property): string | undefined {
  if (!property.computed && isIdentifier(property.key)) {
    return property.key.name;
  }

  if (isStringLiteral(property.key)) {
    return property.key.value;
  }

  return undefined;
}

function isPatternObject(node: ObjectExpression): boolean {
  let current: AstNode = node;

  while (current.parent !== null && current.parent !== undefined) {
    const { parent } = current;

    if (isProperty(parent) && parent.value === current) {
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

  if (!isCallExpression(call) || !call.arguments.includes(current)) {
    return false;
  }

  const { callee } = call;

  if (!isMemberExpression(callee) || callee.computed || !isIdentifier(callee.property)) {
    return false;
  }

  if (
    isIdentifier(callee.object) &&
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

function getImportedName(specifier: ImportSpecifier): string {
  return isIdentifier(specifier.imported) ? specifier.imported.name : specifier.imported.value;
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
            isProperty(property) &&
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
          if (!isImportSpecifier(specifier) || specifier.importKind === "type") {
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
  return isLiteral(node) || (isTemplateLiteral(node) && node.expressions.length === 0);
}

const preferEffectMatchRule: Rule = {
  createOnce(context) {
    function comparedValue(node: AstNode): string | undefined {
      if (!isBinaryExpression(node) || !equalityOperators.has(node.operator)) {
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
          isConditionalExpression(parent) &&
          parent.alternate === node &&
          comparedValue(parent.test) === value
        ) {
          return;
        }

        let { alternate } = node;
        let literalChecks = 1;

        while (isConditionalExpression(alternate)) {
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
