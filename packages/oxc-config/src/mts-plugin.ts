/**
 * Oxlint loads this file directly. Keep it free of runtime dependencies and of TypeScript syntax
 * that Node's type stripping cannot erase.
 */

import type { Context as RuleContext, ESTree, Rule } from "vite-plus/lint/plugins";

type AstNode = ESTree.Node;

/** Unlike `Extract`, also matches nodes whose interface covers several `type` values. */
type NodeOf<Type extends AstNode["type"], Node = AstNode> = Node extends { type: infer Own }
  ? Type extends Own
    ? Node & { type: Type }
    : never
  : never;

type CallExpression = ESTree.CallExpression;

type VariableDeclarator = ESTree.VariableDeclarator;

function is<Type extends AstNode["type"]>(
  node: AstNode | null | undefined,
  type: Type
): node is NodeOf<Type> {
  return node?.type === type;
}

function isFunctionNode(
  node: AstNode | null | undefined
): node is
  | ESTree.ArrowFunctionExpression
  | (NodeOf<"FunctionExpression"> & { body: ESTree.FunctionBody }) {
  return is(node, "ArrowFunctionExpression") || is(node, "FunctionExpression");
}

function isForInOrOfStatement(node: AstNode | null | undefined) {
  return is(node, "ForInStatement") || is(node, "ForOfStatement");
}

function isExpressionWrapper(node: AstNode | null | undefined): node is ESTree.ChainExpression {
  return node !== null && node !== undefined && EXPRESSION_WRAPPERS.has(node.type);
}

const FS_MODULES = new Set(["fs", "fs/promises", "node:fs", "node:fs/promises"]);
const CHILD_PROCESS_MODULES = new Set(["child_process", "node:child_process"]);
const RAW_TEMP_DIR_FUNCTIONS = new Set(["mkdtemp", "mkdtempSync"]);

const SPAWN_FUNCTIONS = new Set([
  "execFile",
  "execFileSync",
  "execSync",
  "fork",
  "spawn",
  "spawnSync"
]);

const BUN_SPAWN_FUNCTIONS = new Set(["spawn", "spawnSync"]);
const DISPOSABLE_STACK_METHODS = new Set(["adopt", "use"]);

const KIT_DISPOSABLE_FUNCTIONS = new Set([
  "createTempDir",
  "createTempDirSync",
  "spawnManagedProcess"
]);

const FS_DISPOSABLE_FUNCTIONS = new Set(["mkdtempDisposable", "mkdtempDisposableSync"]);
const KIT_MODULE = "@monke-together-strong/kit";

const SUPPRESSION_DIRECTIVE = /^\s*(?:eslint|oxlint)-disable(?:-next-line|-line)?(?=\s|$)/u;
const SUPPRESSION_REASON = /\s--\s*\S/u;

const TIMERS_MODULES = new Set(["node:timers", "timers"]);
const TIMERS_PROMISES_MODULES = new Set(["node:timers/promises", "timers/promises"]);
const DIRECT_SLEEP_NAMES = new Set(["delay", "sleep"]);
const PER_TEST_HOOK_NAMES = new Set(["afterEach", "beforeEach"]);
const SETUP_HOOK_NAMES = new Set(["beforeAll", "beforeEach"]);
const SUITE_CALL_NAMES = new Set(["describe"]);
const TEST_CASE_CALL_NAMES = new Set(["it", "test"]);
const RESET_MODULES_OWNERS = new Set(["jest", "vi"]);
const EQUALITY_OPERATORS = new Set(["!=", "!==", "==", "==="]);
const TEST_RUNNER_ENV_PROPERTIES = new Set(["JEST_WORKER_ID", "VITEST", "VITEST_WORKER_ID"]);
const TEST_HOOK_NAME = /(?:ForTests?|ForTesting)$|^__?(?:forTesting|testOnly)(?=$|[A-Z0-9_])/u;
const DEFAULT_MAX_SLEEP_MS = 500;

const EXPRESSION_WRAPPERS = new Set([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion"
]);

const TEST_IMPORT_EXACT_PACKAGES = new Set([
  "@effect/vitest",
  "@playwright/test",
  "bun:test",
  "msw",
  "node:test",
  "vite-plus/test",
  "vitest"
]);

const TEST_IMPORT_PACKAGE_PREFIXES = [
  "@effect/vitest/",
  "@playwright/test/",
  "@testing-library/",
  "@vitest/",
  "msw/",
  "vite-plus/test/",
  "vitest/"
];

const TEST_FILE_SUFFIX = /\.(?:test|spec)(?:\.[^/]+)?$/u;
const TEST_DIRECTORY_SEGMENT = /(?:^|\/)(?:__mocks__|__tests__|test|tests)(?:\/|$)/u;

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

function unwrapExpression(node: AstNode): AstNode {
  let current = node;

  while (isExpressionWrapper(current)) {
    current = current.expression;
  }

  return current;
}

function staticName(node: AstNode | null | undefined): string | undefined {
  if (is(node, "Identifier")) {
    return node.name;
  }

  if (is(node, "Literal") && isString(node.value)) {
    return node.value;
  }

  return undefined;
}

function memberPropertyName(node: ESTree.MemberExpression): string | undefined {
  return node.computed && !is(node.property, "Literal") ? undefined : staticName(node.property);
}

interface ModuleBindings {
  /** Local name to imported export name for named imports. */
  readonly named: Map<string, string>;
  /** Local names bound to the whole module (default or namespace imports). */
  readonly namespaces: Set<string>;
}

function collectModuleBindings(
  program: ESTree.Program,
  isTargetModule: (source: string) => boolean
): ModuleBindings {
  const bindings: ModuleBindings = { named: new Map(), namespaces: new Set() };

  for (const statement of program.body) {
    if (!is(statement, "ImportDeclaration")) {
      continue;
    }

    const source = staticName(statement.source);

    if (source === undefined || !isTargetModule(source)) {
      continue;
    }

    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier") {
        const importedName = staticName(specifier.imported);

        if (importedName !== undefined) {
          bindings.named.set(specifier.local.name, importedName);
        }
      } else {
        bindings.namespaces.add(specifier.local.name);
      }
    }
  }

  return bindings;
}

