/**
 * Oxlint loads this file directly. Keep it free of runtime dependencies and of TypeScript syntax
 * that Node's type stripping cannot erase.
 */

import type { ESTree, Rule } from "vite-plus/lint/plugins";

import { unwrapExpression } from "./mts-plugin.ts";

type AstNode = ESTree.Node;

type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function;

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

const PLAIN_VALUE_TYPES = new Set([
  "ArrayExpression",
  "Literal",
  "ObjectExpression",
  "TemplateLiteral"
]);

const TRY_METHODS = new Set(["try", "tryPromise"]);

const ERRORS_FILE = /(?:^|\/)(?:[^/]+\.)?errors\.[cm]?[jt]sx?$/u;

/** Tests declare the throwaway error classes they exercise. */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

function isFunctionNode(node: AstNode | null | undefined): node is FunctionNode {
  return (
    node?.type === "ArrowFunctionExpression" ||
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression"
  );
}

/**
 * The local names a file gives `imported` from `"better-result"`. Read from the whole Program, so
 * an import below its first use still counts.
 */
function localNamesOf(program: ESTree.Program, imported: string): Set<string> {
  const names = new Set<string>();

  for (const statement of program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.source.value !== "better-result" ||
      statement.importKind === "type"
    ) {
      continue;
    }

    for (const specifier of statement.specifiers) {
      if (specifier.type !== "ImportSpecifier") {
        continue;
      }

      const name =
        specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value;

      if (name === imported) {
        names.add(specifier.local.name);
      }
    }
  }

  return names;
}

function memberOf(node: AstNode, objectNames: ReadonlySet<string>): string | undefined {
  if (
    node.type !== "MemberExpression" ||
    node.computed ||
    node.object.type !== "Identifier" ||
    !objectNames.has(node.object.name) ||
    node.property.type !== "Identifier"
  ) {
    return undefined;
  }

  return node.property.name;
}

function isPlainError(node: AstNode): boolean {
  const value = unwrapExpression(node);

  if (PLAIN_VALUE_TYPES.has(value.type)) {
    return true;
  }

  return (
    (value.type === "CallExpression" || value.type === "NewExpression") &&
    value.callee.type === "Identifier" &&
    BUILT_IN_ERRORS.has(value.callee.name)
  );
}

function catchHandlerOf(options: AstNode | undefined): FunctionNode | undefined {
  if (options?.type !== "ObjectExpression") {
    return undefined;
  }

  for (const property of options.properties) {
    if (isCatchProperty(property) && isFunctionNode(property.value)) {
      return property.value;
    }
  }

  return undefined;
}

function isCatchProperty(
  node: AstNode | null | undefined
): node is ESTree.ObjectMethodProperty | ESTree.ObjectProperty {
  if (node?.type !== "Property" || node.computed) {
    return false;
  }

  return node.key.type === "Identifier"
    ? node.key.name === "catch"
    : node.key.type === "Literal" && node.key.value === "catch";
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

    const isTryCall = (node: AstNode | null | undefined): node is ESTree.CallExpression => {
      if (node?.type !== "CallExpression") {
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

        if (handler?.body && handler.body.type !== "BlockStatement") {
          reportPlain(handler.body, "catchReturn");
        }
      },
      NewExpression(node) {
        if (node.callee.type === "Identifier" && errNames.has(node.callee.name)) {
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

    const check = (node: ESTree.Class) => {
      const parent = node.superClass;

      if (
        parent?.type === "CallExpression" &&
        parent.callee.type === "Identifier" &&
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
        "Require classes extending a named TaggedError import from better-result to live in errors or test files."
    },
    messages: {
      outsideErrorsFile:
        "Declare this TaggedError class in an errors file such as errors.ts or network.errors.ts. Use your module's JavaScript or TypeScript extension."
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
