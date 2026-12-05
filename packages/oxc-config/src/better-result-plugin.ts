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

interface ClassNode extends AstNode {
  readonly superClass: AstNode | null;
  readonly type: "ClassDeclaration" | "ClassExpression";
}

interface Program extends AstNode {
  readonly body: readonly AstNode[];
  readonly type: "Program";
}

interface ReportDescriptor {
  readonly messageId: string;
  readonly node: AstNode;
}

interface RuleContext {
  readonly filename: string;
  readonly report: (descriptor: ReportDescriptor) => void;
}

interface RuleVisitor {
  readonly CallExpression?: (node: CallExpression) => void;
  readonly ClassDeclaration?: (node: ClassNode) => void;
  readonly ClassExpression?: (node: ClassNode) => void;
  readonly NewExpression?: (node: NewExpression) => void;
  readonly Program?: (node: Program) => void;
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

/** Built-in errors carry no tag that callers can match on. */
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

/** `errors.ts` or `<module>.errors.ts`: the one file that lists a module's expected failures. */
const ERRORS_FILE = /(?:^|\/)(?:[^/]+\.)?errors\.[cm]?[jt]sx?$/u;

/** Tests declare the throwaway error classes they exercise. */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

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

function isImportDeclaration(node: AstNode): node is ImportDeclaration {
  return node.type === "ImportDeclaration";
}

function isStringLiteral(node: AstNode | null | undefined): node is StringLiteral {
  return node?.type === "Literal" && "value" in node && typeof node.value === "string";
}

/**
 * The local names a file gives `imported` from `"better-result"`. Read from the whole Program, so
 * an import below its first use still counts.
 */
function localNamesOf(program: Program, imported: string): Set<string> {
  const names = new Set<string>();

  for (const statement of program.body) {
    if (
      !isImportDeclaration(statement) ||
      statement.source.value !== "better-result" ||
      statement.importKind === "type"
    ) {
      continue;
    }

    for (const specifier of statement.specifiers) {
      if (!isImportSpecifier(specifier)) {
        continue;
      }

      const name = isIdentifier(specifier.imported)
        ? specifier.imported.name
        : specifier.imported.value;

      if (name === imported) {
        names.add(specifier.local.name);
      }
    }
  }

  return names;
}

function unwrap(node: AstNode): AstNode {
  let current = node;

  while (isWrappedExpression(current)) {
    current = current.expression;
  }

  return current;
}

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
  if (!isProperty(node) || node.computed) {
    return false;
  }

  return isIdentifier(node.key)
    ? node.key.name === "catch"
    : isStringLiteral(node.key) && node.key.value === "catch";
}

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
    let resultNames = new Set<string>();
    let errNames = new Set<string>();

    const isTryCall = (node: AstNode | null | undefined): node is CallExpression => {
      if (!isCallExpression(node)) {
        return false;
      }

      const method = memberOf(node.callee, resultNames);

      return method !== undefined && TRY_METHODS.has(method);
    };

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

        // The ReturnStatement visitor checks block-bodied handlers.
        const handler = isTryCall(node) ? catchHandlerOf(node.arguments[0]) : undefined;

        if (handler !== undefined && handler.body.type !== "BlockStatement") {
          reportPlain(handler.body, "catchReturn");
        }
      },
      NewExpression(node) {
        if (isIdentifier(node.callee) && errNames.has(node.callee.name)) {
          reportPlain(node.arguments[0], "resultErr");
        }
      },
      Program(node) {
        resultNames = localNamesOf(node, "Result");
        errNames = localNamesOf(node, "Err");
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
        "Require better-result errors to be TaggedError instances, not plain objects, arrays, literals, or built-in errors."
    },
    messages: {
      catchReturn:
        "Return a TaggedError instance from this catch handler, not a plain object, array, literal, or built-in error. Callers match failures by their tag.",
      resultErr:
        "Pass a TaggedError instance, not a plain object, array, literal, or built-in error. Callers match failures by their tag."
    },
    type: "problem"
  }
};

const noTaggedErrorOutsideErrorsFileRule: Rule = {
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");

    if (ERRORS_FILE.test(filename) || TEST_FILE.test(filename)) {
      return {};
    }

    let taggedErrorNames = new Set<string>();

    const check = (node: ClassNode) => {
      const parent = node.superClass;

      if (
        isCallExpression(parent) &&
        isIdentifier(parent.callee) &&
        taggedErrorNames.has(parent.callee.name)
      ) {
        context.report({ messageId: "outsideErrorsFile", node: parent });
      }
    };

    return {
      ClassDeclaration: check,
      ClassExpression: check,
      Program(node) {
        taggedErrorNames = localNamesOf(node, "TaggedError");
      }
    };
  },
  meta: {
    docs: {
      description:
        "Require TaggedError classes to be declared in errors.ts or a *.errors.ts file, or in a test file."
    },
    messages: {
      outsideErrorsFile:
        "Declare this TaggedError class in errors.ts or a <module>.errors.ts file. A module's expected failures are listed in one file."
    },
    type: "problem"
  }
};

const betterResultPlugin = {
  meta: { name: "better-result" },
  rules: {
    "no-plain-result-error": noPlainResultErrorRule,
    "no-tagged-error-outside-errors-file": noTaggedErrorOutsideErrorsFileRule
  }
};

export default betterResultPlugin;