/**
 * Resolve the imported function name a call targets, for `name()`, `ns.name()`,
 * `ns.promises.name()`, and `promises.name()` shapes, where `promises` is a named import. Returns
 * `undefined` when the callee is not bound to the module.
 */
function resolveImportedCallee(callee: AstNode, bindings: ModuleBindings): string | undefined {
  if (is(callee, "Identifier")) {
    return bindings.named.get(callee.name);
  }

  if (!is(callee, "MemberExpression")) {
    return undefined;
  }

  const propertyName = memberPropertyName(callee);
  let { object } = callee;

  if (is(object, "MemberExpression") && memberPropertyName(object) === "promises") {
    ({ object } = object);
  }

  if (
    is(object, "Identifier") &&
    (bindings.namespaces.has(object.name) || bindings.named.get(object.name) === "promises")
  ) {
    return propertyName;
  }

  return undefined;
}

const noRawTempDir: Rule = {
  create(context) {
    let fsBindings: ModuleBindings = { named: new Map(), namespaces: new Set() };

    return {
      CallExpression(node) {
        const { callee } = node;

        if (is(callee, "MemberExpression") && memberPropertyName(callee) === "makeTempDirectory") {
          context.report({
            message:
              "Tie the directory to a cleanup scope. For Effect, use `makeTempDirectoryScoped`.",
            node
          });

          return;
        }

        const name = resolveImportedCallee(callee, fsBindings);

        if (name !== undefined && RAW_TEMP_DIR_FUNCTIONS.has(name)) {
          context.report({
            message: `Raw \`${name}\` can leave a directory behind if a test fails. Use \`await using dir = await createTempDir()\` or \`using dir = createTempDirSync()\` from \`@monke-together-strong/kit/temp\`.`,
            node
          });
        }
      },
      Program(node) {
        fsBindings = collectModuleBindings(node, (source) => FS_MODULES.has(source));
      }
    };
  },
  meta: {
    docs: {
      description: "Disallow temporary directories whose removal is not tied to a disposable scope."
    },
    schema: [],
    type: "problem"
  }
};

/** Project helpers named in the rule's `functions` option, matched by name wherever they come from. */
function readExtraDisposableFunctions(options: readonly unknown[]): Set<string> {
  const names = new Set<string>();
  const [first] = options;

  if (first instanceof Object && "functions" in first && Array.isArray(first.functions)) {
    for (const name of first.functions) {
      if (isString(name)) {
        names.add(name);
      }
    }
  }

  return names;
}

function calleeName(callee: AstNode): string | undefined {
  if (is(callee, "Identifier")) {
    return callee.name;
  }

  return is(callee, "MemberExpression") ? memberPropertyName(callee) : undefined;
}

interface DisposableBindings {
  readonly extra: ReadonlySet<string>;
  readonly fs: ModuleBindings;
  readonly kit: ModuleBindings;
}

function resolveDisposableCall(callee: AstNode, bindings: DisposableBindings): string | undefined {
  const kitName = resolveImportedCallee(callee, bindings.kit);

  if (kitName !== undefined && KIT_DISPOSABLE_FUNCTIONS.has(kitName)) {
    return kitName;
  }

  const fsName = resolveImportedCallee(callee, bindings.fs);

  if (fsName !== undefined && FS_DISPOSABLE_FUNCTIONS.has(fsName)) {
    return fsName;
  }

  const name = calleeName(callee);

  return name !== undefined && bindings.extra.has(name) ? name : undefined;
}

function isOwnedDisposable(call: CallExpression): boolean {
  let node: AstNode = call;
  let { parent } = call;

  if (is(parent, "AwaitExpression") && parent.argument === node) {
    node = parent;
    ({ parent } = parent);
  }

  if (is(parent, "VariableDeclarator") && parent.init === node) {
    const declaration = parent.parent;

    return (
      is(declaration, "VariableDeclaration") &&
      (declaration.kind === "using" || declaration.kind === "await using")
    );
  }

  if (parent?.type === "ReturnStatement") {
    return true;
  }

  if (is(parent, "ArrowFunctionExpression") && parent.body === node) {
    return true;
  }

  if (is(parent, "CallExpression") && parent.arguments.includes(node)) {
    const stackMethod = is(parent.callee, "MemberExpression")
      ? memberPropertyName(parent.callee)
      : undefined;

    return stackMethod !== undefined && DISPOSABLE_STACK_METHODS.has(stackMethod);
  }

  return false;
}

const requireDisposableUsing: Rule = {
  create(context) {
    const extra = readExtraDisposableFunctions(context.options);

    let bindings: DisposableBindings = {
      extra,
      fs: { named: new Map(), namespaces: new Set() },
      kit: { named: new Map(), namespaces: new Set() }
    };

    return {
      CallExpression(node) {
        const name = resolveDisposableCall(node.callee, bindings);

        if (name === undefined || isOwnedDisposable(node)) {
          return;
        }

        context.report({
          message: `Return \`${name}(...)\` from a helper or take ownership of its result. Await any promise first. For async disposal, use \`await using\` or \`AsyncDisposableStack.use\`. For sync disposal, use \`using\` or \`DisposableStack.use\`.`,
          node
        });
      },
      Program(node) {
        bindings = {
          extra,
          fs: collectModuleBindings(node, (source) => FS_MODULES.has(source)),
          kit: collectModuleBindings(
            node,
            (source) => source === KIT_MODULE || source.startsWith(`${KIT_MODULE}/`)
          )
        };
      }
    };
  },
  meta: {
    docs: {
      description: "Require an owner for each disposable test resource."
    },
    schema: [
      {
        additionalProperties: false,
        properties: {
          functions: { items: { type: "string" }, type: "array" }
        },
        type: "object"
      }
    ],
    type: "problem"
  }
};

