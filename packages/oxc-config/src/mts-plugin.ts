/**
 * First-party Oxlint JavaScript plugin that enforces test cleanup, test guardrails, and suppression
 * reasons.
 *
 * Oxlint loads this file directly. Keep it free of runtime dependencies and of TypeScript syntax
 * that Node's type stripping cannot erase.
 */

interface SourceLocation {
  readonly end: { readonly column: number; readonly line: number };
  readonly start: { readonly column: number; readonly line: number };
}

interface AstNode {
  readonly loc?: SourceLocation;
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

interface ImportSpecifierNode extends AstNode {
  readonly imported?: AstNode;
  readonly importKind?: "type" | "value";
  readonly local: Identifier;
}

interface ImportDeclaration extends AstNode {
  readonly importKind?: "type" | "value";
  readonly source: Literal;
  readonly specifiers: readonly ImportSpecifierNode[];
  readonly type: "ImportDeclaration";
}

interface Program extends AstNode {
  readonly body: readonly AstNode[];
  readonly type: "Program";
}

interface VariableDeclarator extends AstNode {
  readonly id: AstNode;
  readonly init: AstNode | null;
  readonly type: "VariableDeclarator";
}

interface VariableDeclaration extends AstNode {
  readonly declarations: readonly VariableDeclarator[];
  readonly kind: string;
  readonly type: "VariableDeclaration";
}

interface ArrayExpression extends AstNode {
  readonly elements: readonly (AstNode | null)[];
  readonly type: "ArrayExpression";
}

interface ArrayPattern extends AstNode {
  readonly elements: readonly (AstNode | null)[];
  readonly type: "ArrayPattern";
}

interface AssignmentPattern extends AstNode {
  readonly left: AstNode;
  readonly type: "AssignmentPattern";
}

interface AwaitExpression extends AstNode {
  readonly argument: AstNode;
  readonly type: "AwaitExpression";
}

interface ArrowFunctionExpression extends AstNode {
  readonly body: AstNode;
  readonly params: readonly AstNode[];
  readonly type: "ArrowFunctionExpression";
}

interface BinaryExpression extends AstNode {
  readonly left: AstNode;
  readonly operator: string;
  readonly right: AstNode;
  readonly type: "BinaryExpression";
}

interface BlockStatement extends AstNode {
  readonly body: readonly AstNode[];
  readonly type: "BlockStatement";
}

interface CatchClause extends AstNode {
  readonly body: BlockStatement;
  readonly param: AstNode | null;
  readonly type: "CatchClause";
}

interface ClassDeclaration extends AstNode {
  readonly id: Identifier | null;
  readonly type: "ClassDeclaration";
}

interface DoWhileStatement extends AstNode {
  readonly body: AstNode;
  readonly type: "DoWhileStatement";
}

interface ExportAllDeclaration extends AstNode {
  readonly exportKind?: "type" | "value";
  readonly source: Literal;
  readonly type: "ExportAllDeclaration";
}

interface ExportSpecifier extends AstNode {
  readonly exported: AstNode;
  readonly exportKind?: "type" | "value";
  readonly local: AstNode;
  readonly type: "ExportSpecifier";
}

interface ExportNamedDeclaration extends AstNode {
  readonly declaration?: AstNode | null;
  readonly exportKind?: "type" | "value";
  readonly source?: Literal | null;
  readonly specifiers: readonly ExportSpecifier[];
  readonly type: "ExportNamedDeclaration";
}

interface ExpressionStatement extends AstNode {
  readonly expression: AstNode;
  readonly type: "ExpressionStatement";
}

interface ExpressionWrapper extends AstNode {
  readonly expression: AstNode;
}

interface ForInOrOfStatement extends AstNode {
  readonly body: AstNode;
  readonly left: AstNode;
  readonly type: "ForInStatement" | "ForOfStatement";
}

interface ForStatement extends AstNode {
  readonly body: AstNode;
  readonly init: AstNode | null;
  readonly type: "ForStatement";
}

interface FunctionDeclaration extends AstNode {
  readonly body: BlockStatement;
  readonly id: Identifier | null;
  readonly params: readonly AstNode[];
  readonly type: "FunctionDeclaration";
}

interface FunctionExpression extends AstNode {
  readonly body: AstNode;
  readonly id: Identifier | null;
  readonly params: readonly AstNode[];
  readonly type: "FunctionExpression";
}

interface IfStatement extends AstNode {
  readonly alternate: AstNode | null;
  readonly consequent: AstNode;
  readonly type: "IfStatement";
}

interface ImportExpression extends AstNode {
  readonly source: AstNode;
  readonly type: "ImportExpression";
}

interface LabeledStatement extends AstNode {
  readonly body: AstNode;
  readonly type: "LabeledStatement";
}

interface MetaProperty extends AstNode {
  readonly meta: Identifier;
  readonly property: Identifier;
  readonly type: "MetaProperty";
}

interface MethodDefinition extends AstNode {
  readonly computed: boolean;
  readonly key: AstNode;
  readonly type: "MethodDefinition";
}

interface NewExpression extends AstNode {
  readonly arguments: readonly AstNode[];
  readonly callee: AstNode;
  readonly type: "NewExpression";
}

interface ObjectPattern extends AstNode {
  readonly properties: readonly AstNode[];
  readonly type: "ObjectPattern";
}

interface PropertyDefinition extends AstNode {
  readonly computed: boolean;
  readonly key: AstNode;
  readonly type: "PropertyDefinition";
}

interface RestElement extends AstNode {
  readonly argument: AstNode;
  readonly type: "RestElement";
}

interface ReturnStatement extends AstNode {
  readonly argument: AstNode | null;
  readonly type: "ReturnStatement";
}

interface SequenceExpression extends AstNode {
  readonly expressions: readonly AstNode[];
  readonly type: "SequenceExpression";
}

interface SwitchCase extends AstNode {
  readonly consequent: readonly AstNode[];
  readonly type: "SwitchCase";
}

interface SwitchStatement extends AstNode {
  readonly cases: readonly SwitchCase[];
  readonly type: "SwitchStatement";
}

interface TryStatement extends AstNode {
  readonly block: BlockStatement;
  readonly finalizer: BlockStatement | null;
  readonly handler: CatchClause | null;
  readonly type: "TryStatement";
}

interface UnaryExpression extends AstNode {
  readonly argument: AstNode;
  readonly operator: string;
  readonly type: "UnaryExpression";
}

interface WhileStatement extends AstNode {
  readonly body: AstNode;
  readonly type: "WhileStatement";
}

interface Comment {
  readonly loc: SourceLocation;
  readonly type: string;
  readonly value: string;
}

type ReportDescriptor =
  | { readonly loc: SourceLocation; readonly message: string }
  | { readonly message: string; readonly node: AstNode };

interface RuleContext {
  readonly options: readonly unknown[];
  readonly report: (descriptor: ReportDescriptor) => void;
  readonly sourceCode: { readonly getAllComments: () => readonly Comment[] };
}

interface RuleVisitor {
  readonly BinaryExpression?: (node: BinaryExpression) => void;
  readonly CallExpression?: (node: CallExpression) => void;
  readonly ExportAllDeclaration?: (node: ExportAllDeclaration) => void;
  readonly ExportNamedDeclaration?: (node: ExportNamedDeclaration) => void;
  readonly ExportSpecifier?: (node: ExportSpecifier) => void;
  readonly FunctionDeclaration?: (node: FunctionDeclaration) => void;
  readonly ImportDeclaration?: (node: ImportDeclaration) => void;
  readonly ImportExpression?: (node: ImportExpression) => void;
  readonly MemberExpression?: (node: MemberExpression) => void;
  readonly MethodDefinition?: (node: MethodDefinition) => void;
  readonly NewExpression?: (node: NewExpression) => void;
  readonly Program?: (node: Program) => void;
  readonly Property?: (node: Property) => void;
  readonly PropertyDefinition?: (node: PropertyDefinition) => void;
  readonly VariableDeclarator?: (node: VariableDeclarator) => void;
}

interface Rule {
  readonly create: (context: RuleContext) => RuleVisitor;
  readonly meta: {
    readonly docs: { readonly description: string };
    readonly schema: readonly unknown[];
    readonly type: "problem" | "suggestion";
  };
}

const FS_MODULES = new Set(["fs", "fs/promises", "node:fs", "node:fs/promises"]);
const CHILD_PROCESS_MODULES = new Set(["child_process", "node:child_process"]);
const RAW_TEMP_DIR_FUNCTIONS = new Set(["mkdtemp", "mkdtempSync"]);
const SPAWN_FUNCTIONS = new Set(["execFile", "fork", "spawn"]);
const BUN_SPAWN_FUNCTIONS = new Set(["spawn", "spawnSync"]);
const DISPOSABLE_STACK_METHODS = new Set(["adopt", "use"]);

/** Kit functions whose results own cleanup and must be bound with `using` or `await using`. */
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

function isIdentifier(node: AstNode | null | undefined): node is Identifier {
  return node?.type === "Identifier";
}

function isLiteral(node: AstNode | null | undefined): node is Literal {
  return node?.type === "Literal";
}

function isMemberExpression(node: AstNode | null | undefined): node is MemberExpression {
  return node?.type === "MemberExpression";
}

function isCallExpression(node: AstNode | null | undefined): node is CallExpression {
  return node?.type === "CallExpression";
}

function isObjectExpression(node: AstNode | null | undefined): node is ObjectExpression {
  return node?.type === "ObjectExpression";
}

function isProperty(node: AstNode | null | undefined): node is Property {
  return node?.type === "Property";
}

function isImportDeclaration(node: AstNode | null | undefined): node is ImportDeclaration {
  return node?.type === "ImportDeclaration";
}

function isVariableDeclarator(node: AstNode | null | undefined): node is VariableDeclarator {
  return node?.type === "VariableDeclarator";
}

function isVariableDeclaration(node: AstNode | null | undefined): node is VariableDeclaration {
  return node?.type === "VariableDeclaration";
}

function isArrayExpression(node: AstNode | null | undefined): node is ArrayExpression {
  return node?.type === "ArrayExpression";
}

function isArrayPattern(node: AstNode | null | undefined): node is ArrayPattern {
  return node?.type === "ArrayPattern";
}

function isAssignmentPattern(node: AstNode | null | undefined): node is AssignmentPattern {
  return node?.type === "AssignmentPattern";
}

function isAwaitExpression(node: AstNode | null | undefined): node is AwaitExpression {
  return node?.type === "AwaitExpression";
}

function isArrowFunctionExpression(
  node: AstNode | null | undefined
): node is ArrowFunctionExpression {
  return node?.type === "ArrowFunctionExpression";
}

function isBinaryExpression(node: AstNode | null | undefined): node is BinaryExpression {
  return node?.type === "BinaryExpression";
}

function isBlockStatement(node: AstNode | null | undefined): node is BlockStatement {
  return node?.type === "BlockStatement";
}

function isCatchClause(node: AstNode | null | undefined): node is CatchClause {
  return node?.type === "CatchClause";
}

function isClassDeclaration(node: AstNode | null | undefined): node is ClassDeclaration {
  return node?.type === "ClassDeclaration";
}

function isDoWhileStatement(node: AstNode | null | undefined): node is DoWhileStatement {
  return node?.type === "DoWhileStatement";
}

function isExportNamedDeclaration(
  node: AstNode | null | undefined
): node is ExportNamedDeclaration {
  return node?.type === "ExportNamedDeclaration";
}

function isExpressionStatement(node: AstNode | null | undefined): node is ExpressionStatement {
  return node?.type === "ExpressionStatement";
}

function isExpressionWrapper(node: AstNode | null | undefined): node is ExpressionWrapper {
  return (
    node !== null &&
    node !== undefined &&
    EXPRESSION_WRAPPERS.has(node.type) &&
    "expression" in node
  );
}

function isForInOrOfStatement(node: AstNode | null | undefined): node is ForInOrOfStatement {
  return node?.type === "ForInStatement" || node?.type === "ForOfStatement";
}

function isForStatement(node: AstNode | null | undefined): node is ForStatement {
  return node?.type === "ForStatement";
}

function isFunctionDeclaration(node: AstNode | null | undefined): node is FunctionDeclaration {
  return node?.type === "FunctionDeclaration";
}

function isFunctionExpression(node: AstNode | null | undefined): node is FunctionExpression {
  return node?.type === "FunctionExpression";
}

function isFunctionNode(
  node: AstNode | null | undefined
): node is ArrowFunctionExpression | FunctionExpression {
  return isArrowFunctionExpression(node) || isFunctionExpression(node);
}

function isIfStatement(node: AstNode | null | undefined): node is IfStatement {
  return node?.type === "IfStatement";
}

function isLabeledStatement(node: AstNode | null | undefined): node is LabeledStatement {
  return node?.type === "LabeledStatement";
}

function isMetaProperty(node: AstNode | null | undefined): node is MetaProperty {
  return node?.type === "MetaProperty";
}

function isObjectPattern(node: AstNode | null | undefined): node is ObjectPattern {
  return node?.type === "ObjectPattern";
}

function isProgram(node: AstNode | null | undefined): node is Program {
  return node?.type === "Program";
}

function isRestElement(node: AstNode | null | undefined): node is RestElement {
  return node?.type === "RestElement";
}

function isReturnStatement(node: AstNode | null | undefined): node is ReturnStatement {
  return node?.type === "ReturnStatement";
}

function isSequenceExpression(node: AstNode | null | undefined): node is SequenceExpression {
  return node?.type === "SequenceExpression";
}

function isSwitchStatement(node: AstNode | null | undefined): node is SwitchStatement {
  return node?.type === "SwitchStatement";
}

function isTryStatement(node: AstNode | null | undefined): node is TryStatement {
  return node?.type === "TryStatement";
}

function isUnaryExpression(node: AstNode | null | undefined): node is UnaryExpression {
  return node?.type === "UnaryExpression";
}

function isWhileStatement(node: AstNode | null | undefined): node is WhileStatement {
  return node?.type === "WhileStatement";
}

function unwrapExpression(node: AstNode): AstNode {
  let current = node;

  while (isExpressionWrapper(current)) {
    current = current.expression;
  }

  return current;
}

function staticName(node: AstNode | null | undefined): string | undefined {
  if (isIdentifier(node)) {
    return node.name;
  }

  if (isLiteral(node) && isString(node.value)) {
    return node.value;
  }

  return undefined;
}

function memberPropertyName(node: MemberExpression): string | undefined {
  return node.computed && !isLiteral(node.property) ? undefined : staticName(node.property);
}

interface ModuleBindings {
  /** Local name to imported export name for named imports. */
  readonly named: Map<string, string>;
  /** Local names bound to the whole module (default or namespace imports). */
  readonly namespaces: Set<string>;
}

function collectModuleBindings(
  program: Program,
  isTargetModule: (source: string) => boolean
): ModuleBindings {
  const bindings: ModuleBindings = { named: new Map(), namespaces: new Set() };

  for (const statement of program.body) {
    if (!isImportDeclaration(statement)) {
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
 * Resolve the imported function name a call targets, for `name()`, `ns.name()`, and
 * `ns.promises.name()` shapes. Returns `undefined` when the callee is not bound to the module.
 */
function resolveImportedCallee(callee: AstNode, bindings: ModuleBindings): string | undefined {
  if (isIdentifier(callee)) {
    return bindings.named.get(callee.name);
  }

  if (!isMemberExpression(callee)) {
    return undefined;
  }

  const propertyName = memberPropertyName(callee);
  let { object } = callee;

  if (isMemberExpression(object) && memberPropertyName(object) === "promises") {
    ({ object } = object);
  }

  if (isIdentifier(object) && bindings.namespaces.has(object.name)) {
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

        if (isMemberExpression(callee) && memberPropertyName(callee) === "makeTempDirectory") {
          context.report({
            message:
              "Use Effect's scoped `makeTempDirectoryScoped` so the directory is removed when the scope closes.",
            node
          });

          return;
        }

        const name = resolveImportedCallee(callee, fsBindings);

        if (name !== undefined && RAW_TEMP_DIR_FUNCTIONS.has(name)) {
          context.report({
            message: `Raw \`${name}\` leaks its directory when a test fails. Use \`createTempDir\` or \`createTempDirSync\` from \`@monke-together-strong/kit/temp\`, or \`fs.mkdtempDisposable*\`, bound with \`await using\` or \`using\`.`,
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
  if (isIdentifier(callee)) {
    return callee.name;
  }

  return isMemberExpression(callee) ? memberPropertyName(callee) : undefined;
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

  if (isAwaitExpression(parent) && parent.argument === node) {
    node = parent;
    ({ parent } = parent);
  }

  if (isVariableDeclarator(parent) && parent.init === node) {
    const declaration = parent.parent;

    return (
      isVariableDeclaration(declaration) &&
      (declaration.kind === "using" || declaration.kind === "await using")
    );
  }

  if (parent?.type === "ReturnStatement") {
    return true;
  }

  if (isArrowFunctionExpression(parent) && parent.body === node) {
    return true;
  }

  if (isCallExpression(parent) && parent.arguments.includes(node)) {
    const stackMethod = isMemberExpression(parent.callee)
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
          message: `Bind \`${name}(...)\` with \`using\` or \`await using\`, return it from a helper, or pass it to \`DisposableStack.use\` so cleanup runs when the test throws.`,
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
      description: "Require disposable test resources to be bound with `using` or `await using`."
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
  if (isMemberExpression(callee)) {
    const propertyName = memberPropertyName(callee);

    if (isIdentifier(callee.object) && callee.object.name === "Bun") {
      return propertyName !== undefined && BUN_SPAWN_FUNCTIONS.has(propertyName);
    }

    // cross-spawn exposes `spawn.sync(...)` on its default export.
    if (
      isIdentifier(callee.object) &&
      crossSpawnBindings.namespaces.has(callee.object.name) &&
      propertyName === "sync"
    ) {
      return true;
    }
  }

  if (isIdentifier(callee) && crossSpawnBindings.namespaces.has(callee.name)) {
    return true;
  }

  const name =
    resolveImportedCallee(callee, childProcessBindings) ??
    resolveImportedCallee(callee, crossSpawnBindings);

  return name !== undefined && SPAWN_FUNCTIONS.has(name);
}

function findDetachedProperty(node: CallExpression): Property | undefined {
  for (const argument of node.arguments) {
    if (!isObjectExpression(argument)) {
      continue;
    }

    for (const property of argument.properties) {
      if (
        isProperty(property) &&
        !(property.computed && !isLiteral(property.key)) &&
        staticName(property.key) === "detached" &&
        !(isLiteral(property.value) && property.value.value === false)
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
              "Detached children escape test teardown and outlive the run. Use `spawnManagedProcess` from `@monke-together-strong/kit/process` bound with `await using`.",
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
  return node.computed && !isLiteral(node.key) ? undefined : staticName(node.key);
}

function isImportMeta(node: AstNode): boolean {
  const unwrapped = unwrapExpression(node);

  return (
    isMetaProperty(unwrapped) &&
    unwrapped.meta.name === "import" &&
    unwrapped.property.name === "meta"
  );
}

function isTestEnvModeExpression(node: AstNode): boolean {
  const unwrapped = unwrapExpression(node);

  if (!isMemberExpression(unwrapped)) {
    return false;
  }

  const prop = memberPropertyName(unwrapped);

  if (prop === "NODE_ENV") {
    return true;
  }

  if (prop === "MODE") {
    const object = unwrapExpression(unwrapped.object);

    return (
      isMemberExpression(object) &&
      memberPropertyName(object) === "env" &&
      isImportMeta(object.object)
    );
  }

  return false;
}

function isTestModeLiteral(node: AstNode): boolean {
  const unwrapped = unwrapExpression(node);

  return isLiteral(unwrapped) && unwrapped.value === "test";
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
          (isExportNamedDeclaration(node.parent) && node.parent.exportKind === "type")
        ) {
          return;
        }

        const exportedName = staticName(node.exported);
        const localName = staticName(node.local);

        const isReExport =
          isExportNamedDeclaration(node.parent) &&
          node.parent.source !== null &&
          node.parent.source !== undefined;

        if (exportedName !== localName || isReExport) {
          reportTestHookName(context, node, exportedName);
        }
      },
      FunctionDeclaration(node) {
        if (isIdentifier(node.id)) {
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
        if (isIdentifier(node.id)) {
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

  if (isIdentifier(pattern)) {
    return pattern.name === name;
  }

  if (isAssignmentPattern(pattern)) {
    return patternBindsName(pattern.left, name);
  }

  if (isRestElement(pattern)) {
    return patternBindsName(pattern.argument, name);
  }

  if (isArrayPattern(pattern)) {
    return pattern.elements.some((element) => patternBindsName(element, name));
  }

  if (isObjectPattern(pattern)) {
    return pattern.properties.some((property) =>
      isRestElement(property)
        ? patternBindsName(property.argument, name)
        : isProperty(property) && patternBindsName(property.value, name)
    );
  }

  return false;
}

type BindingResolution =
  | { readonly declarator: VariableDeclarator; readonly kind: "const" }
  | { readonly kind: "non-const" }
  | undefined;

function resolveBindingInDeclaration(
  declaration: VariableDeclaration,
  name: string
): BindingResolution {
  for (const declarator of declaration.declarations) {
    if (!patternBindsName(declarator.id, name)) {
      continue;
    }

    if (declaration.kind === "const" && isIdentifier(declarator.id) && declarator.init !== null) {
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
    const inner = isExportNamedDeclaration(statement)
      ? (statement.declaration ?? undefined)
      : statement;

    if (isVariableDeclaration(inner)) {
      const resolved = resolveBindingInDeclaration(inner, name);

      if (resolved !== undefined) {
        return resolved;
      }
    } else if (
      (isFunctionDeclaration(inner) || isClassDeclaration(inner)) &&
      inner.id?.name === name
    ) {
      return { kind: "non-const" };
    } else if (
      isImportDeclaration(statement) &&
      statement.specifiers.some((specifier) => specifier.local.name === name)
    ) {
      return { kind: "non-const" };
    }
  }

  return undefined;
}

function resolveScopeBinding(scope: AstNode, name: string): BindingResolution {
  if (isBlockStatement(scope) || isProgram(scope)) {
    return resolveBindingInStatements(scope.body, name);
  }

  if (isForStatement(scope) && isVariableDeclaration(scope.init)) {
    return resolveBindingInDeclaration(scope.init, name);
  }

  if (
    isForInOrOfStatement(scope) &&
    isVariableDeclaration(scope.left) &&
    resolveBindingInDeclaration(scope.left, name) !== undefined
  ) {
    // Loop variables receive a new runtime binding per iteration and are never static constants.
    return { kind: "non-const" };
  }

  if (isCatchClause(scope) && patternBindsName(scope.param, name)) {
    return { kind: "non-const" };
  }

  if (
    (isFunctionDeclaration(scope) || isFunctionNode(scope)) &&
    (scope.params.some((param) => patternBindsName(param, name)) ||
      (isFunctionExpression(scope) && scope.id?.name === name))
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

  if (isLiteral(unwrapped) && isNumber(unwrapped.value) && Number.isFinite(unwrapped.value)) {
    return unwrapped.value;
  }

  if (isIdentifier(unwrapped)) {
    return evaluateIdentifierNumber(unwrapped.name, contextNode, cache, visiting);
  }

  if (isUnaryExpression(unwrapped) && (unwrapped.operator === "+" || unwrapped.operator === "-")) {
    const operand = evaluateStaticNumber(unwrapped.argument, contextNode, cache, visiting);

    return operand === undefined ? undefined : unwrapped.operator === "-" ? -operand : operand;
  }

  if (isBinaryExpression(unwrapped)) {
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

  if (isAwaitExpression(parent) && parent.argument === current) {
    return true;
  }

  if (isReturnStatement(parent) && parent.argument === current) {
    return true;
  }

  return isArrowFunctionExpression(parent) && parent.body === current;
}

function singleBodyExpression(body: AstNode): AstNode | undefined {
  if (!isBlockStatement(body)) {
    return body;
  }

  if (body.body.length !== 1) {
    return undefined;
  }

  const [statement] = body.body;

  if (isExpressionStatement(statement)) {
    return statement.expression;
  }

  if (isReturnStatement(statement) && statement.argument !== null) {
    return statement.argument;
  }

  return undefined;
}

function stripVoid(node: AstNode): AstNode {
  const unwrapped = unwrapExpression(node);

  return isUnaryExpression(unwrapped) && unwrapped.operator === "void"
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

  if (!isMemberExpression(callee) || memberPropertyName(callee) !== "setTimeout") {
    return false;
  }

  const object = unwrapExpression(callee.object);

  return (
    isMemberExpression(object) &&
    memberPropertyName(object) === "promises" &&
    isIdentifier(object.object) &&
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

  if (isIdentifier(unwrapped)) {
    if (timersBindings.named.get(unwrapped.name) === "setTimeout") {
      return "timers-module";
    }

    if (unwrapped.name === "setTimeout" && !timersPromisesBindings.named.has(unwrapped.name)) {
      return "global";
    }

    return undefined;
  }

  if (!isMemberExpression(unwrapped) || memberPropertyName(unwrapped) !== "setTimeout") {
    return undefined;
  }

  const object = unwrapExpression(unwrapped.object);

  if (!isIdentifier(object)) {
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

  if (isIdentifier(unwrapped)) {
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

  return isCallExpression(inner) && isIdentifier(inner.callee) && inner.callee.name === resolveName;
}

function rootCalleeName(callee: AstNode): string | undefined {
  let current = unwrapExpression(callee);

  while (true) {
    if (isIdentifier(current)) {
      return current.name;
    }

    if (isMemberExpression(current)) {
      current = unwrapExpression(current.object);
      continue;
    }

    if (isCallExpression(current)) {
      current = unwrapExpression(current.callee);
      continue;
    }

    return undefined;
  }
}

function isUseFakeTimersMember(node: AstNode): boolean {
  const unwrapped = unwrapExpression(node);

  return (
    isMemberExpression(unwrapped) &&
    isIdentifier(unwrapped.object) &&
    RESET_MODULES_OWNERS.has(unwrapped.object.name) &&
    memberPropertyName(unwrapped) === "useFakeTimers"
  );
}

function arrayIncludesLiteral(array: ArrayExpression, expected: string): boolean {
  return array.elements.some((element) => {
    if (element === null) {
      return false;
    }

    const unwrappedElement = unwrapExpression(element);

    return isLiteral(unwrappedElement) && unwrappedElement.value === expected;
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

  if (!isObjectExpression(unwrappedConfig)) {
    return true;
  }

  let fakesSetTimeout = true;

  for (const property of unwrappedConfig.properties) {
    if (!isProperty(property)) {
      continue;
    }

    const key = staticKeyName(property);

    if (key !== "toFake" && key !== "toNotFake") {
      continue;
    }

    const value = unwrapExpression(property.value);

    if (!isArrayExpression(value)) {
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

  if (isCallExpression(unwrapped)) {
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

    if (isMemberExpression(unwrapped.callee)) {
      return expressionEnablesFakeSetTimeout(unwrapped.callee.object);
    }

    return false;
  }

  if (isAwaitExpression(unwrapped)) {
    return expressionEnablesFakeSetTimeout(unwrapped.argument);
  }

  if (isSequenceExpression(unwrapped)) {
    return unwrapped.expressions.some((item) => expressionEnablesFakeSetTimeout(item));
  }

  return false;
}

function statementEnablesFakeSetTimeout(statement: AstNode | null | undefined): boolean {
  if (statement === null || statement === undefined) {
    return false;
  }

  if (isExpressionStatement(statement)) {
    return expressionEnablesFakeSetTimeout(statement.expression);
  }

  if (isBlockStatement(statement)) {
    return statement.body.some((item) => statementEnablesFakeSetTimeout(item));
  }

  if (isIfStatement(statement)) {
    return (
      statementEnablesFakeSetTimeout(statement.consequent) ||
      statementEnablesFakeSetTimeout(statement.alternate)
    );
  }

  if (isTryStatement(statement)) {
    return (
      statementEnablesFakeSetTimeout(statement.block) ||
      statementEnablesFakeSetTimeout(statement.handler?.body) ||
      statementEnablesFakeSetTimeout(statement.finalizer)
    );
  }

  if (isSwitchStatement(statement)) {
    return statement.cases.some((switchCase) =>
      switchCase.consequent.some((item) => statementEnablesFakeSetTimeout(item))
    );
  }

  if (
    isForStatement(statement) ||
    isForInOrOfStatement(statement) ||
    isWhileStatement(statement) ||
    isDoWhileStatement(statement) ||
    isLabeledStatement(statement)
  ) {
    return statementEnablesFakeSetTimeout(statement.body);
  }

  if (isReturnStatement(statement)) {
    return expressionEnablesFakeSetTimeout(statement.argument);
  }

  return false;
}

function functionBodyEnablesFakeSetTimeout(body: AstNode): boolean {
  return isBlockStatement(body)
    ? statementEnablesFakeSetTimeout(body)
    : expressionEnablesFakeSetTimeout(body);
}

function setupHookEnablesFakeSetTimeout(statement: AstNode): boolean {
  if (!isExpressionStatement(statement)) {
    return false;
  }

  const expression = unwrapExpression(statement.expression);

  if (!isCallExpression(expression)) {
    return false;
  }

  const name = rootCalleeName(expression.callee);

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
    if (isFunctionNode(current) && isCallExpression(parent) && parent.arguments.includes(current)) {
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
        isBlockStatement(current.body) &&
        cachedSuiteFakeSetTimeout(current.body, current.body.body, cache)
      ) {
        return true;
      }
    } else if (isProgram(parent) && cachedSuiteFakeSetTimeout(parent, parent.body, cache)) {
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
    if (isFunctionDeclaration(current) || isFunctionNode(current)) {
      return false;
    }

    if (isWhileStatement(current) || isDoWhileStatement(current)) {
      return true;
    }

    if (isForStatement(current) && child !== current.init) {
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
  node: NewExpression,
  timersBindings: ModuleBindings,
  timersPromisesBindings: ModuleBindings
): PromiseSleepMatch | undefined {
  if (!isIdentifier(node.callee) || node.callee.name !== "Promise") {
    return undefined;
  }

  const [executor] = node.arguments;

  if (!isFunctionNode(executor)) {
    return undefined;
  }

  const [firstParam] = executor.params;

  if (!isIdentifier(firstParam)) {
    return undefined;
  }

  const bodyExpression = singleBodyExpression(executor.body);

  if (bodyExpression === undefined) {
    return undefined;
  }

  const inner = stripVoid(bodyExpression);

  if (!isCallExpression(inner)) {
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
    isMemberExpression(callee) &&
    isIdentifier(callee.object) &&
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

        if (isMemberExpression(callee) && memberPropertyName(callee) === "waitForTimeout") {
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
          (isIdentifier(callee) && DIRECT_SLEEP_NAMES.has(callee.name));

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
    isMemberExpression(unwrapped) &&
    isIdentifier(unwrapped.object) &&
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
      isCallExpression(parent) &&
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
