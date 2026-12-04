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

interface StringLiteral extends AstNode {
  readonly type: "Literal";
  readonly value: string;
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

interface NewExpression extends AstNode {
  readonly arguments: readonly AstNode[];
  readonly callee: AstNode;
  readonly type: "NewExpression";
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

interface FunctionNode extends AstNode {
  readonly body: AstNode;
  readonly type: "ArrowFunctionExpression" | "FunctionDeclaration" | "FunctionExpression";
}

interface ReturnStatement extends AstNode {
  readonly argument: AstNode | null;
  readonly type: "ReturnStatement";
}

/** An expression wrapper that leaves the wrapped value as it is. */
interface WrappedExpression extends AstNode {
  readonly expression: AstNode;
  readonly type:
    | "ParenthesizedExpression"
    | "TSAsExpression"
    | "TSNonNullExpression"
    | "TSSatisfiesExpression"
    | "TSTypeAssertion";
}

interface ImportSpecifier extends AstNode {
  readonly imported: Identifier | StringLiteral;
  readonly local: Identifier;
  readonly type: "ImportSpecifier";
}

interface ImportDeclaration extends AstNode {
  readonly importKind?: "type" | "value";
  readonly source: StringLiteral;
  readonly specifiers: readonly AstNode[];
  readonly type: "ImportDeclaration";
}

interface ReportDescriptor {
  readonly messageId: string;
  readonly node: AstNode;
}

interface RuleContext {
  readonly report: (descriptor: ReportDescriptor) => void;
}

interface RuleVisitor {
  readonly CallExpression?: (node: CallExpression) => void;
  readonly ImportDeclaration?: (node: ImportDeclaration) => void;
  readonly NewExpression?: (node: NewExpression) => void;
  readonly ReturnStatement?: (node: ReturnStatement) => void;
}

interface Rule {
  readonly create: (context: RuleContext) => RuleVisitor;
  readonly meta: {
    readonly docs: { readonly description: string };
    readonly messages: Readonly<Record<string, string>>;
    readonly type: "problem" | "suggestion";
  };
}

/** Built-in error constructors: an instance of one carries no tag a caller can match on. */
const BUILT_IN_ERRORS = new Set([
  "AggregateError",
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError"
]);

const WRAPPER_TYPES = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion"
]);

const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression"
]);

const PLAIN_VALUE_TYPES = new Set([
  "ArrayExpression",
  "Literal",
  "ObjectExpression",
  "TemplateLiteral"
]);

const TRY_METHODS = new Set(["try", "tryPromise"]);

function isIdentifier(node: AstNode | null | undefined): node is Identifier {
  return node?.type === "Identifier";
}

function isMemberExpression(node: AstNode | null | undefined): node is MemberExpression {
  return node?.type === "MemberExpression";
}

function isCallExpression(node: AstNode | null | undefined): node is CallExpression {
  return node?.type === "CallExpression";
}

function isNewExpression(node: AstNode | null | undefined): node is NewExpression {
  return node?.type === "NewExpression";
}

function isObjectExpression(node: AstNode | null | undefined): node is ObjectExpression {
  return node?.type === "ObjectExpression";
}

function isProperty(node: AstNode | null | undefined): node is Property {
  return node?.type === "Property";
}

function isFunctionNode(node: AstNode | null | undefined): node is FunctionNode {
  return node !== null && node !== undefined && FUNCTION_TYPES.has(node.type);
}

function isWrappedExpression(node: AstNode): node is WrappedExpression {
  return WRAPPER_TYPES.has(node.type);
}

function isImportSpecifier(node: AstNode | null | undefined): node is ImportSpecifier {
  return node?.type === "ImportSpecifier";
}

function unwrap(node: AstNode): AstNode {
  let current = node;

  while (isWrappedExpression(current)) {
    current = current.expression;
  }

  return current;
}

/** The property name of `object.property` when `object` is one of `objectNames`. */
function memberOf(node: AstNode, objectNames: ReadonlySet<string>): string | undefined {
  if (
    !isMemberExpression(node) ||
    node.computed ||
    !isIdentifier(node.object) ||
    !objectNames.has(node.object.name) ||
    !isIdentifier(node.property)
  ) {
    return undefined;
  }

  return node.property.name;
}

/**
 * A value that cannot be a `TaggedError` instance: a literal, an object or array, or a built-in
 * error.
 */