function isRecognizedSpawnCall(
  callee: AstNode,
  childProcessBindings: ModuleBindings,
  crossSpawnBindings: ModuleBindings
): boolean {
  if (is(callee, "MemberExpression")) {
    const propertyName = memberPropertyName(callee);

    if (is(callee.object, "Identifier") && callee.object.name === "Bun") {
      return propertyName !== undefined && BUN_SPAWN_FUNCTIONS.has(propertyName);
    }

    // cross-spawn exposes `spawn.sync(...)` on its default export.
    if (
      is(callee.object, "Identifier") &&
      crossSpawnBindings.namespaces.has(callee.object.name) &&
      propertyName === "sync"
    ) {
      return true;
    }
  }

  if (is(callee, "Identifier") && crossSpawnBindings.namespaces.has(callee.name)) {
    return true;
  }

  const name =
    resolveImportedCallee(callee, childProcessBindings) ??
    resolveImportedCallee(callee, crossSpawnBindings);

  return name !== undefined && SPAWN_FUNCTIONS.has(name);
}

function findDetachedProperty(node: CallExpression): NodeOf<"Property"> | undefined {
  for (const argument of node.arguments) {
    if (!is(argument, "ObjectExpression")) {
      continue;
    }

    for (const property of argument.properties) {
      if (
        is(property, "Property") &&
        !(property.computed && !is(property.key, "Literal")) &&
        staticName(property.key) === "detached" &&
        !(is(property.value, "Literal") && property.value.value === false)
      ) {
        return property;
      }
    }
  }

  return undefined;
}

const noRawDetachedSpawn: Rule = {
  create(context) {
    let childProcessBindings: ModuleBindings = { named: new Map(), namespaces: new Set() };
    let crossSpawnBindings: ModuleBindings = { named: new Map(), namespaces: new Set() };

    return {
      CallExpression(node) {
        if (!isRecognizedSpawnCall(node.callee, childProcessBindings, crossSpawnBindings)) {
          return;
        }

        if (findDetachedProperty(node) !== undefined) {
          // Report the call, not the property, so a suppression above a multi-line call applies.
          context.report({
            message:
              "Detached children can escape test teardown. Use `spawnManagedProcess` from `@monke-together-strong/kit/process` bound with `await using`.",
            node
          });
        }
      },
      Program(node) {
        childProcessBindings = collectModuleBindings(node, (source) =>
          CHILD_PROCESS_MODULES.has(source)
        );
        crossSpawnBindings = collectModuleBindings(node, (source) => source === "cross-spawn");
      }
    };
  },
  meta: {
    docs: {
      description: "Disallow detached child processes in tests outside of managed process helpers."
    },
    schema: [],
    type: "problem"
  }
};

const requireSuppressionReason: Rule = {
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const text = comment.value;

          if (SUPPRESSION_DIRECTIVE.test(text) && !SUPPRESSION_REASON.test(text)) {
            context.report({
              loc: comment.loc,
              message:
                "Explain this lint suppression after ` -- `, for example `// oxlint-disable-next-line rule-name -- Why the rule does not apply here.`"
            });
          }
        }
      }
    };
  },
  meta: {
    docs: {
      description: "Require every eslint-disable or oxlint-disable directive to state a reason."
    },
    schema: [],
    type: "suggestion"
  }
};

function staticKeyName(node: {
  readonly computed: boolean;
  readonly key: AstNode;
}): string | undefined {
  return node.computed && !is(node.key, "Literal") ? undefined : staticName(node.key);
}

function isImportMeta(node: AstNode): boolean {
  const unwrapped = unwrapExpression(node);

  return (
    is(unwrapped, "MetaProperty") &&
    unwrapped.meta.name === "import" &&
    unwrapped.property.name === "meta"
  );
}

function isTestEnvModeExpression(node: AstNode): boolean {
  const unwrapped = unwrapExpression(node);

  if (!is(unwrapped, "MemberExpression")) {
    return false;
  }

  const prop = memberPropertyName(unwrapped);

  if (prop === "NODE_ENV") {
    return true;
  }

  if (prop === "MODE") {
    const object = unwrapExpression(unwrapped.object);

    return (
      is(object, "MemberExpression") &&
      memberPropertyName(object) === "env" &&
      isImportMeta(object.object)
    );
  }

  return false;
}

function isTestModeLiteral(node: AstNode): boolean {
  const unwrapped = unwrapExpression(node);

  return is(unwrapped, "Literal") && unwrapped.value === "test";
}

function reportTestHookName(context: RuleContext, node: AstNode, name: string | undefined): void {
  if (name !== undefined && TEST_HOOK_NAME.test(name)) {
    context.report({
      message: `Remove test-only hook \`${name}\` from production code. Test through the public boundary or pass configuration with production defaults.`,
      node
    });
  }
}

