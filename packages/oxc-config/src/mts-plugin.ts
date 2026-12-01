/**
 * First-party Oxlint JavaScript plugin that keeps tests from leaking temporary directories,
 * orphaned child processes, and unexplained lint suppressions.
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
  readonly local: Identifier;
}

interface ImportDeclaration extends AstNode {
  readonly source: Literal;
  readonly specifiers: readonly ImportSpecifierNode[];
  readonly type: "ImportDeclaration";
}

interface Program extends AstNode {
  readonly body: readonly AstNode[];
  readonly type: "Program";
}

interface VariableDeclarator extends AstNode {
  readonly init: AstNode | null;
  readonly type: "VariableDeclarator";
}

interface VariableDeclaration extends AstNode {
  readonly kind: string;
  readonly type: "VariableDeclaration";
}

interface AwaitExpression extends AstNode {
  readonly argument: AstNode;
  readonly type: "AwaitExpression";
}

interface ArrowFunctionExpression extends AstNode {
  readonly body: AstNode;
  readonly type: "ArrowFunctionExpression";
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
  readonly CallExpression?: (node: CallExpression) => void;
  readonly Program?: (node: Program) => void;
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

function isString(value: unknown): value is string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- AST literal values and rule options arrive untyped from Oxlint.
  return typeof value === "string";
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

function isAwaitExpression(node: AstNode | null | undefined): node is AwaitExpression {
  return node?.type === "AwaitExpression";
}

function isArrowFunctionExpression(
  node: AstNode | null | undefined
): node is ArrowFunctionExpression {
  return node?.type === "ArrowFunctionExpression";
}

/** Static name of an identifier, string literal, or non-computed member property. */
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
            message: `Raw \`${name}\` leaks its directory when a test fails. Use \`createTempDir\`/\`createTempDirSync\` from @monke-together-strong/kit/temp (or \`fs.mkdtempDisposable*\`) bound with \`await using\`/\`using\`.`,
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

/** Name of the disposable factory a call targets, or `undefined` when it is not one. */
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

/** Whether a disposable call result flows into `using`, a wrapper's return, or a DisposableStack. */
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
          message: `Bind \`${name}(...)\` with \`using\`/\`await using\` (or return it, or pass it to \`DisposableStack.use\`) so cleanup runs when the test throws.`,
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
              "Detached children escape test teardown and outlive the run. Use `spawnManagedProcess` from @monke-together-strong/kit/process bound with `await using`.",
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

const mtsPlugin = {
  meta: { name: "mts" },
  rules: {
    "no-raw-detached-spawn": noRawDetachedSpawn,
    "no-raw-temp-dir": noRawTempDir,
    "require-disposable-using": requireDisposableUsing,
    "require-suppression-reason": requireSuppressionReason
  }
};

export default mtsPlugin;