function isPlainError(node: AstNode): boolean {
  const value = unwrap(node);

  if (PLAIN_VALUE_TYPES.has(value.type)) {
    return true;
  }

  return (
    (isCallExpression(value) || isNewExpression(value)) &&
    isIdentifier(value.callee) &&
    BUILT_IN_ERRORS.has(value.callee.name)
  );
}

/** The `catch` handler of a `Result.try` or `Result.tryPromise` call's options object. */
function catchHandlerOf(options: AstNode | undefined): FunctionNode | undefined {
  if (!isObjectExpression(options)) {
    return undefined;
  }

  for (const property of options.properties) {
    if (isCatchProperty(property) && isFunctionNode(property.value)) {
      return property.value;
    }
  }

  return undefined;
}

function isCatchProperty(node: AstNode | null | undefined): node is Property {
  return isProperty(node) && !node.computed && isIdentifier(node.key) && node.key.name === "catch";
}

/** The nearest function around a node, where a `return` statement returns from. */
function enclosingFunction(node: AstNode): FunctionNode | undefined {
  let current = node.parent;

  while (current !== null && current !== undefined) {
    if (isFunctionNode(current)) {
      return current;
    }

    current = current.parent;
  }

  return undefined;
}

const noPlainResultErrorRule: Rule = {
  create(context) {
    const resultNames = new Set<string>();
    const errNames = new Set<string>();

    const isTryCall = (node: AstNode | null | undefined): node is CallExpression => {
      if (!isCallExpression(node)) {
        return false;
      }

      const method = memberOf(node.callee, resultNames);

      return method !== undefined && TRY_METHODS.has(method);
    };

    /** Whether the function is the `catch` handler of a `Result.try` or `Result.tryPromise` call. */
    const isTryCatchHandler = (fn: FunctionNode) => {
      const property = fn.parent;
      const options = property?.parent;
      const call = options?.parent;

      return (
        isCatchProperty(property) &&
        property.value === fn &&
        isTryCall(call) &&
        call.arguments[0] === options
      );
    };

    const reportPlain = (node: AstNode | null | undefined, messageId: string) => {
      if (node !== null && node !== undefined && isPlainError(node)) {
        context.report({ messageId, node });
      }
    };

    return {
      CallExpression(node) {
        if (memberOf(node.callee, resultNames) === "err") {
          reportPlain(node.arguments[0], "resultErr");

          return;
        }

        // A block body's `return` statements are checked as the ReturnStatement visitor reaches them.
        const handler = isTryCall(node) ? catchHandlerOf(node.arguments[0]) : undefined;

        if (handler !== undefined && handler.body.type !== "BlockStatement") {
          reportPlain(handler.body, "catchReturn");
        }
      },
      ImportDeclaration(node) {
        if (node.source.value !== "better-result" || node.importKind === "type") {
          return;
        }

        for (const specifier of node.specifiers) {
          if (!isImportSpecifier(specifier)) {
            continue;
          }

          const imported = isIdentifier(specifier.imported)
            ? specifier.imported.name
            : specifier.imported.value;

          if (imported === "Result") {
            resultNames.add(specifier.local.name);
          } else if (imported === "Err") {
            errNames.add(specifier.local.name);
          }
        }
      },
      NewExpression(node) {
        if (isIdentifier(node.callee) && errNames.has(node.callee.name)) {
          reportPlain(node.arguments[0], "resultErr");
        }
      },
      ReturnStatement(node) {
        const fn = enclosingFunction(node);

        if (fn !== undefined && isTryCatchHandler(fn)) {
          reportPlain(node.argument, "catchReturn");
        }
      }
    };
  },
  meta: {
    docs: {
      description:
        "Require better-result errors to be TaggedError instances, not plain objects, literals or built-in errors."
    },
    messages: {
      catchReturn:
        "Return a TaggedError instance from this catch handler, not a plain object, literal or built-in error: callers match failures by their tag.",
      resultErr:
        "Pass a TaggedError instance to Result.err, not a plain object, literal or built-in error: callers match failures by their tag."
    },
    type: "problem"
  }
};

const betterResultPlugin = {
  meta: { name: "better-result" },
  rules: {
    "no-plain-result-error": noPlainResultErrorRule
  }
};

export default betterResultPlugin;