const noTestHooksInProduction: Rule = {
  create(context) {
    return {
      BinaryExpression(node) {
        if (!EQUALITY_OPERATORS.has(node.operator)) {
          return;
        }

        if (
          (isTestEnvModeExpression(node.left) && isTestModeLiteral(node.right)) ||
          (isTestEnvModeExpression(node.right) && isTestModeLiteral(node.left))
        ) {
          context.report({
            message:
              "Do not check test-runner environment variables or modes in production code. Keep production behavior independent of the test runner.",
            node
          });
        }
      },
      ExportSpecifier(node) {
        if (
          node.exportKind === "type" ||
          (is(node.parent, "ExportNamedDeclaration") && node.parent.exportKind === "type")
        ) {
          return;
        }

        const exportedName = staticName(node.exported);
        const localName = staticName(node.local);

        const isReExport =
          is(node.parent, "ExportNamedDeclaration") &&
          node.parent.source !== null &&
          node.parent.source !== undefined;

        if (exportedName !== localName || isReExport) {
          reportTestHookName(context, node, exportedName);
        }
      },
      FunctionDeclaration(node) {
        if (is(node.id, "Identifier")) {
          reportTestHookName(context, node.id, node.id.name);
        }
      },
      MemberExpression(node) {
        const prop = memberPropertyName(node);

        if (
          (prop === "vitest" && isImportMeta(node.object)) ||
          (prop !== undefined && TEST_RUNNER_ENV_PROPERTIES.has(prop))
        ) {
          context.report({
            message:
              "Do not check test-runner environment variables or modes in production code. Keep production behavior independent of the test runner.",
            node
          });
        }
      },
      MethodDefinition(node) {
        reportTestHookName(context, node.key, staticKeyName(node));
      },
      Property(node) {
        if (node.parent?.type === "ObjectExpression") {
          reportTestHookName(context, node.key, staticKeyName(node));
        }
      },
      PropertyDefinition(node) {
        reportTestHookName(context, node.key, staticKeyName(node));
      },
      VariableDeclarator(node) {
        if (is(node.id, "Identifier")) {
          reportTestHookName(context, node.id, node.id.name);
        }
      }
    };
  },
  meta: {
    docs: {
      description: "Disallow test-only hooks and test-runner environment checks in production code."
    },
    schema: [],
    type: "problem"
  }
};

function readMaxSleepMs(options: readonly unknown[]): number {
  const [first] = options;

  if (
    first instanceof Object &&
    "maxMs" in first &&
    isNumber(first.maxMs) &&
    Number.isFinite(first.maxMs) &&
    first.maxMs >= 0
  ) {
    return first.maxMs;
  }

  return DEFAULT_MAX_SLEEP_MS;
}

function patternBindsName(pattern: AstNode | null | undefined, name: string): boolean {
  if (pattern === null || pattern === undefined) {
    return false;
  }

  if (is(pattern, "Identifier")) {
    return pattern.name === name;
  }

  if (is(pattern, "AssignmentPattern")) {
    return patternBindsName(pattern.left, name);
  }

  if (is(pattern, "RestElement")) {
    return patternBindsName(pattern.argument, name);
  }

  if (is(pattern, "ArrayPattern")) {
    return pattern.elements.some((element) => patternBindsName(element, name));
  }

  if (is(pattern, "ObjectPattern")) {
    return pattern.properties.some((property) =>
      is(property, "RestElement")
        ? patternBindsName(property.argument, name)
        : is(property, "Property") && patternBindsName(property.value, name)
    );
  }

  return false;
}

type BindingResolution =
  | { readonly declarator: VariableDeclarator; readonly kind: "const" }
  | { readonly kind: "non-const" }
  | undefined;

function resolveBindingInDeclaration(
  declaration: ESTree.VariableDeclaration,
  name: string
): BindingResolution {
  for (const declarator of declaration.declarations) {
    if (!patternBindsName(declarator.id, name)) {
      continue;
    }

    if (
      declaration.kind === "const" &&
      is(declarator.id, "Identifier") &&
      declarator.init !== null
    ) {
      return { declarator, kind: "const" };
    }

    return { kind: "non-const" };
  }

  return undefined;
}

function resolveBindingInStatements(
  statements: readonly AstNode[],
  name: string
): BindingResolution {
  for (const statement of statements) {
    const inner = is(statement, "ExportNamedDeclaration")
      ? (statement.declaration ?? undefined)
      : statement;

    if (is(inner, "VariableDeclaration")) {
      const resolved = resolveBindingInDeclaration(inner, name);

      if (resolved !== undefined) {
        return resolved;
      }
    } else if (
      (is(inner, "FunctionDeclaration") || is(inner, "ClassDeclaration")) &&
      inner.id?.name === name
    ) {
      return { kind: "non-const" };
    } else if (
      is(statement, "ImportDeclaration") &&
      statement.specifiers.some((specifier) => specifier.local.name === name)
    ) {
      return { kind: "non-const" };
    }
  }

  return undefined;
}

function resolveScopeBinding(scope: AstNode, name: string): BindingResolution {
  if (is(scope, "BlockStatement") || is(scope, "Program")) {
    return resolveBindingInStatements(scope.body, name);
  }

  if (is(scope, "ForStatement") && is(scope.init, "VariableDeclaration")) {
    return resolveBindingInDeclaration(scope.init, name);
  }

  if (
    isForInOrOfStatement(scope) &&
    is(scope.left, "VariableDeclaration") &&
    resolveBindingInDeclaration(scope.left, name) !== undefined
  ) {
    // Loop variables receive a new runtime binding per iteration and are never static constants.
    return { kind: "non-const" };
  }

  if (is(scope, "CatchClause") && patternBindsName(scope.param, name)) {
    return { kind: "non-const" };
  }

  if (
    (is(scope, "FunctionDeclaration") || isFunctionNode(scope)) &&
    (scope.params.some((param) => patternBindsName(param, name)) ||
      (is(scope, "FunctionExpression") && scope.id?.name === name))
  ) {
    return { kind: "non-const" };
  }

  return undefined;
}

function resolveConstDeclarator(name: string, fromNode: AstNode): VariableDeclarator | undefined {
  let current: AstNode | null | undefined = fromNode.parent;

  while (current !== null && current !== undefined) {
    const resolved = resolveScopeBinding(current, name);

    if (resolved !== undefined) {
      return resolved.kind === "const" ? resolved.declarator : undefined;
    }

    current = current.parent;
  }

  return undefined;
}

function evaluateBinaryNumber(operator: string, left: number, right: number): number | undefined {
  switch (operator) {
    case "*": {
      return left * right;
    }

    case "**": {
      return left ** right;
    }

    case "+": {
      return left + right;
    }

    case "-": {
      return left - right;
    }

    case "/": {
      return right === 0 ? undefined : left / right;
    }

    default: {
      return undefined;
    }
  }
}

function evaluateIdentifierNumber(
  name: string,
  contextNode: AstNode,
  cache: Map<VariableDeclarator, number | undefined>,
  visiting: Set<VariableDeclarator>
): number | undefined {
  const declarator = resolveConstDeclarator(name, contextNode);

  if (declarator === undefined || declarator.init === null) {
    return undefined;
  }

  if (cache.has(declarator)) {
    return cache.get(declarator);
  }

  if (visiting.has(declarator)) {
    return undefined;
  }

  visiting.add(declarator);
  const value = evaluateStaticNumber(declarator.init, declarator.init, cache, visiting);
  visiting.delete(declarator);
  cache.set(declarator, value);

  return value;
}

function evaluateStaticNumber(
  node: AstNode | undefined,
  contextNode: AstNode,
  cache: Map<VariableDeclarator, number | undefined>,
  visiting = new Set<VariableDeclarator>()
): number | undefined {
  if (node === undefined) {
    return undefined;
  }

  const unwrapped = unwrapExpression(node);

  if (is(unwrapped, "Literal") && isNumber(unwrapped.value) && Number.isFinite(unwrapped.value)) {
    return unwrapped.value;
  }

  if (is(unwrapped, "Identifier")) {
    return evaluateIdentifierNumber(unwrapped.name, contextNode, cache, visiting);
  }

  if (
    is(unwrapped, "UnaryExpression") &&
    (unwrapped.operator === "+" || unwrapped.operator === "-")
  ) {
    const operand = evaluateStaticNumber(unwrapped.argument, contextNode, cache, visiting);

    return operand === undefined ? undefined : unwrapped.operator === "-" ? -operand : operand;
  }

  if (is(unwrapped, "BinaryExpression")) {
    const left = evaluateStaticNumber(unwrapped.left, contextNode, cache, visiting);
    const right = evaluateStaticNumber(unwrapped.right, contextNode, cache, visiting);

    if (left === undefined || right === undefined) {
      return undefined;
    }

    const result = evaluateBinaryNumber(unwrapped.operator, left, right);

    return result !== undefined && Number.isFinite(result) ? result : undefined;
  }

  return undefined;
}

function isAwaitedOrReturned(node: AstNode): boolean {
  let current = node;
  let { parent } = node;

  while (isExpressionWrapper(parent)) {
    current = parent;
    ({ parent } = parent);
  }

  if (is(parent, "AwaitExpression") && parent.argument === current) {
    return true;
  }

  if (is(parent, "ReturnStatement") && parent.argument === current) {
    return true;
  }

  return is(parent, "ArrowFunctionExpression") && parent.body === current;
}

function singleBodyExpression(body: AstNode): AstNode | undefined {
  if (!is(body, "BlockStatement")) {
    return body;
  }

  if (body.body.length !== 1) {
    return undefined;
  }

  const [statement] = body.body;

  if (is(statement, "ExpressionStatement")) {
    return statement.expression;
  }

  if (is(statement, "ReturnStatement") && statement.argument !== null) {
    return statement.argument;
  }

  return undefined;
}

function stripVoid(node: AstNode): AstNode {
  const unwrapped = unwrapExpression(node);

  return is(unwrapped, "UnaryExpression") && unwrapped.operator === "void"
    ? unwrapExpression(unwrapped.argument)
    : unwrapped;
}

function isTimersPromisesSetTimeout(
  callee: AstNode,
  timersPromisesBindings: ModuleBindings,
  timersBindings: ModuleBindings
): boolean {
  if (resolveImportedCallee(callee, timersPromisesBindings) === "setTimeout") {
    return true;
  }

  if (!is(callee, "MemberExpression") || memberPropertyName(callee) !== "setTimeout") {
    return false;
  }

  const object = unwrapExpression(callee.object);

  return (
    is(object, "MemberExpression") &&
    memberPropertyName(object) === "promises" &&
    is(object.object, "Identifier") &&
    timersBindings.namespaces.has(object.object.name)
  );
}

type CallbackSetTimeoutKind = "global" | "timers-module";

function classifyCallbackSetTimeout(
  callee: AstNode,
  timersBindings: ModuleBindings,
  timersPromisesBindings: ModuleBindings
): CallbackSetTimeoutKind | undefined {
  const unwrapped = unwrapExpression(callee);

  if (is(unwrapped, "Identifier")) {
    if (timersBindings.named.get(unwrapped.name) === "setTimeout") {
      return "timers-module";
    }

    if (unwrapped.name === "setTimeout" && !timersPromisesBindings.named.has(unwrapped.name)) {
      return "global";
    }

    return undefined;
  }

  if (!is(unwrapped, "MemberExpression") || memberPropertyName(unwrapped) !== "setTimeout") {
    return undefined;
  }

  const object = unwrapExpression(unwrapped.object);

  if (!is(object, "Identifier")) {
    return undefined;
  }

  if (timersBindings.namespaces.has(object.name)) {
    return "timers-module";
  }

  if (object.name === "globalThis" || object.name === "window") {
    return "global";
  }

  return undefined;
}

function invokesResolve(callback: AstNode, resolveName: string): boolean {
  const unwrapped = unwrapExpression(callback);

  if (is(unwrapped, "Identifier")) {
    return unwrapped.name === resolveName;
  }

  if (!isFunctionNode(unwrapped)) {
    return false;
  }

  const bodyExpression = singleBodyExpression(unwrapped.body);

  if (bodyExpression === undefined) {
    return false;
  }

  const inner = stripVoid(bodyExpression);

  return (
    is(inner, "CallExpression") &&
    is(inner.callee, "Identifier") &&
    inner.callee.name === resolveName
  );
}

function rootCalleeName(callee: AstNode): string | undefined {
  let current = unwrapExpression(callee);

  while (true) {
    if (is(current, "Identifier")) {
      return current.name;
    }

    if (is(current, "MemberExpression")) {
      current = unwrapExpression(current.object);
      continue;
    }

    if (is(current, "CallExpression")) {
      current = unwrapExpression(current.callee);
      continue;
    }

    return undefined;
  }
}

function isUseFakeTimersMember(node: AstNode): boolean {
  const unwrapped = unwrapExpression(node);

  return (
    is(unwrapped, "MemberExpression") &&
    is(unwrapped.object, "Identifier") &&
    RESET_MODULES_OWNERS.has(unwrapped.object.name) &&
    memberPropertyName(unwrapped) === "useFakeTimers"
  );
}

function arrayIncludesLiteral(array: ESTree.ArrayExpression, expected: string): boolean {
  return array.elements.some((element) => {
    if (element === null) {
      return false;
    }

    const unwrappedElement = unwrapExpression(element);

    return is(unwrappedElement, "Literal") && unwrappedElement.value === expected;
  });
}

function fakeTimersCallFakesSetTimeout(node: CallExpression): boolean {
  if (!isUseFakeTimersMember(node.callee)) {
    return false;
  }

  const [configArg] = node.arguments;

  if (configArg === undefined) {
    return true;
  }

  const unwrappedConfig = unwrapExpression(configArg);

  if (!is(unwrappedConfig, "ObjectExpression")) {
    return true;
  }

  let fakesSetTimeout = true;

  for (const property of unwrappedConfig.properties) {
    if (!is(property, "Property")) {
      continue;
    }

    const key = staticKeyName(property);

    if (key !== "toFake" && key !== "toNotFake") {
      continue;
    }

    const value = unwrapExpression(property.value);

    if (!is(value, "ArrayExpression")) {
      continue;
    }

    if (key === "toFake") {
      fakesSetTimeout = arrayIncludesLiteral(value, "setTimeout");
    } else if (arrayIncludesLiteral(value, "setTimeout")) {
      fakesSetTimeout = false;
    }
  }

  return fakesSetTimeout;
}

function expressionEnablesFakeSetTimeout(node: AstNode | null | undefined): boolean {
  if (node === null || node === undefined) {
    return false;
  }

  const unwrapped = unwrapExpression(node);

  if (is(unwrapped, "CallExpression")) {
    if (fakeTimersCallFakesSetTimeout(unwrapped)) {
      return true;
    }

    const rootName = rootCalleeName(unwrapped.callee);

    if (
      rootName !== undefined &&
      (TEST_CASE_CALL_NAMES.has(rootName) || SUITE_CALL_NAMES.has(rootName))
    ) {
      return false;
    }

    if (is(unwrapped.callee, "MemberExpression")) {
      return expressionEnablesFakeSetTimeout(unwrapped.callee.object);
    }

    return false;
  }

  if (is(unwrapped, "AwaitExpression")) {
    return expressionEnablesFakeSetTimeout(unwrapped.argument);
  }

  if (is(unwrapped, "SequenceExpression")) {
    return unwrapped.expressions.some((item) => expressionEnablesFakeSetTimeout(item));
  }

  return false;
}

function statementEnablesFakeSetTimeout(statement: AstNode | null | undefined): boolean {
  if (statement === null || statement === undefined) {
    return false;
  }

  if (is(statement, "ExpressionStatement")) {
    return expressionEnablesFakeSetTimeout(statement.expression);
  }

  if (is(statement, "BlockStatement")) {
    return statement.body.some((item) => statementEnablesFakeSetTimeout(item));
  }

  if (is(statement, "IfStatement")) {
    return (
      statementEnablesFakeSetTimeout(statement.consequent) ||
      statementEnablesFakeSetTimeout(statement.alternate)
    );
  }

  if (is(statement, "TryStatement")) {
    return (
      statementEnablesFakeSetTimeout(statement.block) ||
      statementEnablesFakeSetTimeout(statement.handler?.body) ||
      statementEnablesFakeSetTimeout(statement.finalizer)
    );
  }

  if (is(statement, "SwitchStatement")) {
    return statement.cases.some((switchCase) =>
      switchCase.consequent.some((item) => statementEnablesFakeSetTimeout(item))
    );
  }

  if (
    is(statement, "ForStatement") ||
    isForInOrOfStatement(statement) ||
    is(statement, "WhileStatement") ||
    is(statement, "DoWhileStatement") ||
    is(statement, "LabeledStatement")
  ) {
    return statementEnablesFakeSetTimeout(statement.body);
  }

  if (is(statement, "ReturnStatement")) {
    return expressionEnablesFakeSetTimeout(statement.argument);
  }

  return false;
}

function functionBodyEnablesFakeSetTimeout(body: AstNode): boolean {
  return is(body, "BlockStatement")
    ? statementEnablesFakeSetTimeout(body)
    : expressionEnablesFakeSetTimeout(body);
}

function setupHookEnablesFakeSetTimeout(statement: AstNode): boolean {
  if (!is(statement, "ExpressionStatement")) {
    return false;
  }

  const expression = unwrapExpression(statement.expression);

  if (!is(expression, "CallExpression")) {
    return false;
  }

  const name = calleeName(expression.callee);

  if (name === undefined || !SETUP_HOOK_NAMES.has(name)) {
    return false;
  }

  return expression.arguments.some((argument) => {
    if (isUseFakeTimersMember(argument)) {
      return true;
    }

    return isFunctionNode(argument) && functionBodyEnablesFakeSetTimeout(argument.body);
  });
}

function suiteStatementsEnableFakeSetTimeout(statements: readonly AstNode[]): boolean {
  return statements.some(
    (statement) =>
      setupHookEnablesFakeSetTimeout(statement) || statementEnablesFakeSetTimeout(statement)
  );
}

function cachedBodyFakeSetTimeout(body: AstNode, cache: Map<AstNode, boolean>): boolean {
  const cached = cache.get(body);

  if (cached !== undefined) {
    return cached;
  }

  const value = functionBodyEnablesFakeSetTimeout(body);
  cache.set(body, value);

  return value;
}

function cachedSuiteFakeSetTimeout(
  scopeNode: AstNode,
  statements: readonly AstNode[],
  cache: Map<AstNode, boolean>
): boolean {
  const cached = cache.get(scopeNode);

  if (cached !== undefined) {
    return cached;
  }

  const value = suiteStatementsEnableFakeSetTimeout(statements);
  cache.set(scopeNode, value);

  return value;
}

function isUnderFakeSetTimeout(node: AstNode, cache: Map<AstNode, boolean>): boolean {
  let current = node;
  let { parent } = node;

  while (parent !== null && parent !== undefined) {
    if (
      isFunctionNode(current) &&
      is(parent, "CallExpression") &&
      parent.arguments.includes(current)
    ) {
      const name = rootCalleeName(parent.callee);

      if (
        name !== undefined &&
        TEST_CASE_CALL_NAMES.has(name) &&
        cachedBodyFakeSetTimeout(current.body, cache)
      ) {
        return true;
      }

      if (
        name !== undefined &&
        SUITE_CALL_NAMES.has(name) &&
        is(current.body, "BlockStatement") &&
        cachedSuiteFakeSetTimeout(current.body, current.body.body, cache)
      ) {
        return true;
      }
    } else if (is(parent, "Program") && cachedSuiteFakeSetTimeout(parent, parent.body, cache)) {
      return true;
    }

    current = parent;
    ({ parent } = parent);
  }

  return false;
}

function isInsideLoop(node: AstNode): boolean {
  let child = node;
  let current = node.parent;

  while (current !== null && current !== undefined) {
    if (is(current, "FunctionDeclaration") || isFunctionNode(current)) {
      return false;
    }

    if (is(current, "WhileStatement") || is(current, "DoWhileStatement")) {
      return true;
    }

    if (is(current, "ForStatement") && child !== current.init) {
      return true;
    }

    if (isForInOrOfStatement(current) && child === current.body) {
      return true;
    }

    child = current;
    current = current.parent;
  }

  return false;
}

interface PromiseSleepMatch {
  readonly delayArgument: AstNode | undefined;
  readonly isGlobalTimer: boolean;
  readonly timerCall: CallExpression;
}

function matchPromiseSleep(
  node: ESTree.NewExpression,
  timersBindings: ModuleBindings,
  timersPromisesBindings: ModuleBindings
): PromiseSleepMatch | undefined {
  if (!is(node.callee, "Identifier") || node.callee.name !== "Promise") {
    return undefined;
  }

  const [executor] = node.arguments;

  if (!isFunctionNode(executor)) {
    return undefined;
  }

  const [firstParam] = executor.params;

  if (!is(firstParam, "Identifier")) {
    return undefined;
  }

  const bodyExpression = singleBodyExpression(executor.body);

  if (bodyExpression === undefined) {
    return undefined;
  }

  const inner = stripVoid(bodyExpression);

  if (!is(inner, "CallExpression")) {
    return undefined;
  }

  const timerKind = classifyCallbackSetTimeout(
    inner.callee,
    timersBindings,
    timersPromisesBindings
  );

  if (timerKind === undefined) {
    return undefined;
  }

  const [callback, delayArgument] = inner.arguments;

  if (callback === undefined || !invokesResolve(callback, firstParam.name)) {
    return undefined;
  }

  return { delayArgument, isGlobalTimer: timerKind === "global", timerCall: inner };
}

function reportLoopSleep(context: RuleContext, node: AstNode): void {
  context.report({
    message:
      "Do not poll with a sleep loop in tests. Use `expect.poll`, `vi.waitFor`, `vi.waitUntil`, or Playwright web-first assertions.",
    node
  });
}

function reportFixedSleep(context: RuleContext, node: AstNode, ms: number, maxMs: number): void {
  context.report({
    message: `Fixed ${String(ms)}ms sleep exceeds the ${String(maxMs)}ms test limit. Wait on a condition with \`expect.poll\`, \`vi.waitFor\`, \`vi.waitUntil\`, or Playwright web-first assertions, or coordinate with \`Promise.withResolvers()\` or fake timers.`,
    node
  });
}

function checkSleepCall(
  context: RuleContext,
  node: AstNode,
  delayArgument: AstNode | undefined,
  maxMs: number,
  constValueCache: Map<VariableDeclarator, number | undefined>
): void {
  if (isInsideLoop(node)) {
    reportLoopSleep(context, node);

    return;
  }

  const ms = evaluateStaticNumber(delayArgument, node, constValueCache);

  if (ms !== undefined && ms > maxMs) {
    reportFixedSleep(context, node, ms, maxMs);
  }
}

function isBunMethodCall(callee: AstNode, methodName: string): boolean {
  return (
    is(callee, "MemberExpression") &&
    is(callee.object, "Identifier") &&
    callee.object.name === "Bun" &&
    memberPropertyName(callee) === methodName
  );
}

const noTestSleep: Rule = {
  create(context) {
    const maxMs = readMaxSleepMs(context.options);
    const constValueCache = new Map<VariableDeclarator, number | undefined>();
    const fakeTimersCache = new Map<AstNode, boolean>();
    let timersBindings: ModuleBindings = { named: new Map(), namespaces: new Set() };
    let timersPromisesBindings: ModuleBindings = { named: new Map(), namespaces: new Set() };

    return {
      CallExpression(node) {
        const { callee } = node;

        if (is(callee, "MemberExpression") && memberPropertyName(callee) === "waitForTimeout") {
          context.report({
            message:
              "Do not use `waitForTimeout(...)` in tests. Wait on a condition with `expect.poll`, locator auto-waiting, or Playwright web-first assertions.",
            node
          });

          return;
        }

        if (isBunMethodCall(callee, "sleepSync")) {
          checkSleepCall(context, node, node.arguments[0], maxMs, constValueCache);

          return;
        }

        if (!isAwaitedOrReturned(node)) {
          return;
        }

        const isAsyncSleepCall =
          isBunMethodCall(callee, "sleep") ||
          isTimersPromisesSetTimeout(callee, timersPromisesBindings, timersBindings) ||
          (is(callee, "Identifier") && DIRECT_SLEEP_NAMES.has(callee.name));

        if (isAsyncSleepCall) {
          checkSleepCall(context, node, node.arguments[0], maxMs, constValueCache);
        }
      },
      NewExpression(node) {
        if (!isAwaitedOrReturned(node)) {
          return;
        }

        const match = matchPromiseSleep(node, timersBindings, timersPromisesBindings);

        if (match === undefined) {
          return;
        }

        if (match.isGlobalTimer && isUnderFakeSetTimeout(node, fakeTimersCache)) {
          return;
        }

        if (isInsideLoop(node)) {
          reportLoopSleep(context, node);

          return;
        }

        const ms = evaluateStaticNumber(match.delayArgument, match.timerCall, constValueCache);

        if (ms !== undefined && ms > maxMs) {
          reportFixedSleep(context, node, ms, maxMs);
        }
      },
      Program(node) {
        timersBindings = collectModuleBindings(node, (source) => TIMERS_MODULES.has(source));
        timersPromisesBindings = collectModuleBindings(node, (source) =>
          TIMERS_PROMISES_MODULES.has(source)
        );
      }
    };
  },
  meta: {
    docs: {
      description:
        "Disallow `waitForTimeout`, sleep-in-loop polling, and fixed sleeps above `maxMs` in test files."
    },
    schema: [
      {
        additionalProperties: false,
        properties: {
          maxMs: { minimum: 0, type: "number" }
        },
        type: "object"
      }
    ],
    type: "problem"
  }
};

function isResetModulesMember(node: AstNode): boolean {
  const unwrapped = unwrapExpression(node);

  return (
    is(unwrapped, "MemberExpression") &&
    is(unwrapped.object, "Identifier") &&
    RESET_MODULES_OWNERS.has(unwrapped.object.name) &&
    memberPropertyName(unwrapped) === "resetModules"
  );
}

function isPerTestHookCall(node: CallExpression): boolean {
  const name = calleeName(node.callee);

  return name !== undefined && PER_TEST_HOOK_NAMES.has(name);
}

function isInsidePerTestHook(node: AstNode): boolean {
  let current = node;
  let { parent } = node;

  while (parent !== null && parent !== undefined) {
    if (
      isFunctionNode(current) &&
      is(parent, "CallExpression") &&
      isPerTestHookCall(parent) &&
      parent.arguments.includes(current)
    ) {
      return true;
    }

    current = parent;
    ({ parent } = parent);
  }

  return false;
}

const RESET_MODULES_MESSAGE =
  "Do not call `resetModules()` in `beforeEach` or `afterEach`. Re-importing the module graph per test slows suites down. Reset state through factories or explicit lifecycle methods.";

const noResetModulesInHooks: Rule = {
  create(context) {
    return {
      CallExpression(node) {
        if (isPerTestHookCall(node)) {
          for (const argument of node.arguments) {
            if (isResetModulesMember(argument)) {
              context.report({ message: RESET_MODULES_MESSAGE, node: argument });
            }
          }

          return;
        }

        if (isResetModulesMember(node.callee) && isInsidePerTestHook(node)) {
          context.report({ message: RESET_MODULES_MESSAGE, node });
        }
      }
    };
  },
  meta: {
    docs: {
      description: "Disallow `vi.resetModules()` and `jest.resetModules()` inside per-test hooks."
    },
    schema: [],
    type: "problem"
  }
};

function isRelativeOrAliasPath(source: string): boolean {
  return (
    source.startsWith(".") ||
    source.startsWith("/") ||
    source.startsWith("@/") ||
    source.startsWith("~/")
  );
}

function isTestImportSpecifier(source: string): boolean {
  const clean = source.split(/[?#]/u)[0] ?? source;

  if (TEST_IMPORT_EXACT_PACKAGES.has(clean)) {
    return true;
  }

  if (TEST_IMPORT_PACKAGE_PREFIXES.some((prefix) => clean.startsWith(prefix))) {
    return true;
  }

  if (isRelativeOrAliasPath(clean)) {
    return TEST_FILE_SUFFIX.test(clean) || TEST_DIRECTORY_SEGMENT.test(clean);
  }

  return false;
}

function reportIfTestImport(context: RuleContext, node: AstNode, source: string | undefined): void {
  if (source !== undefined && isTestImportSpecifier(source)) {
    context.report({
      message: `Do not import or re-export test module \`${source}\` in production code.`,
      node
    });
  }
}

const noTestImportsInProduction: Rule = {
  create(context) {
    return {
      ExportAllDeclaration(node) {
        if (node.exportKind === "type") {
          return;
        }

        reportIfTestImport(context, node, staticName(node.source));
      },
      ExportNamedDeclaration(node) {
        if (node.source === null || node.source === undefined || node.exportKind === "type") {
          return;
        }

        reportIfTestImport(context, node, staticName(node.source));
      },
      ImportDeclaration(node) {
        if (node.importKind === "type") {
          return;
        }

        reportIfTestImport(context, node, staticName(node.source));
      },
      ImportExpression(node) {
        reportIfTestImport(context, node, staticName(node.source));
      }
    };
  },
  meta: {
    docs: {
      description:
        "Disallow runtime imports and re-exports of test packages or test files in production code."
    },
    schema: [],
    type: "problem"
  }
};

const mtsPlugin = {
  meta: { name: "mts" },
  rules: {
    "no-raw-detached-spawn": noRawDetachedSpawn,
    "no-raw-temp-dir": noRawTempDir,
    "no-reset-modules-in-hooks": noResetModulesInHooks,
    "no-test-hooks-in-production": noTestHooksInProduction,
    "no-test-imports-in-production": noTestImportsInProduction,
    "no-test-sleep": noTestSleep,
    "require-disposable-using": requireDisposableUsing,
    "require-suppression-reason": requireSuppressionReason
  }
};

export default mtsPlugin;
