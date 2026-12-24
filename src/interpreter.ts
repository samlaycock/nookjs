/**
 * JavaScript Interpreter
 *
 * A secure, sandboxed JavaScript interpreter that evaluates a subset of JavaScript.
 * Uses Meriyah to parse code into an AST, then walks the AST to execute it.
 *
 * Key features:
 * - Lexical scoping with Environment chain
 * - Closure support (functions capture their defining environment)
 * - Support for async/await with evaluateAsync()
 * - Injectable globals from host environment
 * - Security protections against prototype pollution
 * - Control flow: if/else, while, for, for...of, break, continue, return
 */

import type { ESTree, Location } from "./ast";
import type { StackFrame } from "./errors";
import type {
  ModuleIntrospectionContext,
  ModuleOptions,
  ModuleMetadata,
  ModuleRecord,
  StarExportOrigin,
} from "./modules";
import type { NativeUnwrapAllowlistEntry, NativeUnwrapStrategy } from "./readonly-proxy";

import { parseModule, parseScript } from "./ast";
import { isDangerousProperty, isDangerousSymbol, isForbiddenGlobalName } from "./constants";
import {
  getEcmaPresetVersion,
  isEcmaBuiltinStaticPropertyAvailable,
  isEcmaBuiltinInstancePropertyAvailable,
  type EcmaPresetVersion,
} from "./ecmascript-builtins";
import { ExecutionAbortedError, InterpreterError, SecurityError, ErrorCode } from "./errors";
import { ModuleSystem } from "./modules";
import { invokesCallbacksSynchronously, recordNativeSource } from "./native-callbacks";
import {
  ReadOnlyProxy,
  PROXY_NAME,
  PROXY_TARGET,
  sanitizeErrorStack,
  unwrapForNative,
} from "./readonly-proxy";
import { ResourceExhaustedError, ResourceTracker } from "./resource-tracker";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor;
const AsyncGeneratorFunction = Object.getPrototypeOf(async function* () {}).constructor;

type ASTNode = ESTree.Node;

function getNodeLocation(node: ESTree.Node): Location | undefined {
  if (node.loc) {
    return node.loc;
  }
  if ("line" in node && typeof (node as any).line === "number") {
    return {
      start: { line: (node as any).line, column: 1 },
      end: { line: (node as any).line, column: 1 },
    };
  }
  return undefined;
}

function getLocationFromNode(node?: ESTree.Node): { line: number; column: number } | undefined {
  if (!node) {
    return undefined;
  }
  const loc = getNodeLocation(node);
  if (loc) {
    return { line: loc.start.line, column: loc.start.column };
  }
  if ("line" in node && typeof (node as any).line === "number") {
    return { line: (node as any).line, column: 1 };
  }
  return undefined;
}

/**
 * Wrapper to prevent Promises from being auto-awaited when returned from async functions.
 * JavaScript automatically unwraps Promises returned from async functions, but we need
 * to return the Promise object itself (e.g., from `new Promise()`), not its resolved value.
 */
class RawValue {
  constructor(public value: any) {}
}

class GlobalThisSentinel {}

function validatePropertyName(name: string, node?: ESTree.Node): void {
  if (isDangerousProperty(name)) {
    const loc = getLocationFromNode(node);
    throw new SecurityError("Property access", name, {
      line: loc?.line,
      column: loc?.column,
      code: ErrorCode.PROPERTY_NAME_FORBIDDEN,
    });
  }
}

type ControlFlowKind = "return" | "break" | "continue" | "yield" | "optional-chain";

/**
 * Unified control-flow signal used for return/break/continue/yield/optional-chain.
 * These are returned from evaluation helpers and bubbled up by callers.
 */
class ControlFlowSignal {
  constructor(
    public kind: ControlFlowKind,
    public value?: any,
    public label: string | null = null,
    public delegate: boolean = false, // true for yield*, false for yield
  ) {}
}

// Reuse a single marker instance to avoid per-chain allocations.
const OPTIONAL_CHAIN_SHORT_CIRCUIT = new ControlFlowSignal("optional-chain");

const STEP_EVALUATION_FINALIZER =
  typeof FinalizationRegistry === "undefined"
    ? undefined
    : new FinalizationRegistry<() => void>((cleanup) => {
        cleanup();
      });

const isControlFlowSignal = (value: any): value is ControlFlowSignal =>
  value instanceof ControlFlowSignal;

const isControlFlowKind = (value: any, kind: ControlFlowKind): value is ControlFlowSignal =>
  value instanceof ControlFlowSignal && value.kind === kind;

/**
 * Represents a function defined in the sandbox (interpreted JavaScript)
 * Stores the function's parameters, body AST, and captured closure environment
 *
 * The closure is the environment where the function was defined, enabling proper closure semantics
 */
export class FunctionValue {
  constructor(
    public params: string[],
    public body: ESTree.BlockStatement,
    public closure: Environment, // Captured environment for closures
    public isAsync: boolean = false,
    public restParamIndex: number | null = null, // Index where rest parameter starts, or null if no rest param
    public isGenerator: boolean = false, // true for function* or async function*
    public defaultValues: Map<number, ESTree.Expression> = new Map(), // Default values for parameters by index
    public homeClass: ClassValue | null = null, // Class this method belongs to (for super binding)
    public homeIsStatic: boolean = false, // Whether the method is static
    public destructuredParams: Map<number, ESTree.ObjectPattern | ESTree.ArrayPattern> = new Map(), // Destructuring patterns by param index
    public isArrowFunction: boolean = false, // Arrow functions capture lexical this/arguments
    public lexicalThisValue?: any, // Captured this at arrow creation time
  ) {}
}

/**
 * Represents a class field initializer (for instance fields)
 * Stores the field name and initializer AST node for lazy evaluation at instantiation
 */
interface ClassFieldInitializer {
  name: string | symbol;
  initializer: ESTree.Expression | null;
  computed: boolean;
  keyNode: ESTree.Expression | ESTree.PrivateIdentifier | null;
  isPrivate: boolean;
}

interface CachedHostFunctionWrapper {
  readonly fn: Function | null;
  readonly wrapper: HostFunctionValue;
}

type PrimitiveMethodCacheKey = string | number | boolean | bigint | symbol;

type PrimitiveMethodCache<K extends PrimitiveMethodCacheKey> = Map<
  K,
  Map<string, CachedHostFunctionWrapper>
>;

interface PrimitiveMethodCaches {
  readonly string: PrimitiveMethodCache<string>;
  readonly number: PrimitiveMethodCache<number>;
  readonly boolean: PrimitiveMethodCache<boolean>;
  readonly bigint: PrimitiveMethodCache<bigint>;
  readonly symbol: PrimitiveMethodCache<symbol>;
}

const MAX_PRIMITIVE_METHOD_CACHE_ENTRIES = 256;

/**
 * Represents a class defined in the sandbox (interpreted JavaScript)
 * Stores the class's constructor, methods, static members, and parent class
 */
export class ClassValue {
  // WeakMap to store private instance field values per instance
  // Key is the instance object, value is a Map of private field name -> value
  public privateFieldStorage: WeakMap<object, Map<string, any>> = new WeakMap();

  constructor(
    public name: string | null,
    public constructorMethod: FunctionValue | null,
    public instanceMethods: Map<string | symbol, FunctionValue>,
    public staticMethods: Map<string | symbol, FunctionValue>,
    public instanceGetters: Map<string | symbol, FunctionValue>,
    public instanceSetters: Map<string | symbol, FunctionValue>,
    public staticGetters: Map<string | symbol, FunctionValue>,
    public staticSetters: Map<string | symbol, FunctionValue>,
    public parentClass: ClassValue | null,
    public closure: Environment,
    public instanceFields: ClassFieldInitializer[] = [], // Instance field initializers (evaluated at instantiation)
    public staticFields: Map<string | symbol, any> = new Map(), // Static field values (evaluated at class definition)
    public privateInstanceMethods: Map<string, FunctionValue> = new Map(), // Private instance methods
    public privateStaticMethods: Map<string, FunctionValue> = new Map(), // Private static methods
    public privateStaticFields: Map<string, any> = new Map(), // Private static field values
  ) {}
}

/**
 * Tracks super context for method calls within a class
 * Stored during class method execution to enable super.method() calls
 */
interface SuperBinding {
  readonly parentClass: ClassValue | null;
  readonly thisValue: any;
  readonly currentClass: ClassValue;
  readonly isStatic: boolean;
}

interface ConstructorExecutionResult {
  result: any;
  thisValue: any;
}

/**
 * Shared state type for generators.
 */
type GeneratorState = "suspended-start" | "suspended-yield" | "executing" | "completed";

/**
 * Base class for generator instances (sync + async) that share yield bookkeeping.
 */
abstract class BaseGeneratorValue {
  protected state: GeneratorState = "suspended-start";

  constructor(
    protected fn: FunctionValue,
    protected args: any[],
    protected interpreter: Interpreter,
    protected thisValue: any,
    protected featureEnabled: (feature: LanguageFeature) => boolean,
  ) {}

  protected setPendingYield(received: any): void {
    // Store the value passed to next() for the next yield expression to read.
    this.interpreter.pendingYieldReceivedValue = {
      value: received,
      hasValue: true,
    };
    // Mark resume state so the generator can fast-forward to the next yield point.
    this.interpreter.isResumingFromYield = true;
    this.interpreter.yieldCurrentIndex = 0;
  }

  protected clearResumingFromYield(): void {
    // Clear resume flag once the pending yield value has been consumed.
    this.interpreter.isResumingFromYield = false;
  }

  protected resetYieldState(): void {
    // Reset all yield tracking when the generator completes or terminates.
    this.interpreter.yieldResumeIndex = 0;
    this.interpreter.yieldCurrentIndex = 0;
    this.interpreter.yieldReceivedValues = [];
  }
}

/**
 * Translate a statement result into generator control flags for the main loop.
 * Returns: { yielded, yieldValue?, delegate?, returned?, shouldBreak?, shouldContinue? }
 */
function processGeneratorResult(result: any): {
  yielded: boolean;
  yieldValue?: any;
  delegate?: boolean;
  returned?: ControlFlowSignal;
  shouldBreak?: boolean;
  shouldContinue?: boolean;
} {
  if (isControlFlowKind(result, "yield")) {
    return {
      yielded: true,
      yieldValue: result.value,
      delegate: result.delegate,
    };
  }
  if (isControlFlowKind(result, "return")) {
    return { yielded: false, returned: result };
  }
  if (isControlFlowKind(result, "break")) {
    return { yielded: false, shouldBreak: true };
  }
  if (isControlFlowKind(result, "continue")) {
    return { yielded: false, shouldContinue: true };
  }
  return { yielded: false };
}

// ============================================================================
// ITERATOR HELPERS
// ============================================================================

/**
 * Normalize a sync iterable/iterator to an Iterator instance.
 * Accepts arrays, objects with Symbol.iterator, or iterator-like objects with next().
 */
function getSyncIterator(iterable: any, errorMessage: string): Iterator<any> {
  if (Array.isArray(iterable)) {
    return iterable[Symbol.iterator]();
  }
  if (iterable && typeof iterable[Symbol.iterator] === "function") {
    return iterable[Symbol.iterator]();
  }
  if (iterable && typeof iterable.next === "function") {
    return iterable;
  }
  throw new InterpreterError(errorMessage);
}

/**
 * Normalize an async iterable/iterator to a { iterator, isAsync } pair.
 * Prefers Symbol.asyncIterator when present; falls back to sync iteration.
 */
function getAsyncIterator(
  iterable: any,
  errorMessage: string,
): { iterator: Iterator<any> | AsyncIterator<any>; isAsync: boolean } {
  if (Array.isArray(iterable)) {
    return { iterator: iterable[Symbol.iterator](), isAsync: false };
  }
  if (iterable && typeof iterable[Symbol.asyncIterator] === "function") {
    return { iterator: iterable[Symbol.asyncIterator](), isAsync: true };
  }
  if (iterable && typeof iterable[Symbol.iterator] === "function") {
    return { iterator: iterable[Symbol.iterator](), isAsync: false };
  }
  if (iterable && typeof iterable.next === "function") {
    return { iterator: iterable, isAsync: false };
  }
  throw new InterpreterError(errorMessage);
}

/**
 * Normalize the left side of a for...of into a name/pattern + declaration metadata.
 */
function extractForOfVariable(left: ESTree.ForOfStatement["left"]): {
  variableName?: string;
  pattern?: ESTree.ArrayPattern | ESTree.ObjectPattern;
  isDeclaration: boolean;
  variableKind?: "let" | "const";
} {
  if (left.type === "VariableDeclaration") {
    const decl = left.declarations[0];
    if (decl?.id.type === "Identifier") {
      return {
        variableName: decl.id.name,
        isDeclaration: true,
        variableKind: left.kind as "let" | "const",
      };
    }
    if (decl?.id.type === "ArrayPattern" || decl?.id.type === "ObjectPattern") {
      return {
        pattern: decl.id,
        isDeclaration: true,
        variableKind: left.kind as "let" | "const",
      };
    }
    throw new InterpreterError("Unsupported for...of variable pattern");
  }
  if (left.type === "Identifier") {
    return {
      variableName: left.name,
      isDeclaration: false,
    };
  }
  if (left.type === "ArrayPattern" || left.type === "ObjectPattern") {
    return {
      pattern: left,
      isDeclaration: false,
    };
  }
  throw new InterpreterError("Unsupported for...of left-hand side");
}

/**
 * Normalize the left side of a for...in into a name + declaration metadata.
 */
function extractForInVariable(left: ESTree.ForInStatement["left"]): {
  variableName: string;
  isDeclaration: boolean;
  variableKind?: "let" | "const";
} {
  if (left.type === "VariableDeclaration") {
    const decl = left.declarations[0];
    if (decl?.id.type !== "Identifier") {
      throw new InterpreterError("Unsupported for...in variable pattern");
    }
    return {
      variableName: decl.id.name,
      isDeclaration: true,
      variableKind: left.kind as "let" | "const",
    };
  }
  if (left.type === "Identifier") {
    return {
      variableName: left.name,
      isDeclaration: false,
    };
  }
  throw new InterpreterError("Unsupported for...in left-hand side");
}

function enumerateForInKeys(obj: object): string[] {
  const keys: string[] = [];
  for (const key in obj) {
    keys.push(key);
  }
  return keys;
}

function toForInObject(value: any): object {
  if (value === null || value === undefined) {
    throw new InterpreterError("for...in requires an object or array, got null/undefined");
  }
  return Object(value);
}

/**
 * Represents a synchronous generator instance created by calling a generator function.
 * Implements the iterator protocol with next(), return(), and throw().
 */
class GeneratorValue extends BaseGeneratorValue {
  private nativeGenerator: Generator<any, any, any> | null = null;

  constructor(
    fn: FunctionValue,
    args: any[],
    interpreter: Interpreter,
    thisValue: any,
    featureEnabled: (feature: LanguageFeature) => boolean,
  ) {
    super(fn, args, interpreter, thisValue, featureEnabled);
  }

  /**
   * Execute a statement in generator context, yielding any yields recursively.
   */
  private *executeStatement(statement: ESTree.Statement): Generator<any, any, any> {
    if (statement.type === "ForStatement") {
      if (!this.featureEnabled("ForStatement")) {
        throw new InterpreterError("ForStatement is not enabled");
      }
      return yield* this.executeForStatement(statement as ESTree.ForStatement);
    }
    if (statement.type === "WhileStatement") {
      if (!this.featureEnabled("WhileStatement")) {
        throw new InterpreterError("WhileStatement is not enabled");
      }
      return yield* this.executeWhileStatement(statement as ESTree.WhileStatement);
    }
    if (statement.type === "DoWhileStatement") {
      if (!this.featureEnabled("DoWhileStatement")) {
        throw new InterpreterError("DoWhileStatement is not enabled");
      }
      return yield* this.executeDoWhileStatement(statement as ESTree.DoWhileStatement);
    }
    if (statement.type === "ForOfStatement") {
      if (!this.featureEnabled("ForOfStatement")) {
        throw new InterpreterError("ForOfStatement is not enabled");
      }
      return yield* this.executeForOfStatement(statement as ESTree.ForOfStatement);
    }
    if (statement.type === "ForInStatement") {
      if (!this.featureEnabled("ForInStatement")) {
        throw new InterpreterError("ForInStatement is not enabled");
      }
      return yield* this.executeForInStatement(statement as ESTree.ForInStatement);
    }
    if (statement.type === "TryStatement") {
      if (!this.featureEnabled("TryCatchStatement")) {
        throw new InterpreterError("TryCatchStatement is not enabled");
      }
      return yield* this.executeTryStatement(statement as ESTree.TryStatement);
    }

    const result = this.interpreter.evaluateNode(statement);
    const processed = processGeneratorResult(result);

    if (processed.yielded) {
      let received: any;
      if (processed.delegate) {
        // yield* delegation - iterate through the delegated iterator
        received = yield* this.delegateYield(processed.yieldValue);
      } else {
        received = yield processed.yieldValue;
      }

      // Store the received value and re-evaluate the statement
      // This allows yield expressions to return the received value
      this.setPendingYield(received);

      // Re-evaluate the statement - yield expression will now return the received value
      const resumeResult = this.interpreter.evaluateNode(statement);
      this.clearResumingFromYield();
      const resumeProcessed = processGeneratorResult(resumeResult);

      if (resumeProcessed.yielded) {
        // Another yield in the same statement - handle it recursively
        // This supports expressions like (yield 1) + (yield 2)
        return yield* this.handleResumeYield(
          statement,
          resumeProcessed.yieldValue,
          resumeProcessed.delegate || false,
        );
      }
      if (resumeProcessed.returned) {
        return resumeProcessed.returned;
      }
      // Reset yield indices when statement completes
      this.resetYieldState();
      return resumeResult;
    }
    if (processed.returned) {
      return processed.returned;
    }
    return result;
  }

  /**
   * Handle yields that occur during statement re-evaluation.
   * Supports multiple yields in one statement like (yield 1) + (yield 2).
   */
  private *handleResumeYield(
    statement: ESTree.Statement,
    yieldValue: any,
    delegate: boolean,
  ): Generator<any, any, any> {
    let received: any;
    if (delegate) {
      received = yield* this.delegateYield(yieldValue);
    } else {
      received = yield yieldValue;
    }

    this.setPendingYield(received);

    const resumeResult = this.interpreter.evaluateNode(statement);
    this.clearResumingFromYield();
    const resumeProcessed = processGeneratorResult(resumeResult);

    if (resumeProcessed.yielded) {
      return yield* this.handleResumeYield(
        statement,
        resumeProcessed.yieldValue,
        resumeProcessed.delegate || false,
      );
    }
    if (resumeProcessed.returned) {
      return resumeProcessed.returned;
    }
    // Reset yield indices when statement completes
    this.resetYieldState();
    return resumeResult;
  }

  /**
   * Handle yield* delegation - yield all values from the delegated iterator.
   */
  private *delegateYield(iterable: any): Generator<any, any, any> {
    const iterator = getSyncIterator(
      iterable,
      "yield* requires an iterable (array, generator, or object with [Symbol.iterator])",
    );

    while (true) {
      const iterResult = iterator.next();
      if (iterResult.done) {
        return iterResult.value;
      }
      yield iterResult.value;
    }
  }

  /**
   * Execute a block body in generator context, handling yields and control flow.
   */
  private *executeBlockBody(
    statements: ESTree.Statement[],
  ): Generator<any, { shouldBreak: boolean; shouldReturn: any; shouldContinue: boolean }, any> {
    for (const statement of statements) {
      const result = this.interpreter.evaluateNode(statement);
      const processed = processGeneratorResult(result);

      if (processed.yielded) {
        let received: any;
        if (processed.delegate) {
          // yield* delegation
          received = yield* this.delegateYield(processed.yieldValue);
        } else {
          received = yield processed.yieldValue;
        }

        // Store received value and re-evaluate
        this.setPendingYield(received);

        const resumeResult = this.interpreter.evaluateNode(statement);
        this.clearResumingFromYield();
        const resumeProcessed = processGeneratorResult(resumeResult);

        if (resumeProcessed.yielded) {
          // Handle multiple yields in one statement
          const finalResult = yield* this.handleResumeYield(
            statement,
            resumeProcessed.yieldValue,
            resumeProcessed.delegate || false,
          );
          if (isControlFlowKind(finalResult, "return")) {
            // Reset yield indices
            this.resetYieldState();
            return {
              shouldBreak: false,
              shouldReturn: finalResult,
              shouldContinue: false,
            };
          }
          // Reset yield indices when statement completes
          this.resetYieldState();
        } else if (resumeProcessed.returned) {
          // Reset yield indices
          this.resetYieldState();
          return {
            shouldBreak: false,
            shouldReturn: resumeProcessed.returned,
            shouldContinue: false,
          };
        } else if (resumeProcessed.shouldBreak) {
          return {
            shouldBreak: true,
            shouldReturn: null,
            shouldContinue: false,
          };
        } else if (resumeProcessed.shouldContinue) {
          return {
            shouldBreak: false,
            shouldReturn: null,
            shouldContinue: true,
          };
        } else {
          // Statement completed without further yielding - reset yield indices
          this.resetYieldState();
        }
      } else if (processed.returned) {
        return {
          shouldBreak: false,
          shouldReturn: processed.returned,
          shouldContinue: false,
        };
      } else if (processed.shouldBreak) {
        return { shouldBreak: true, shouldReturn: null, shouldContinue: false };
      } else if (processed.shouldContinue) {
        return { shouldBreak: false, shouldReturn: null, shouldContinue: true };
      }
    }
    return { shouldBreak: false, shouldReturn: null, shouldContinue: false };
  }

  /**
   * Execute a for loop in generator context.
   */
  private *executeForStatement(node: ESTree.ForStatement): Generator<any, any, any> {
    const previousEnv = this.interpreter.environment;
    this.interpreter.environment = new Environment(previousEnv);

    try {
      if (node.init) {
        this.interpreter.evaluateNode(node.init);
      }

      while (true) {
        if (node.test && !this.interpreter.evaluateNode(node.test)) {
          break;
        }

        if (node.body.type === "BlockStatement") {
          const {
            shouldBreak,
            shouldReturn,
            shouldContinue: _shouldContinue,
          } = yield* this.executeBlockBody((node.body as ESTree.BlockStatement).body);
          if (shouldReturn) return shouldReturn;
          if (shouldBreak) break;
          // shouldContinue falls through to update
        } else {
          const result = this.interpreter.evaluateNode(node.body);
          const processed = processGeneratorResult(result);
          if (processed.yielded) {
            if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
            else yield processed.yieldValue;
          } else if (processed.returned) return processed.returned;
          else if (processed.shouldBreak) break;
        }

        if (node.update) {
          this.interpreter.evaluateNode(node.update);
        }
      }
      return undefined;
    } finally {
      this.interpreter.environment = previousEnv;
    }
  }

  /**
   * Execute a while loop in generator context.
   */
  private *executeWhileStatement(node: ESTree.WhileStatement): Generator<any, any, any> {
    while (this.interpreter.evaluateNode(node.test)) {
      if (node.body.type === "BlockStatement") {
        const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
          (node.body as ESTree.BlockStatement).body,
        );
        if (shouldReturn) return shouldReturn;
        if (shouldBreak) break;
      } else {
        const result = this.interpreter.evaluateNode(node.body);
        const processed = processGeneratorResult(result);
        if (processed.yielded) {
          if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
          else yield processed.yieldValue;
        } else if (processed.returned) return processed.returned;
        else if (processed.shouldBreak) break;
      }
    }
    return undefined;
  }

  /**
   * Execute a do-while loop in generator context.
   */
  private *executeDoWhileStatement(node: ESTree.DoWhileStatement): Generator<any, any, any> {
    do {
      if (node.body.type === "BlockStatement") {
        const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
          (node.body as ESTree.BlockStatement).body,
        );
        if (shouldReturn) return shouldReturn;
        if (shouldBreak) break;
      } else {
        const result = this.interpreter.evaluateNode(node.body);
        const processed = processGeneratorResult(result);
        if (processed.yielded) {
          if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
          else yield processed.yieldValue;
        } else if (processed.returned) return processed.returned;
        else if (processed.shouldBreak) break;
      }
    } while (this.interpreter.evaluateNode(node.test));
    return undefined;
  }

  /**
   * Execute a for...of loop in generator context.
   */
  private *executeForOfStatement(node: ESTree.ForOfStatement): Generator<any, any, any> {
    const previousEnv = this.interpreter.environment;
    this.interpreter.environment = new Environment(previousEnv);

    try {
      // Evaluate the iterable
      const iterableValue = this.interpreter.evaluateNode(node.right);

      const iterator = getSyncIterator(
        iterableValue,
        "for...of requires an iterable (array, generator, or object with [Symbol.iterator])",
      );

      const { variableName, pattern, isDeclaration, variableKind } = extractForOfVariable(
        node.left,
      );

      while (true) {
        const iterResult = iterator.next();
        if (iterResult.done) {
          break;
        }

        const currentValue = iterResult.value;

        if (isDeclaration) {
          const iterEnv = this.interpreter.environment;
          this.interpreter.environment = new Environment(iterEnv);

          if (pattern) {
            this.interpreter.destructurePattern(pattern, currentValue, true, variableKind);
          } else {
            this.interpreter.environment.declare(variableName!, currentValue, variableKind!);
          }

          if (node.body.type === "BlockStatement") {
            const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
              (node.body as ESTree.BlockStatement).body,
            );
            if (shouldReturn) {
              this.interpreter.environment = iterEnv;
              return shouldReturn;
            }
            if (shouldBreak) {
              this.interpreter.environment = iterEnv;
              break;
            }
          } else {
            const result = this.interpreter.evaluateNode(node.body);
            const processed = processGeneratorResult(result);
            if (processed.yielded) {
              if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
              else yield processed.yieldValue;
            } else if (processed.returned) {
              this.interpreter.environment = iterEnv;
              return processed.returned;
            } else if (processed.shouldBreak) {
              this.interpreter.environment = iterEnv;
              break;
            }
          }

          this.interpreter.environment = iterEnv;
        } else {
          if (pattern) {
            this.interpreter.destructurePattern(pattern, currentValue, false);
          } else {
            this.interpreter.environment.set(variableName!, currentValue);
          }

          if (node.body.type === "BlockStatement") {
            const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
              (node.body as ESTree.BlockStatement).body,
            );
            if (shouldReturn) return shouldReturn;
            if (shouldBreak) break;
          } else {
            const result = this.interpreter.evaluateNode(node.body);
            const processed = processGeneratorResult(result);
            if (processed.yielded) {
              if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
              else yield processed.yieldValue;
            } else if (processed.returned) return processed.returned;
            else if (processed.shouldBreak) break;
          }
        }
      }
      return undefined;
    } finally {
      this.interpreter.environment = previousEnv;
    }
  }

  /**
   * Execute a for...in loop in generator context.
   */
  private *executeForInStatement(node: ESTree.ForInStatement): Generator<any, any, any> {
    const previousEnv = this.interpreter.environment;
    this.interpreter.environment = new Environment(previousEnv);

    try {
      // Evaluate the object
      const obj = toForInObject(this.interpreter.evaluateNode(node.right));

      const { variableName, isDeclaration, variableKind } = extractForInVariable(node.left);

      const keys = enumerateForInKeys(obj);

      for (const key of keys) {
        if (isDeclaration) {
          const iterEnv = this.interpreter.environment;
          this.interpreter.environment = new Environment(iterEnv);
          this.interpreter.environment.declare(variableName, key, variableKind!);

          if (node.body.type === "BlockStatement") {
            const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
              (node.body as ESTree.BlockStatement).body,
            );
            if (shouldReturn) {
              this.interpreter.environment = iterEnv;
              return shouldReturn;
            }
            if (shouldBreak) {
              this.interpreter.environment = iterEnv;
              break;
            }
          } else {
            const result = this.interpreter.evaluateNode(node.body);
            const processed = processGeneratorResult(result);
            if (processed.yielded) {
              if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
              else yield processed.yieldValue;
            } else if (processed.returned) {
              this.interpreter.environment = iterEnv;
              return processed.returned;
            } else if (processed.shouldBreak) {
              this.interpreter.environment = iterEnv;
              break;
            }
          }

          this.interpreter.environment = iterEnv;
        } else {
          this.interpreter.environment.set(variableName, key);

          if (node.body.type === "BlockStatement") {
            const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
              (node.body as ESTree.BlockStatement).body,
            );
            if (shouldReturn) return shouldReturn;
            if (shouldBreak) break;
          } else {
            const result = this.interpreter.evaluateNode(node.body);
            const processed = processGeneratorResult(result);
            if (processed.yielded) {
              if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
              else yield processed.yieldValue;
            } else if (processed.returned) return processed.returned;
            else if (processed.shouldBreak) break;
          }
        }
      }
      return undefined;
    } finally {
      this.interpreter.environment = previousEnv;
    }
  }

  /**
   * Execute a try-catch-finally statement in generator context.
   * This properly handles yields inside try blocks, ensuring finally
   * blocks run at the right time (on completion or return()).
   */
  private *executeTryStatement(node: ESTree.TryStatement): Generator<any, any, any> {
    let tryResult: any = undefined;
    let caughtError: any = null;

    try {
      // Execute try block
      if (node.block.type === "BlockStatement") {
        const { shouldReturn } = yield* this.executeBlockBody(node.block.body);
        if (shouldReturn) {
          tryResult = shouldReturn;
        }
      }
    } catch (error) {
      caughtError = error;

      // If there's a catch clause, execute it
      if (node.handler) {
        const previousEnv = this.interpreter.environment;
        this.interpreter.environment = new Environment(previousEnv);

        try {
          // Bind error to catch parameter if provided
          if (node.handler.param) {
            if (node.handler.param.type === "Identifier") {
              this.interpreter.environment.declare(
                node.handler.param.name,
                this.interpreter.markSandboxHeld(error),
                "let",
              );
            } else if (
              node.handler.param.type === "ObjectPattern" ||
              node.handler.param.type === "ArrayPattern"
            ) {
              const value =
                error instanceof InterpreterError && "thrownValue" in error
                  ? error.thrownValue
                  : error;
              this.interpreter.destructurePattern(node.handler.param, value, true, "let");
            }
          }

          // Execute catch block
          if (node.handler.body.type === "BlockStatement") {
            const { shouldReturn } = yield* this.executeBlockBody(node.handler.body.body);
            if (shouldReturn) {
              tryResult = shouldReturn;
            }
          }
          caughtError = null; // Error was handled
        } finally {
          this.interpreter.environment = previousEnv;
        }
      }
    } finally {
      // Always execute finally block if present
      if (node.finalizer) {
        if (node.finalizer.type === "BlockStatement") {
          const { shouldReturn } = yield* this.executeBlockBody(node.finalizer.body);
          // If finally block has a return, it overrides try/catch result
          if (shouldReturn) {
            // eslint-disable-next-line no-unsafe-finally
            return shouldReturn;
          }
        }
      }
    }

    // Re-throw if error wasn't caught
    if (caughtError !== null) {
      throw caughtError;
    }

    // If tryResult is a return signal, unwrap it for normal return
    if (isControlFlowKind(tryResult, "return")) {
      return tryResult;
    }
    return tryResult;
  }

  /**
   * Create the native generator that wraps interpreter execution.
   */
  private *createExecutionGenerator(): Generator<any, any, any> {
    const previousEnv = this.interpreter.environment;
    const generatorEnv = new Environment(this.fn.closure, this.thisValue, true);
    this.interpreter.environment = generatorEnv;

    try {
      this.interpreter.bindFunctionParameters(this.fn, this.args);
      this.interpreter.hoistFunctionDeclarationsInScope(this.fn.body.body);
      this.interpreter.hoistVarDeclarationsInScope(this.fn.body.body);

      for (const statement of this.fn.body.body) {
        if (statement.type === "FunctionDeclaration") {
          continue;
        }

        const result = yield* this.executeStatement(statement);

        if (isControlFlowKind(result, "return")) {
          return result.value;
        }
        if (isControlFlowKind(result, "break") || isControlFlowKind(result, "continue")) {
          throw new InterpreterError("Break/continue outside of loop in generator");
        }
      }
      return undefined;
    } finally {
      this.interpreter.environment = previousEnv;
    }
  }

  next(value?: any): IteratorResult<any> {
    if (this.state === "completed") {
      return { done: true, value: undefined };
    }
    if (this.state === "executing") {
      throw new InterpreterError("Generator is already executing");
    }

    try {
      this.state = "executing";
      if (!this.nativeGenerator) {
        this.nativeGenerator = this.createExecutionGenerator();
      }

      const result = this.nativeGenerator.next(value);
      this.state = result.done ? "completed" : "suspended-yield";
      return result;
    } catch (e) {
      this.state = "completed";
      throw e;
    }
  }

  return(value?: any): IteratorResult<any> {
    this.state = "completed";
    const result = this.nativeGenerator?.return?.(value) || {
      done: true,
      value,
    };
    if (isControlFlowKind(result.value, "return")) {
      return { done: result.done, value: result.value.value };
    }
    return result;
  }

  throw(error?: any): IteratorResult<any> {
    if (this.nativeGenerator) {
      const result = this.nativeGenerator.throw?.(error) || {
        done: true,
        value: undefined,
      };
      // Update state based on result - if caught inside, generator continues
      this.state = result.done ? "completed" : "suspended-yield";
      return result;
    }
    this.state = "completed";
    throw error || new Error("Generator throw");
  }

  /**
   * Make generators iterable - they return themselves as the iterator.
   * This enables: for (const x of generator()) { ... }
   */
  [Symbol.iterator](): Generator<any, any, any> {
    return this as unknown as Generator<any, any, any>;
  }
}

type AsyncGeneratorRequestMethod = "next" | "throw" | "return";

interface AsyncGeneratorRequest {
  method: AsyncGeneratorRequestMethod;
  arg: any;
  resolve: (result: IteratorResult<any>) => void;
  reject: (error: any) => void;
}

/**
 * Represents an async generator instance created by calling an async generator function.
 * Implements the async iterator protocol with next(), return(), and throw().
 */
class AsyncGeneratorValue extends BaseGeneratorValue {
  private nativeGenerator: AsyncGenerator<any, any, any> | null = null;
  private requestQueue: AsyncGeneratorRequest[] = [];
  private processingRequest = false;

  constructor(
    fn: FunctionValue,
    args: any[],
    interpreter: Interpreter,
    thisValue: any,
    featureEnabled: (feature: LanguageFeature) => boolean,
  ) {
    super(fn, args, interpreter, thisValue, featureEnabled);
  }

  /**
   * Execute a statement in async generator context, yielding any yields recursively.
   */
  private async *executeStatement(statement: ESTree.Statement): AsyncGenerator<any, any, any> {
    if (statement.type === "ForStatement") {
      if (!this.featureEnabled("ForStatement")) {
        throw new InterpreterError("ForStatement is not enabled");
      }
      return yield* this.executeForStatement(statement as ESTree.ForStatement);
    }
    if (statement.type === "WhileStatement") {
      if (!this.featureEnabled("WhileStatement")) {
        throw new InterpreterError("WhileStatement is not enabled");
      }
      return yield* this.executeWhileStatement(statement as ESTree.WhileStatement);
    }
    if (statement.type === "DoWhileStatement") {
      if (!this.featureEnabled("DoWhileStatement")) {
        throw new InterpreterError("DoWhileStatement is not enabled");
      }
      return yield* this.executeDoWhileStatement(statement as ESTree.DoWhileStatement);
    }
    if (statement.type === "ForOfStatement") {
      if (!this.featureEnabled("ForOfStatement")) {
        throw new InterpreterError("ForOfStatement is not enabled");
      }
      return yield* this.executeForOfStatement(statement as ESTree.ForOfStatement);
    }
    if (statement.type === "ForInStatement") {
      if (!this.featureEnabled("ForInStatement")) {
        throw new InterpreterError("ForInStatement is not enabled");
      }
      return yield* this.executeForInStatement(statement as ESTree.ForInStatement);
    }
    if (statement.type === "TryStatement") {
      if (!this.featureEnabled("TryCatchStatement")) {
        throw new InterpreterError("TryCatchStatement is not enabled");
      }
      return yield* this.executeTryStatement(statement as ESTree.TryStatement);
    }

    const result = await this.interpreter.evaluateNodeAsync(statement);
    const processed = processGeneratorResult(result);

    if (processed.yielded) {
      let received: any;
      if (processed.delegate) {
        // yield* delegation - iterate through the delegated iterator
        received = yield* this.delegateYield(processed.yieldValue);
      } else {
        received = yield processed.yieldValue;
      }

      // Store the received value and re-evaluate the statement
      // This allows yield expressions to return the received value
      this.setPendingYield(received);

      // Re-evaluate the statement - yield expression will now return the received value
      const resumeResult = await this.interpreter.evaluateNodeAsync(statement);
      this.clearResumingFromYield();
      const resumeProcessed = processGeneratorResult(resumeResult);

      if (resumeProcessed.yielded) {
        // Another yield in the same statement - handle it recursively
        return yield* this.handleResumeYield(
          statement,
          resumeProcessed.yieldValue,
          resumeProcessed.delegate || false,
        );
      }
      if (resumeProcessed.returned) {
        return resumeProcessed.returned;
      }
      // Reset yield indices when statement completes
      this.resetYieldState();
      return resumeResult;
    }
    if (processed.returned) {
      return processed.returned;
    }
    return result;
  }

  /**
   * Handle yields that occur during statement re-evaluation.
   * Supports multiple yields in one statement like (yield 1) + (yield 2).
   */
  private async *handleResumeYield(
    statement: ESTree.Statement,
    yieldValue: any,
    delegate: boolean,
  ): AsyncGenerator<any, any, any> {
    let received: any;
    if (delegate) {
      received = yield* this.delegateYield(yieldValue);
    } else {
      received = yield yieldValue;
    }

    this.setPendingYield(received);

    const resumeResult = await this.interpreter.evaluateNodeAsync(statement);
    this.clearResumingFromYield();
    const resumeProcessed = processGeneratorResult(resumeResult);

    if (resumeProcessed.yielded) {
      return yield* this.handleResumeYield(
        statement,
        resumeProcessed.yieldValue,
        resumeProcessed.delegate || false,
      );
    }
    if (resumeProcessed.returned) {
      return resumeProcessed.returned;
    }
    // Reset yield indices after statement completes without yielding
    this.resetYieldState();
    return resumeResult;
  }

  /**
   * Handle yield* delegation for async generators - yield all values from the delegated iterator.
   */
  private async *delegateYield(iterable: any): AsyncGenerator<any, any, any> {
    const { iterator, isAsync } = getAsyncIterator(
      iterable,
      "yield* requires an iterable (array, generator, or object with [Symbol.iterator])",
    );

    while (true) {
      const iterResult = isAsync
        ? await (iterator as AsyncIterator<any>).next()
        : (iterator as Iterator<any>).next();
      if (iterResult.done) {
        return iterResult.value;
      }
      yield iterResult.value;
    }
  }

  /**
   * Execute a block body in async generator context, handling yields and control flow.
   */
  private async *executeBlockBody(
    statements: ESTree.Statement[],
  ): AsyncGenerator<
    any,
    { shouldBreak: boolean; shouldReturn: any; shouldContinue: boolean },
    any
  > {
    for (const statement of statements) {
      const result = await this.interpreter.evaluateNodeAsync(statement);
      const processed = processGeneratorResult(result);

      if (processed.yielded) {
        let received: any;
        if (processed.delegate) {
          // yield* delegation
          received = yield* this.delegateYield(processed.yieldValue);
        } else {
          received = yield processed.yieldValue;
        }

        // Store received value and re-evaluate
        this.setPendingYield(received);

        const resumeResult = await this.interpreter.evaluateNodeAsync(statement);
        this.clearResumingFromYield();
        const resumeProcessed = processGeneratorResult(resumeResult);

        if (resumeProcessed.yielded) {
          // Handle multiple yields in one statement
          const finalResult = yield* this.handleResumeYield(
            statement,
            resumeProcessed.yieldValue,
            resumeProcessed.delegate || false,
          );
          if (isControlFlowKind(finalResult, "return")) {
            return {
              shouldBreak: false,
              shouldReturn: finalResult,
              shouldContinue: false,
            };
          }
        } else if (resumeProcessed.returned) {
          return {
            shouldBreak: false,
            shouldReturn: resumeProcessed.returned,
            shouldContinue: false,
          };
        } else if (resumeProcessed.shouldBreak) {
          return {
            shouldBreak: true,
            shouldReturn: null,
            shouldContinue: false,
          };
        } else if (resumeProcessed.shouldContinue) {
          return {
            shouldBreak: false,
            shouldReturn: null,
            shouldContinue: true,
          };
        } else {
          // Statement completed without further yielding - reset yield indices
          this.resetYieldState();
        }
      } else if (processed.returned) {
        return {
          shouldBreak: false,
          shouldReturn: processed.returned,
          shouldContinue: false,
        };
      } else if (processed.shouldBreak) {
        return { shouldBreak: true, shouldReturn: null, shouldContinue: false };
      } else if (processed.shouldContinue) {
        return { shouldBreak: false, shouldReturn: null, shouldContinue: true };
      }
    }
    return { shouldBreak: false, shouldReturn: null, shouldContinue: false };
  }

  /**
   * Execute a for loop in async generator context.
   */
  private async *executeForStatement(node: ESTree.ForStatement): AsyncGenerator<any, any, any> {
    const previousEnv = this.interpreter.environment;
    this.interpreter.environment = new Environment(previousEnv);

    try {
      if (node.init) {
        await this.interpreter.evaluateNodeAsync(node.init);
      }

      while (true) {
        if (node.test && !(await this.interpreter.evaluateNodeAsync(node.test))) {
          break;
        }

        if (node.body.type === "BlockStatement") {
          const {
            shouldBreak,
            shouldReturn,
            shouldContinue: _shouldContinue,
          } = yield* this.executeBlockBody((node.body as ESTree.BlockStatement).body);
          if (shouldReturn) return shouldReturn;
          if (shouldBreak) break;
          // shouldContinue falls through to update
        } else {
          const result = await this.interpreter.evaluateNodeAsync(node.body);
          const processed = processGeneratorResult(result);
          if (processed.yielded) {
            if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
            else yield processed.yieldValue;
          } else if (processed.returned) return processed.returned;
          else if (processed.shouldBreak) break;
        }

        if (node.update) {
          await this.interpreter.evaluateNodeAsync(node.update);
        }
      }
      return undefined;
    } finally {
      this.interpreter.environment = previousEnv;
    }
  }

  /**
   * Execute a while loop in async generator context.
   */
  private async *executeWhileStatement(node: ESTree.WhileStatement): AsyncGenerator<any, any, any> {
    while (await this.interpreter.evaluateNodeAsync(node.test)) {
      if (node.body.type === "BlockStatement") {
        const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
          (node.body as ESTree.BlockStatement).body,
        );
        if (shouldReturn) return shouldReturn;
        if (shouldBreak) break;
      } else {
        const result = await this.interpreter.evaluateNodeAsync(node.body);
        const processed = processGeneratorResult(result);
        if (processed.yielded) {
          if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
          else yield processed.yieldValue;
        } else if (processed.returned) return processed.returned;
        else if (processed.shouldBreak) break;
      }
    }
    return undefined;
  }

  /**
   * Execute a do-while loop in async generator context.
   */
  private async *executeDoWhileStatement(
    node: ESTree.DoWhileStatement,
  ): AsyncGenerator<any, any, any> {
    do {
      if (node.body.type === "BlockStatement") {
        const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
          (node.body as ESTree.BlockStatement).body,
        );
        if (shouldReturn) return shouldReturn;
        if (shouldBreak) break;
      } else {
        const result = await this.interpreter.evaluateNodeAsync(node.body);
        const processed = processGeneratorResult(result);
        if (processed.yielded) {
          if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
          else yield processed.yieldValue;
        } else if (processed.returned) return processed.returned;
        else if (processed.shouldBreak) break;
      }
    } while (await this.interpreter.evaluateNodeAsync(node.test));
    return undefined;
  }

  /**
   * Execute a for...of loop in async generator context.
   */
  private async *executeForOfStatement(node: ESTree.ForOfStatement): AsyncGenerator<any, any, any> {
    const previousEnv = this.interpreter.environment;
    this.interpreter.environment = new Environment(previousEnv);

    try {
      // Evaluate the iterable
      const iterableValue = await this.interpreter.evaluateNodeAsync(node.right);

      const { iterator, isAsync } = getAsyncIterator(
        iterableValue,
        "for...of requires an iterable (array, generator, or object with [Symbol.iterator])",
      );

      const { variableName, pattern, isDeclaration, variableKind } = extractForOfVariable(
        node.left,
      );

      let completed = false;

      const closeIterator = async () => {
        if (completed || typeof iterator.return !== "function") {
          return;
        }
        completed = true;
        if (isAsync || node.await) {
          await (iterator as AsyncIterator<any>).return?.();
        } else {
          (iterator as Iterator<any>).return?.();
        }
      };

      try {
        while (true) {
          const iterResult = isAsync
            ? await (iterator as AsyncIterator<any>).next()
            : (iterator as Iterator<any>).next();
          if (iterResult.done) {
            completed = true;
            break;
          }

          let currentValue = iterResult.value;
          if (node.await) {
            if (currentValue instanceof RawValue) {
              currentValue = currentValue.value;
            }
            currentValue = await currentValue;
          }

          if (isDeclaration) {
            const iterEnv = this.interpreter.environment;
            this.interpreter.environment = new Environment(iterEnv);

            if (pattern) {
              await this.interpreter.destructurePatternAsync(
                pattern,
                currentValue,
                true,
                variableKind,
              );
            } else {
              this.interpreter.environment.declare(variableName!, currentValue, variableKind!);
            }

            if (node.body.type === "BlockStatement") {
              const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
                (node.body as ESTree.BlockStatement).body,
              );
              if (shouldReturn) {
                this.interpreter.environment = iterEnv;
                return shouldReturn;
              }
              if (shouldBreak) {
                this.interpreter.environment = iterEnv;
                break;
              }
            } else {
              const result = await this.interpreter.evaluateNodeAsync(node.body);
              const processed = processGeneratorResult(result);
              if (processed.yielded) {
                if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
                else yield processed.yieldValue;
              } else if (processed.returned) {
                this.interpreter.environment = iterEnv;
                return processed.returned;
              } else if (processed.shouldBreak) {
                this.interpreter.environment = iterEnv;
                break;
              }
            }

            this.interpreter.environment = iterEnv;
          } else {
            if (pattern) {
              await this.interpreter.destructurePatternAsync(pattern, currentValue, false);
            } else {
              this.interpreter.environment.set(variableName!, currentValue);
            }

            if (node.body.type === "BlockStatement") {
              const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
                (node.body as ESTree.BlockStatement).body,
              );
              if (shouldReturn) return shouldReturn;
              if (shouldBreak) break;
            } else {
              const result = await this.interpreter.evaluateNodeAsync(node.body);
              const processed = processGeneratorResult(result);
              if (processed.yielded) {
                if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
                else yield processed.yieldValue;
              } else if (processed.returned) return processed.returned;
              else if (processed.shouldBreak) break;
            }
          }
        }
      } finally {
        await closeIterator();
      }
      return undefined;
    } finally {
      this.interpreter.environment = previousEnv;
    }
  }

  /**
   * Execute a for...in loop in async generator context.
   */
  private async *executeForInStatement(node: ESTree.ForInStatement): AsyncGenerator<any, any, any> {
    const previousEnv = this.interpreter.environment;
    this.interpreter.environment = new Environment(previousEnv);

    try {
      // Evaluate the object
      const obj = toForInObject(await this.interpreter.evaluateNodeAsync(node.right));

      const { variableName, isDeclaration, variableKind } = extractForInVariable(node.left);

      const keys = enumerateForInKeys(obj);

      for (const key of keys) {
        if (isDeclaration) {
          const iterEnv = this.interpreter.environment;
          this.interpreter.environment = new Environment(iterEnv);
          this.interpreter.environment.declare(variableName, key, variableKind!);

          if (node.body.type === "BlockStatement") {
            const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
              (node.body as ESTree.BlockStatement).body,
            );
            if (shouldReturn) {
              this.interpreter.environment = iterEnv;
              return shouldReturn;
            }
            if (shouldBreak) {
              this.interpreter.environment = iterEnv;
              break;
            }
          } else {
            const result = await this.interpreter.evaluateNodeAsync(node.body);
            const processed = processGeneratorResult(result);
            if (processed.yielded) {
              if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
              else yield processed.yieldValue;
            } else if (processed.returned) {
              this.interpreter.environment = iterEnv;
              return processed.returned;
            } else if (processed.shouldBreak) {
              this.interpreter.environment = iterEnv;
              break;
            }
          }

          this.interpreter.environment = iterEnv;
        } else {
          this.interpreter.environment.set(variableName, key);

          if (node.body.type === "BlockStatement") {
            const { shouldBreak, shouldReturn } = yield* this.executeBlockBody(
              (node.body as ESTree.BlockStatement).body,
            );
            if (shouldReturn) return shouldReturn;
            if (shouldBreak) break;
          } else {
            const result = await this.interpreter.evaluateNodeAsync(node.body);
            const processed = processGeneratorResult(result);
            if (processed.yielded) {
              if (processed.delegate) yield* this.delegateYield(processed.yieldValue);
              else yield processed.yieldValue;
            } else if (processed.returned) return processed.returned;
            else if (processed.shouldBreak) break;
          }
        }
      }
      return undefined;
    } finally {
      this.interpreter.environment = previousEnv;
    }
  }

  /**
   * Execute a try-catch-finally statement in async generator context.
   * This properly handles yields inside try blocks, ensuring finally
   * blocks run at the right time (on completion or return()).
   */
  private async *executeTryStatement(node: ESTree.TryStatement): AsyncGenerator<any, any, any> {
    let tryResult: any = undefined;
    let caughtError: any = null;
    let finallyHasReturn = false;
    let finallyReturnValue: any = undefined;

    try {
      // Execute try block
      if (node.block.type === "BlockStatement") {
        const { shouldReturn } = yield* this.executeBlockBody(node.block.body);
        if (shouldReturn) {
          tryResult = shouldReturn;
        }
      }
    } catch (error) {
      caughtError = error;

      // If there's a catch clause, execute it
      if (node.handler) {
        const previousEnv = this.interpreter.environment;
        this.interpreter.environment = new Environment(previousEnv);

        try {
          // Bind error to catch parameter if provided
          if (node.handler.param) {
            if (node.handler.param.type === "Identifier") {
              this.interpreter.environment.declare(
                node.handler.param.name,
                this.interpreter.markSandboxHeld(error),
                "let",
              );
            } else if (
              node.handler.param.type === "ObjectPattern" ||
              node.handler.param.type === "ArrayPattern"
            ) {
              const value =
                error instanceof InterpreterError && "thrownValue" in error
                  ? error.thrownValue
                  : error;
              await this.interpreter.destructurePatternAsync(
                node.handler.param,
                value,
                true,
                "let",
              );
            }
          }

          // Execute catch block
          if (node.handler.body.type === "BlockStatement") {
            const { shouldReturn } = yield* this.executeBlockBody(node.handler.body.body);
            if (shouldReturn) {
              tryResult = shouldReturn;
            }
          }
          caughtError = null; // Error was handled
        } finally {
          this.interpreter.environment = previousEnv;
        }
      }
    } finally {
      // Always execute finally block if present
      if (node.finalizer) {
        if (node.finalizer.type === "BlockStatement") {
          const { shouldReturn } = yield* this.executeBlockBody(node.finalizer.body);
          // If finally block has a return, it overrides try/catch result
          // Unwrap return signal since we're returning directly from the generator
          if (shouldReturn) {
            finallyHasReturn = true;
            finallyReturnValue = shouldReturn;
          }
        }
      }
    }

    if (finallyHasReturn) {
      return finallyReturnValue;
    }

    // Re-throw if error wasn't caught
    if (caughtError !== null) {
      throw caughtError;
    }

    // If tryResult is a return signal, propagate it
    if (isControlFlowKind(tryResult, "return")) {
      return tryResult;
    }
    return tryResult;
  }

  /**
   * Create the native async generator that wraps interpreter execution.
   */
  private async *createExecutionGenerator(): AsyncGenerator<any, any, any> {
    const previousEnv = this.interpreter.environment;
    const generatorEnv = new Environment(this.fn.closure, this.thisValue, true);
    this.interpreter.environment = generatorEnv;

    try {
      await this.interpreter.bindFunctionParametersAsync(this.fn, this.args);
      this.interpreter.hoistFunctionDeclarationsInScope(this.fn.body.body);
      this.interpreter.hoistVarDeclarationsInScope(this.fn.body.body);

      for (const statement of this.fn.body.body) {
        if (statement.type === "FunctionDeclaration") {
          continue;
        }

        const result = yield* this.executeStatement(statement);

        if (isControlFlowKind(result, "return")) {
          return result.value;
        }
        if (isControlFlowKind(result, "break") || isControlFlowKind(result, "continue")) {
          throw new InterpreterError("Break/continue outside of loop in generator");
        }
      }
      return undefined;
    } finally {
      this.interpreter.environment = previousEnv;
    }
  }

  next(value?: any): Promise<IteratorResult<any>> {
    return this.enqueueRequest("next", value);
  }

  return(value?: any): Promise<IteratorResult<any>> {
    return this.enqueueRequest("return", value);
  }

  throw(error?: any): Promise<IteratorResult<any>> {
    return this.enqueueRequest("throw", error);
  }

  /**
   * Queue a request so concurrent next()/throw()/return() calls are processed in order,
   * matching native async generator semantics.
   */
  private enqueueRequest(
    method: AsyncGeneratorRequestMethod,
    arg: any,
  ): Promise<IteratorResult<any>> {
    return new Promise((resolve, reject) => {
      this.requestQueue.push({ method, arg, resolve, reject });
      this.drainRequestQueue();
    });
  }

  private drainRequestQueue(): void {
    if (this.processingRequest) {
      return;
    }
    const request = this.requestQueue.shift();
    if (!request) {
      return;
    }
    this.processingRequest = true;
    this.processRequest(request).then(
      (result) => {
        request.resolve(result);
        this.finishRequest();
      },
      (error) => {
        request.reject(error);
        this.finishRequest();
      },
    );
  }

  private finishRequest(): void {
    this.processingRequest = false;
    this.drainRequestQueue();
  }

  private async processRequest(request: AsyncGeneratorRequest): Promise<IteratorResult<any>> {
    if (this.state === "completed") {
      return this.completedRequestResult(request);
    }

    this.state = "executing";
    try {
      if (request.method === "throw" && !this.nativeGenerator) {
        this.state = "completed";
        throw request.arg || new Error("Generator throw");
      }
      if (!this.nativeGenerator) {
        this.nativeGenerator = this.createExecutionGenerator();
      }

      const result: IteratorResult<any> =
        request.method === "next"
          ? await this.nativeGenerator.next(request.arg)
          : request.method === "return"
            ? await this.nativeGenerator.return(request.arg)
            : await this.nativeGenerator.throw(request.arg);

      this.state = result.done ? "completed" : "suspended-yield";
      if (request.method === "return" && isControlFlowKind(result.value, "return")) {
        return { done: result.done, value: result.value.value };
      }
      return result;
    } catch (e) {
      this.state = "completed";
      throw e;
    }
  }

  private async completedRequestResult(
    request: AsyncGeneratorRequest,
  ): Promise<IteratorResult<any>> {
    if (request.method === "return") {
      return { done: true, value: await request.arg };
    }
    if (request.method === "throw") {
      throw this.nativeGenerator ? request.arg : request.arg || new Error("Generator throw");
    }
    return { done: true, value: undefined };
  }

  /**
   * Make async generators async-iterable - they return themselves as the async iterator.
   * This enables: for await (const x of asyncGenerator()) { ... }
   */
  [Symbol.asyncIterator](): AsyncGenerator<any, any, any> {
    return this as unknown as AsyncGenerator<any, any, any>;
  }
}

/**
 * Wrapper for host functions (native TypeScript/JavaScript functions passed as globals)
 * Allows calling host functions from sandbox code while preventing property access for security
 */
export class HostFunctionValue {
  private staticMethodCache: Map<PropertyKey, { original: Function; wrapped: any }> = new Map();

  constructor(
    public hostFunc: Function,
    public name: string,
    public isAsync: boolean = false,
    public rethrowErrors: boolean = false,
    public skipArgWrapping: boolean = false, // When true, FunctionValue args are passed through without wrapping
    public securityOptions?: SecurityOptions,
    public ecmaVersion?: EcmaPresetVersion,
  ) {
    // Return a Proxy that blocks dangerous property access on host functions
    // while allowing access to static methods (e.g., Promise.resolve, Array.isArray)
    return new Proxy(this, {
      get(target, prop) {
        // Allow access to our internal properties (needed by interpreter)
        // The interpreter validates sandbox access separately via validateHostFunctionPropertyAccess
        if (
          prop === "hostFunc" ||
          prop === "name" ||
          prop === "isAsync" ||
          prop === "rethrowErrors" ||
          prop === "skipArgWrapping"
        ) {
          return (target as any)[prop];
        }

        // Allow Symbol.toStringTag for proper type identification
        if (prop === Symbol.toStringTag) {
          return "HostFunctionValue";
        }

        // Allow .then property access (returns undefined) so await works correctly
        // When using async/await, JavaScript checks for .then to determine if something is a Promise
        if (prop === "then") {
          return undefined;
        }

        // Block dangerous properties (prototype chain, bind/call/apply, etc.)
        if (isDangerousProperty(prop)) {
          throw new InterpreterError(
            `Cannot access ${String(prop)} on host function '${target.name}'`,
          );
        }

        // Allow access to properties on the underlying function (static methods)
        // This includes both own properties and inherited ones (e.g., Uint8Array.from
        // which is inherited from %TypedArray%)
        // e.g., Promise.resolve, Array.isArray, Object.keys, Uint8Array.from
        if (
          !isEcmaBuiltinStaticPropertyAvailable(
            target.name,
            target.hostFunc,
            prop,
            target.ecmaVersion,
          )
        ) {
          return undefined;
        }
        if (prop in target.hostFunc) {
          const val = (target.hostFunc as any)[prop];
          // For function properties (static methods), bind them to the parent
          // so that `Promise.resolve()` has correct `this` binding
          if (typeof val === "function") {
            const cached = target.staticMethodCache.get(prop);
            if (cached && cached.original === val) {
              return cached.wrapped;
            }

            const bound = val.bind(target.hostFunc);
            recordNativeSource(bound, val);
            const wrapped = ReadOnlyProxy.wrap(
              bound,
              `${target.name}.${String(prop)}`,
              target.securityOptions,
              target.ecmaVersion,
            );
            target.staticMethodCache.set(prop, { original: val, wrapped });
            return wrapped;
          }
          // Wrap non-function values through ReadOnlyProxy for security
          return ReadOnlyProxy.wrap(
            val,
            `${target.name}.${String(prop)}`,
            target.securityOptions,
            target.ecmaVersion,
          );
        }

        // Block all other property access for security
        throw new InterpreterError(
          `Cannot access property '${String(prop)}' on host function '${target.name}'`,
        );
      },

      set() {
        throw new InterpreterError(`Cannot modify host functions`);
      },

      has(target, prop) {
        // Don't report internal properties as existing (hide from sandbox)
        if (
          prop === "hostFunc" ||
          prop === "name" ||
          prop === "isAsync" ||
          prop === "rethrowErrors" ||
          prop === "skipArgWrapping"
        ) {
          return false;
        }
        if (isDangerousProperty(prop)) {
          return false;
        }
        if (
          !isEcmaBuiltinStaticPropertyAvailable(
            target.name,
            target.hostFunc,
            prop,
            target.ecmaVersion,
          )
        ) {
          return false;
        }
        // Check for both own and inherited properties (e.g., Uint8Array.from)
        return prop in target.hostFunc;
      },

      ownKeys(target) {
        // Only expose own properties of the underlying function, not internal properties
        const funcKeys = Object.getOwnPropertyNames(target.hostFunc).filter(
          (key) =>
            !isDangerousProperty(key) &&
            isEcmaBuiltinStaticPropertyAvailable(
              target.name,
              target.hostFunc,
              key,
              target.ecmaVersion,
            ),
        );
        return funcKeys;
      },

      getOwnPropertyDescriptor(target, prop) {
        // Don't expose internal property descriptors
        if (
          prop === "hostFunc" ||
          prop === "name" ||
          prop === "isAsync" ||
          prop === "rethrowErrors"
        ) {
          return undefined;
        }
        if (isDangerousProperty(prop)) {
          return undefined;
        }
        if (
          !isEcmaBuiltinStaticPropertyAvailable(
            target.name,
            target.hostFunc,
            prop,
            target.ecmaVersion,
          )
        ) {
          return undefined;
        }
        if (Object.prototype.hasOwnProperty.call(target.hostFunc, prop)) {
          return Object.getOwnPropertyDescriptor(target.hostFunc, prop);
        }
        return undefined;
      },
    }) as any;
  }
}

/**
 * Environment represents a lexical scope (variable binding context)
 *
 * Each Environment forms a node in a chain (linked via parent pointer) that implements
 * lexical scoping. When a variable is accessed, we search this environment first,
 * then walk up the parent chain until found (or throw if not found).
 *
 * Key features:
 * - Variables track their kind (let/const) for immutability enforcement
 * - Variables track if they're globals (for override protection)
 * - Supports 'this' binding for method calls
 * - New environments are created for: blocks, functions, loops, for...of iterations
 */
class Environment {
  private variables: Map<
    string,
    {
      value: any;
      getter?: () => any;
      kind: "let" | "const" | "var";
      isGlobal?: boolean;
      isFunctionDeclaration?: boolean;
    }
  > = new Map();
  private parent: Environment | null = null;
  private thisValue: any = undefined;
  private isFunctionScope: boolean = false;

  constructor(
    parent: Environment | null = null,
    thisValue?: any,
    isFunctionScope: boolean = false,
  ) {
    this.parent = parent;
    this.thisValue = thisValue;
    this.isFunctionScope = isFunctionScope;
  }

  declare(
    name: string,
    value: any,
    kind: "let" | "const" | "var",
    isGlobal: boolean = false,
  ): void {
    // var allows re-declaration
    if (kind === "var") {
      // var is function-scoped, so hoist to nearest function scope or global
      const targetEnv = this.findVarScope();
      let functionDeclarationBinding:
        | {
            value: any;
            kind: "let" | "const" | "var";
            isGlobal?: boolean;
            isFunctionDeclaration?: boolean;
          }
        | undefined;

      // Keep block-scoped function declaration bindings in sync with the shared var binding.
      // This preserves closure behavior while allowing var initializers to overwrite function values.
      const ownBinding = this.variables.get(name);
      if (ownBinding?.isFunctionDeclaration) {
        functionDeclarationBinding = ownBinding;
      } else {
        let env = this.parent;
        while (env && env !== targetEnv) {
          const scopedBinding = env.variables.get(name);
          if (scopedBinding?.isFunctionDeclaration) {
            functionDeclarationBinding = scopedBinding;
            break;
          }
          env = env.parent;
        }
      }

      // If variable already exists as var, just update it
      const existing = targetEnv.variables.get(name);
      if (existing) {
        if (existing.kind === "var") {
          // Re-declaration with var is allowed, just update the value
          existing.value = value;
          if (functionDeclarationBinding && functionDeclarationBinding !== existing) {
            functionDeclarationBinding.value = value;
          }
          return;
        } else if (existing.isFunctionDeclaration) {
          // var declarations can coexist with function declarations in the same scope.
          // An initializer updates the shared binding value.
          existing.value = value;
          return;
        } else {
          // Cannot redeclare let/const as var
          throw new InterpreterError(`Identifier '${name}' has already been declared`);
        }
      }

      // Declare new var in function scope
      targetEnv.variables.set(name, { value, kind, isGlobal });
      if (functionDeclarationBinding) {
        functionDeclarationBinding.value = value;
      }
      return;
    }

    // let and const are block-scoped - check current scope only
    if (this.variables.has(name)) {
      const existing = this.variables.get(name);
      if (existing?.kind === "var") {
        throw new InterpreterError(`Identifier '${name}' has already been declared`);
      }
      throw new InterpreterError(`Variable '${name}' has already been declared`);
    }
    this.variables.set(name, { value, kind, isGlobal });
  }

  declareGetter(
    name: string,
    getter: () => any,
    kind: "let" | "const" | "var" = "const",
    isGlobal: boolean = false,
  ): void {
    if (kind === "var") {
      throw new InterpreterError("Getter-backed var bindings are not supported");
    }

    if (this.variables.has(name)) {
      const existing = this.variables.get(name);
      if (existing?.kind === "var") {
        throw new InterpreterError(`Identifier '${name}' has already been declared`);
      }
      throw new InterpreterError(`Variable '${name}' has already been declared`);
    }

    this.variables.set(name, { value: undefined, getter, kind, isGlobal });
  }

  declareFunctionDeclaration(name: string, value: any): void {
    const existing = this.variables.get(name);
    if (existing) {
      if (existing.kind === "var") {
        existing.value = value;
        existing.isFunctionDeclaration = true;
        return;
      }
      throw new InterpreterError(`Variable '${name}' has already been declared`);
    }
    this.variables.set(name, { value, kind: "let", isFunctionDeclaration: true });
  }

  /**
   * Find the nearest function scope or global scope for var hoisting
   */
  private findVarScope(): Environment {
    if (this.isFunctionScope || this.parent === null) {
      return this;
    }
    // Walk up the chain iteratively to avoid deep recursion on nested blocks.
    let env: Environment | null = this.parent;
    let lastEnv = this.parent;
    if (!env || !lastEnv) {
      return this;
    }
    while (env && !env.isFunctionScope) {
      lastEnv = env;
      env = env.parent;
    }
    return env ?? lastEnv;
  }

  hoistVarBinding(name: string): void {
    const targetEnv = this.findVarScope();
    const existing = targetEnv.variables.get(name);
    if (existing) {
      if (existing.kind !== "var" && !existing.isFunctionDeclaration) {
        throw new InterpreterError(`Identifier '${name}' has already been declared`);
      }
      return;
    }

    targetEnv.variables.set(name, { value: undefined, kind: "var" });
  }

  get(name: string): any {
    const entry = this.variables.get(name);
    if (entry) {
      if (entry.getter) {
        return entry.getter();
      }
      return entry.value;
    }
    let env = this.parent;
    while (env) {
      const nextEntry = env.variables.get(name);
      if (nextEntry) {
        if (nextEntry.getter) {
          return nextEntry.getter();
        }
        return nextEntry.value;
      }
      env = env.parent;
    }
    throw new InterpreterError(`Undefined variable '${name}'`);
  }

  set(name: string, value: any): void {
    const variable = this.variables.get(name);
    if (variable) {
      if (variable.kind === "const") {
        throw new InterpreterError(`Cannot assign to const variable '${name}'`);
      }
      variable.value = value;
      return;
    }
    let env = this.parent;
    while (env) {
      const nextVar = env.variables.get(name);
      if (nextVar) {
        if (nextVar.kind === "const") {
          throw new InterpreterError(`Cannot assign to const variable '${name}'`);
        }
        nextVar.value = value;
        return;
      }
      env = env.parent;
    }
    throw new InterpreterError(`Undefined variable '${name}'`);
  }

  /**
   * Force-set a variable's value, even if it's const.
   * This is used internally for:
   * 1. Generator yield resumption where we need to update a const variable
   *    that was initially assigned a yield signal placeholder.
   * 2. Updating injected globals (allows per-call globals to override constructor globals)
   *
   * @param name - Variable name
   * @param value - New value
   * @param onlyGlobals - If true, only allows setting global variables (for security)
   * @returns true if the variable was set, false if onlyGlobals=true and variable is not global
   */
  forceSet(name: string, value: any, onlyGlobals: boolean = false): boolean {
    const variable = this.variables.get(name);
    if (variable) {
      if (onlyGlobals && !variable.isGlobal) {
        return false; // Don't override user variables when onlyGlobals is set
      }
      variable.value = value;
      return true;
    }
    let env = this.parent;
    while (env) {
      const nextVar = env.variables.get(name);
      if (nextVar) {
        if (onlyGlobals && !nextVar.isGlobal) {
          return false; // Don't override user variables when onlyGlobals is set
        }
        nextVar.value = value;
        return true;
      }
      env = env.parent;
    }
    if (onlyGlobals) {
      return false; // Variable doesn't exist
    }
    throw new InterpreterError(`Undefined variable '${name}'`);
  }

  has(name: string): boolean {
    if (this.variables.has(name)) {
      return true;
    }
    let env = this.parent;
    while (env) {
      if (env.variables.has(name)) {
        return true;
      }
      env = env.parent;
    }
    return false;
  }

  delete(name: string): boolean {
    // Delete a variable from this environment (not parent)
    // Returns true if deleted, false if not found
    if (this.variables.has(name)) {
      this.variables.delete(name);
      return true;
    }
    return false;
  }

  getThis(): any {
    if (this.thisValue !== undefined) {
      return this.thisValue;
    }
    let env = this.parent;
    while (env) {
      if (env.thisValue !== undefined) {
        return env.thisValue;
      }
      env = env.parent;
    }
    return undefined;
  }

  setThis(value: any): void {
    if (this.isFunctionScope || this.parent === null) {
      this.thisValue = value;
      return;
    }
    let env = this.parent;
    while (env) {
      if (env.isFunctionScope || env.parent === null) {
        env.thisValue = value;
        return;
      }
      env = env.parent;
    }
  }
}

type ASTValidator = (ast: ESTree.Program) => boolean;

/**
 * Language features that can be enabled/disabled to target specific ECMAScript versions
 */
export type LanguageFeature =
  // ES5 features
  | "ObjectLiterals"
  | "ArrayLiterals"
  | "FunctionDeclarations"
  | "FunctionExpressions"
  | "VariableDeclarations" // var (though we don't support var, this is for consistency)
  | "BinaryOperators"
  | "UnaryOperators"
  | "LogicalOperators"
  | "ExponentiationOperator" // ** and **=
  | "NullishCoalescing" // ?? and ??=
  | "ConditionalExpression"
  | "MemberExpression"
  | "CallExpression"
  | "NewExpression"
  | "ThisExpression"
  | "IfStatement"
  | "WhileStatement"
  | "ForStatement"
  | "DoWhileStatement"
  | "ForInStatement"
  | "SwitchStatement"
  | "TryCatchStatement"
  | "ThrowStatement"
  | "BreakStatement"
  | "ContinueStatement"
  | "ReturnStatement"

  // ES6/ES2015+ features
  | "ArrowFunctions"
  | "LetConst" // let/const declarations
  | "TemplateLiterals"
  | "Destructuring" // Array and object destructuring
  | "SpreadOperator" // Spread in arrays, objects, function calls
  | "RestParameters" // Rest parameters in functions
  | "ForOfStatement"
  | "DefaultParameters"
  | "AsyncAwait" // async functions and await expressions
  | "Generators" // function* and generator behavior
  | "AsyncGenerators" // async function* and async generator behavior
  | "YieldExpression" // yield and yield* expressions
  | "DynamicImport" // dynamic import() expressions
  | "OptionalChaining" // optional chaining (?.)
  | "LogicalAssignment" // ||=, &&=, ??=
  | "UpdateExpression" // ++ and -- operators
  | "Classes" // ES6 class declarations and expressions
  | "ClassFields" // ES2022 class fields (public instance and static fields)
  | "PrivateFields" // ES2022 private class fields (#privateField)
  | "StaticBlocks" // ES2022 static initialization blocks (static { })
  | "BigIntLiteral"; // ES2020 BigInt literals (10n)

/**
 * Feature control modes for the interpreter
 */
export type FeatureControl = {
  /**
   * Mode: "whitelist" allows only specified features, "blacklist" disallows specified features
   */
  mode: "whitelist" | "blacklist";

  /**
   * List of features to whitelist or blacklist
   */
  features: LanguageFeature[];
};

/**
 * Security options for the interpreter sandbox
 */
export type SecurityOptions = {
  /**
   * When true, sanitizes error stack traces to remove host file paths.
   * This prevents untrusted code from learning about the host environment.
   * Default: true
   */
  sanitizeErrors?: boolean;

  /**
   * When true, hides the original error message from host function errors,
   * replacing it with a generic message. This prevents sensitive information
   * in error messages from leaking to untrusted code.
   * Default: true
   */
  hideHostErrorMessages?: boolean;

  /**
   * Additional branded host object types that may be unwrapped when passed to
   * native host functions for compatibility with brand-checked APIs.
   *
   * Default: none (conservative mode).
   */
  nativeUnwrapAllowlist?: readonly NativeUnwrapAllowlistEntry[];

  /**
   * How allowlisted branded host object types are passed to native host
   * functions. Defaults to "raw" for backwards compatibility.
   */
  nativeUnwrapStrategy?: NativeUnwrapStrategy;
};

export type NumericSemantics = "safe" | "strict-js";

export type InterpreterOptions = {
  globals?: Record<string, any>;
  validator?: ASTValidator;
  /**
   * Feature control for targeting specific ECMAScript versions
   * Whitelist: only specified features are allowed
   * Blacklist: all features except specified ones are allowed
   */
  featureControl?: FeatureControl;
  /**
   * Security options for the sandbox
   * Controls error sanitization and other security behaviors
   */
  security?: SecurityOptions;
  /**
   * Enable integrated resource tracking directly on the Interpreter.
   * When true, exposes getResourceStats(), resetResourceStats(), getResourceHistory() methods on the Interpreter.
   * Also allows setting resource limits via setResourceLimit().
   * Default: false
   */
  resourceTracking?: boolean;
  /**
   * Module system options for ES module support
   * When enabled, allows import/export statements with a custom resolver
   */
  modules?: ModuleOptions;
  /**
   * When true, enforces strict evaluation isolation across sync and async APIs.
   *
   * In strict mode:
   * - evaluateAsync() and evaluateModuleAsync() remain serialized via the mutex.
   * - evaluate() is blocked while any async/module evaluation is pending or running.
   *
   * This prevents sync evaluations from mutating shared state while async evaluations are in-flight.
   * Default: false
   */
  strictEvaluationIsolation?: boolean;
  /**
   * Controls numeric edge-case behavior for division/modulo by zero.
   * - "safe" (default): throw InterpreterError for `/ 0` and `% 0`
   * - "strict-js": preserve native JS semantics (`Infinity`, `-Infinity`, `NaN`)
   */
  numericSemantics?: NumericSemantics;
};

export type EvaluateOptions = {
  globals?: Record<string, any>;
  validator?: ASTValidator;
  /**
   * Feature control for this specific evaluation call
   * Overrides constructor-level feature control if provided
   */
  featureControl?: FeatureControl;
  /**
   * AbortSignal to allow cancellation of async evaluation.
   * Only supported in evaluateAsync().
   * Synchronous evaluate() rejects this option.
   * Throws InterpreterError when aborted.
   */
  signal?: AbortSignal;
  /**
   * Maximum call stack depth
   * Throws InterpreterError if exceeded (protects against infinite recursion)
   */
  maxCallStackDepth?: number;
  /**
   * Maximum iterations per loop
   * Throws InterpreterError if any single loop exceeds this limit
   */
  maxLoopIterations?: number;
  /**
   * Maximum memory usage in bytes (best-effort estimate)
   * Throws InterpreterError if exceeded
   * Note: This is an approximation based on string/array/object allocations
   */
  maxMemory?: number;
};

export interface ModuleEvaluateOptions extends EvaluateOptions {
  readonly path: string;
}

export type ParseOptions = {
  validator?: ASTValidator;
};

/**
 * Statistics from the last evaluation
 */
export type ExecutionStats = {
  /**
   * Total number of AST nodes evaluated
   */
  nodeCount: number;

  /**
   * Number of function/method calls made
   */
  functionCalls: number;

  /**
   * Total number of loop iterations executed
   */
  loopIterations: number;

  /**
   * Execution time in milliseconds
   */
  executionTimeMs: number;
};

/**
 * Resource limits for integrated resource tracking
 */
export type ResourceLimits = {
  maxTotalMemory?: number;
  maxAllocationBytes?: number;
  maxTotalIterations?: number;
  maxFunctionCalls?: number;
  maxCpuTime?: number;
  maxEvaluations?: number;
};

/**
 * Resource statistics from integrated tracking
 */
export type ResourceStats = {
  allocationBytes: number;
  memoryBytes: number;
  iterations: number;
  functionCalls: number;
  cpuTimeMs: number;
  evaluations: number;
  peakMemoryBytes: number;
  largestEvaluation: {
    memory: number;
    iterations: number;
  };
  isExhausted: boolean;
  limitStatus: {
    [key in keyof ResourceLimits]?: {
      used: number;
      limit: number;
      remaining: number;
    };
  };
};

/**
 * Resource history entry from integrated tracking
 */
export type ResourceHistoryEntry = {
  timestamp: Date;
  memoryBytes: number;
  iterations: number;
  functionCalls: number;
  evaluationNumber: number;
};

/**
 * Represents a single step in the execution process.
 * Yielded by the step-by-step evaluator.
 */
export type ExecutionStep = {
  /**
   * The type of the current AST node being evaluated
   */
  nodeType: string;

  /**
   * The line number of the current node (if available)
   */
  line?: number;

  /**
   * The current value in scope (for expressions) or undefined (for statements)
   */
  value?: any;

  /**
   * Whether execution has completed
   */
  done: boolean;

  /**
   * The final result (only when done is true)
   */
  result?: any;
};

/**
 * EvaluationContext - holds per-call state for each evaluation.
 * Used to ensure policy controls (feature toggles, validators, abort signals)
 * are isolated between concurrent/overlapping runs on the same interpreter.
 */
class EvaluationContext {
  validator?: ASTValidator;
  featureControl?: FeatureControl;
  featureSet?: Set<LanguageFeature>;
  abortSignal?: AbortSignal;
  evaluationStartTime = 0;
  maxCallStackDepth?: number;
  maxLoopIterations?: number;
  maxMemory?: number;
  memoryUsage = 0;
  callStackDepth = 0;
  // Dynamic imports started by this evaluation that have not yet settled.
  pendingDynamicImports = new Set<Promise<unknown>>();
}

/**
 * Main Interpreter class
 *
 * Evaluates JavaScript code by parsing it into an AST and walking the AST nodes.
 * Maintains an Environment chain for variable scoping and supports both sync and async evaluation.
 *
 * Usage:
 *   const interp = new Interpreter({ globals: { x: 10 } });
 *   interp.evaluate('x + 5'); // 15
 *   await interp.evaluateAsync('asyncFunc()');
 */
export class Interpreter {
  // Note: environment and evaluateNode/evaluateNodeAsync are marked as public
  // to allow GeneratorValue and AsyncGeneratorValue to access them.
  // They are intended for internal use only and should not be called by external code.
  public environment: Environment;

  // Concurrency guarantees:
  // - evaluateAsync() and evaluateModuleAsync() calls are serialized via an internal mutex.
  // - This prevents cross-request data leakage when multiple async evaluations run concurrently.
  // - Each evaluation waits for any previous evaluation to complete before starting.
  // - Per-call globals are properly cleaned up after each evaluation.
  // - sync evaluate() runs immediately and is not serialized with async evaluations by default.
  // - when strictEvaluationIsolation is enabled, sync evaluate() cannot overlap pending async/module runs.

  private constructorGlobals: Record<string, any>; // Globals that persist across all evaluate() calls
  private constructorValidator?: ASTValidator; // AST validator that applies to all evaluate() calls
  private constructorFeatureControl?: FeatureControl; // Feature control that applies to all evaluate() calls
  private constructorFeatureSet?: Set<LanguageFeature>; // Cached feature set for faster lookup
  private securityOptions: SecurityOptions; // Security options for sandbox
  private perCallGlobalKeysStack: Set<string>[] = []; // Track per-evaluation per-call globals for cleanup
  private overriddenConstructorGlobalsStack: Map<string, any>[] = []; // Track original values when per-call globals override

  // Execution control (async-only abort signal)
  private executionCheckCounter = 0;
  private static readonly EXECUTION_CHECK_MASK = 0xff; // check every 256 nodes

  // Evaluation context stack for concurrent run isolation
  private evaluationContextStack: EvaluationContext[] = [];

  // Label for the currently executing loop (set by LabeledStatement)
  private currentLoopLabel: string | null = null;

  // Current line number for error reporting
  private currentLine = 0;
  private currentColumn = 1;

  // Call stack for error reporting and stack traces
  private callStack: StackFrame[] = [];

  // Current source code for error formatting
  private currentSourceCode: string = "";

  // Generator yield handling - for passing values into yield expressions
  // When set, the next yield expression will return this value instead of a yield signal
  public pendingYieldReceivedValue?: { value: any; hasValue: boolean };
  // Set to true to indicate we're resuming from a yield and should use pendingYieldReceivedValue
  public isResumingFromYield: boolean = false;
  // Track yield index for multiple yields in one statement
  // yieldResumeIndex: how many yields have already been satisfied with received values
  // yieldCurrentIndex: how many yields have been encountered in current evaluation
  public yieldResumeIndex: number = 0;
  public yieldCurrentIndex: number = 0;
  // Store received values for each yield (by index) so we can replay them during re-evaluation
  public yieldReceivedValues: any[] = [];

  // Track super binding context during class method execution
  private currentSuperBinding: SuperBinding | null = null;
  private instanceClassMap: WeakMap<object, ClassValue> = new WeakMap();
  private instanceFunctionMap: WeakMap<object, FunctionValue> = new WeakMap();
  private sandboxOwnedContainers: WeakSet<object> = new WeakSet();
  // Objects sandbox code holds a direct reference to that are not plain
  // containers (regex literals, template strings, caught errors, values handed
  // to host code). They keep their identity when they flow back from the host.
  private sandboxHeldObjects: WeakSet<object> = new WeakSet();
  private sandboxPrototypeLinkedContainers: WeakSet<object> = new WeakSet();
  private arrayMethodCache: WeakMap<any[], Map<string, HostFunctionValue>> = new WeakMap();
  private generatorMethodCache: WeakMap<GeneratorValue, Map<string, HostFunctionValue>> =
    new WeakMap();
  private asyncGeneratorMethodCache: WeakMap<AsyncGeneratorValue, Map<string, HostFunctionValue>> =
    new WeakMap();
  private primitiveMethodCache: PrimitiveMethodCaches = {
    string: new Map(),
    number: new Map(),
    boolean: new Map(),
    bigint: new Map(),
    symbol: new Map(),
  };
  private thisInitStack: boolean[] = [];
  private constructorStack: ClassValue[] = [];

  // Execution statistics tracking
  private statsNodeCount = 0;
  private statsFunctionCalls = 0;
  private statsLoopIterations = 0;
  private statsStartTime = 0;
  private statsEndTime = 0;

  // Integrated resource tracking state
  private integratedResourceTracking = false;
  private integratedResourceTracker: ResourceTracker | null = null;
  private activeStepEvaluationCleanup?: () => void;

  private moduleSystem: ModuleSystem | null = null;
  private moduleImportMetaStack: any[] = [];
  private strictEvaluationIsolation: boolean;
  private numericSemantics: NumericSemantics;
  private ecmaPresetVersion?: EcmaPresetVersion;
  private queuedEvaluations = 0;
  // Depth of native calls made during async evaluation that run sandbox callbacks synchronously
  private syncNativeCallbackDepth = 0;
  private awaitFreeFunctionBodies = new WeakMap<ESTree.Node, boolean>();
  private nodeHandlers: Record<
    string,
    { sync: (node: ASTNode) => any; async: (node: ASTNode) => any }
  >;

  constructor(options?: InterpreterOptions) {
    this.environment = new Environment();
    this.constructorGlobals = options?.globals || {};
    this.constructorValidator = options?.validator;
    this.constructorFeatureControl = options?.featureControl;
    this.constructorFeatureSet = this.constructorFeatureControl
      ? new Set(this.constructorFeatureControl.features)
      : undefined;
    this.ecmaPresetVersion = getEcmaPresetVersion(options);

    // Initialize security options with defaults (both true for maximum security)
    this.securityOptions = {
      sanitizeErrors: options?.security?.sanitizeErrors ?? true,
      hideHostErrorMessages: options?.security?.hideHostErrorMessages ?? true,
      nativeUnwrapAllowlist: options?.security?.nativeUnwrapAllowlist,
      nativeUnwrapStrategy: options?.security?.nativeUnwrapStrategy,
    };
    ReadOnlyProxy.setPromiseFulfillmentWrapper(this.securityOptions, (value, name) =>
      this.wrapHostPromiseFulfillment(value, name),
    );

    // Initialize module system if provided
    if (options?.modules) {
      this.moduleSystem = new ModuleSystem(options.modules);
    }

    this.strictEvaluationIsolation = options?.strictEvaluationIsolation ?? false;
    this.numericSemantics = options?.numericSemantics ?? "safe";

    // Inject built-in globals that should always be available
    this.injectBuiltinGlobals();
    this.injectGlobals(this.constructorGlobals);

    this.integratedResourceTracking = options?.resourceTracking ?? false;
    this.integratedResourceTracker = this.integratedResourceTracking ? new ResourceTracker() : null;
    this.nodeHandlers = this.createNodeHandlers();
  }

  private getCurrentContext(): EvaluationContext | undefined {
    return this.evaluationContextStack[this.evaluationContextStack.length - 1];
  }

  private closeAbandonedStepEvaluation(): void {
    this.activeStepEvaluationCleanup?.();
  }

  private getCurrentValidator(): ASTValidator | undefined {
    const context = this.getCurrentContext();
    return context?.validator ?? this.constructorValidator;
  }

  private getCurrentFeatureControl(): FeatureControl | undefined {
    const context = this.getCurrentContext();
    return context?.featureControl ?? this.constructorFeatureControl;
  }

  private getCurrentFeatureSet(): Set<LanguageFeature> | undefined {
    const context = this.getCurrentContext();
    if (context?.featureSet) {
      return context.featureSet;
    }
    return this.constructorFeatureSet;
  }

  private getCurrentAbortSignal(): AbortSignal | undefined {
    const context = this.getCurrentContext();
    return context?.abortSignal;
  }

  private setCurrentAbortSignal(signal: AbortSignal | undefined): void {
    const context = this.getCurrentContext();
    if (context) {
      context.abortSignal = signal;
    }
  }

  private getCurrentMaxCallStackDepth(): number | undefined {
    const context = this.getCurrentContext();
    return context?.maxCallStackDepth;
  }

  private getCurrentCallStackDepth(): number {
    const context = this.getCurrentContext();
    return context?.callStackDepth ?? 0;
  }

  private setCurrentCallStackDepth(depth: number): void {
    const context = this.getCurrentContext();
    if (context) {
      context.callStackDepth = depth;
    }
  }

  private getCurrentMaxLoopIterations(): number | undefined {
    const context = this.getCurrentContext();
    return context?.maxLoopIterations;
  }

  private getCurrentMaxMemory(): number | undefined {
    const context = this.getCurrentContext();
    return context?.maxMemory;
  }

  private getCurrentMemoryUsage(): number {
    const context = this.getCurrentContext();
    return context?.memoryUsage ?? 0;
  }

  private setCurrentMemoryUsage(usage: number): void {
    const context = this.getCurrentContext();
    if (context) {
      context.memoryUsage = usage;
    }
  }

  /**
   * Acquire the evaluation mutex. Returns a promise that resolves when it's this evaluation's turn.
   * This ensures evaluations are serialized to prevent cross-request data leakage.
   * When an AbortSignal is provided, cancellation is honored while waiting in the queue.
   *
   * @returns A function to call when evaluation is complete, releasing the mutex
   */
  private async acquireEvaluationMutex(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new ExecutionAbortedError();
    }

    const previousQueue = this.evaluationMutexQueue;
    this.queuedEvaluations++;

    let resolveQueueSlot: () => void;
    const isNext = new Promise<void>((resolve) => {
      resolveQueueSlot = resolve;
    });

    let queueSlotReleased = false;
    const releaseQueueSlot = () => {
      if (queueSlotReleased) {
        return;
      }
      queueSlotReleased = true;
      resolveQueueSlot!();
    };

    this.evaluationMutexQueue = previousQueue.then(() => isNext);

    if (signal) {
      let onAbort: (() => void) | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          onAbort = () => reject(new ExecutionAbortedError());
          signal.addEventListener("abort", onAbort, { once: true });
          previousQueue.then(resolve, reject);
        });
      } catch (error) {
        this.queuedEvaluations--;
        releaseQueueSlot();
        throw error;
      } finally {
        if (onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      }
    } else {
      await previousQueue;
    }

    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.queuedEvaluations--;
      releaseQueueSlot();
    };
  }

  private acquireSyncEvaluationMutexIfNeeded(): (() => void) | undefined {
    if (!this.strictEvaluationIsolation) {
      return undefined;
    }

    if (this.queuedEvaluations > 0) {
      throw new InterpreterError(
        "Strict isolation is enabled: synchronous evaluate() cannot run while another evaluation is pending. Use evaluateAsync() or wait for pending evaluations to finish.",
      );
    }

    this.queuedEvaluations++;

    let releaseFn: () => void;
    const isNext = new Promise<void>((resolve) => {
      releaseFn = resolve;
    });
    this.evaluationMutexQueue = this.evaluationMutexQueue.then(() => isNext);

    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.queuedEvaluations--;
      releaseFn!();
    };
  }

  private evaluationMutexQueue: Promise<void> = Promise.resolve();

  /**
   * Register a dynamic import job with the evaluation that started it, so the
   * evaluation can wait for it to settle before releasing its context.
   */
  private trackPendingDynamicImport(job: Promise<unknown>): void {
    const context = this.getCurrentContext();
    if (!context) {
      return;
    }
    const pending = context.pendingDynamicImports;
    const settled = job.then(
      () => undefined,
      () => undefined,
    );
    pending.add(settled);
    void settled.then(() => pending.delete(settled));
  }

  /**
   * Wait for every dynamic import started by the current evaluation to settle.
   * Detached `import()` calls would otherwise resume after the evaluation has
   * ended and run module code with a later evaluation's globals, limits and
   * statistics. Imports started while draining are drained as well. Entry
   * points also drain in `finally` so failed evaluations never leave jobs
   * behind; once drained, that second call is a no-op.
   */
  private async drainPendingDynamicImports(): Promise<void> {
    const pending = this.getCurrentContext()?.pendingDynamicImports;
    if (!pending) {
      return;
    }
    while (pending.size > 0) {
      await Promise.all(pending);
    }
  }

  /**
   * Drain the current evaluation's dynamic imports before it reports success.
   * Import failures are not observed by the drain, so re-check the abort
   * signal and CPU budget afterwards: an evaluation cancelled or exhausted
   * while waiting must not resolve with its earlier result.
   */
  private async completePendingDynamicImports(): Promise<void> {
    await this.drainPendingDynamicImports();
    this.checkExecutionLimits(true);
  }

  /**
   * Format a host error message respecting security options.
   * When hideHostErrorMessages is true, returns a generic message.
   * When sanitizeErrors is true, sanitizes stack traces in the message.
   */
  private formatHostError(context: string, error: Error): string {
    if (this.securityOptions.hideHostErrorMessages) {
      return `${context}: [error details hidden]`;
    }

    let message = error.message || "Unknown error";

    // If the error message contains stack-like content, sanitize it.
    if (this.securityOptions.sanitizeErrors && /\n\s*at\s+/.test(message)) {
      message = sanitizeErrorStack(message);
    }

    return `${context}: ${message}`;
  }

  /**
   * Inject built-in JavaScript globals that should always be available.
   * These are fundamental language primitives, not host-provided objects.
   */
  private injectBuiltinGlobals(): void {
    // undefined, NaN, and Infinity are fundamental JavaScript globals
    this.environment.declare("undefined", undefined, "const", true);
    this.environment.declare("NaN", NaN, "const", true);
    this.environment.declare("Infinity", Infinity, "const", true);
    // Symbol is a fundamental primitive type constructor - wrap in HostFunctionValue
    this.environment.declare("Symbol", this.createHostFunction(Symbol, "Symbol"), "const", true);
    // Promise is needed for async/await support - wrap in HostFunctionValue
    this.environment.declare("Promise", this.createHostFunction(Promise, "Promise"), "const", true);
    // globalThis and global provide access to the sandbox's global scope
    this.environment.declare("globalThis", new GlobalThisSentinel(), "const", true);
    this.environment.declare("global", new GlobalThisSentinel(), "const", true);
  }

  /**
   * Inject globals into the root environment
   *
   * Globals can come from constructor (persistent) or evaluate() options (per-call).
   * Host functions are wrapped in HostFunctionValue for security (blocks property access).
   *
   * @param globals - Object mapping variable names to values
   * @param allowOverride - If true, can override existing globals (for per-call globals)
   * @param trackKeys - If true, track keys for later cleanup (for per-call globals)
   */
  private injectGlobals(
    globals: Record<string, any>,
    allowOverride: boolean = false,
    trackKeys: boolean = false,
    perCallGlobalKeys?: Set<string>,
    overriddenConstructorGlobals?: Map<string, any>,
  ): void {
    if (trackKeys && (!perCallGlobalKeys || !overriddenConstructorGlobals)) {
      throw new InterpreterError("Internal error: per-call global tracking state is missing");
    }

    for (const [key, value] of Object.entries(globals)) {
      // Reject high-risk host objects/functions regardless of allowOverride.
      if (this.isForbiddenGlobal(key, value)) {
        throw new InterpreterError(`Global '${key}' is not allowed for security reasons`);
      }

      // Wrap ALL values with ReadOnlyProxy for security and consistency
      // This handles functions, objects, arrays, and primitives uniformly
      // - Functions become HostFunctionValue (via proxy)
      // - Objects get read-only protection and recursive wrapping
      // - Primitives pass through unchanged
      const gatedValue = ReadOnlyProxy.wrap(
        value,
        key,
        this.securityOptions,
        this.ecmaPresetVersion,
      );

      if (this.environment.has(key)) {
        // Variable already exists - decide whether to override
        if (allowOverride) {
          // Save the original value if it's a constructor global being overridden
          // This allows us to restore it later when per-call globals are cleaned up
          if (trackKeys && key in this.constructorGlobals) {
            overriddenConstructorGlobals!.set(key, this.environment.get(key));
          }
          // Try to force update the global (only works for injected globals, not user variables)
          const wasUpdated = this.environment.forceSet(key, gatedValue, true);
          if (wasUpdated && trackKeys) {
            perCallGlobalKeys!.add(key);
          }
        }
        // If not allowOverride, skip this variable (don't overwrite user code variables)
      } else {
        // Variable doesn't exist yet - declare it as const and mark as global
        this.environment.declare(key, gatedValue, "const", true);
        if (trackKeys) {
          perCallGlobalKeys!.add(key);
        }
      }
    }
  }

  private isForbiddenGlobal(name: string, value: any): boolean {
    // Block both by name and by identity to prevent aliasing.
    if (isForbiddenGlobalName(name)) {
      return true;
    }
    if (value === Function || value === eval || value === Proxy || value === Reflect) {
      return true;
    }
    if (
      value === AsyncFunction ||
      value === GeneratorFunction ||
      value === AsyncGeneratorFunction
    ) {
      return true;
    }
    return false;
  }

  /**
   * Clean up per-call globals after evaluate() execution
   *
   * Per-call globals are temporary and should not persist. This method:
   * 1. Restores constructor globals that were overridden
   * 2. Deletes new per-call globals that didn't exist before
   *
   * Called in finally block of evaluate()/evaluateAsync()
   */
  private removePerCallGlobals(
    perCallGlobalKeys: Set<string>,
    overriddenConstructorGlobals: Map<string, any>,
  ): void {
    for (const key of perCallGlobalKeys) {
      if (overriddenConstructorGlobals.has(key)) {
        // This per-call global overrode a constructor global - restore original value
        const originalValue = overriddenConstructorGlobals.get(key);
        this.environment.forceSet(key, originalValue, true);
      } else {
        // This was a new per-call global - delete it completely
        this.environment.delete(key);
      }
    }
    perCallGlobalKeys.clear();
    overriddenConstructorGlobals.clear();
  }

  /**
   * Check if a language feature is enabled based on feature control settings
   *
   * Feature control allows whitelisting or blacklisting specific language features.
   * Per-call feature control (from evaluate options) takes precedence over constructor-level.
   *
   * @param feature - The language feature to check
   * @returns true if the feature is enabled, false if disabled
   *
   * @example
   * // Whitelist mode: only listed features are enabled
   * const interp = new Interpreter({
   *   featureControl: { mode: "whitelist", features: ["ForStatement", "IfStatement"] }
   * });
   * interp.isFeatureEnabled("ForStatement"); // true
   * interp.isFeatureEnabled("ForOfStatement"); // false
   *
   * @example
   * // Blacklist mode: all features except listed ones are enabled
   * const interp = new Interpreter({
   *   featureControl: { mode: "blacklist", features: ["AsyncAwait"] }
   * });
   * interp.isFeatureEnabled("ForStatement"); // true
   * interp.isFeatureEnabled("AsyncAwait"); // false
   */
  private isFeatureEnabled(feature: LanguageFeature): boolean {
    // Use current context feature control if set (per-call), otherwise fall back to constructor-level
    const featureControl = this.getCurrentFeatureControl();
    const featureSet = this.getCurrentFeatureSet();

    // If no feature control is configured, all features are enabled
    if (!featureControl) {
      return true;
    }

    const isInList = featureSet ? featureSet.has(feature) : false;

    if (featureControl.mode === "whitelist") {
      // Whitelist: only features in the list are enabled
      return isInList;
    } else {
      // Blacklist: all features except those in the list are enabled
      return !isInList;
    }
  }

  /**
   * Check if execution should be aborted due to abort signal.
   * Called at the start of each loop iteration and periodically during evaluation.
   * Only effective during async evaluation where the event loop can process signal changes.
   */
  private checkExecutionLimits(force = false): void {
    const abortSignal = this.getCurrentAbortSignal();
    const tracker = this.integratedResourceTracker;
    const maxCpuTime = tracker?.getLimit("maxCpuTime");
    if (!abortSignal && maxCpuTime === undefined) {
      return;
    }
    if (!force) {
      // Reduce overhead by checking only every N nodes.
      this.executionCheckCounter =
        (this.executionCheckCounter + 1) & Interpreter.EXECUTION_CHECK_MASK;
      if (this.executionCheckCounter !== 0) {
        return;
      }
    }
    if (abortSignal?.aborted) {
      throw new ExecutionAbortedError();
    }

    if (maxCpuTime !== undefined) {
      const cpuTimeMs = (tracker?.getCumulativeCpuTime() ?? 0) + this.getCurrentEvaluationCpuTime();
      if (cpuTimeMs >= maxCpuTime) {
        throw new ResourceExhaustedError("maxCpuTime", cpuTimeMs, maxCpuTime);
      }
    }
  }

  private withImmediateExecutionLimitCheck<T>(operation: () => T): T {
    this.checkExecutionLimits(true);
    const result = operation();
    this.checkExecutionLimits(true);
    return result;
  }

  private async withImmediateExecutionLimitCheckAsync<T>(operation: () => Promise<T>): Promise<T> {
    this.checkExecutionLimits(true);
    const result = await operation();
    this.checkExecutionLimits(true);
    return result;
  }

  private shouldRethrowExecutionControlError(error: unknown): boolean {
    return (
      error instanceof ResourceExhaustedError ||
      error instanceof ExecutionAbortedError ||
      error instanceof InterpreterError
    );
  }

  /**
   * Check and increment call stack depth.
   * Call this before entering a function/method call.
   */
  private enterCallStack(): void {
    const maxCallStackDepth = this.getCurrentMaxCallStackDepth();
    if (maxCallStackDepth !== undefined) {
      const currentCallStackDepth = this.getCurrentCallStackDepth();
      if (currentCallStackDepth >= maxCallStackDepth) {
        throw new InterpreterError("Maximum call stack depth exceeded");
      }
      this.setCurrentCallStackDepth(currentCallStackDepth + 1);
    } else {
      this.setCurrentCallStackDepth(this.getCurrentCallStackDepth() + 1);
    }
    // Track function call statistics
    this.statsFunctionCalls++;
  }

  /**
   * Decrement call stack depth.
   * Call this after returning from a function/method call.
   */
  private exitCallStack(): void {
    this.setCurrentCallStackDepth(this.getCurrentCallStackDepth() - 1);
  }

  /**
   * Push a call frame onto the call stack for error reporting.
   */
  private pushCallFrame(frame: StackFrame): void {
    this.callStack.push(frame);
  }

  /**
   * Pop the last call frame from the call stack.
   */
  private popCallFrame(): void {
    this.callStack.pop();
  }

  /**
   * Check loop iteration count against limit.
   * @param iterations Current iteration count for the loop
   */
  private checkLoopIterations(iterations: number): void {
    // Track loop iteration statistics
    this.statsLoopIterations++;

    const maxLoopIterations = this.getCurrentMaxLoopIterations();
    if (maxLoopIterations !== undefined && iterations >= maxLoopIterations) {
      throw new InterpreterError("Maximum loop iterations exceeded");
    }
  }

  /**
   * Track memory allocation (best-effort estimate).
   * @param bytes Estimated bytes being allocated
   */
  private trackMemory(bytes: number): void {
    const maxMemory = this.getCurrentMaxMemory();
    if (maxMemory === undefined && !this.integratedResourceTracker) {
      return;
    }
    const currentMemoryUsage = this.getCurrentMemoryUsage() + bytes;
    this.setCurrentMemoryUsage(currentMemoryUsage);
    if (maxMemory !== undefined && currentMemoryUsage > maxMemory) {
      throw new InterpreterError("Maximum memory limit exceeded");
    }
  }

  /**
   * Best-effort allocation accounting for containers and strings created outside
   * literal/template evaluators, such as built-ins and materialized host returns.
   */
  private trackArrayAllocation(value: readonly unknown[]): void {
    this.trackMemory(value.length * 16);
  }

  private trackObjectAllocation(value: object): void {
    this.trackMemory(64 + Reflect.ownKeys(value).length * 32);
  }

  private trackStringAllocation(value: string): void {
    this.trackMemory(value.length * 2);
  }

  private beginEvaluation(options?: EvaluateOptions): void {
    this.integratedResourceTracker?.beginEvaluation();

    const context = new EvaluationContext();
    context.validator = options?.validator;

    // Inject per-call globals if provided (with override capability).
    if (options?.globals) {
      const perCallGlobalKeys = new Set<string>();
      const overriddenConstructorGlobals = new Map<string, any>();
      this.perCallGlobalKeysStack.push(perCallGlobalKeys);
      this.overriddenConstructorGlobalsStack.push(overriddenConstructorGlobals);
      try {
        this.injectGlobals(
          options.globals,
          true,
          true,
          perCallGlobalKeys,
          overriddenConstructorGlobals,
        );
      } catch (error) {
        this.removePerCallGlobals(perCallGlobalKeys, overriddenConstructorGlobals);
        this.perCallGlobalKeysStack.pop();
        this.overriddenConstructorGlobalsStack.pop();
        throw error;
      }
    }

    // Set per-call feature control if provided.
    if (options?.featureControl) {
      context.featureControl = options.featureControl;
      context.featureSet = new Set(options.featureControl.features);
    }

    // Signal is set separately by evaluateAsync().
    context.abortSignal = undefined;
    this.executionCheckCounter = Interpreter.EXECUTION_CHECK_MASK;

    // Initialize call stack limiting.
    context.maxCallStackDepth = options?.maxCallStackDepth;
    context.callStackDepth = 0;

    // Initialize loop iteration limiting.
    context.maxLoopIterations = options?.maxLoopIterations;

    // Initialize memory tracking.
    context.maxMemory = options?.maxMemory;
    context.memoryUsage = 0;

    // Push context onto stack for this evaluation
    this.evaluationContextStack.push(context);

    // Reset line tracking.
    this.currentLine = 0;

    // Reset execution statistics.
    this.statsNodeCount = 0;
    this.statsFunctionCalls = 0;
    this.statsLoopIterations = 0;
    this.statsStartTime = performance.now();
    this.statsEndTime = 0;
    context.evaluationStartTime = this.statsStartTime;
  }

  private endEvaluation(options?: EvaluateOptions): void {
    // Record end time for statistics.
    this.statsEndTime = performance.now();

    const currentMemoryUsage = this.getCurrentMemoryUsage();
    let resourceError: unknown;

    if (this.integratedResourceTracker) {
      const cpuTimeMs = this.getCurrentEvaluationCpuTime(this.statsEndTime);
      try {
        this.integratedResourceTracker.endEvaluation(
          currentMemoryUsage,
          this.statsLoopIterations,
          this.statsFunctionCalls,
          cpuTimeMs,
        );
      } catch (error) {
        resourceError = error;
      }
    }

    // Always clean up per-call globals after execution.
    if (options?.globals) {
      const perCallGlobalKeys = this.perCallGlobalKeysStack.pop();
      const overriddenConstructorGlobals = this.overriddenConstructorGlobalsStack.pop();
      if (perCallGlobalKeys && overriddenConstructorGlobals) {
        this.removePerCallGlobals(perCallGlobalKeys, overriddenConstructorGlobals);
      }
    }

    // Pop context from stack to isolate per-run state
    this.evaluationContextStack.pop();

    // Clear execution control.
    this.executionCheckCounter = 0;

    if (resourceError) {
      throw resourceError;
    }
  }

  private getCurrentEvaluationCpuTime(endTime = performance.now()): number {
    const context = this.getCurrentContext();
    if (!context) {
      return 0;
    }

    return endTime - context.evaluationStartTime;
  }

  private validateAst(ast: ESTree.Program, options?: EvaluateOptions): void {
    const validator = options?.validator ?? this.getCurrentValidator();
    if (!validator) {
      return;
    }
    const isValid = validator(ast);
    if (!isValid) {
      throw new InterpreterError("AST validation failed: code is not allowed");
    }
  }

  private ensureNoTopLevelAwait(ast: ESTree.Program): void {
    const visit = (value: unknown, inAsync: boolean): void => {
      if (!value || typeof value !== "object") {
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          visit(item, inAsync);
        }
        return;
      }
      const node = value as ESTree.Node;
      if (typeof node.type !== "string") {
        return;
      }

      if (node.type === "AwaitExpression" && !inAsync) {
        throw new InterpreterError(
          "Cannot use await in synchronous evaluate(). Use evaluateAsync() instead.",
        );
      }
      if (node.type === "ForOfStatement" && (node as ESTree.ForOfStatement).await && !inAsync) {
        throw new InterpreterError(
          "Cannot use for await...of in synchronous evaluate(). Use evaluateAsync() instead.",
        );
      }

      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        const fn = node as
          | ESTree.FunctionDeclaration
          | ESTree.FunctionExpression
          | ESTree.ArrowFunctionExpression;
        const nextAsync = fn.async === true;
        visit(fn.params, nextAsync);
        visit(fn.body, nextAsync);
        return;
      }

      for (const key of Object.keys(node)) {
        if (key === "type" || key === "loc" || key === "line") {
          continue;
        }
        const record = node as unknown as Record<string, unknown>;
        visit(record[key], inAsync);
      }
    };

    visit(ast, false);
  }

  private parseAndValidate(
    input: string | ESTree.Program,
    options?: EvaluateOptions,
    parseOptions?: { allowTopLevelAwait?: boolean },
  ): ESTree.Program {
    const ast =
      typeof input === "string"
        ? parseScript(input, parseOptions?.allowTopLevelAwait === true)
        : input;

    this.validateAst(ast, options);
    if (parseOptions?.allowTopLevelAwait !== true) {
      this.ensureNoTopLevelAwait(ast);
    }

    return ast;
  }

  private parseModuleAndValidate(
    input: string | ESTree.Program,
    options?: EvaluateOptions,
  ): ESTree.Program {
    const ast = typeof input === "string" ? parseModule(input) : input;

    this.validateAst(ast, options);

    return ast;
  }

  private assertSyncSignalIsDisabled(options?: EvaluateOptions): void {
    if (options?.signal !== undefined) {
      throw new Error("signal is only supported for async execution");
    }
  }

  evaluate(input: string | ESTree.Program, options?: EvaluateOptions): any {
    this.closeAbandonedStepEvaluation();
    const releaseMutex = this.acquireSyncEvaluationMutexIfNeeded();
    const sourceCode = typeof input === "string" ? input : "pre-parsed AST";
    this.currentSourceCode = sourceCode;
    this.callStack = [];
    let evaluationStarted = false;
    try {
      this.assertSyncSignalIsDisabled(options);
      this.beginEvaluation(options);
      evaluationStarted = true;
      const ast = typeof input === "string" ? parseScript(input, true) : input;
      this.ensureNoTopLevelAwait(ast);
      this.validateAst(ast, options);
      const needsFreshScope = typeof input !== "string";
      const previousEnv = this.environment;
      if (needsFreshScope) {
        this.environment = new Environment(this.environment);
      }
      try {
        return this.evaluateNode(ast);
      } finally {
        if (needsFreshScope) {
          this.environment = previousEnv;
        }
      }
    } catch (error) {
      throw this.enhanceError(error);
    } finally {
      if (evaluationStarted) {
        this.endEvaluation(options);
      }
      this.currentSourceCode = "";
      this.callStack = [];
      releaseMutex?.();
    }
  }

  async evaluateAsync(input: string | ESTree.Program, options?: EvaluateOptions): Promise<any> {
    this.closeAbandonedStepEvaluation();
    const releaseMutex = await this.acquireEvaluationMutex(options?.signal);
    const sourceCode = typeof input === "string" ? input : "pre-parsed AST";
    this.currentSourceCode = sourceCode;
    this.callStack = [];
    let evaluationStarted = false;
    try {
      this.beginEvaluation(options);
      evaluationStarted = true;
      this.setCurrentAbortSignal(options?.signal);
      const abortSignal = this.getCurrentAbortSignal();
      if (abortSignal?.aborted) {
        throw new ExecutionAbortedError();
      }

      const ast = this.parseAndValidate(input, options, { allowTopLevelAwait: true });
      const needsFreshScope = typeof input !== "string";
      const previousEnv = this.environment;
      if (needsFreshScope) {
        this.environment = new Environment(this.environment);
      }
      try {
        const result = await this.evaluateNodeAsync(ast);
        await this.completePendingDynamicImports();
        return result instanceof RawValue ? result.value : result;
      } finally {
        if (needsFreshScope) {
          this.environment = previousEnv;
        }
      }
    } catch (error) {
      throw this.enhanceError(error);
    } finally {
      if (evaluationStarted) {
        await this.drainPendingDynamicImports();
        this.endEvaluation(options);
      }
      this.currentSourceCode = "";
      this.callStack = [];
      releaseMutex();
    }
  }

  /**
   * Clears all user-declared variables from the environment, keeping only
   * the built-in globals (undefined, NaN, Infinity, Symbol) and constructor-provided globals.
   *
   * This is useful when you want to reset the interpreter state between evaluations
   * without creating a new Interpreter instance.
   *
   * @example
   * ```typescript
   * const interpreter = new Interpreter({ globals: { Math } });
   * interpreter.evaluate('let x = 10; let y = 20;');
   * interpreter.clearGlobals();
   * // x and y are now cleared, but Math is still available
   * interpreter.evaluate('x'); // throws: Undefined variable 'x'
   * ```
   */
  clearGlobals(): void {
    // Create a fresh environment
    this.environment = new Environment();
    // Re-inject built-in globals
    this.injectBuiltinGlobals();
    // Re-inject constructor-provided globals
    this.injectGlobals(this.constructorGlobals);
  }

  /**
   * Parses JavaScript code and returns the AST (Abstract Syntax Tree).
   *
   * This is useful for inspecting the structure of code before execution,
   * or for building custom validators and transformations.
   *
   * @param code - The JavaScript code to parse
   * @param options - Optional parsing options including a validator
   * @returns The parsed AST (ESTree.Program)
   * @throws ParseError if the code has syntax errors
   *
   * @example
   * ```typescript
   * const interpreter = new Interpreter();
   * const ast = interpreter.parse('const x = 1 + 2;');
   * console.log(ast.body[0].type); // 'VariableDeclaration'
   * ```
   *
   * @example
   * ```typescript
   * const interpreter = new Interpreter();
   * const ast = interpreter.parse(code, {
   *   validator: (ast) => {
   *     // Custom validation logic
   *     return isAllowed(ast);
   *   }
   * });
   * ```
   */
  parse(code: string, options?: ParseOptions): ESTree.Program {
    const ast = parseScript(code);

    if (options?.validator) {
      const isValid = options.validator(ast);
      if (!isValid) {
        throw new InterpreterError("AST validation failed: code is not allowed");
      }
    }

    return ast;
  }

  /**
   * Returns statistics from the last evaluation.
   *
   * Statistics include:
   * - `nodeCount`: Total number of AST nodes evaluated
   * - `functionCalls`: Number of function/method calls made
   * - `loopIterations`: Total number of loop iterations executed
   * - `executionTimeMs`: Execution time in milliseconds
   *
   * @returns Statistics object from the last evaluate() or evaluateAsync() call
   *
   * @example
   * ```typescript
   * const interpreter = new Interpreter();
   * interpreter.evaluate(`
   *   for (let i = 0; i < 100; i++) {
   *     Math.sqrt(i);
   *   }
   * `);
   * const stats = interpreter.getStats();
   * console.log(stats.loopIterations); // 100
   * console.log(stats.functionCalls); // 100 (Math.sqrt calls)
   * ```
   */
  getStats(): ExecutionStats {
    return {
      nodeCount: this.statsNodeCount,
      functionCalls: this.statsFunctionCalls,
      loopIterations: this.statsLoopIterations,
      executionTimeMs: this.statsEndTime - this.statsStartTime,
    };
  }

  private requireIntegratedResourceTracker(): ResourceTracker {
    if (!this.integratedResourceTracking || this.integratedResourceTracker === null) {
      throw new InterpreterError(
        "Resource tracking is not enabled. Create Interpreter with { resourceTracking: true }.",
      );
    }

    return this.integratedResourceTracker;
  }

  /**
   * Returns resource statistics from integrated tracking.
   * Only available when resourceTracking option is enabled.
   *
   * @returns ResourceStats object with cumulative resource usage
   * @throws Error if resource tracking is not enabled
   *
   * @example
   * ```typescript
   * const interpreter = new Interpreter({ resourceTracking: true });
   * interpreter.evaluate('let x = 1;');
   * interpreter.evaluate('let y = 2;');
   * const stats = interpreter.getResourceStats();
   * console.log(stats.evaluations); // 2
   * ```
   */
  getResourceStats(): ResourceStats {
    return this.requireIntegratedResourceTracker().getStats();
  }

  /**
   * Resets integrated resource tracking statistics.
   * Only available when resourceTracking option is enabled.
   *
   * @example
   * ```typescript
   * const interpreter = new Interpreter({ resourceTracking: true });
   * interpreter.evaluate('let x = 1;');
   * interpreter.resetResourceStats();
   * interpreter.evaluate('let y = 2;');
   * const stats = interpreter.getResourceStats();
   * console.log(stats.evaluations); // 1
   * ```
   */
  resetResourceStats(): void {
    this.requireIntegratedResourceTracker().reset();
  }

  /**
   * Returns resource history from integrated tracking.
   * Only available when resourceTracking option is enabled.
   *
   * @returns Array of ResourceHistoryEntry objects
   * @throws Error if resource tracking is not enabled
   *
   * @example
   * ```typescript
   * const interpreter = new Interpreter({ resourceTracking: true });
   * interpreter.evaluate('let x = 1;');
   * interpreter.evaluate('let y = 2;');
   * const history = interpreter.getResourceHistory();
   * console.log(history.length); // 2
   * ```
   */
  getResourceHistory(): ResourceHistoryEntry[] {
    return this.requireIntegratedResourceTracker().getHistory();
  }

  /**
   * Sets a resource limit for integrated tracking.
   * Only available when resourceTracking option is enabled.
   *
   * @param key - The limit to set (maxTotalMemory, maxTotalIterations, maxFunctionCalls, maxCpuTime, maxEvaluations)
   * @param value - The limit value
   * @throws Error if resource tracking is not enabled
   *
   * @example
   * ```typescript
   * const interpreter = new Interpreter({ resourceTracking: true });
   * interpreter.setResourceLimit('maxTotalIterations', 10000);
   * ```
   */
  setResourceLimit(key: keyof ResourceLimits, value: number): void {
    this.requireIntegratedResourceTracker().setLimit(key, value);
  }

  /**
   * Gets a resource limit from integrated tracking.
   * Only available when resourceTracking option is enabled.
   *
   * @param key - The limit to get
   * @returns The limit value, or undefined if not set
   * @throws Error if resource tracking is not enabled
   *
   * @example
   * ```typescript
   * const interpreter = new Interpreter({ resourceTracking: true });
   * interpreter.setResourceLimit('maxTotalIterations', 10000);
   * console.log(interpreter.getResourceLimit('maxTotalIterations')); // 10000
   * ```
   */
  getResourceLimit(key: keyof ResourceLimits): number | undefined {
    return this.requireIntegratedResourceTracker().getLimit(key);
  }

  /**
   * Returns a generator that yields execution steps for debugging/inspection.
   *
   * This allows you to step through code execution one statement at a time,
   * inspecting the interpreter state at each step.
   *
   * @param input - The JavaScript code or pre-parsed AST to evaluate
   * @param options - Optional evaluation controls such as validators, globals, and limits
   * @returns A generator that yields ExecutionStep objects
   *
   * @example
   * ```typescript
   * const interpreter = new Interpreter();
   * const stepper = interpreter.evaluateSteps(`
   *   let x = 1;
   *   let y = 2;
   *   x + y;
   * `);
   *
   * for (const step of stepper) {
   *   console.log(`Step: ${step.nodeType}, line: ${step.line}`);
   *   if (step.done) {
   *     console.log(`Result: ${step.result}`);
   *   }
   * }
   * ```
   */
  evaluateSteps(
    input: string | ESTree.Program,
    options?: EvaluateOptions,
  ): Generator<ExecutionStep, void, void> {
    const sourceCode = typeof input === "string" ? input : "pre-parsed AST";
    const cleanupToken = {};
    let releaseMutex: (() => void) | undefined;
    let ast: ESTree.Program | undefined;
    let initialized = false;
    let finalized = false;
    let emittedCompletion = false;
    let currentIndex = 0;
    let pendingStatementExecution = false;
    let result: any;
    let previousEnv: Environment | undefined;
    let needsFreshScope = false;

    const cleanup = () => {
      if (finalized) {
        return;
      }
      finalized = true;
      if (this.activeStepEvaluationCleanup === cleanup) {
        this.activeStepEvaluationCleanup = undefined;
      }
      STEP_EVALUATION_FINALIZER?.unregister(cleanupToken);
      try {
        if (initialized) {
          if (needsFreshScope && previousEnv) {
            this.environment = previousEnv;
          }
          this.endEvaluation(options);
        }
      } finally {
        this.currentSourceCode = "";
        this.callStack = [];
        releaseMutex?.();
      }
    };

    const completeWithResult = (value: any): IteratorResult<ExecutionStep, void> => {
      emittedCompletion = true;
      cleanup();
      return {
        done: false,
        value: {
          nodeType: "Program",
          done: true,
          result: value,
        },
      };
    };

    const initialize = () => {
      this.closeAbandonedStepEvaluation();
      releaseMutex = this.acquireSyncEvaluationMutexIfNeeded();
      this.assertSyncSignalIsDisabled(options);
      this.currentSourceCode = sourceCode;
      this.callStack = [];
      this.beginEvaluation(options);
      initialized = true;
      this.activeStepEvaluationCleanup = cleanup;
      STEP_EVALUATION_FINALIZER?.register(stepIterator, cleanup, cleanupToken);
      ast = this.parseAndValidate(input, options);
      needsFreshScope = typeof input !== "string";
      previousEnv = this.environment;
      if (needsFreshScope) {
        this.environment = new Environment(this.environment);
      }
    };

    const stepIterator: Generator<ExecutionStep, void, void> = {
      next: () => {
        if (emittedCompletion) {
          return { done: true, value: undefined };
        }

        try {
          if (!initialized) {
            initialize();
            if ((ast?.body.length ?? 0) === 0) {
              return completeWithResult(undefined);
            }
          }

          if (pendingStatementExecution) {
            const statement = ast!.body[currentIndex]!;
            result = this.evaluateNode(statement);
            pendingStatementExecution = false;

            if (isControlFlowKind(result, "return")) {
              return completeWithResult(result.value);
            }

            currentIndex++;
            if (currentIndex >= ast!.body.length) {
              return completeWithResult(result);
            }
          }

          pendingStatementExecution = true;
          const statement = ast!.body[currentIndex]!;
          return {
            done: false,
            value: {
              nodeType: statement.type,
              line: statement.line,
              done: false,
            },
          };
        } catch (error) {
          const enhancedError = this.enhanceError(error);
          cleanup();
          throw enhancedError;
        }
      },
      return: () => {
        emittedCompletion = true;
        cleanup();
        return { done: true, value: undefined };
      },
      throw: (error?: any) => {
        cleanup();
        throw error;
      },
      [Symbol.dispose]: () => {
        cleanup();
      },
      [Symbol.iterator]() {
        return this;
      },
    };

    return stepIterator;
  }

  /**
   * Returns the current scope's variables for debugging.
   *
   * This is useful when stepping through code to inspect variable values.
   *
   * @returns An object containing all variables in the current scope
   *
   * @example
   * ```typescript
   * const interpreter = new Interpreter();
   * interpreter.evaluate('let x = 10; let y = 20;');
   * const scope = interpreter.getScope();
   * console.log(scope); // { x: 10, y: 20 }
   * ```
   */
  getScope(): Record<string, any> {
    const scope: Record<string, any> = {};
    // Get variables from current environment
    // Note: We walk the environment chain to collect all visible variables
    let env: any = this.environment;
    while (env) {
      const vars = env.variables;
      if (vars instanceof Map) {
        for (const [name, entry] of vars) {
          // Don't overwrite variables from inner scopes
          if (!(name in scope)) {
            scope[name] = entry.getter ? env.get(name) : entry.value;
          }
        }
      }
      env = env.parent;
    }
    return scope;
  }

  /**
   * Enhance an error with line number information if available.
   */
  private enhanceError(error: unknown): unknown {
    if (error instanceof InterpreterError) {
      if (error.line === undefined || error.column === undefined) {
        if (this.currentLine > 0) {
          error.line = this.currentLine;
        }
      }
      if (!error.sourceCode && this.currentSourceCode) {
        error.sourceCode = this.currentSourceCode;
      }
      if (error.callStack === undefined || error.callStack.length === 0) {
        error.callStack = [...this.callStack];
      }
    }
    return error;
  }

  /**
   * Evaluate JavaScript code as an ES module.
   *
   * This method parses and evaluates the provided code as an ES module, supporting
   * import/export statements. Any imports will be resolved using the configured
   * module resolver.
   *
   * **Terminology:**
   * - `specifier`: The string in an import statement (e.g., `"./utils"`, `"lodash"`)
   * - `path`: The resolved, canonical identifier for a module (returned by your resolver)
   *
   * The `options.path` parameter identifies THIS module (the entry point you're evaluating).
   * When this module imports other modules, those specifiers are passed to your resolver.
   *
   * @param code - The JavaScript module code to evaluate
   * @param options - Options object
   * @param options.path - The path/identifier for this module (used as `importer` when resolving its imports)
   * @returns The module's exported values as an object
   * @throws InterpreterError if module system is not enabled
   *
   * @example
   * ```typescript
   * const files = new Map([
   *   ["utils.js", "export const add = (a, b) => a + b;"],
   *   ["math.js", "export const PI = 3.14159;"]
   * ]);
   *
   * const interpreter = new Interpreter({
   *   modules: {
   *     enabled: true,
   *     resolver: {
   *       resolve(specifier, importer) {
   *         const code = files.get(specifier);
   *         if (!code) return null; // Block unknown modules
   *         return { type: "source", code, path: specifier };
   *       }
   *     }
   *   }
   * });
   *
   * const exports = await interpreter.evaluateModuleAsync(
   *   `import { add } from "utils.js";
   *    import { PI } from "math.js";
   *    export const circumference = (r) => 2 * PI * r;
   *    export const sum = add(1, 2);`,
   *   { path: "main.js" }
   * );
   *
   * console.log(exports.sum); // 3
   * ```
   */
  async evaluateModuleAsync(
    code: string,
    options: ModuleEvaluateOptions,
  ): Promise<Record<string, any>> {
    this.closeAbandonedStepEvaluation();
    const releaseMutex = await this.acquireEvaluationMutex(options.signal);
    if (!this.moduleSystem) {
      releaseMutex();
      throw new InterpreterError(
        "Module system is not enabled. Create Interpreter with { modules: { enabled: true, resolver: ... } }.",
      );
    }

    this.currentSourceCode = code;
    this.callStack = [];
    let evaluationStarted = false;
    try {
      this.beginEvaluation(options);
      evaluationStarted = true;
      this.setCurrentAbortSignal(options.signal);
      const abortSignal = this.getCurrentAbortSignal();
      if (abortSignal?.aborted) {
        throw new ExecutionAbortedError();
      }

      const ast = this.parseModuleAndValidate(code, options);
      const exports = await this.evaluateModuleAstAsync(ast, options.path);
      await this.completePendingDynamicImports();
      return exports;
    } catch (error) {
      throw this.enhanceError(error);
    } finally {
      if (evaluationStarted) {
        await this.drainPendingDynamicImports();
        this.endEvaluation(options);
      }
      this.currentSourceCode = "";
      this.callStack = [];
      releaseMutex();
    }
  }

  /**
   * Evaluate a parsed AST as an ES module.
   *
   * @param ast - The parsed module AST
   * @param path - The module path (for resolver)
   * @param importMetaExtensions - Additional resolver-provided import.meta properties
   * @returns The module's exported values
   */
  private createImportMetaUrl(path: string, resolverUrl?: unknown): string {
    if (/^[A-Za-z][A-Za-z\d+.-]*:/.test(path)) {
      return path;
    }

    // For relative paths, prefer a canonical URL provided by the resolver.
    if (!path.startsWith("/") && typeof resolverUrl === "string") {
      try {
        return new URL(resolverUrl).href;
      } catch {
        // Fall through to default behavior
      }
    }

    try {
      return new URL(path, "file:///").href;
    } catch {
      return `file://${path}`;
    }
  }

  private createModuleImportMeta(
    path: string,
    importMetaExtensions?: Record<string, any>,
  ): Record<string, any> {
    const baseMeta: Record<string, any> = {
      url: this.createImportMetaUrl(path, importMetaExtensions?.url),
    };

    if (importMetaExtensions && typeof importMetaExtensions === "object") {
      for (const key of Reflect.ownKeys(importMetaExtensions)) {
        if (key === "url") {
          continue;
        }

        const descriptor = Object.getOwnPropertyDescriptor(importMetaExtensions, key);
        if (!descriptor?.enumerable) {
          continue;
        }

        Object.defineProperty(baseMeta, key, descriptor);
      }
    }

    return ReadOnlyProxy.wrap(baseMeta, "import.meta", this.securityOptions);
  }

  private getCurrentModuleImportMeta(): Record<string, any> {
    const current = this.moduleImportMetaStack[this.moduleImportMetaStack.length - 1];
    if (!current) {
      throw new InterpreterError("import.meta is only available during module evaluation");
    }
    return current;
  }

  async evaluateModuleAstAsync(
    ast: ESTree.Program,
    path: string,
    importMetaExtensions?: Record<string, any>,
    targetExports?: Record<string, any>,
  ): Promise<Record<string, any>> {
    if (!this.moduleSystem) {
      throw new InterpreterError("Module system is not enabled");
    }

    // Push this module onto the evaluation stack for depth tracking
    this.moduleSystem.pushEvaluation(path);

    try {
      this.moduleImportMetaStack.push(this.createModuleImportMeta(path, importMetaExtensions));
      const exports: Record<string, any> = targetExports ?? {};
      const moduleEnv = new Environment(this.environment);

      // Pre-compute direct export names so star re-exports can detect conflicts correctly.
      // A name with a direct export always wins and never causes ambiguity.
      const directExportNames = this.collectStaticExportNames(ast);
      const starExportOrigins = new Map<string, StarExportOrigin>();

      for (const statement of ast.body) {
        if (statement.type === "ImportDeclaration") {
          await this.evaluateImportDeclaration(statement, moduleEnv, path);
        } else if (statement.type === "ExportNamedDeclaration") {
          await this.evaluateExportNamedDeclaration(statement, moduleEnv, exports, path);
        } else if (statement.type === "ExportDefaultDeclaration") {
          await this.evaluateExportDefaultDeclaration(statement, moduleEnv, exports);
        } else if (statement.type === "ExportAllDeclaration") {
          await this.evaluateExportAllDeclaration(
            statement,
            moduleEnv,
            exports,
            path,
            directExportNames,
            starExportOrigins,
          );
        } else {
          const prevEnv = this.environment;
          this.environment = moduleEnv;
          try {
            this.finalizeProgramControlFlow(await this.evaluateNodeAsync(statement));
          } finally {
            this.environment = prevEnv;
          }
        }
      }

      this.moduleSystem.setModuleStarExportOrigins(path, starExportOrigins);
      return ReadOnlyProxy.wrap(exports, "module.exports", this.securityOptions);
    } finally {
      this.moduleImportMetaStack.pop();
      // Always pop from evaluation stack, even on error
      this.moduleSystem.popEvaluation();
    }
  }

  private collectStaticExportNames(ast: ESTree.Program): Set<string> {
    const exportNames = new Set<string>();

    for (const statement of ast.body) {
      if (statement.type === "ExportNamedDeclaration") {
        if (statement.declaration) {
          if (statement.declaration.type === "VariableDeclaration") {
            for (const declarator of statement.declaration.declarations) {
              this.collectPatternBindingNames(declarator.id, exportNames);
            }
          } else if (
            (statement.declaration.type === "FunctionDeclaration" ||
              statement.declaration.type === "ClassDeclaration") &&
            statement.declaration.id
          ) {
            exportNames.add(statement.declaration.id.name);
          }
        }

        if (statement.specifiers) {
          for (const specifier of statement.specifiers) {
            if (
              specifier.type === "ExportSpecifier" ||
              specifier.type === "ExportDefaultSpecifier"
            ) {
              // ESTree types the exported name as Identifier, but parsers that
              // implement ES2022 string export names may emit a Literal node.
              // Cast defensively so both forms are captured.
              const exportedNode = specifier.exported as ESTree.Identifier | ESTree.Literal;
              const exportedName =
                exportedNode.type === "Identifier" ? exportedNode.name : String(exportedNode.value);
              exportNames.add(exportedName);
            }
          }
        }
      } else if (statement.type === "ExportDefaultDeclaration") {
        exportNames.add("default");
      } else if (statement.type === "ExportAllDeclaration" && statement.exported) {
        // Same defensive cast as above.
        const exportedNode = statement.exported as ESTree.Identifier | ESTree.Literal;
        const exportedName =
          exportedNode.type === "Identifier" ? exportedNode.name : String(exportedNode.value);
        exportNames.add(exportedName);
      }
    }

    return exportNames;
  }

  private isBindingPatternNode(value: ESTree.Expression | ESTree.Pattern): value is ESTree.Pattern {
    return (
      value.type === "Identifier" ||
      value.type === "ObjectPattern" ||
      value.type === "ArrayPattern" ||
      value.type === "AssignmentPattern" ||
      value.type === "RestElement"
    );
  }

  private collectPatternBindingNames(pattern: ESTree.Pattern, exportNames: Set<string>): void {
    if (pattern.type === "Identifier") {
      exportNames.add(pattern.name);
      return;
    }

    if (pattern.type === "AssignmentPattern") {
      this.collectPatternBindingNames(pattern.left, exportNames);
      return;
    }

    if (pattern.type === "RestElement") {
      this.collectPatternBindingNames(pattern.argument, exportNames);
      return;
    }

    if (pattern.type === "ArrayPattern") {
      for (const element of pattern.elements) {
        if (element) {
          this.collectPatternBindingNames(element, exportNames);
        }
      }
      return;
    }

    if (pattern.type === "ObjectPattern") {
      for (const property of pattern.properties) {
        if (property.type === "RestElement") {
          this.collectPatternBindingNames(property.argument, exportNames);
          continue;
        }

        if (this.isBindingPatternNode(property.value)) {
          this.collectPatternBindingNames(property.value, exportNames);
        }
      }
    }
  }

  private initializeModuleExportPlaceholders(
    moduleRecord: ModuleRecord,
    ast: ESTree.Program,
  ): void {
    for (const exportName of this.collectStaticExportNames(ast)) {
      if (!(exportName in moduleRecord.exports)) {
        this.defineUninitializedModuleExport(moduleRecord.exports, exportName);
      }
    }
  }

  private defineUninitializedModuleExport(exports: Record<string, any>, exportName: string): void {
    let initialized = false;
    let value: any;

    Object.defineProperty(exports, exportName, {
      configurable: true,
      enumerable: true,
      get: () => {
        if (!initialized) {
          throw new InterpreterError(`Cannot access '${exportName}' before initialization`);
        }
        return value;
      },
      set: (nextValue: any) => {
        initialized = true;
        value = nextValue;
      },
    });
  }

  private defineLiveExport(
    exports: Record<string, any>,
    exportName: string,
    getter: () => any,
  ): void {
    Object.defineProperty(exports, exportName, {
      configurable: true,
      enumerable: true,
      get: getter,
    });
  }

  private getModuleExportsTarget(moduleExports: Record<string, any>): Record<string, any> {
    if (
      (typeof moduleExports === "object" || typeof moduleExports === "function") &&
      moduleExports !== null &&
      (moduleExports as { [PROXY_TARGET]?: Record<string, any> })[PROXY_TARGET]
    ) {
      return (moduleExports as { [PROXY_TARGET]?: Record<string, any> })[PROXY_TARGET]!;
    }
    return moduleExports;
  }

  private createLiveNamespaceObject(sourceExports: Record<string, any>): Record<string, any> {
    const sourceExportsTarget = this.getModuleExportsTarget(sourceExports);
    const namespace: Record<string, any> = {};
    for (const key of Object.keys(sourceExports)) {
      this.defineLiveExport(namespace, key, () => sourceExportsTarget[key]);
    }
    return namespace;
  }

  /**
   * Resolve a module specifier and return its exports, evaluating if needed.
   */
  private async resolveModuleRecordWithExports(
    specifier: string,
    importerPath: string | null,
  ): Promise<{ record: ModuleRecord; exports: Record<string, any> }> {
    if (!this.moduleSystem) {
      throw new InterpreterError("Module system is not enabled");
    }

    const moduleRecord = await this.moduleSystem.resolveModule(specifier, importerPath);
    if (!moduleRecord) {
      throw new InterpreterError(`Cannot find module '${specifier}'`);
    }

    if (moduleRecord.status === "initialized") {
      return { record: moduleRecord, exports: moduleRecord.exports };
    }

    if (moduleRecord.status === "failed") {
      throw moduleRecord.error ?? new InterpreterError(`Module '${specifier}' failed to evaluate`);
    }

    // Circular import: this module is already being evaluated in the active chain.
    // Reuse in-progress exports to avoid recursive re-entry and depth-limit failures.
    if (this.moduleSystem.getImporterChain().includes(moduleRecord.path)) {
      return { record: moduleRecord, exports: moduleRecord.exports };
    }

    try {
      // Module is initializing; evaluate its AST now to populate exports.
      let ast: ESTree.Program;
      if (moduleRecord.source !== undefined) {
        ast = parseModule(moduleRecord.source);
      } else if (moduleRecord.ast) {
        ast = moduleRecord.ast;
      } else {
        throw new InterpreterError(`Module '${specifier}' has no source or AST`);
      }

      this.validateAst(ast);
      this.initializeModuleExportPlaceholders(moduleRecord, ast);

      const exports = await this.evaluateModuleAstAsync(
        ast,
        moduleRecord.path,
        moduleRecord.importMeta,
        moduleRecord.exports,
      );
      this.moduleSystem.setModuleExports(moduleRecord.path, exports);
      return { record: moduleRecord, exports };
    } catch (error) {
      const moduleError = error instanceof Error ? error : new Error(String(error));
      this.moduleSystem.setModuleFailed(moduleRecord.path, moduleError);
      throw error;
    }
  }

  private async resolveModuleExports(
    specifier: string,
    importerPath: string | null,
  ): Promise<Record<string, any>> {
    return (await this.resolveModuleRecordWithExports(specifier, importerPath)).exports;
  }

  private async evaluateImportDeclaration(
    node: ESTree.ImportDeclaration,
    moduleEnv: Environment,
    importerPath: string,
  ): Promise<void> {
    const specifier = (node.source as ESTree.Literal).value as string;
    const importedExports = await this.resolveModuleExports(specifier, importerPath);
    const importedExportsTarget = this.getModuleExportsTarget(importedExports);
    const createReadonlyImportGetter = (readRawValue: () => any, label: string): (() => any) => {
      let hasCachedWrappedValue = false;
      let lastRawValue: any;
      let lastWrappedValue: any;

      return () => {
        const rawValue = readRawValue();
        if (!hasCachedWrappedValue || !Object.is(rawValue, lastRawValue)) {
          lastRawValue = rawValue;
          lastWrappedValue = ReadOnlyProxy.wrap(rawValue, label, this.securityOptions);
          hasCachedWrappedValue = true;
        }
        return lastWrappedValue;
      };
    };

    for (const spec of node.specifiers) {
      if (spec.type === "ImportNamespaceSpecifier") {
        moduleEnv.declareGetter(
          spec.local.name,
          createReadonlyImportGetter(() => importedExports, spec.local.name),
          "const",
        );
      } else if (spec.type === "ImportDefaultSpecifier") {
        if (!("default" in importedExports)) {
          throw new InterpreterError(`Module '${specifier}' does not have a default export`);
        }
        moduleEnv.declareGetter(
          spec.local.name,
          createReadonlyImportGetter(() => importedExportsTarget.default, spec.local.name),
          "const",
        );
      } else {
        // Named import - check that the export exists
        const importedName = spec.imported.name;
        if (!(importedName in importedExports)) {
          throw new InterpreterError(`Module '${specifier}' does not export '${importedName}'`);
        }
        moduleEnv.declareGetter(
          spec.local.name,
          createReadonlyImportGetter(() => importedExportsTarget[importedName], spec.local.name),
          "const",
        );
      }
    }
  }

  private async evaluateExportNamedDeclaration(
    node: ESTree.ExportNamedDeclaration,
    moduleEnv: Environment,
    exports: Record<string, any>,
    currentPath: string,
  ): Promise<void> {
    if (node.declaration) {
      const prevEnv = this.environment;
      this.environment = moduleEnv;
      try {
        if (node.declaration.type === "VariableDeclaration") {
          await this.evaluateVariableDeclarationAsync(node.declaration);
          for (const declarator of node.declaration.declarations) {
            const bindingNames = new Set<string>();
            this.collectPatternBindingNames(declarator.id, bindingNames);
            for (const bindingName of bindingNames) {
              if (moduleEnv.has(bindingName)) {
                this.defineLiveExport(exports, bindingName, () => moduleEnv.get(bindingName));
              }
            }
          }
        } else if (node.declaration.type === "FunctionDeclaration") {
          this.evaluateFunctionDeclaration(node.declaration);
          if (node.declaration.id && node.declaration.id.type === "Identifier") {
            const exportName = node.declaration.id.name;
            this.defineLiveExport(exports, exportName, () => moduleEnv.get(exportName));
          }
        } else if (node.declaration.type === "ClassDeclaration") {
          await this.evaluateClassDeclarationAsync(node.declaration);
          if (node.declaration.id && node.declaration.id.type === "Identifier") {
            const exportName = node.declaration.id.name;
            this.defineLiveExport(exports, exportName, () => moduleEnv.get(exportName));
          }
        }
      } finally {
        this.environment = prevEnv;
      }
    }

    if (node.specifiers) {
      // Handle re-exports: export { foo } from "module"
      if (node.source) {
        const specifier = (node.source as ESTree.Literal).value as string;
        const sourceExports = await this.resolveModuleExports(specifier, currentPath);
        const sourceExportsTarget = this.getModuleExportsTarget(sourceExports);

        for (const spec of node.specifiers) {
          if (spec.type === "ExportSpecifier") {
            const importedName = spec.local.name;
            if (!(importedName in sourceExports)) {
              throw new InterpreterError(`Module '${specifier}' does not export '${importedName}'`);
            }
            const exportName = spec.exported.name;
            this.defineLiveExport(exports, exportName, () => sourceExportsTarget[importedName]);
          }
        }
      } else {
        // Handle local exports: export { foo }
        for (const spec of node.specifiers) {
          if (spec.type === "ExportSpecifier") {
            const localName = spec.local.name;
            const exportName = spec.exported.name;
            this.defineLiveExport(exports, exportName, () => moduleEnv.get(localName));
          } else if (spec.type === "ExportDefaultSpecifier") {
            const exportName = spec.exported.name;
            this.defineLiveExport(exports, exportName, () => moduleEnv.get(exportName));
          }
        }
      }
    }
  }

  private async evaluateExportDefaultDeclaration(
    node: ESTree.ExportDefaultDeclaration,
    moduleEnv: Environment,
    exports: Record<string, any>,
  ): Promise<void> {
    const prevEnv = this.environment;
    this.environment = moduleEnv;
    try {
      if (node.declaration) {
        if (node.declaration.type === "FunctionDeclaration") {
          const funcNode = node.declaration as ESTree.FunctionDeclaration;
          // Create the function value directly
          const func = this.createFunctionValue(funcNode);
          exports.default = func;
          // If it has a name, also declare it in the module environment
          if (funcNode.id) {
            moduleEnv.declare(funcNode.id.name, func, "let");
          }
        } else if (node.declaration.type === "ClassDeclaration") {
          const classNode = node.declaration as ESTree.ClassDeclaration;
          // Create the class value directly
          const cls = await this.createClassValue(classNode);
          exports.default = cls;
          // If it has a name, also declare it in the module environment
          if (classNode.id) {
            moduleEnv.declare(classNode.id.name, cls, "let");
          }
        } else if (node.declaration.type === "VariableDeclaration") {
          await this.evaluateVariableDeclarationAsync(node.declaration);
          for (const declarator of node.declaration.declarations) {
            if (declarator.id.type === "Identifier" && declarator.init) {
              exports.default = moduleEnv.get(declarator.id.name);
            }
          }
        } else {
          // Handle arbitrary expressions: export default 42, export default { a: 1 }, etc.
          const value = await this.evaluateNodeAsync(node.declaration);
          exports.default = value;
        }
      }
    } finally {
      this.environment = prevEnv;
    }
  }

  // Helper to create a FunctionValue without declaring it
  private createFunctionValue(node: ESTree.FunctionDeclaration): FunctionValue {
    if (!this.isFeatureEnabled("FunctionDeclarations")) {
      throw new InterpreterError("FunctionDeclarations is not enabled");
    }

    if (node.async && !this.isFeatureEnabled("AsyncAwait")) {
      throw new InterpreterError("AsyncAwait is not enabled");
    }
    if (node.generator) {
      if (node.async) {
        if (!this.isFeatureEnabled("AsyncGenerators")) {
          throw new InterpreterError("AsyncGenerators is not enabled");
        }
      } else if (!this.isFeatureEnabled("Generators")) {
        throw new InterpreterError("Generators is not enabled");
      }
    }

    if (!node.body) {
      throw new InterpreterError("Function must have a body");
    }

    const { params, restParamIndex, defaultValues, destructuredParams } = this.parseFunctionParams(
      node.params,
    );

    if (node.body.type !== "BlockStatement") {
      throw new InterpreterError("Function body must be a block statement");
    }

    return new FunctionValue(
      params,
      node.body as ESTree.BlockStatement,
      this.environment,
      node.async || false,
      restParamIndex,
      node.generator || false,
      defaultValues,
      null,
      false,
      destructuredParams,
    );
  }

  // Helper to create a ClassValue without declaring it (for export default)
  private async createClassValue(node: ESTree.ClassDeclaration): Promise<ClassValue> {
    if (!this.isFeatureEnabled("Classes")) {
      throw new InterpreterError("Classes is not enabled");
    }

    return await this.buildClassValueAsync(node);
  }

  private async evaluateExportAllDeclaration(
    node: ESTree.ExportAllDeclaration,
    moduleEnv: Environment,
    exports: Record<string, any>,
    currentPath: string,
    directExportNames: Set<string>,
    starExportOrigins: Map<string, StarExportOrigin>,
  ): Promise<void> {
    const specifier = (node.source as ESTree.Literal).value as string;
    const { record: sourceRecord, exports: sourceExports } =
      await this.resolveModuleRecordWithExports(specifier, currentPath);
    const sourceExportsTarget = this.getModuleExportsTarget(sourceExports);

    // Handle "export * as namespace from 'module'"
    if (node.exported) {
      const namespace = this.createLiveNamespaceObject(sourceExports);
      exports[node.exported.name] = namespace;
      // Only declare in moduleEnv if not already declared
      if (!moduleEnv.has(node.exported.name)) {
        moduleEnv.declare(node.exported.name, namespace, "const");
      }
    } else {
      // Handle "export * from 'module'" - re-export all named exports.
      // Per ESM spec, star re-exports that conflict (same name, different ultimate binding)
      // are ambiguous and must throw. Diamond dependencies (same name, same ultimate
      // binding reachable via multiple paths) are allowed.
      const sourcePath = sourceRecord.path;
      const sourceStarOrigins = this.moduleSystem!.getModuleStarExportOrigins(sourcePath);

      for (const key of Object.keys(sourceExports)) {
        if (key === "default") continue;

        // Direct exports always win; never count as a star-export conflict.
        if (directExportNames.has(key)) continue;

        // Determine the ultimate binding origin for this name.
        // If the source module re-exported it via export *, use that origin.
        // Otherwise the source module defines it directly, so it is its own origin.
        const origin: StarExportOrigin = sourceStarOrigins?.get(key) ?? {
          path: sourcePath,
          name: key,
        };

        if (!(key in exports)) {
          this.defineLiveExport(exports, key, () => sourceExportsTarget[key]);
          starExportOrigins.set(key, origin);
        } else {
          const existingOrigin = starExportOrigins.get(key);
          if (
            existingOrigin &&
            (existingOrigin.path !== origin.path || existingOrigin.name !== origin.name)
          ) {
            throw new InterpreterError(
              `The requested module provides an ambiguous export '${key}'`,
            );
          }
          // Either same ultimate binding (diamond dep) or a direct export already owns
          // this name — either way, skip silently.
        }
      }
    }
  }

  // ============================================================================
  // MODULE SYSTEM PUBLIC API
  // ============================================================================
  //
  // Terminology:
  // - "specifier": The string used in import/export statements (e.g., "./utils", "lodash")
  // - "path": The resolved, canonical path returned by the resolver (e.g., "/app/utils.js")
  //
  // The resolver receives a specifier and returns a path. The module cache is keyed by path
  // to ensure the same module isn't loaded twice even if imported with different specifiers.
  // ============================================================================

  /**
   * Get the exports of a previously loaded module by its resolved path.
   *
   * @param path - The resolved module path (as returned by the resolver)
   * @returns The module's exports, or undefined if not cached or not yet initialized
   *
   * @example
   * ```typescript
   * await interpreter.evaluateModuleAsync(
   *   `import { x } from "./utils.js";`,
   *   { path: "main.js" }
   * );
   * const utilsExports = interpreter.getModuleExports("utils.js");
   * ```
   */
  getModuleExports(path: string): Record<string, any> | undefined {
    return this.moduleSystem?.getModuleExports(path);
  }

  /**
   * Get the exports of a previously loaded module by its import specifier.
   *
   * @param specifier - The module specifier as used in import statements
   * @param context - Optional importer context for specifiers that resolve differently by importer
   * @returns The module's exports, or undefined if not cached or not yet initialized
   *
   * @example
   * ```typescript
   * await interpreter.evaluateModuleAsync(
   *   `import { x } from "./utils.js";`,
   *   { path: "main.js" }
   * );
   * const utilsExports = interpreter.getModuleExportsBySpecifier("./utils.js");
   * ```
   */
  getModuleExportsBySpecifier(
    specifier: string,
    context?: ModuleIntrospectionContext,
  ): Record<string, any> | undefined {
    return this.moduleSystem?.getModuleExportsBySpecifier(specifier, context);
  }

  /**
   * Clear the module cache, forcing all modules to be re-resolved and re-evaluated
   * on next import.
   */
  clearModuleCache(): void {
    this.moduleSystem?.clearCache();
  }

  /**
   * Check if the module system is enabled.
   *
   * @returns true if modules were configured with `enabled: true`
   */
  isModuleSystemEnabled(): boolean {
    return this.moduleSystem?.isEnabled() ?? false;
  }

  /**
   * Check if a module is cached by its import specifier.
   *
   * @param specifier - The module specifier as used in import statements
   * @param context - Optional importer context for specifiers that resolve differently by importer
   * @returns true if the module has been resolved and cached
   */
  isModuleCached(specifier: string, context?: ModuleIntrospectionContext): boolean {
    return this.moduleSystem?.isModuleCached(specifier, context) ?? false;
  }

  /**
   * Check if a module is cached by its resolved path.
   *
   * @param path - The resolved module path
   * @returns true if the module has been resolved and cached
   */
  isModuleCachedByPath(path: string): boolean {
    return this.moduleSystem?.isModuleCachedByPath(path) ?? false;
  }

  /**
   * Get a list of all loaded module paths.
   *
   * @returns Array of resolved module paths that are currently cached
   */
  getLoadedModulePaths(): string[] {
    return this.moduleSystem?.getLoadedModules() ?? [];
  }

  /**
   * Get a list of all registered module specifiers.
   *
   * @returns Array of specifiers that have been used to import modules
   */
  getLoadedModuleSpecifiers(): string[] {
    return this.moduleSystem?.getLoadedSpecifiers() ?? [];
  }

  /**
   * Get metadata about a loaded module by its specifier.
   *
   * @param specifier - The module specifier as used in import statements
   * @param context - Optional importer context for specifiers that resolve differently by importer
   * @returns Module metadata including path, status, and load time, or undefined if not cached
   *
   * @example
   * ```typescript
   * const metadata = interpreter.getModuleMetadata("./utils.js");
   * if (metadata) {
   *   console.log(`Module loaded at: ${new Date(metadata.loadedAt)}`);
   *   console.log(`Status: ${metadata.status}`);
   * }
   * ```
   */
  getModuleMetadata(
    specifier: string,
    context?: ModuleIntrospectionContext,
  ): ModuleMetadata | undefined {
    return this.moduleSystem?.getModuleMetadata(specifier, context);
  }

  /**
   * Get metadata about a loaded module by its resolved path.
   *
   * @param path - The resolved module path
   * @returns Module metadata including path, status, and load time, or undefined if not cached
   */
  getModuleMetadataByPath(path: string): ModuleMetadata | undefined {
    return this.moduleSystem?.getModuleMetadataByPath(path);
  }

  /**
   * Get the number of modules currently in the cache.
   *
   * @returns The count of cached modules
   */
  getModuleCacheSize(): number {
    return this.moduleSystem?.getCacheSize() ?? 0;
  }

  private updateNodeLocation(node: ASTNode): void {
    const nodeLoc = getNodeLocation(node);
    if (nodeLoc) {
      this.currentLine = nodeLoc.start.line;
      this.currentColumn = nodeLoc.start.column;
      return;
    }
    if ("line" in node && typeof (node as any).line === "number") {
      this.currentLine = (node as any).line;
    }
  }

  /**
   * Build a dispatch table for AST node evaluation.
   * This keeps sync/async logic co-located and avoids a giant switch.
   */
  private createNodeHandlers(): Record<
    string,
    { sync: (node: ASTNode) => any; async: (node: ASTNode) => any }
  > {
    // Helper for nodes whose sync/async behavior is identical.
    const same = (fn: (node: ASTNode) => any) => ({ sync: fn, async: fn });
    return {
      Program: {
        sync: (node) => this.evaluateProgram(node as ESTree.Program),
        async: (node) => this.evaluateProgramAsync(node as ESTree.Program),
      },
      ExpressionStatement: {
        sync: (node) => this.evaluateNode((node as ESTree.ExpressionStatement).expression),
        async: (node) => this.evaluateNodeAsync((node as ESTree.ExpressionStatement).expression),
      },
      EmptyStatement: same(() => undefined),
      Literal: same((node) => this.evaluateLiteral(node as ESTree.Literal)),
      Identifier: {
        sync: (node) => this.evaluateIdentifier(node as ESTree.Identifier),
        async: (node) => {
          const value = this.evaluateIdentifier(node as ESTree.Identifier);
          return value instanceof Promise ? new RawValue(value) : value;
        },
      },
      ThisExpression: same((node) => this.evaluateThisExpression(node as ESTree.ThisExpression)),
      BinaryExpression: {
        sync: (node) => this.evaluateBinaryExpression(node as ESTree.BinaryExpression),
        async: (node) => this.evaluateBinaryExpressionAsync(node as ESTree.BinaryExpression),
      },
      UnaryExpression: {
        sync: (node) => this.evaluateUnaryExpression(node as ESTree.UnaryExpression),
        async: (node) => this.evaluateUnaryExpressionAsync(node as ESTree.UnaryExpression),
      },
      UpdateExpression: same((node) =>
        this.evaluateUpdateExpression(node as ESTree.UpdateExpression),
      ),
      LogicalExpression: {
        sync: (node) => this.evaluateLogicalExpression(node as ESTree.LogicalExpression),
        async: (node) => this.evaluateLogicalExpressionAsync(node as ESTree.LogicalExpression),
      },
      ConditionalExpression: {
        sync: (node) => this.evaluateConditionalExpression(node as ESTree.ConditionalExpression),
        async: (node) =>
          this.evaluateConditionalExpressionAsync(node as ESTree.ConditionalExpression),
      },
      AssignmentExpression: {
        sync: (node) => this.evaluateAssignmentExpression(node as ESTree.AssignmentExpression),
        async: (node) =>
          this.evaluateAssignmentExpressionAsync(node as ESTree.AssignmentExpression),
      },
      VariableDeclaration: {
        sync: (node) => this.evaluateVariableDeclaration(node as ESTree.VariableDeclaration),
        async: (node) => this.evaluateVariableDeclarationAsync(node as ESTree.VariableDeclaration),
      },
      BlockStatement: {
        sync: (node) => this.evaluateBlockStatement(node as ESTree.BlockStatement),
        async: (node) => this.evaluateBlockStatementAsync(node as ESTree.BlockStatement),
      },
      IfStatement: {
        sync: (node) => this.evaluateIfStatement(node as ESTree.IfStatement),
        async: (node) => this.evaluateIfStatementAsync(node as ESTree.IfStatement),
      },
      WhileStatement: {
        sync: (node) => this.evaluateWhileStatement(node as ESTree.WhileStatement),
        async: (node) => this.evaluateWhileStatementAsync(node as ESTree.WhileStatement),
      },
      DoWhileStatement: {
        sync: (node) => this.evaluateDoWhileStatement(node as ESTree.DoWhileStatement),
        async: (node) => this.evaluateDoWhileStatementAsync(node as ESTree.DoWhileStatement),
      },
      ForStatement: {
        sync: (node) => this.evaluateForStatement(node as ESTree.ForStatement),
        async: (node) => this.evaluateForStatementAsync(node as ESTree.ForStatement),
      },
      ForOfStatement: {
        sync: (node) => this.evaluateForOfStatement(node as ESTree.ForOfStatement),
        async: (node) => this.evaluateForOfStatementAsync(node as ESTree.ForOfStatement),
      },
      ForInStatement: {
        sync: (node) => this.evaluateForInStatement(node as ESTree.ForInStatement),
        async: (node) => this.evaluateForInStatementAsync(node as ESTree.ForInStatement),
      },
      SwitchStatement: {
        sync: (node) => this.evaluateSwitchStatement(node as ESTree.SwitchStatement),
        async: (node) => this.evaluateSwitchStatementAsync(node as ESTree.SwitchStatement),
      },
      FunctionDeclaration: same((node) =>
        this.evaluateFunctionDeclaration(node as ESTree.FunctionDeclaration),
      ),
      FunctionExpression: same((node) =>
        this.evaluateFunctionExpression(node as ESTree.FunctionExpression),
      ),
      ArrowFunctionExpression: same((node) =>
        this.evaluateArrowFunctionExpression(node as ESTree.ArrowFunctionExpression),
      ),
      ReturnStatement: {
        sync: (node) => this.evaluateReturnStatement(node as ESTree.ReturnStatement),
        async: (node) => this.evaluateReturnStatementAsync(node as ESTree.ReturnStatement),
      },
      AwaitExpression: {
        sync: () => {
          throw new InterpreterError(
            "Cannot use await in synchronous evaluate(). Use evaluateAsync() instead.",
          );
        },
        async: (node) => this.evaluateAwaitExpressionAsync(node as ESTree.AwaitExpression),
      },
      ImportExpression: {
        sync: () => {
          throw new InterpreterError(
            "Cannot use import() in synchronous evaluate(). Use evaluateAsync() instead.",
          );
        },
        async: (node) => this.evaluateImportExpressionAsync(node as ESTree.ImportExpression),
      },
      MetaProperty: {
        sync: (node) => this.evaluateMetaProperty(node as ESTree.MetaProperty),
        async: (node) => this.evaluateMetaPropertyAsync(node as ESTree.MetaProperty),
      },
      YieldExpression: {
        sync: (node) => this.evaluateYieldExpression(node as ESTree.YieldExpression),
        async: (node) => this.evaluateYieldExpressionAsync(node as ESTree.YieldExpression),
      },
      BreakStatement: same((node) => this.evaluateBreakStatement(node as ESTree.BreakStatement)),
      ContinueStatement: same((node) =>
        this.evaluateContinueStatement(node as ESTree.ContinueStatement),
      ),
      LabeledStatement: {
        sync: (node) => this.evaluateLabeledStatement(node as ESTree.LabeledStatement),
        async: (node) => this.evaluateLabeledStatementAsync(node as ESTree.LabeledStatement),
      },
      ThrowStatement: {
        sync: (node) => this.evaluateThrowStatement(node as ESTree.ThrowStatement),
        async: (node) => this.evaluateThrowStatementAsync(node as ESTree.ThrowStatement),
      },
      TryStatement: {
        sync: (node) => this.evaluateTryStatement(node as ESTree.TryStatement),
        async: (node) => this.evaluateTryStatementAsync(node as ESTree.TryStatement),
      },
      CallExpression: {
        sync: (node) => this.evaluateCallExpression(node as ESTree.CallExpression),
        async: (node) => this.evaluateCallExpressionAsync(node as ESTree.CallExpression),
      },
      NewExpression: {
        sync: (node) => this.evaluateNewExpression(node as ESTree.NewExpression),
        async: (node) => this.evaluateNewExpressionAsync(node as ESTree.NewExpression),
      },
      MemberExpression: {
        sync: (node) => this.evaluateMemberExpression(node as ESTree.MemberExpression),
        async: (node) => this.evaluateMemberExpressionAsync(node as ESTree.MemberExpression),
      },
      ArrayExpression: {
        sync: (node) => this.evaluateArrayExpression(node as ESTree.ArrayExpression),
        async: (node) => this.evaluateArrayExpressionAsync(node as ESTree.ArrayExpression),
      },
      ObjectExpression: {
        sync: (node) => this.evaluateObjectExpression(node as ESTree.ObjectExpression),
        async: (node) => this.evaluateObjectExpressionAsync(node as ESTree.ObjectExpression),
      },
      TemplateLiteral: {
        sync: (node) => this.evaluateTemplateLiteral(node as ESTree.TemplateLiteral),
        async: (node) => this.evaluateTemplateLiteralAsync(node as ESTree.TemplateLiteral),
      },
      TaggedTemplateExpression: {
        sync: (node) =>
          this.evaluateTaggedTemplateExpression(node as ESTree.TaggedTemplateExpression),
        async: (node) =>
          this.evaluateTaggedTemplateExpressionAsync(node as ESTree.TaggedTemplateExpression),
      },
      SequenceExpression: {
        sync: (node) => this.evaluateSequenceExpression(node as ESTree.SequenceExpression),
        async: (node) => this.evaluateSequenceExpressionAsync(node as ESTree.SequenceExpression),
      },
      ChainExpression: {
        sync: (node) => this.evaluateChainExpression(node as ESTree.ChainExpression),
        async: (node) => this.evaluateChainExpressionAsync(node as ESTree.ChainExpression),
      },
      ClassDeclaration: {
        sync: (node) => this.evaluateClassDeclaration(node as ESTree.ClassDeclaration),
        async: (node) => this.evaluateClassDeclarationAsync(node as ESTree.ClassDeclaration),
      },
      ClassExpression: {
        sync: (node) => this.evaluateClassExpression(node as ESTree.ClassExpression),
        async: (node) => this.evaluateClassExpressionAsync(node as ESTree.ClassExpression),
      },
      Super: same(() => this.evaluateSuper()),
    };
  }

  // Public for GeneratorValue/AsyncGeneratorValue access. Internal use only.
  public evaluateNode(node: ASTNode): any {
    this.statsNodeCount++;
    this.updateNodeLocation(node);
    this.checkExecutionLimits();

    const handler = this.nodeHandlers[node.type];
    if (!handler) {
      throw new InterpreterError(`Unsupported node type: ${node.type}`);
    }
    return handler.sync(node);
  }

  // Public for GeneratorValue/AsyncGeneratorValue access. Internal use only.
  public async evaluateNodeAsync(node: ASTNode): Promise<any> {
    this.statsNodeCount++;
    this.updateNodeLocation(node);
    this.checkExecutionLimits();

    const handler = this.nodeHandlers[node.type];
    if (!handler) {
      throw new InterpreterError(`Unsupported node type: ${node.type}`);
    }
    return await handler.async(node);
  }

  // Public for GeneratorValue/AsyncGeneratorValue access. Internal use only.
  public hoistFunctionDeclarationsInScope(statements: ESTree.Statement[]): void {
    for (const statement of statements) {
      if (statement.type === "FunctionDeclaration") {
        this.evaluateFunctionDeclaration(statement);
      }
    }
  }

  private hoistFunctionDeclarationsInSwitchCases(cases: ESTree.SwitchCase[]): void {
    for (const switchCase of cases) {
      this.hoistFunctionDeclarationsInScope(switchCase.consequent);
    }
  }

  private hoistVarBindingsFromDeclarators(declarators: ESTree.VariableDeclarator[]): void {
    for (const declarator of declarators) {
      const bindingNames = new Set<string>();
      this.collectPatternBindingNames(declarator.id, bindingNames);
      for (const bindingName of bindingNames) {
        this.environment.hoistVarBinding(bindingName);
      }
    }
  }

  private hoistVarDeclarationsInStatement(statement: ESTree.Statement): void {
    switch (statement.type) {
      case "VariableDeclaration":
        if (statement.kind === "var") {
          this.hoistVarBindingsFromDeclarators(statement.declarations);
        }
        return;

      case "BlockStatement":
        this.hoistVarDeclarationsInScope(statement.body);
        return;

      case "IfStatement":
        this.hoistVarDeclarationsInStatement(statement.consequent);
        if (statement.alternate) {
          this.hoistVarDeclarationsInStatement(statement.alternate);
        }
        return;

      case "WhileStatement":
      case "DoWhileStatement":
      case "LabeledStatement":
        this.hoistVarDeclarationsInStatement(statement.body);
        return;

      case "ForStatement":
        if (statement.init?.type === "VariableDeclaration" && statement.init.kind === "var") {
          this.hoistVarBindingsFromDeclarators(statement.init.declarations);
        }
        this.hoistVarDeclarationsInStatement(statement.body);
        return;

      case "ForInStatement":
      case "ForOfStatement":
        if (statement.left.type === "VariableDeclaration" && statement.left.kind === "var") {
          this.hoistVarBindingsFromDeclarators(statement.left.declarations);
        }
        this.hoistVarDeclarationsInStatement(statement.body);
        return;

      case "SwitchStatement":
        for (const switchCase of statement.cases) {
          this.hoistVarDeclarationsInScope(switchCase.consequent);
        }
        return;

      case "TryStatement":
        this.hoistVarDeclarationsInStatement(statement.block);
        if (statement.handler) {
          this.hoistVarDeclarationsInStatement(statement.handler.body);
        }
        if (statement.finalizer) {
          this.hoistVarDeclarationsInStatement(statement.finalizer);
        }
        return;

      case "ExportNamedDeclaration":
        if (
          statement.declaration?.type === "VariableDeclaration" &&
          statement.declaration.kind === "var"
        ) {
          this.hoistVarBindingsFromDeclarators(statement.declaration.declarations);
        }
        return;

      case "ExportDefaultDeclaration":
        if (
          statement.declaration?.type === "VariableDeclaration" &&
          statement.declaration.kind === "var"
        ) {
          this.hoistVarBindingsFromDeclarators(statement.declaration.declarations);
        }
        return;

      default:
        return;
    }
  }

  // Public for GeneratorValue/AsyncGeneratorValue access. Internal use only.
  public hoistVarDeclarationsInScope(statements: ESTree.Statement[]): void {
    for (const statement of statements) {
      this.hoistVarDeclarationsInStatement(statement);
    }
  }

  private evaluateProgram(node: ESTree.Program): any {
    this.hoistFunctionDeclarationsInScope(node.body);
    this.hoistVarDeclarationsInScope(node.body);

    let result: any = undefined;
    for (const statement of node.body) {
      if (statement.type === "FunctionDeclaration") {
        continue;
      }
      result = this.evaluateNode(statement);
      this.finalizeProgramControlFlow(result);
    }
    return result;
  }

  private evaluateLiteral(node: ESTree.Literal): any {
    // Check for BigInt literals (they have a bigint property)
    if ("bigint" in node && !this.isFeatureEnabled("BigIntLiteral")) {
      throw new InterpreterError("BigIntLiteral is not enabled");
    }
    return this.markSandboxHeld(node.value);
  }

  private evaluateIdentifier(node: ESTree.Identifier): any {
    return this.environment.get(node.name);
  }

  private evaluateThisExpression(_node: ESTree.ThisExpression): any {
    if (!this.isFeatureEnabled("ThisExpression")) {
      throw new InterpreterError("ThisExpression is not enabled");
    }

    if (this.thisInitStack.length > 0) {
      const isInitialized = this.thisInitStack[this.thisInitStack.length - 1] ?? true;
      if (!isInitialized) {
        throw new InterpreterError(
          "Must call super constructor in derived class before accessing 'this'",
        );
      }
    }

    return this.environment.getThis();
  }

  // ============================================================================
  // CORE LOGIC HELPERS (shared between sync and async evaluation)
  // ============================================================================

  /**
   * Applies a binary operator to two operands.
   * This core logic is shared between sync and async evaluation paths.
   */
  private applyBinaryOperator(operator: string, left: any, right: any): any {
    switch (operator) {
      // Arithmetic operators
      case "+":
        return left + right;
      case "-":
        return left - right;
      case "*":
        return left * right;
      case "/":
        if (right === 0 && this.numericSemantics === "safe") {
          throw new InterpreterError("Division by zero");
        }
        return left / right;
      case "%":
        if (right === 0 && this.numericSemantics === "safe") {
          throw new InterpreterError("Modulo by zero");
        }
        return left % right;
      case "**":
        return left ** right;

      // Comparison operators (strict)
      case "===":
        return left === right;
      case "!==":
        return left !== right;
      // Comparison operators (loose)
      case "==":
        return left == right;
      case "!=":
        return left != right;
      case "<":
        return left < right;
      case "<=":
        return left <= right;
      case ">":
        return left > right;
      case ">=":
        return left >= right;

      // Bitwise operators
      case "&":
        return left & right;
      case "|":
        return left | right;
      case "^":
        return left ^ right;
      case "<<":
        return left << right;
      case ">>":
        return left >> right;
      case ">>>":
        return left >>> right;

      // Relational operators
      case "in":
        if (typeof right !== "object" || right === null) {
          throw new InterpreterError(
            "Cannot use 'in' operator to search for '" + left + "' in " + right,
          );
        }
        return left in right;

      case "instanceof": {
        // Unwrap ReadOnlyProxy to get the real object for prototype chain checks
        const target =
          left != null && typeof left === "object" && left[PROXY_TARGET]
            ? left[PROXY_TARGET]
            : left;

        // Handle HostFunctionValue (wrapped host constructors like Array, Object, etc.)
        if (right instanceof HostFunctionValue) {
          return target instanceof right.hostFunc;
        }
        // Handle interpreter's ClassValue
        if (right instanceof ClassValue) {
          // Check if left is an instance created by this class
          return this.isInstanceOfClass(left, right);
        }
        // Handle interpreter's FunctionValue (user-defined functions used as constructors)
        if (right instanceof FunctionValue) {
          // User-defined functions in the interpreter can be used as constructors
          // Check if left was constructed by this function
          return this.isInstanceOfFunction(left, right);
        }
        // Handle native functions
        if (typeof right === "function") {
          return target instanceof right;
        }
        throw new InterpreterError("Right-hand side of 'instanceof' is not callable");
      }

      default:
        throw new InterpreterError(`Unsupported binary operator: ${operator}`);
    }
  }

  /**
   * Applies a unary operator to an operand.
   * This core logic is shared between sync and async evaluation paths.
   */
  private applyUnaryOperator(operator: string, argument: any): any {
    switch (operator) {
      case "+":
        return +argument;
      case "-":
        return -argument;
      case "!":
        return !argument;
      case "~":
        return ~argument;
      case "void":
        // void evaluates its operand and returns undefined
        return undefined;
      default:
        throw new InterpreterError(`Unsupported unary operator: ${operator}`);
    }
  }

  /**
   * Get the typeof value for an evaluated expression.
   * Handles FunctionValue and HostFunctionValue specially.
   */
  private getTypeofValue(value: any): string {
    if (value instanceof FunctionValue) {
      return "function";
    }
    if (value instanceof HostFunctionValue) {
      return "function";
    }
    if (value instanceof ClassValue) {
      return "function"; // Classes are functions in JavaScript
    }
    return typeof value;
  }

  /**
   * Applies an update operator (++ or --) with JavaScript ToNumeric semantics.
   * Returns [newValue, returnValue] where returnValue depends on prefix/postfix.
   * This core logic is shared between sync and async evaluation paths.
   */
  private applyUpdateOperator(
    operator: string,
    currentValue: any,
    isPrefix: boolean,
  ): [number | bigint, any] {
    const numericValue = typeof currentValue === "bigint" ? currentValue : Number(currentValue);

    let newValue: number | bigint;
    switch (operator) {
      case "++":
        newValue = typeof numericValue === "bigint" ? numericValue + 1n : numericValue + 1;
        break;
      case "--":
        newValue = typeof numericValue === "bigint" ? numericValue - 1n : numericValue - 1;
        break;
      default:
        throw new InterpreterError(`Unsupported update operator: ${operator}`);
    }

    // Return old value for postfix (i++), new value for prefix (++i)
    const returnValue = isPrefix ? newValue : numericValue;
    return [newValue, returnValue];
  }

  /**
   * Evaluate nodes sequentially and return the last result.
   * Used by Program, SequenceExpression, and other list-like nodes.
   */
  private evaluateNodeList<T extends ESTree.Node>(nodes: T[], evalFn: (node: T) => any): any {
    if (nodes.length === 0) {
      return undefined;
    }
    let result: any = undefined;
    for (const node of nodes) {
      result = evalFn(node);
    }
    return result;
  }

  /**
   * Async version of evaluateNodeList with strict left-to-right ordering.
   * Important because earlier statements can define bindings for later ones.
   */
  private async evaluateNodeListAsync<T extends ESTree.Node>(
    nodes: T[],
    evalFn: (node: T) => Promise<any>,
  ): Promise<any> {
    if (nodes.length === 0) {
      return undefined;
    }
    let result: any = undefined;
    for (const node of nodes) {
      result = await evalFn(node);
    }
    return result;
  }

  private collectNodeValues<T extends ESTree.Node>(nodes: T[], evalFn: (node: T) => any): any[] {
    if (nodes.length === 0) {
      return [];
    }
    const values: any[] = [];
    for (const node of nodes) {
      values.push(evalFn(node));
    }
    return values;
  }

  private async collectNodeValuesAsync<T extends ESTree.Node>(
    nodes: T[],
    evalFn: (node: T) => Promise<any>,
  ): Promise<any[]> {
    if (nodes.length === 0) {
      return [];
    }
    const values: any[] = [];
    for (const node of nodes) {
      values.push(await evalFn(node));
    }
    return values;
  }

  private finalizeOptionalChain(result: any): any {
    // Optional chaining uses a control-flow sentinel to short-circuit.
    // Once the chain ends, convert it into the required undefined result.
    if (isControlFlowKind(result, "optional-chain")) {
      return undefined;
    }
    return result;
  }

  private buildTaggedTemplateStrings(quasi: ESTree.TemplateLiteral): string[] {
    // Tag functions receive a frozen strings array with a non-enumerable "raw" property.
    const strings: string[] = quasi.quasis.map((q) => q.value.cooked);
    const raw: string[] = quasi.quasis.map((q) => q.value.raw);
    Object.freeze(raw);
    Object.defineProperty(strings, "raw", {
      value: raw,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    Object.freeze(strings);
    this.markSandboxHeld(raw);
    return this.markSandboxHeld(strings);
  }

  private callTagFunction(tag: any, args: any[], isAsync: boolean): any {
    // Tag can be a sandbox function, host function, or native function.
    if (tag instanceof FunctionValue) {
      return isAsync
        ? this.executeSandboxFunctionAsync(tag, args, undefined)
        : this.executeSandboxFunction(tag, args, undefined);
    }
    if (tag instanceof HostFunctionValue) {
      return isAsync
        ? this.withImmediateExecutionLimitCheckAsync(async () => tag.hostFunc(...args))
        : this.withImmediateExecutionLimitCheck(() => tag.hostFunc(...args));
    }
    if (typeof tag === "function") {
      return isAsync
        ? this.withImmediateExecutionLimitCheckAsync(async () => tag(...args))
        : this.withImmediateExecutionLimitCheck(() => tag(...args));
    }
    throw new InterpreterError("Tag expression is not a function");
  }

  /**
   * Binds function parameters to argument values in the current environment.
   * Handles regular parameters, rest parameters, and default parameter values.
   * This core logic is shared between sync and async function calls.
   */
  // Public for GeneratorValue/AsyncGeneratorValue access. Internal use only.
  public bindFunctionParameters(fn: FunctionValue, args: any[]): void {
    if (!fn.isArrowFunction && !fn.params.includes("arguments")) {
      // Non-arrow functions get their own arguments object.
      const argumentsObject = args.slice();
      this.trackArrayAllocation(argumentsObject);
      this.environment.declare("arguments", this.markSandboxContainer(argumentsObject), "var");
    }

    const regularParamCount = fn.restParamIndex !== null ? fn.restParamIndex : fn.params.length;

    // Bind regular parameters (with default value support)
    for (let i = 0; i < regularParamCount; i++) {
      let value = args[i];

      // If value is undefined and we have a default, evaluate it
      if (value === undefined && fn.defaultValues.has(i)) {
        const defaultExpr = fn.defaultValues.get(i)!;
        value = this.evaluateNode(defaultExpr);
      }

      // Check if this parameter is a destructuring pattern
      if (fn.destructuredParams.has(i)) {
        const pattern = fn.destructuredParams.get(i)!;
        this.destructurePattern(pattern, value, true, "let");
      } else {
        this.environment.declare(fn.params[i]!, value, "let");
      }
    }

    // Bind rest parameter if present
    if (fn.restParamIndex !== null) {
      const restParamName = fn.params[fn.restParamIndex]!;
      const restArgs = args.slice(fn.restParamIndex);
      this.trackArrayAllocation(restArgs);
      this.markSandboxContainer(restArgs);
      this.environment.declare(restParamName, restArgs, "let");
    }
  }

  /**
   * Async version of bindFunctionParameters that can evaluate async default values.
   */
  // Public for GeneratorValue/AsyncGeneratorValue access. Internal use only.
  public async bindFunctionParametersAsync(fn: FunctionValue, args: any[]): Promise<void> {
    if (!fn.isArrowFunction && !fn.params.includes("arguments")) {
      // Non-arrow functions get their own arguments object.
      const argumentsObject = args.slice();
      this.trackArrayAllocation(argumentsObject);
      this.environment.declare("arguments", this.markSandboxContainer(argumentsObject), "var");
    }

    const regularParamCount = fn.restParamIndex !== null ? fn.restParamIndex : fn.params.length;

    // Bind regular parameters (with default value support)
    for (let i = 0; i < regularParamCount; i++) {
      let value = args[i];

      // If value is undefined and we have a default, evaluate it
      if (value === undefined && fn.defaultValues.has(i)) {
        const defaultExpr = fn.defaultValues.get(i)!;
        value = await this.evaluateNodeAsync(defaultExpr);
      }

      // Check if this parameter is a destructuring pattern
      if (fn.destructuredParams.has(i)) {
        const pattern = fn.destructuredParams.get(i)!;
        await this.destructurePatternAsync(pattern, value, true, "let");
      } else {
        this.environment.declare(fn.params[i]!, value, "let");
      }
    }

    // Bind rest parameter if present
    if (fn.restParamIndex !== null) {
      const restParamName = fn.params[fn.restParamIndex]!;
      const restArgs = args.slice(fn.restParamIndex);
      this.trackArrayAllocation(restArgs);
      this.markSandboxContainer(restArgs);
      this.environment.declare(restParamName, restArgs, "let");
    }
  }

  /**
   * Builds a template literal string from quasis and evaluated expression values.
   * Interleaves static text parts with interpolated expressions.
   * This core logic is shared between sync and async template literal evaluation.
   */
  private buildTemplateLiteralString(
    quasis: ESTree.TemplateElement[],
    expressionValues: any[],
  ): string {
    let result = "";

    // Interleave quasis (static text) and expressions (interpolations)
    for (let i = 0; i < quasis.length; i++) {
      // Add the static text part
      const quasi = quasis[i];
      if (!quasi) {
        throw new InterpreterError("Template literal missing quasi element");
      }
      result += quasi.value.cooked;

      // Add the interpolated expression (if not the last quasi)
      // The last quasi has no expression after it
      if (i < expressionValues.length) {
        const exprValue = expressionValues[i];
        result += this.coerceTemplateValue(exprValue);
      }
    }

    this.trackStringAllocation(result);

    return result;
  }

  private coerceTemplateValue(value: any): string {
    // Security-first coercion: avoid calling user-controlled toString/valueOf hooks.
    if (value === null) {
      return "null";
    }
    if (value === undefined) {
      return "undefined";
    }
    if (typeof value === "string") {
      return value;
    }
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      return String(value);
    }
    if (typeof value === "symbol") {
      return value.toString();
    }
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (let i = 0; i < value.length; i += 1) {
        if (Object.prototype.hasOwnProperty.call(value, i)) {
          const element = value[i];
          if (element === null || element === undefined) {
            parts.push("");
          } else {
            parts.push(this.coerceTemplateValue(element));
          }
        } else {
          parts.push("");
        }
      }
      return parts.join(",");
    }
    if (value instanceof FunctionValue || value instanceof HostFunctionValue) {
      return "[object Function]";
    }
    if (typeof value === "object") {
      return "[object Object]";
    }
    return String(value);
  }

  /**
   * Validates variable declaration kind and checks for unsupported 'var'.
   * This core logic is shared between sync and async variable declaration evaluation.
   */
  private validateVariableDeclarationKind(kind: string): void {
    if (kind !== "let" && kind !== "const" && kind !== "var") {
      throw new InterpreterError(`Unsupported variable declaration kind: ${kind}`);
    }
  }

  /**
   * Validates const declaration has an initializer.
   * This core logic is shared between sync and async variable declaration evaluation.
   */
  private validateConstInitializer(declarator: ESTree.VariableDeclarator, kind: string): void {
    if (kind === "const" && declarator.init === null) {
      throw new InterpreterError("Missing initializer in const declaration");
    }
  }

  /**
   * Checks if a result contains control flow (return/break/continue) that should propagate.
   * Returns true if control flow should stop current execution.
   * This core logic is shared between sync and async evaluation.
   */
  private shouldPropagateControlFlow(result: any): boolean {
    return isControlFlowSignal(result) && result.kind !== "optional-chain";
  }

  /**
   * Handles loop control flow: return, break, continue.
   * Returns what the loop should return based on the control flow.
   * This core logic is shared between sync and async loop evaluation.
   */
  // Pre-allocated control flow result objects to avoid allocation in hot loops
  private static readonly CONTROL_FLOW_CONTINUE: {
    shouldReturn: false;
    value: undefined;
  } = { shouldReturn: false, value: undefined };
  private static readonly CONTROL_FLOW_BREAK: {
    shouldReturn: true;
    value: undefined;
  } = { shouldReturn: true, value: undefined };

  /**
   * Check loop control flow result without allocating objects in the common case.
   * Returns a cached object indicating what action to take.
   * @param label - If this loop is labeled, the label name. Used to consume
   *   labeled break/continue targeting this specific loop.
   */
  private handleLoopControlFlow(
    result: any,
    label?: string | null,
  ): {
    shouldReturn: boolean;
    value: any;
  } {
    // If we hit a return statement, propagate it up
    if (isControlFlowKind(result, "return")) {
      return { shouldReturn: true, value: result };
    }

    // If we hit a break statement, exit the loop and return undefined
    if (isControlFlowKind(result, "break")) {
      // Labeled break targeting this loop's label - consume and break
      if (result.label !== null && result.label === label) {
        return Interpreter.CONTROL_FLOW_BREAK;
      }
      // Labeled break targeting a different label - propagate
      if (result.label !== null) {
        return { shouldReturn: true, value: result };
      }
      // Unlabeled break - consume
      return Interpreter.CONTROL_FLOW_BREAK;
    }

    // Labeled continue targeting this loop's label - treat as unlabeled continue
    if (isControlFlowKind(result, "continue") && result.label !== null) {
      if (result.label === label) {
        return Interpreter.CONTROL_FLOW_CONTINUE;
      }
      // Labeled continue targeting a different label - propagate
      return { shouldReturn: true, value: result };
    }

    // Normal result or unlabeled continue - keep iterating
    return Interpreter.CONTROL_FLOW_CONTINUE;
  }

  /**
   * Converts an iterable to an array.
   * Supports arrays, generators, and objects with [Symbol.iterator].
   */
  private iterableToArray(
    value: any,
    errorMessage = "Spread syntax requires an iterable (array, generator, or object with [Symbol.iterator])",
  ): any[] {
    if (Array.isArray(value)) {
      return value;
    }
    const iterator = getSyncIterator(value, errorMessage);
    const result: any[] = [];
    while (true) {
      const iterResult = iterator.next();
      if (iterResult.done) {
        break;
      }
      result.push(iterResult.value);
    }
    return result;
  }

  /**
   * Validates that a spread value in an array expression is iterable and returns an array.
   * Supports arrays, generators, and objects with [Symbol.iterator].
   */
  private validateArraySpread(spreadValue: any): any[] {
    return this.iterableToArray(spreadValue);
  }

  /**
   * Converts an object spread value to the source object used for enumerable own property copying.
   * Native object spread skips nullish values and object-coerces primitives.
   */
  private objectSpreadSource(spreadValue: any): object | null {
    if (spreadValue === null || spreadValue === undefined) {
      return null;
    }

    return Object(spreadValue);
  }

  private copyObjectSpreadProperties(target: Record<PropertyKey, any>, source: object): void {
    for (const key of Reflect.ownKeys(source)) {
      if (!Object.prototype.propertyIsEnumerable.call(source, key)) {
        continue;
      }

      if (typeof key === "string") {
        validatePropertyName(key); // Security: prevent prototype pollution
      }

      target[key] = (source as Record<PropertyKey, any>)[key];
    }
  }

  /**
   * Parse function parameters from AST nodes into the arrays/maps needed by FunctionValue.
   * Handles Identifier, RestElement, AssignmentPattern, ObjectPattern, and ArrayPattern.
   */
  private parseFunctionParams(nodeParams: ESTree.Pattern[]): {
    params: string[];
    restParamIndex: number | null;
    defaultValues: Map<number, ESTree.Expression>;
    destructuredParams: Map<number, ESTree.ObjectPattern | ESTree.ArrayPattern>;
  } {
    const params: string[] = [];
    let restParamIndex: number | null = null;
    const defaultValues = new Map<number, ESTree.Expression>();
    const destructuredParams = new Map<number, ESTree.ObjectPattern | ESTree.ArrayPattern>();

    for (let i = 0; i < nodeParams.length; i++) {
      const param = nodeParams[i];

      if (!param) {
        continue;
      }

      if (param.type === "RestElement") {
        if (!this.isFeatureEnabled("RestParameters")) {
          throw new InterpreterError("RestParameters is not enabled");
        }
        if (i !== nodeParams.length - 1) {
          throw new InterpreterError("Rest parameter must be last");
        }
        const restElement = param as ESTree.RestElement;
        if (restElement.argument.type !== "Identifier") {
          throw new InterpreterError("Rest parameter must be an identifier");
        }
        restParamIndex = i;
        params.push((restElement.argument as ESTree.Identifier).name);
      } else if (param.type === "Identifier") {
        params.push((param as ESTree.Identifier).name);
      } else if (param.type === "ObjectPattern" || param.type === "ArrayPattern") {
        // Destructuring parameter: ({ a, b }) => ... or ([a, b]) => ...
        if (!this.isFeatureEnabled("Destructuring")) {
          throw new InterpreterError("Destructuring is not enabled");
        }
        params.push(`__destructured_${i}__`);
        destructuredParams.set(i, param);
      } else if (param.type === "AssignmentPattern") {
        if (!this.isFeatureEnabled("DefaultParameters")) {
          throw new InterpreterError("DefaultParameters is not enabled");
        }
        const assignmentPattern = param as ESTree.AssignmentPattern;
        if (assignmentPattern.left.type === "Identifier") {
          params.push((assignmentPattern.left as ESTree.Identifier).name);
        } else if (
          assignmentPattern.left.type === "ObjectPattern" ||
          assignmentPattern.left.type === "ArrayPattern"
        ) {
          // Destructuring with default: ({ a, b } = {}) => ...
          if (!this.isFeatureEnabled("Destructuring")) {
            throw new InterpreterError("Destructuring is not enabled");
          }
          params.push(`__destructured_${i}__`);
          destructuredParams.set(i, assignmentPattern.left);
        } else {
          throw new InterpreterError("Unsupported parameter pattern type");
        }
        if (assignmentPattern.right) {
          defaultValues.set(i, assignmentPattern.right);
        }
      } else {
        throw new InterpreterError(`Unsupported parameter type: ${(param as ESTree.Node).type}`);
      }
    }

    return { params, restParamIndex, defaultValues, destructuredParams };
  }

  private extractPropertyKey(key: ESTree.Expression): string {
    if (key.type === "Identifier") {
      return (key as ESTree.Identifier).name;
    } else if (key.type === "Literal") {
      const literal = key as ESTree.Literal;
      return String(literal.value);
    } else {
      throw new InterpreterError("Unsupported property key type");
    }
  }

  /**
   * Sets up the catch parameter binding for a try-catch statement.
   * Returns the parameter name if present, null otherwise.
   */
  private getCatchParameterName(handler: ESTree.CatchClause | null | undefined): string | null {
    if (handler?.param && handler.param.type === "Identifier") {
      return (handler.param as ESTree.Identifier).name;
    }
    return null;
  }

  /**
   * Checks if a finally block result should override the try/catch result.
   * Finally blocks with control flow (return/break/continue) override previous results.
   */
  private shouldFinallyOverride(finallyResult: any): boolean {
    return this.shouldPropagateControlFlow(finallyResult);
  }

  /**
   * Validates that an object allows property access.
   * Throws an error if the object is a HostFunctionValue.
   */
  private validateMemberAccess(_object: any): void {
    // HostFunctionValue now handles property access securely through its Proxy,
    // allowing static methods (e.g., Promise.resolve) while blocking dangerous properties.
    // No blanket blocking needed here.
  }

  private validateSymbolProperty(property: any): void {
    // Block symbol hooks that can alter coercion/dispatch or expose host behavior.
    if (typeof property === "symbol" && isDangerousSymbol(property)) {
      throw new InterpreterError(
        `Symbol '${String(property)}' is not allowed for security reasons`,
      );
    }
  }

  private toPropertyKey(value: any): string | symbol {
    return typeof value === "symbol" ? value : String(value);
  }

  private evaluateComputedPropertyKey(node: ESTree.Expression): string | symbol {
    return this.toPropertyKey(this.evaluateNode(node));
  }

  private async evaluateComputedPropertyKeyAsync(
    node: ESTree.Expression,
  ): Promise<string | symbol> {
    return this.toPropertyKey(await this.evaluateNodeAsync(node));
  }

  private validateDynamicPropertyKey(property: string | symbol): void {
    if (typeof property === "symbol") {
      this.validateSymbolProperty(property);
      return;
    }
    validatePropertyName(property);
  }

  private ensureNoPrototypeAccessForSymbol(object: any, property: symbol): void {
    // Mirror inherited-property checks for symbol keys to prevent prototype probing.
    if (this.isReadOnlyProxyObject(object)) {
      return;
    }
    if (object === null || typeof object !== "object") {
      return;
    }
    if (Object.getPrototypeOf(object) === null) {
      return;
    }
    if (this.sandboxPrototypeLinkedContainers.has(object)) {
      return;
    }
    // Allow Symbol.iterator for iteration protocol support
    if (property === Symbol.iterator) {
      return;
    }
    if (property in object && !Object.prototype.hasOwnProperty.call(object, property)) {
      throw new InterpreterError(
        `Access to inherited property '${String(property)}' is not allowed`,
      );
    }
  }

  private ensureNoInternalObjectAccess(object: any): void {
    // Prevent leaking interpreter internals through property access.
    if (object instanceof FunctionValue) {
      throw new InterpreterError("Cannot access properties on functions");
    }
    if (object instanceof GeneratorValue || object instanceof AsyncGeneratorValue) {
      throw new InterpreterError("Cannot access internal generator properties");
    }
    if (isControlFlowSignal(object) || object instanceof Environment) {
      throw new InterpreterError("Cannot access internal interpreter state");
    }
  }

  private ensureNoInternalObjectMutation(object: any): void {
    // Prevent mutation of interpreter internals via property assignment.
    if (object instanceof FunctionValue) {
      throw new InterpreterError("Cannot assign properties on functions");
    }
    if (object instanceof GeneratorValue || object instanceof AsyncGeneratorValue) {
      throw new InterpreterError("Cannot assign properties on generators");
    }
    if (isControlFlowSignal(object) || object instanceof Environment) {
      throw new InterpreterError("Cannot assign properties on internal objects");
    }
  }

  private ensureNoPrototypeAccess(object: any, propName: string): void {
    if (this.isReadOnlyProxyObject(object)) {
      return;
    }
    if (object === null || typeof object !== "object") {
      return;
    }
    if (Object.getPrototypeOf(object) === null) {
      return;
    }
    if (this.sandboxPrototypeLinkedContainers.has(object)) {
      return;
    }
    if (object instanceof RegExp) {
      return;
    }
    if (propName === "then" || propName === "catch" || propName === "finally") {
      return;
    }
    if (propName in object && !Object.prototype.hasOwnProperty.call(object, propName)) {
      throw new InterpreterError(`Access to inherited property '${propName}' is not allowed`);
    }
  }

  private shouldSkipPropertyValidation(object: any): boolean {
    if (object === null || typeof object !== "object") {
      return false;
    }
    if (this.instanceClassMap.has(object)) {
      return false;
    }
    if (object instanceof RegExp) {
      return true;
    }
    return Object.getPrototypeOf(object) === null;
  }

  private shouldForcePropertyValidation(property: string): boolean {
    return property === "__proto__" || property === "constructor" || property === "prototype";
  }

  private isReadOnlyProxyObject(value: any): boolean {
    if (value instanceof HostFunctionValue) {
      return false;
    }
    return value !== null && typeof value === "object" && Boolean((value as any)[PROXY_TARGET]);
  }

  private isPlainObjectLike(value: any): value is Record<string | symbol, any> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return false;
    }
    if (this.instanceClassMap.has(value)) {
      return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  private markSandboxContainer<T>(value: T): T {
    if (
      value !== null &&
      typeof value === "object" &&
      (Array.isArray(value) || this.isPlainObjectLike(value))
    ) {
      this.sandboxOwnedContainers.add(value as object);
    }
    return value;
  }

  /**
   * Records that sandbox code already holds a direct reference to a value, so
   * host round-trips (such as Promise fulfillment) return it unchanged.
   */
  markSandboxHeld<T>(value: T): T {
    if (value !== null && (typeof value === "object" || typeof value === "function")) {
      this.sandboxHeldObjects.add(value as object);
    }
    return value;
  }

  private isSandboxOwnedValue(value: object): boolean {
    return (
      this.isReadOnlyProxyObject(value) ||
      this.instanceClassMap.has(value) ||
      this.instanceFunctionMap.has(value) ||
      this.sandboxOwnedContainers.has(value) ||
      this.sandboxHeldObjects.has(value)
    );
  }

  private markSandboxPrototypeLinkedContainer<T extends object>(value: T): T {
    this.sandboxOwnedContainers.add(value);
    this.sandboxPrototypeLinkedContainers.add(value);
    return value;
  }

  private defineMaterializedDataProperty(
    target: object,
    key: PropertyKey,
    descriptor: PropertyDescriptor,
    value: any,
  ): void {
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: descriptor.enumerable ?? false,
      writable: true,
      value,
    });
  }

  private wrapHostFallbackValue(value: object, name: string, seen: WeakMap<object, any>): any {
    if (seen.has(value)) {
      // Cached fallbacks keep the label from their first encounter.
      return seen.get(value);
    }

    const wrapped = ReadOnlyProxy.wrap(value, name, this.securityOptions);
    seen.set(value, wrapped);
    return wrapped;
  }

  private resolveMaterializedHostPrototype(
    prototype: any,
    name: string,
    seen: WeakMap<object, any>,
  ): object | null | undefined {
    if (prototype === null || prototype === Object.prototype) {
      return null;
    }

    if (typeof prototype !== "object") {
      return undefined;
    }

    const materializedPrototype = this.wrapHostReturnValue(prototype, `${name}.__proto__`, seen);
    if (
      materializedPrototype === null ||
      typeof materializedPrototype !== "object" ||
      Array.isArray(materializedPrototype) ||
      this.isReadOnlyProxyObject(materializedPrototype) ||
      this.instanceClassMap.has(materializedPrototype)
    ) {
      return undefined;
    }

    return materializedPrototype;
  }

  /**
   * Protects a value fulfilled by a host Promise. Values the sandbox already
   * owns keep their identity; host values get the same protection as host
   * function return values.
   */
  private wrapHostPromiseFulfillment(
    value: any,
    name: string,
    seen: WeakMap<object, any> = new WeakMap(),
  ): any {
    if (
      value instanceof FunctionValue ||
      value instanceof ClassValue ||
      value instanceof HostFunctionValue ||
      value instanceof BaseGeneratorValue
    ) {
      return value;
    }
    return this.wrapHostReturnValue(value, name, seen);
  }

  private wrapHostReturnValue(
    value: any,
    name: string,
    seen: WeakMap<object, any> = new WeakMap(),
  ): any {
    if (value === null || value === undefined) {
      return value;
    }

    if (typeof value !== "object" && typeof value !== "function") {
      return value;
    }

    if (this.isSandboxOwnedValue(value)) {
      return value;
    }

    if (seen.has(value)) {
      return seen.get(value);
    }

    if (Array.isArray(value)) {
      const descriptors = Object.getOwnPropertyDescriptors(value);
      for (const key of Reflect.ownKeys(descriptors)) {
        if (key === "length") {
          continue;
        }
        if (isDangerousProperty(key)) {
          return this.wrapHostFallbackValue(value, name, seen);
        }
        const descriptor = descriptors[key as keyof typeof descriptors] as
          | PropertyDescriptor
          | undefined;
        if (!descriptor || !("value" in descriptor)) {
          return this.wrapHostFallbackValue(value, name, seen);
        }
      }

      const materialized: any[] = [];
      seen.set(value, materialized);
      this.markSandboxContainer(materialized);
      materialized.length = value.length;
      this.trackArrayAllocation(materialized);

      for (const key of Reflect.ownKeys(descriptors)) {
        if (key === "length") {
          continue;
        }
        const descriptor = descriptors[key as keyof typeof descriptors] as PropertyDescriptor;
        this.defineMaterializedDataProperty(
          materialized,
          key,
          descriptor,
          this.wrapHostReturnValue(descriptor.value, `${name}[${String(key)}]`, seen),
        );
      }
      return materialized;
    }

    if (typeof value === "object" && value !== null) {
      const descriptors = Object.getOwnPropertyDescriptors(value);
      for (const key of Reflect.ownKeys(descriptors)) {
        if (isDangerousProperty(key)) {
          return this.wrapHostFallbackValue(value, name, seen);
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor && ("get" in descriptor || "set" in descriptor)) {
          return this.wrapHostFallbackValue(value, name, seen);
        }
      }

      const materialized = Object.create(null) as Record<string | symbol, any>;
      seen.set(value, materialized);

      const materializedPrototype = this.resolveMaterializedHostPrototype(
        Object.getPrototypeOf(value),
        name,
        seen,
      );
      if (materializedPrototype === undefined) {
        seen.delete(value);
        return this.wrapHostFallbackValue(value, name, seen);
      }

      if (materializedPrototype === null) {
        this.markSandboxContainer(materialized);
      } else {
        Object.setPrototypeOf(materialized, materializedPrototype);
        this.markSandboxPrototypeLinkedContainer(materialized);
      }

      for (const key of Reflect.ownKeys(descriptors)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor)) {
          continue;
        }
        this.defineMaterializedDataProperty(
          materialized,
          key,
          descriptor,
          this.wrapHostReturnValue(descriptor.value, `${name}.${String(key)}`, seen),
        );
      }

      this.trackObjectAllocation(materialized);
      return materialized;
    }

    return this.wrapHostFallbackValue(value as object, name, seen);
  }

  private isPrimitiveValue(value: any): boolean {
    return (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      typeof value === "bigint" ||
      typeof value === "symbol"
    );
  }

  private getInstanceClass(object: any): ClassValue | null {
    if (typeof object !== "object" || object === null) {
      return null;
    }
    return this.instanceClassMap.get(object) ?? null;
  }

  /**
   * Check if an object is an instance of a ClassValue.
   * Handles inheritance by walking up the prototype chain.
   */
  private isInstanceOfClass(obj: any, classValue: ClassValue): boolean {
    if (typeof obj !== "object" || obj === null) {
      return false;
    }
    // Get the class that created this instance
    let instanceClass = this.getInstanceClass(obj);
    // Walk up the inheritance chain
    while (instanceClass) {
      if (instanceClass === classValue) {
        return true;
      }
      instanceClass = instanceClass.parentClass ?? null;
    }
    return false;
  }

  /**
   * Check if an object is an instance of a FunctionValue (user-defined constructor).
   * This is for functions used as constructors with 'new'.
   */
  private isInstanceOfFunction(obj: any, funcValue: FunctionValue): boolean {
    if (typeof obj !== "object" || obj === null) {
      return false;
    }
    return this.instanceFunctionMap.get(obj) === funcValue;
  }

  /**
   * Accesses an array element by index.
   * Handles numeric strings (for...in gives string indices).
   * Returns undefined for out-of-bounds access.
   */
  private accessArrayElement(arr: any[], property: any): any {
    // Convert string to number if it's a numeric string (for...in gives string indices)
    const index = typeof property === "string" ? Number(property) : property;

    if (index < 0 || index >= arr.length) {
      return undefined; // JavaScript behavior for out-of-bounds
    }
    return arr[index];
  }

  /**
   * Check if a computed property should be treated as an array index.
   * Mirrors accessArrayElement's permissive Number() handling to avoid
   * changing existing behavior for numeric-like strings.
   */
  private isArrayIndexProperty(property: any): boolean {
    if (typeof property === "number") {
      return Number.isInteger(property) && property >= 0 && property <= 4294967294;
    }
    if (typeof property === "string") {
      const numericValue = Number(property);
      return (
        Number.isInteger(numericValue) &&
        numericValue >= 0 &&
        numericValue <= 4294967294 &&
        String(numericValue) === property
      );
    }
    return false;
  }

  private normalizeArrayPropertyKey(property: any): number | string {
    if (typeof property === "symbol") {
      throw new InterpreterError("Symbol keys are not allowed on arrays");
    }
    if ((typeof property === "object" && property !== null) || typeof property === "function") {
      throw new InterpreterError("Array property keys must be primitive values");
    }
    if (this.isArrayIndexProperty(property)) {
      return typeof property === "string" ? Number(property) : property;
    }

    const propName = typeof property === "string" ? property : String(property);
    validatePropertyName(propName);
    return propName;
  }

  private assertMutableArrayTarget(arr: any[], key: number | string): void {
    if (this.sandboxOwnedContainers.has(arr)) {
      return;
    }
    if (this.isReadOnlyProxyObject(arr)) {
      const proxyName = (arr as any)[PROXY_NAME] ?? "global";
      throw new InterpreterError(
        `Cannot modify property '${String(key)}' on global '${proxyName}' (read-only)`,
      );
    }
    throw new InterpreterError("Cannot assign properties on host arrays");
  }

  private accessArrayProperty(arr: any[], property: any): any {
    const key = this.normalizeArrayPropertyKey(property);
    if (typeof key === "number") {
      return this.accessArrayElement(arr, key);
    }
    return this.resolveStringPropertyAccess(arr, key);
  }

  private assignArrayProperty(arr: any[], property: any, value: any): any {
    const key = this.normalizeArrayPropertyKey(property);
    this.assertMutableArrayTarget(arr, key);
    (arr as any)[key] = value;
    return value;
  }

  private updateArrayProperty(
    arr: any[],
    property: any,
    computeNewValue: (currentValue: any) => any,
  ): any {
    const key = this.normalizeArrayPropertyKey(property);
    this.assertMutableArrayTarget(arr, key);
    const currentValue =
      typeof key === "number"
        ? this.accessArrayElement(arr, key)
        : this.resolveStringPropertyAccess(arr, key);
    const newValue = computeNewValue(currentValue);
    (arr as any)[key] = newValue;
    return newValue;
  }

  /**
   * Accesses an object property with validation.
   * Validates the property name for security.
   */
  private accessObjectProperty(obj: object, property: any): any {
    // Symbols are validated separately to avoid string coercion surprises.
    if (typeof property === "symbol") {
      return this.resolveSymbolPropertyAccess(obj, property);
    }
    const propName = typeof property === "string" ? property : String(property);
    if (!this.shouldSkipPropertyValidation(obj) || this.shouldForcePropertyValidation(propName)) {
      validatePropertyName(propName); // Security: prevent prototype pollution
    }
    return this.resolveStringPropertyAccess(obj, propName);
  }

  /**
   * Gets the .length property for strings and arrays.
   * Returns null if the property is not "length" or object doesn't support it.
   */
  private getLengthProperty(object: any, property: string): number | null {
    if (property === "length") {
      if (typeof object === "string" || Array.isArray(object)) {
        return object.length;
      }
    }
    return null;
  }

  /**
   * Gets the iterator consumed by an array destructuring pattern.
   */
  private arrayDestructuringIterator(value: any): Iterator<any> {
    return getSyncIterator(value, "Cannot destructure non-iterable value");
  }

  /**
   * Reads the next value for one array destructuring pattern slot.
   */
  private nextArrayDestructuringValue(iterator: Iterator<any>): any {
    const iterResult = iterator.next();
    return iterResult.done ? undefined : iterResult.value;
  }

  /**
   * Collects the remaining iterator values for a destructuring rest element.
   */
  private remainingArrayDestructuringValues(iterator: Iterator<any>): any[] {
    const result: any[] = [];
    while (true) {
      const iterResult = iterator.next();
      if (iterResult.done) {
        break;
      }
      result.push(iterResult.value);
    }
    this.trackArrayAllocation(result);
    return result;
  }

  /**
   * Coerces a value into an object for object destructuring.
   */
  private coerceObjectDestructuringSource(value: any): Record<PropertyKey, any> {
    if (value === null || value === undefined) {
      throw new InterpreterError(`Cannot destructure non-object value`);
    }

    return Object(value);
  }

  /**
   * Binds an identifier in destructuring (either declares or sets).
   */
  private bindDestructuredIdentifier(
    name: string,
    value: any,
    declare: boolean,
    kind?: "let" | "const" | "var",
  ): void {
    if (declare) {
      this.environment.declare(name, value, kind!);
    } else {
      this.environment.set(name, value);
    }
  }

  /**
   * Extracts rest element name from a RestElement node.
   */
  private getRestElementName(restElement: ESTree.RestElement): string {
    if (restElement.argument.type !== "Identifier") {
      throw new InterpreterError("Rest element must be an identifier");
    }
    return (restElement.argument as ESTree.Identifier).name;
  }

  /**
   * Append spread arguments without using push(...spread) to avoid call-arg limits.
   */
  private appendSpreadArgs(target: any[], spreadValue: any[]): void {
    for (const value of spreadValue) {
      target.push(value);
    }
  }

  private evaluateArguments(args: ESTree.CallExpression["arguments"]): any[] {
    const count = args.length;
    if (count === 0) {
      return [];
    }

    const hasSpread = args.some((arg) => arg?.type === "SpreadElement");

    if (!hasSpread) {
      const evaluatedArgs = Array.from({ length: count });
      for (let i = 0; i < count; i++) {
        evaluatedArgs[i] = this.evaluateNode(args[i] as ESTree.Expression);
      }
      return evaluatedArgs;
    }

    const evaluatedArgs: any[] = [];
    for (let i = 0; i < count; i++) {
      const arg = args[i];
      if (arg?.type === "SpreadElement") {
        // Spread in call: fn(...iterable) - expand iterable items as separate arguments.
        if (!this.isFeatureEnabled("SpreadOperator")) {
          throw new InterpreterError("SpreadOperator is not enabled");
        }

        const spreadValue = this.evaluateNode((arg as ESTree.SpreadElement).argument);
        const spreadArray = this.validateArraySpread(spreadValue);
        // Avoid push(...spreadArray) to sidestep argument count limits on large arrays.
        this.appendSpreadArgs(evaluatedArgs, spreadArray);
      } else {
        evaluatedArgs.push(this.evaluateNode(arg as ESTree.Expression));
      }
    }
    return evaluatedArgs;
  }

  /**
   * Evaluates function/constructor arguments asynchronously, handling spread elements.
   * Shared logic between evaluateCallExpressionAsync and evaluateNewExpressionAsync.
   */
  private async evaluateArgumentsAsync(args: ESTree.CallExpression["arguments"]): Promise<any[]> {
    const count = args.length;
    if (count === 0) {
      return [];
    }

    const hasSpread = args.some((arg) => arg?.type === "SpreadElement");

    if (!hasSpread) {
      const evaluatedArgs = Array.from({ length: count });
      for (let i = 0; i < count; i++) {
        let val = await this.evaluateNodeAsync(args[i] as ESTree.Expression);
        // Unwrap RawValue (used to prevent Promise auto-awaiting from call/new expressions)
        if (val instanceof RawValue) {
          val = val.value;
        }
        evaluatedArgs[i] = val;
      }
      return evaluatedArgs;
    }

    const evaluatedArgs: any[] = [];
    for (let i = 0; i < count; i++) {
      const arg = args[i];
      if (arg?.type === "SpreadElement") {
        // Spread in call: fn(...iterable) - expand iterable items as separate arguments.
        if (!this.isFeatureEnabled("SpreadOperator")) {
          throw new InterpreterError("SpreadOperator is not enabled");
        }

        const spreadValue = await this.evaluateNodeAsync((arg as ESTree.SpreadElement).argument);
        const spreadArray = this.validateArraySpread(spreadValue);
        // Avoid push(...spreadArray) to sidestep argument count limits on large arrays.
        this.appendSpreadArgs(evaluatedArgs, spreadArray);
      } else {
        let val = await this.evaluateNodeAsync(arg as ESTree.Expression);
        // Unwrap RawValue (used to prevent Promise auto-awaiting from call/new expressions)
        if (val instanceof RawValue) {
          val = val.value;
        }
        evaluatedArgs.push(val);
      }
    }
    return evaluatedArgs;
  }

  /**
   * Wraps arguments for passing to host functions/constructors.
   * Converts FunctionValue instances to callable native functions so that
   * host code (like Promise constructor) can invoke sandbox callbacks.
   */
  private wrapArgsForHost(args: any[], isAsync: boolean): any[] {
    const count = args.length;
    if (count === 0) {
      return args;
    }

    // Check if any argument needs transformation (FunctionValue wrapping or proxy unwrapping)
    let needsTransformation = false;
    for (let i = 0; i < count; i++) {
      const arg = args[i];
      if (arg instanceof FunctionValue || arg instanceof HostFunctionValue) {
        needsTransformation = true;
        break;
      }
      // Check if arg is an object that might be a proxy needing unwrapping
      if (arg !== null && typeof arg === "object") {
        needsTransformation = true;
        break;
      }
    }

    if (!needsTransformation) {
      return args;
    }

    const wrappedArgs = Array.from({ length: count });
    for (let i = 0; i < count; i++) {
      const arg = args[i];
      if (arg instanceof FunctionValue) {
        // Wrap sandbox function as a callable native function
        if (isAsync || arg.isAsync) {
          wrappedArgs[i] = ((interpreter: Interpreter, callback: FunctionValue) =>
            async function (this: any, ...hostArgs: any[]) {
              const { args: callbackArgs, thisValue } = interpreter.wrapHostCallbackInputs(
                hostArgs,
                this,
              );
              return interpreter.markSandboxHeld(
                await interpreter.executeSandboxFunctionAsync(callback, callbackArgs, thisValue),
              );
            })(this, arg);
        } else {
          wrappedArgs[i] = ((interpreter: Interpreter, callback: FunctionValue) =>
            function (this: any, ...hostArgs: any[]) {
              const { args: callbackArgs, thisValue } = interpreter.wrapHostCallbackInputs(
                hostArgs,
                this,
              );
              return interpreter.markSandboxHeld(
                interpreter.executeSandboxFunction(callback, callbackArgs, thisValue),
              );
            })(this, arg);
        }
      } else if (arg instanceof HostFunctionValue) {
        // Host functions came from the host, so hand back the original callable
        wrappedArgs[i] = arg.hostFunc;
      } else {
        // Unwrap proxied TypedArrays/ArrayBuffers for native method compatibility
        wrappedArgs[i] = unwrapForNative(this.markSandboxHeld(arg), this.securityOptions);
      }
    }
    return wrappedArgs;
  }

  /**
   * Protects the arguments and receiver a host passes when invoking a sandbox
   * callback. Values the sandbox already owns keep their identity; host values
   * get the same protection as host function return values.
   */
  private wrapHostCallbackInputs(hostArgs: any[], thisValue: any): { args: any[]; thisValue: any } {
    // Share one cache so a host object reachable from several inputs keeps a single identity
    const seen = new WeakMap<object, any>();
    const wrappedThis = this.wrapHostPromiseFulfillment(thisValue, "callback this", seen);
    const args = Array.from({ length: hostArgs.length });
    for (let i = 0; i < hostArgs.length; i++) {
      args[i] = this.wrapHostPromiseFulfillment(hostArgs[i], `callback argument ${i}`, seen);
    }
    return { args, thisValue: wrappedThis };
  }

  private enterFunctionContext(
    fn: FunctionValue,
    thisValue: any,
  ): {
    previousEnvironment: Environment;
    previousSuperBinding: SuperBinding | null;
  } {
    this.enterCallStack();

    const previousEnvironment = this.environment;
    const previousSuperBinding = this.currentSuperBinding;
    const resolvedThisValue = fn.isArrowFunction ? fn.lexicalThisValue : thisValue;
    this.environment = new Environment(fn.closure, resolvedThisValue, true);

    if (fn.homeClass) {
      this.currentSuperBinding = {
        parentClass: fn.homeClass.parentClass,
        thisValue: resolvedThisValue,
        currentClass: fn.homeClass,
        isStatic: fn.homeIsStatic,
      };
    }

    return { previousEnvironment, previousSuperBinding };
  }

  private exitFunctionContext(
    previousEnvironment: Environment,
    previousSuperBinding: SuperBinding | null,
  ): void {
    this.environment = previousEnvironment;
    this.currentSuperBinding = previousSuperBinding;
    this.exitCallStack();
  }

  private finalizeProgramControlFlow(result: any): any {
    if (isControlFlowKind(result, "return")) {
      throw new InterpreterError("Illegal return statement");
    }
    if (isControlFlowKind(result, "break")) {
      this.throwInvalidBreakOrContinue(result);
    }
    if (isControlFlowKind(result, "continue")) {
      this.throwInvalidBreakOrContinue(result);
    }
    return result;
  }

  private unwrapReturnSignal(result: any): any {
    if (isControlFlowKind(result, "return")) {
      return result.value;
    }
    if (isControlFlowKind(result, "break")) {
      this.throwInvalidBreakOrContinue(result);
    }
    if (isControlFlowKind(result, "continue")) {
      this.throwInvalidBreakOrContinue(result);
    }
    return undefined;
  }

  private throwInvalidBreakOrContinue(result: ControlFlowSignal): never {
    if (result.label !== null) {
      throw new InterpreterError(`Undefined label '${result.label}'`);
    }

    if (result.kind === "break") {
      throw new InterpreterError("Illegal break statement");
    }

    throw new InterpreterError("Illegal continue statement");
  }

  /**
   * Executes a sandbox function (synchronous version).
   * Sets up environment, binds parameters, executes body, and unwraps return value.
   */
  private executeSandboxFunction(fn: FunctionValue, args: any[], thisValue: any): any {
    const { previousEnvironment, previousSuperBinding } = this.enterFunctionContext(fn, thisValue);
    try {
      // Bind parameters to arguments
      this.bindFunctionParameters(fn, args);
      this.hoistVarDeclarationsInScope(fn.body.body);

      // Execute the function body
      const result = this.evaluateNode(fn.body);
      return this.unwrapReturnSignal(result);
    } finally {
      this.exitFunctionContext(previousEnvironment, previousSuperBinding);
    }
  }

  /**
   * Runs `call` while marking that sandbox callbacks are being invoked
   * synchronously by a native during async evaluation.
   */
  private withSyncNativeCallbacks<T>(enabled: boolean, call: () => T): T {
    if (!enabled) {
      return call();
    }
    this.syncNativeCallbackDepth++;
    try {
      return call();
    } finally {
      this.syncNativeCallbackDepth--;
    }
  }

  /**
   * Calls an async sandbox function from a callback that a native runs
   * synchronously during async evaluation. A body without `await` runs to
   * completion synchronously, exactly as it would natively, and its outcome is
   * returned as a settled Promise. Bodies that await would have to interleave
   * with other sandbox code, which the evaluator cannot do safely.
   */
  private callAwaitFreeAsyncFunction(
    fn: FunctionValue,
    argNodes: ESTree.CallExpression["arguments"],
    thisValue: any,
  ): Promise<any> {
    if (!this.isAwaitFreeFunction(fn)) {
      throw new InterpreterError(
        "Cannot call an async function that uses await from a callback that a native function runs synchronously",
      );
    }
    const args = this.evaluateArguments(argNodes);
    try {
      return Promise.resolve(this.executeSandboxFunction(fn, args, thisValue));
    } catch (error) {
      // Aborts and resource limits must stop the evaluation rather than reject
      if (error instanceof ResourceExhaustedError || error instanceof ExecutionAbortedError) {
        throw error;
      }
      return Promise.reject(error);
    }
  }

  private isAwaitFreeFunction(fn: FunctionValue): boolean {
    const cached = this.awaitFreeFunctionBodies.get(fn.body);
    if (cached !== undefined) {
      return cached;
    }

    const visit = (value: unknown): boolean => {
      if (!value || typeof value !== "object") {
        return true;
      }
      if (Array.isArray(value)) {
        return value.every(visit);
      }
      const node = value as ESTree.Node;
      if (typeof node.type !== "string") {
        return true;
      }
      if (node.type === "AwaitExpression") {
        return false;
      }
      if (node.type === "ForOfStatement" && (node as ESTree.ForOfStatement).await) {
        return false;
      }
      // Nested functions have their own await scope
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        return true;
      }
      const record = node as unknown as Record<string, unknown>;
      for (const key of Object.keys(node)) {
        if (key !== "type" && key !== "loc" && key !== "line" && !visit(record[key])) {
          return false;
        }
      }
      return true;
    };

    const awaitFree =
      visit([...fn.defaultValues.values()]) &&
      visit([...fn.destructuredParams.values()]) &&
      visit(fn.body.body);
    this.awaitFreeFunctionBodies.set(fn.body, awaitFree);
    return awaitFree;
  }

  /**
   * Executes a sandbox function (asynchronous version).
   * Sets up environment, binds parameters, executes body, and unwraps return value.
   * Handles both sync and async sandbox functions.
   */
  private async executeSandboxFunctionAsync(
    fn: FunctionValue,
    args: any[],
    thisValue: any,
  ): Promise<any> {
    const { previousEnvironment, previousSuperBinding } = this.enterFunctionContext(fn, thisValue);
    try {
      // Bind parameters to arguments (use async version to handle async default values)
      await this.bindFunctionParametersAsync(fn, args);
      this.hoistVarDeclarationsInScope(fn.body.body);

      // Execute the function body
      const result = await this.evaluateNodeAsync(fn.body);
      return this.unwrapReturnSignal(result);
    } finally {
      this.exitFunctionContext(previousEnvironment, previousSuperBinding);
    }
  }

  /**
   * Validates that a value is a valid constructor (FunctionValue or HostFunctionValue).
   */
  private validateConstructor(constructor: any): void {
    // Only allow sandbox/host functions or class values as constructors.
    if (
      !(
        constructor instanceof FunctionValue ||
        constructor instanceof HostFunctionValue ||
        constructor instanceof ClassValue
      )
    ) {
      throw new InterpreterError("Constructor must be a function or class");
    }
  }

  /**
   * Determines the final return value for a constructor.
   * If constructor explicitly returns an object, use that.
   * Otherwise, return the instance.
   */
  private resolveConstructorReturn(result: any, instance: object): any {
    // Match JS semantics: object return overrides the newly created instance.
    if (typeof result === "object" && result !== null) {
      return result;
    }
    return instance;
  }

  /**
   * Executes a host function constructor (synchronous).
   */
  private executeHostConstructor(
    constructor: HostFunctionValue,
    args: any[],
    isAsync: boolean,
  ): any {
    try {
      const wrappedArgs = constructor.skipArgWrapping ? args : this.wrapArgsForHost(args, isAsync);
      const result = this.withImmediateExecutionLimitCheck(() =>
        Reflect.construct(constructor.hostFunc, wrappedArgs),
      );
      return ReadOnlyProxy.wrap(result, constructor.name, this.securityOptions);
    } catch (error: any) {
      if (this.shouldRethrowExecutionControlError(error)) {
        throw error;
      }
      throw new InterpreterError(
        this.formatHostError(`Constructor '${constructor.name}' threw error`, error),
      );
    }
  }

  /**
   * Gets a property from an object for method call purposes.
   * Handles computed vs non-computed property access.
   * Used when we already have the object and need to extract a method.
   */
  private getObjectProperty(
    obj: any,
    memberExpr: ESTree.MemberExpression,
    propertyValue: any,
  ): any {
    this.validateMemberAccess(obj);
    const instanceClass = this.getInstanceClass(obj);
    if (memberExpr.computed) {
      // Symbols are treated distinctly from string keys for safety.
      if (typeof propertyValue === "symbol") {
        this.validateSymbolProperty(propertyValue);
        if (instanceClass) {
          return this.getInstanceProperty(
            obj as Record<string | symbol, any>,
            instanceClass,
            propertyValue,
          );
        }
        if (typeof obj === "object" && obj !== null) {
          this.ensureNoInternalObjectAccess(obj);
          this.ensureNoPrototypeAccessForSymbol(obj, propertyValue);
        }
        return obj[propertyValue];
      }
      const propName = String(propertyValue);
      if (!this.shouldSkipPropertyValidation(obj) || this.shouldForcePropertyValidation(propName)) {
        validatePropertyName(propName);
      }
      if (instanceClass) {
        return this.getInstanceProperty(
          obj as Record<string | symbol, any>,
          instanceClass,
          propName,
        );
      }
      if (typeof obj === "object" && obj !== null) {
        this.ensureNoInternalObjectAccess(obj);
        this.ensureNoPrototypeAccess(obj, propName);
      }
      return obj[propName];
    } else {
      if (memberExpr.property.type !== "Identifier") {
        throw new InterpreterError("Invalid method access");
      }
      const property = (memberExpr.property as ESTree.Identifier).name;
      if (instanceClass) {
        validatePropertyName(property);
        return this.getInstanceProperty(
          obj as Record<string | symbol, any>,
          instanceClass,
          property,
        );
      }
      if (typeof obj === "object" && obj !== null) {
        if (
          !this.shouldSkipPropertyValidation(obj) ||
          this.shouldForcePropertyValidation(property)
        ) {
          validatePropertyName(property);
        }
        this.ensureNoInternalObjectAccess(obj);
        this.ensureNoPrototypeAccess(obj, property);
      }
      return obj[property];
    }
  }

  private evaluateBinaryExpression(node: ESTree.BinaryExpression): any {
    if (!this.isFeatureEnabled("BinaryOperators")) {
      throw new InterpreterError("BinaryOperators is not enabled");
    }
    if (node.operator === "**" && !this.isFeatureEnabled("ExponentiationOperator")) {
      throw new InterpreterError("ExponentiationOperator is not enabled");
    }

    if (node.operator === "in" && node.left.type === "PrivateIdentifier") {
      const right = this.evaluateNode(node.right);
      return this.evaluatePrivateInExpression(node.left.name, right);
    }

    const left = this.evaluateNode(node.left);
    if (isControlFlowKind(left, "yield")) return left;
    const right = this.evaluateNode(node.right);
    if (isControlFlowKind(right, "yield")) return right;
    return this.applyBinaryOperator(node.operator, left, right);
  }

  private evaluateUnaryExpression(node: ESTree.UnaryExpression): any {
    if (!this.isFeatureEnabled("UnaryOperators")) {
      throw new InterpreterError("UnaryOperators is not enabled");
    }

    // Special case: typeof should not throw for undefined variables
    if (node.operator === "typeof") {
      return this.evaluateTypeof(node.argument);
    }

    // Special case: delete operates on references, not values
    if (node.operator === "delete") {
      return this.evaluateDelete(node.argument);
    }

    // For other unary operators, evaluate normally
    const argument = this.evaluateNode(node.argument);
    return this.applyUnaryOperator(node.operator, argument);
  }

  /**
   * Evaluate typeof operator, handling undefined variables gracefully.
   */
  private evaluateTypeof(argument: ESTree.Expression): string {
    try {
      const value = this.evaluateNode(argument);
      return this.getTypeofValue(value);
    } catch (error) {
      if (error instanceof InterpreterError && error.message.includes("Undefined variable")) {
        return "undefined";
      }
      throw error;
    }
  }

  /**
   * Evaluate delete operator.
   * - `delete obj.prop` / `delete obj[expr]` deletes a property from an object.
   * - `delete identifier` returns true in non-strict mode (but doesn't actually delete).
   * - `delete literal` returns true.
   */
  private evaluateDelete(argument: ESTree.Expression): boolean {
    // delete obj.prop or delete obj[expr]
    if (argument.type === "MemberExpression") {
      const obj = this.evaluateNode(argument.object);
      if (obj === null || obj === undefined) {
        throw new InterpreterError(`Cannot delete property of ${obj}`);
      }
      const prop = argument.computed
        ? this.evaluateNode(argument.property)
        : (argument.property as ESTree.Identifier).name;
      // Block deletion on read-only proxied globals
      if (typeof obj === "object" && obj !== null) {
        return delete obj[prop];
      }
      return true;
    }

    // delete identifier - in non-strict mode returns true but doesn't delete
    if (argument.type === "Identifier") {
      return true;
    }

    // delete on literals or other expressions returns true
    return true;
  }

  private evaluateUpdateExpression(node: ESTree.UpdateExpression): any {
    if (!this.isFeatureEnabled("UpdateExpression")) {
      throw new InterpreterError("UpdateExpression is not enabled");
    }

    // UpdateExpression handles ++ and -- operators (both prefix and postfix)
    if (node.argument.type === "Identifier") {
      const name = (node.argument as ESTree.Identifier).name;
      const currentValue = this.environment.get(name);

      const [newValue, returnValue] = this.applyUpdateOperator(
        node.operator,
        currentValue,
        node.prefix,
      );

      this.environment.set(name, newValue);
      return returnValue;
    }

    if (node.argument.type === "MemberExpression") {
      const memberExpr = node.argument as ESTree.MemberExpression;
      const object = this.evaluateNode(memberExpr.object);

      if (Array.isArray(object)) {
        const property = memberExpr.computed
          ? this.evaluateNode(memberExpr.property as ESTree.Expression)
          : (memberExpr.property as ESTree.Identifier).name;
        const currentValue = this.accessArrayProperty(object, property);
        const [newValue, returnValue] = this.applyUpdateOperator(
          node.operator,
          currentValue,
          node.prefix,
        );
        this.assignArrayProperty(object, property, newValue);
        return returnValue;
      }

      const property = memberExpr.computed
        ? this.evaluateComputedPropertyKey(memberExpr.property as ESTree.Expression)
        : (memberExpr.property as ESTree.Identifier).name;
      if (memberExpr.computed) {
        this.validateDynamicPropertyKey(property);
      }
      const instanceClass = this.getInstanceClass(object);

      const currentValue =
        object instanceof ClassValue
          ? this.accessClassStaticMember(object, memberExpr)
          : instanceClass
            ? this.getInstanceProperty(
                object as Record<string | symbol, any>,
                instanceClass,
                property,
              )
            : object[property];

      const [newValue, returnValue] = this.applyUpdateOperator(
        node.operator,
        currentValue,
        node.prefix,
      );

      if (object instanceof ClassValue) {
        this.assignClassStaticMember(object, property, newValue);
        return returnValue;
      }
      if (instanceClass) {
        this.assignInstanceProperty(
          object as Record<string | symbol, any>,
          instanceClass,
          property,
          newValue,
        );
        return returnValue;
      }
      object[property] = newValue;
      return returnValue;
    }

    throw new InterpreterError(
      "Update expression must operate on an identifier or member expression",
    );
  }

  private evaluateLogicalExpression(node: ESTree.LogicalExpression): any {
    if (!this.isFeatureEnabled("LogicalOperators")) {
      throw new InterpreterError("LogicalOperators is not enabled");
    }
    if (node.operator === "??" && !this.isFeatureEnabled("NullishCoalescing")) {
      throw new InterpreterError("NullishCoalescing is not enabled");
    }

    const left = this.evaluateNode(node.left);
    if (isControlFlowKind(left, "yield")) return left;

    switch (node.operator) {
      case "&&":
        // Short-circuit evaluation: if left is falsy, return left without evaluating right
        // This matches JavaScript semantics where && returns the first falsy value or the last value
        if (!left) return left;
        return this.evaluateNode(node.right);

      case "||":
        // Short-circuit evaluation: if left is truthy, return left without evaluating right
        // This matches JavaScript semantics where || returns the first truthy value or the last value
        if (left) return left;
        return this.evaluateNode(node.right);

      case "??":
        // Nullish coalescing: return right only if left is null or undefined
        if (left !== null && left !== undefined) return left;
        return this.evaluateNode(node.right);

      default:
        throw new InterpreterError(`Unsupported logical operator: ${node.operator}`);
    }
  }

  private evaluateConditionalExpression(node: ESTree.ConditionalExpression): any {
    if (!this.isFeatureEnabled("ConditionalExpression")) {
      throw new InterpreterError("ConditionalExpression is not enabled");
    }

    // Evaluate the test condition
    const testValue = this.evaluateNode(node.test);
    if (isControlFlowKind(testValue, "yield")) return testValue;

    // Return consequent if truthy, alternate if falsy
    if (testValue) {
      return this.evaluateNode(node.consequent);
    } else {
      return this.evaluateNode(node.alternate);
    }
  }

  private evaluateAssignmentExpression(node: ESTree.AssignmentExpression): any {
    // Handle logical assignment operators (||=, &&=, ??=) with short-circuit evaluation
    if (node.operator === "||=" || node.operator === "&&=" || node.operator === "??=") {
      if (!this.isFeatureEnabled("LogicalAssignment")) {
        throw new InterpreterError("LogicalAssignment is not enabled");
      }
      if (node.operator === "??=" && !this.isFeatureEnabled("NullishCoalescing")) {
        throw new InterpreterError("NullishCoalescing is not enabled");
      }
      return this.evaluateLogicalAssignment(node);
    }

    // Handle compound assignment operators (+=, -=, *=, etc.)
    if (node.operator !== "=") {
      return this.evaluateCompoundAssignment(node);
    }

    const value = this.evaluateNode(node.right);

    // Handle destructuring assignments
    if (node.left.type === "ArrayPattern" || node.left.type === "ObjectPattern") {
      this.destructurePattern(node.left, value, false);
      return value;
    }

    // Handle member expression assignment: arr[index] = value or obj.prop = value
    if (node.left.type === "MemberExpression") {
      const memberExpr = node.left as ESTree.MemberExpression;

      if (memberExpr.object.type === "Super") {
        return this.assignSuperMember(memberExpr, value);
      }

      const object = this.evaluateNode(memberExpr.object);

      // Block property assignment on host functions
      if (object instanceof HostFunctionValue) {
        throw new InterpreterError("Cannot assign properties on host functions");
      }
      this.ensureNoInternalObjectMutation(object);

      // Handle private field assignment: this.#field = value
      if (memberExpr.property.type === "PrivateIdentifier") {
        if (!this.isFeatureEnabled("PrivateFields")) {
          throw new InterpreterError("PrivateFields is not enabled");
        }
        return this.assignPrivateField(
          object,
          (memberExpr.property as ESTree.PrivateIdentifier).name,
          value,
        );
      }

      if (memberExpr.computed) {
        // Computed property: arr[index] = value or obj["key"] = value
        const rawProperty = this.evaluateNode(memberExpr.property as ESTree.Expression);
        if (Array.isArray(object)) {
          return this.assignArrayProperty(object, rawProperty, value);
        }

        const property = this.toPropertyKey(rawProperty);
        const instanceClass = this.getInstanceClass(object);
        if (typeof property === "symbol") {
          this.validateSymbolProperty(property);
          if (object instanceof ClassValue) {
            return this.assignClassStaticMember(object, property, value);
          }
          if (instanceClass) {
            return this.assignInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
              value,
            );
          }
          if (typeof object === "object" && object !== null) {
            object[property] = value;
            return value;
          }
          throw new InterpreterError("Assignment target is not an array or object");
        }

        if (object instanceof ClassValue) {
          const propName = String(property);
          return this.assignClassStaticMember(object, propName, value);
        } else if (instanceClass) {
          const propName = String(property);
          validatePropertyName(propName);
          return this.assignInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            propName,
            value,
          );
        } else if (typeof object === "object" && object !== null) {
          // Object computed property assignment: obj["key"] = value or obj[expr] = value
          const propName = String(property);
          validatePropertyName(propName); // Security: prevent prototype pollution
          object[propName] = value;
          return value;
        } else {
          throw new InterpreterError("Assignment target is not an array or object");
        }
      } else {
        // Dot notation: obj.prop = value
        if (memberExpr.property.type !== "Identifier") {
          throw new InterpreterError("Invalid property access");
        }

        const property = (memberExpr.property as ESTree.Identifier).name;
        validatePropertyName(property); // Security: prevent prototype pollution

        if (object instanceof ClassValue) {
          return this.assignClassStaticMember(object, property, value);
        }

        const instanceClass = this.getInstanceClass(object);
        if (instanceClass) {
          return this.assignInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            property,
            value,
          );
        }

        if (Array.isArray(object)) {
          return this.assignArrayProperty(object, property, value);
        }

        if (typeof object === "object" && object !== null) {
          object[property] = value;
          return value;
        } else {
          throw new InterpreterError("Cannot assign property to non-object");
        }
      }
    }

    // Handle variable assignment
    if (node.left.type !== "Identifier") {
      throw new InterpreterError("Invalid assignment target");
    }

    this.environment.set((node.left as ESTree.Identifier).name, value);
    return value;
  }

  /**
   * Evaluates logical assignment operators: ||=, &&=, ??=
   * These operators have short-circuit behavior - they only assign if the condition is met.
   * - x ||= y: assigns y to x only if x is falsy
   * - x &&= y: assigns y to x only if x is truthy
   * - x ??= y: assigns y to x only if x is null or undefined
   */
  private evaluateLogicalAssignment(node: ESTree.AssignmentExpression): any {
    // Get the current value of the left-hand side
    let currentValue: any;

    if (node.left.type === "Identifier") {
      currentValue = this.environment.get((node.left as ESTree.Identifier).name);
    } else if (node.left.type === "MemberExpression") {
      const memberExpr = node.left as ESTree.MemberExpression;
      const object =
        memberExpr.object.type === "Super"
          ? this.evaluateSuperMemberAccess(memberExpr)
          : this.evaluateNode(memberExpr.object);

      if (memberExpr.object.type === "Super") {
        currentValue = object;
      } else if (memberExpr.property.type === "PrivateIdentifier") {
        if (!this.isFeatureEnabled("PrivateFields")) {
          throw new InterpreterError("PrivateFields is not enabled");
        }
        currentValue = this.accessPrivateField(
          object,
          (memberExpr.property as ESTree.PrivateIdentifier).name,
        );
      } else if (object instanceof ClassValue) {
        currentValue = this.accessClassStaticMember(object, memberExpr);
      } else {
        const instanceClass = this.getInstanceClass(object);
        if (instanceClass) {
          if (memberExpr.computed) {
            const property = this.evaluateComputedPropertyKey(
              memberExpr.property as ESTree.Expression,
            );
            this.validateDynamicPropertyKey(property);
            currentValue = this.getInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
            );
          } else {
            if (memberExpr.property.type !== "Identifier") {
              throw new InterpreterError("Invalid property access");
            }
            const property = (memberExpr.property as ESTree.Identifier).name;
            validatePropertyName(property);
            currentValue = this.getInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
            );
          }
        } else {
          if (object instanceof HostFunctionValue) {
            throw new InterpreterError("Cannot access properties on host functions");
          }
          this.ensureNoInternalObjectAccess(object);

          if (memberExpr.computed) {
            const property = this.evaluateNode(memberExpr.property);
            if (typeof property === "symbol") {
              this.validateSymbolProperty(property);
              if (typeof object === "object" && object !== null) {
                this.ensureNoPrototypeAccessForSymbol(object, property);
                currentValue = object[property];
              } else {
                throw new InterpreterError("Invalid property access");
              }
            } else {
              if (Array.isArray(object)) {
                currentValue = this.accessArrayProperty(object, property);
              } else {
                const propName = String(property);
                if (
                  typeof object === "object" &&
                  (!this.shouldSkipPropertyValidation(object) ||
                    this.shouldForcePropertyValidation(propName))
                ) {
                  validatePropertyName(propName);
                }
                if (typeof object === "object") {
                  this.ensureNoPrototypeAccess(object, propName);
                }
                currentValue = object[propName];
              }
            }
          } else {
            if (memberExpr.property.type !== "Identifier") {
              throw new InterpreterError("Invalid property access");
            }
            const property = (memberExpr.property as ESTree.Identifier).name;
            if (
              !this.shouldSkipPropertyValidation(object) ||
              this.shouldForcePropertyValidation(property)
            ) {
              validatePropertyName(property);
            }
            if (typeof object === "object") {
              this.ensureNoPrototypeAccess(object, property);
            }
            currentValue = object[property];
          }
        }
      }
    } else {
      throw new InterpreterError("Invalid logical assignment target");
    }

    // Check if we should assign based on the operator and current value
    let shouldAssign: boolean;
    switch (node.operator) {
      case "||=":
        // Only assign if current value is falsy
        shouldAssign = !currentValue;
        break;
      case "&&=":
        // Only assign if current value is truthy
        shouldAssign = !!currentValue;
        break;
      case "??=":
        // Only assign if current value is null or undefined
        shouldAssign = currentValue === null || currentValue === undefined;
        break;
      default:
        throw new InterpreterError(`Unsupported logical assignment operator: ${node.operator}`);
    }

    // Short-circuit: if we shouldn't assign, return the current value without evaluating right
    if (!shouldAssign) {
      return currentValue;
    }

    // Evaluate the right-hand side and assign
    const newValue = this.evaluateNode(node.right);

    if (node.left.type === "Identifier") {
      this.environment.set((node.left as ESTree.Identifier).name, newValue);
    } else if (node.left.type === "MemberExpression") {
      const memberExpr = node.left as ESTree.MemberExpression;
      if (memberExpr.object.type === "Super") {
        return this.assignSuperMember(memberExpr, newValue);
      }

      const object = this.evaluateNode(memberExpr.object);

      if (object instanceof HostFunctionValue) {
        throw new InterpreterError("Cannot assign properties on host functions");
      }
      this.ensureNoInternalObjectMutation(object);

      if (memberExpr.property.type === "PrivateIdentifier") {
        if (!this.isFeatureEnabled("PrivateFields")) {
          throw new InterpreterError("PrivateFields is not enabled");
        }
        return this.assignPrivateField(
          object,
          (memberExpr.property as ESTree.PrivateIdentifier).name,
          newValue,
        );
      }

      if (memberExpr.computed) {
        const rawProperty = this.evaluateNode(memberExpr.property as ESTree.Expression);
        if (Array.isArray(object)) {
          return this.assignArrayProperty(object, rawProperty, newValue);
        }

        const property = this.toPropertyKey(rawProperty);
        if (typeof property === "symbol") {
          this.validateSymbolProperty(property);
          if (object instanceof ClassValue) {
            return this.assignClassStaticMember(object, property, newValue);
          }
          const instanceClass = this.getInstanceClass(object);
          if (instanceClass) {
            return this.assignInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
              newValue,
            );
          }
          if (typeof object === "object" && object !== null) {
            object[property] = newValue;
          }
          return newValue;
        }
        if (object instanceof ClassValue) {
          const propName = String(property);
          return this.assignClassStaticMember(object, propName, newValue);
        } else {
          const instanceClass = this.getInstanceClass(object);
          if (instanceClass) {
            const propName = String(property);
            validatePropertyName(propName);
            return this.assignInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              propName,
              newValue,
            );
          } else if (typeof object === "object" && object !== null) {
            const propName = String(property);
            validatePropertyName(propName);
            object[propName] = newValue;
          }
        }
      } else {
        const property = (memberExpr.property as ESTree.Identifier).name;
        validatePropertyName(property);
        if (object instanceof ClassValue) {
          return this.assignClassStaticMember(object, property, newValue);
        }
        const instanceClass = this.getInstanceClass(object);
        if (instanceClass) {
          return this.assignInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            property,
            newValue,
          );
        }
        if (Array.isArray(object)) {
          return this.assignArrayProperty(object, property, newValue);
        }
        object[property] = newValue;
      }
    }

    return newValue;
  }

  /**
   * Evaluates compound assignment operators: +=, -=, *=, /=, %=, **=, <<=, >>=, >>>=, &=, |=, ^=
   * These operators read the current value, apply the operation, and assign the result.
   */
  private evaluateCompoundAssignment(node: ESTree.AssignmentExpression): any {
    if (node.operator === "**=" && !this.isFeatureEnabled("ExponentiationOperator")) {
      throw new InterpreterError("ExponentiationOperator is not enabled");
    }

    const rightValue = this.evaluateNode(node.right);

    // Get the current value and compute the new value
    const computeNewValue = (currentValue: any): any => {
      switch (node.operator) {
        case "+=":
          return currentValue + rightValue;
        case "-=":
          return currentValue - rightValue;
        case "*=":
          return currentValue * rightValue;
        case "/=":
          return this.applyBinaryOperator("/", currentValue, rightValue);
        case "%=":
          return this.applyBinaryOperator("%", currentValue, rightValue);
        case "**=":
          return currentValue ** rightValue;
        case "<<=":
          return currentValue << rightValue;
        case ">>=":
          return currentValue >> rightValue;
        case ">>>=":
          return currentValue >>> rightValue;
        case "&=":
          return currentValue & rightValue;
        case "|=":
          return currentValue | rightValue;
        case "^=":
          return currentValue ^ rightValue;
        default:
          throw new InterpreterError(`Unsupported assignment operator: ${node.operator}`);
      }
    };

    // Handle identifier assignment: x += 1
    if (node.left.type === "Identifier") {
      const name = (node.left as ESTree.Identifier).name;
      const currentValue = this.environment.get(name);
      const newValue = computeNewValue(currentValue);
      this.environment.set(name, newValue);
      return newValue;
    }

    // Handle member expression assignment: obj.prop += 1 or arr[i] += 1
    if (node.left.type === "MemberExpression") {
      const memberExpr = node.left as ESTree.MemberExpression;

      // Handle super member assignment
      if (memberExpr.object.type === "Super") {
        const currentValue = this.evaluateSuperMemberAccess(memberExpr);
        const newValue = computeNewValue(currentValue);
        return this.assignSuperMember(memberExpr, newValue);
      }

      const object = this.evaluateNode(memberExpr.object);

      if (object instanceof HostFunctionValue) {
        throw new InterpreterError("Cannot assign properties on host functions");
      }
      this.ensureNoInternalObjectMutation(object);

      // Handle private field: this.#field += 1
      if (memberExpr.property.type === "PrivateIdentifier") {
        if (!this.isFeatureEnabled("PrivateFields")) {
          throw new InterpreterError("PrivateFields is not enabled");
        }
        const fieldName = (memberExpr.property as ESTree.PrivateIdentifier).name;
        const currentValue = this.accessPrivateField(object, fieldName);
        const newValue = computeNewValue(currentValue);
        return this.assignPrivateField(object, fieldName, newValue);
      }

      if (memberExpr.computed) {
        // Computed property: arr[i] += 1 or obj["key"] += 1
        const rawProperty = this.evaluateNode(memberExpr.property as ESTree.Expression);

        if (Array.isArray(object)) {
          return this.updateArrayProperty(object, rawProperty, computeNewValue);
        }

        const property = this.toPropertyKey(rawProperty);

        if (typeof property === "symbol") {
          this.validateSymbolProperty(property);
          if (object instanceof ClassValue) {
            const currentValue = this.accessClassStaticMember(object, memberExpr);
            const newValue = computeNewValue(currentValue);
            return this.assignClassStaticMember(object, property, newValue);
          }
          const instanceClass = this.getInstanceClass(object);
          if (instanceClass) {
            const currentValue = this.getInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
            );
            const newValue = computeNewValue(currentValue);
            return this.assignInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
              newValue,
            );
          }
          if (typeof object === "object" && object !== null) {
            const currentValue = object[property];
            const newValue = computeNewValue(currentValue);
            object[property] = newValue;
            return newValue;
          }
          throw new InterpreterError("Invalid assignment target");
        }

        if (object instanceof ClassValue) {
          const propName = String(property);
          const currentValue = this.accessClassStaticMember(object, memberExpr);
          const newValue = computeNewValue(currentValue);
          return this.assignClassStaticMember(object, propName, newValue);
        }

        const instanceClass = this.getInstanceClass(object);
        if (instanceClass) {
          const propName = String(property);
          validatePropertyName(propName);
          const currentValue = this.getInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            propName,
          );
          const newValue = computeNewValue(currentValue);
          return this.assignInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            propName,
            newValue,
          );
        }

        // Regular object
        const propName = String(property);
        validatePropertyName(propName);
        const currentValue = object[propName];
        const newValue = computeNewValue(currentValue);
        object[propName] = newValue;
        return newValue;
      } else {
        // Non-computed property: obj.prop += 1
        if (memberExpr.property.type !== "Identifier") {
          throw new InterpreterError("Invalid property access");
        }
        const property = (memberExpr.property as ESTree.Identifier).name;
        validatePropertyName(property);

        if (object instanceof ClassValue) {
          const currentValue = this.accessClassStaticMember(object, memberExpr);
          const newValue = computeNewValue(currentValue);
          return this.assignClassStaticMember(object, property, newValue);
        }

        const instanceClass = this.getInstanceClass(object);
        if (instanceClass) {
          const currentValue = this.getInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            property,
          );
          const newValue = computeNewValue(currentValue);
          return this.assignInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            property,
            newValue,
          );
        }

        if (Array.isArray(object)) {
          return this.updateArrayProperty(object, property, computeNewValue);
        }

        const currentValue = object[property];
        const newValue = computeNewValue(currentValue);
        object[property] = newValue;
        return newValue;
      }
    }

    throw new InterpreterError("Invalid compound assignment target");
  }

  private evaluateVariableDeclaration(node: ESTree.VariableDeclaration): any {
    const kind = node.kind as "let" | "const" | "var";

    // Check feature enablement based on declaration kind
    if ((kind === "let" || kind === "const") && !this.isFeatureEnabled("LetConst")) {
      throw new InterpreterError("LetConst is not enabled");
    }
    if (!this.isFeatureEnabled("VariableDeclarations")) {
      throw new InterpreterError("VariableDeclarations is not enabled");
    }

    this.validateVariableDeclarationKind(kind);

    let lastValue: any = undefined;

    for (const declarator of node.declarations) {
      // Handle destructuring patterns
      if (declarator.id.type === "ArrayPattern" || declarator.id.type === "ObjectPattern") {
        // Destructuring declaration
        if (declarator.init === null) {
          throw new InterpreterError("Destructuring declaration must have an initializer");
        }

        const value = this.evaluateNode(declarator.init);
        this.destructurePattern(declarator.id, value, true, kind);
        lastValue = value;
        continue;
      }

      // Handle simple identifier
      if (declarator.id.type !== "Identifier") {
        throw new InterpreterError(`Unsupported declaration pattern: ${declarator.id.type}`);
      }

      const name = (declarator.id as ESTree.Identifier).name;

      if (kind === "var" && declarator.init === null) {
        this.environment.hoistVarBinding(name);
        lastValue = undefined;
        continue;
      }

      // When resuming from a yield, skip variables that have already been declared
      // (their values have already been assigned from the yield expression)
      if (this.isResumingFromYield && this.environment.has(name)) {
        // The variable was already declared in the first evaluation pass.
        // The yield expression already returned the received value which was assigned.
        // Just evaluate the init (which will return the received value) but don't redeclare.
        const value = declarator.init ? this.evaluateNode(declarator.init) : undefined;
        // Use forceSet to update even const variables during yield resumption
        this.environment.forceSet(name, value);
        lastValue = value;
        continue;
      }

      const value = declarator.init ? this.evaluateNode(declarator.init) : undefined;

      this.validateConstInitializer(declarator, kind);

      this.environment.declare(name, value, kind);
      lastValue = value;
    }

    return lastValue;
  }

  private evaluateBlockStatement(node: ESTree.BlockStatement): any {
    // Create a new environment for block scope
    const previousEnvironment = this.environment;
    this.environment = new Environment(previousEnvironment);

    let result: any = undefined;

    try {
      this.hoistFunctionDeclarationsInScope(node.body);

      for (const statement of node.body) {
        if (statement.type === "FunctionDeclaration") {
          continue;
        }
        result = this.evaluateNode(statement);
        // If we hit a return/break/continue statement, propagate it up
        if (this.shouldPropagateControlFlow(result)) {
          return result;
        }
      }
    } finally {
      // Restore the previous environment
      this.environment = previousEnvironment;
    }

    return result;
  }

  private evaluateIfStatement(node: ESTree.IfStatement): any {
    if (!this.isFeatureEnabled("IfStatement")) {
      throw new InterpreterError("IfStatement is not enabled");
    }

    const condition = this.evaluateNode(node.test);

    if (condition) {
      return this.evaluateNode(node.consequent);
    } else if (node.alternate) {
      return this.evaluateNode(node.alternate);
    }

    return undefined;
  }

  private evaluateWhileStatement(node: ESTree.WhileStatement): any {
    if (!this.isFeatureEnabled("WhileStatement")) {
      throw new InterpreterError("WhileStatement is not enabled");
    }

    const myLabel = this.currentLoopLabel;
    this.currentLoopLabel = null;

    let result: any = undefined;
    let iterations = 0;

    while (this.evaluateNode(node.test)) {
      // Check execution limits at the start of each loop iteration
      this.checkExecutionLimits();
      this.checkLoopIterations(iterations++);

      result = this.evaluateNode(node.body);

      const controlFlow = this.handleLoopControlFlow(result, myLabel);
      if (controlFlow.shouldReturn) {
        this.currentLoopLabel = myLabel;
        return controlFlow.value;
      }
      if (isControlFlowKind(result, "continue")) {
        result = undefined;
      }
      // Continue to next iteration (for continue signal or normal result)
    }

    this.currentLoopLabel = myLabel;
    return result;
  }

  private evaluateDoWhileStatement(node: ESTree.DoWhileStatement): any {
    if (!this.isFeatureEnabled("DoWhileStatement")) {
      throw new InterpreterError("DoWhileStatement is not enabled");
    }

    const myLabel = this.currentLoopLabel;
    this.currentLoopLabel = null;

    let result: any = undefined;
    let iterations = 0;

    do {
      // Check execution limits at the start of each loop iteration
      this.checkExecutionLimits();
      this.checkLoopIterations(iterations++);

      result = this.evaluateNode(node.body);

      const controlFlow = this.handleLoopControlFlow(result, myLabel);
      if (controlFlow.shouldReturn) {
        this.currentLoopLabel = myLabel;
        return controlFlow.value;
      }
      if (isControlFlowKind(result, "continue")) {
        result = undefined;
      }
      // Continue to next iteration (for continue signal or normal result)
    } while (this.evaluateNode(node.test));

    this.currentLoopLabel = myLabel;
    return result;
  }

  private evaluateForStatement(node: ESTree.ForStatement): any {
    if (!this.isFeatureEnabled("ForStatement")) {
      throw new InterpreterError("ForStatement is not enabled");
    }

    // Save and clear the loop label (only labeled loops should have a label)
    const myLabel = this.currentLoopLabel;
    this.currentLoopLabel = null;

    // Create a new environment for the for loop scope
    const previousEnv = this.environment;
    this.environment = new Environment(previousEnv);

    try {
      // Evaluate the init expression (e.g., let i = 0)
      if (node.init) {
        this.evaluateNode(node.init);
      }

      let result: any = undefined;
      let iterations = 0;

      // Loop while test condition is true
      while (true) {
        // Check execution limits at the start of each loop iteration
        this.checkExecutionLimits();
        this.checkLoopIterations(iterations++);

        // Check test condition (e.g., i < 10)
        if (node.test) {
          const condition = this.evaluateNode(node.test);
          if (!condition) {
            break;
          }
        }

        // Execute loop body
        result = this.evaluateNode(node.body);

        // Check for return or break (before update for proper semantics)
        if (isControlFlowKind(result, "return")) {
          return result;
        }
        if (isControlFlowKind(result, "break")) {
          // Labeled break targeting this loop's label - consume
          if (result.label !== null && result.label === myLabel) {
            return undefined;
          }
          // Labeled break targeting a different label - propagate
          if (result.label !== null) {
            return result;
          }
          // Unlabeled break - consume
          return undefined;
        }
        // Labeled continue targeting a different label - propagate
        if (
          isControlFlowKind(result, "continue") &&
          result.label !== null &&
          result.label !== myLabel
        ) {
          return result;
        }
        if (isControlFlowKind(result, "continue")) {
          result = undefined;
        }

        // Execute update expression (e.g., i++)
        // Note: continue should execute update before next iteration
        if (node.update) {
          this.evaluateNode(node.update);
        }

        // Continue to next iteration (for continue signal or normal result)
      }

      return result;
    } finally {
      // Restore the previous environment
      this.environment = previousEnv;
      this.currentLoopLabel = myLabel;
    }
  }

  /**
   * Evaluate for...of loop: for (let item of array) { ... }
   *
   * Key implementation details:
   * - Creates new scope for the loop
   * - For let/const declarations, creates NEW scope for EACH iteration
   *   (this allows const loop variables - each iteration gets fresh binding)
   * - For existing variables (for (x of arr)), just assigns in each iteration
   * - Supports break, continue, and return
   */
  private evaluateForOfStatement(node: ESTree.ForOfStatement): any {
    if (!this.isFeatureEnabled("ForOfStatement")) {
      throw new InterpreterError("ForOfStatement is not enabled");
    }

    if (node.await) {
      throw new InterpreterError(
        "Cannot use for await...of in synchronous evaluate(). Use evaluateAsync() instead.",
      );
    }

    const myLabel = this.currentLoopLabel;
    this.currentLoopLabel = null;

    // Create a new environment for the for...of loop scope
    const previousEnv = this.environment;
    this.environment = new Environment(previousEnv);

    try {
      // Evaluate the iterable (right side)
      const iterableValue = this.evaluateNode(node.right);

      // Get an iterator from the value
      // Support: arrays, generators, and any object with [Symbol.iterator]
      const iterator = getSyncIterator(
        iterableValue,
        "for...of requires an iterable (array, generator, or object with [Symbol.iterator])",
      );

      // Extract variable information
      const { variableName, pattern, isDeclaration, variableKind } = extractForOfVariable(
        node.left,
      );

      let result: any = undefined;
      let iterations = 0;

      // Iterate using the iterator protocol
      while (true) {
        const iterResult = this.withImmediateExecutionLimitCheck(() => iterator.next());
        if (iterResult.done) {
          break;
        }
        // Check execution limits at the start of each loop iteration
        this.checkExecutionLimits();
        this.checkLoopIterations(iterations++);

        const currentValue = iterResult.value;

        if (isDeclaration) {
          // For declarations (let/const), create a NEW scope for EACH iteration
          // This is critical for two reasons:
          // 1. Allows const loop variables (each iteration gets a fresh immutable binding)
          // 2. Matches JavaScript semantics where closures capture per-iteration bindings
          //    Example: for (let i of [1,2,3]) { setTimeout(() => console.log(i)) }
          //    Each closure sees its own i, not the final value
          const iterEnv = this.environment;
          this.environment = new Environment(iterEnv);

          // Declare the variable(s) with the current element
          if (pattern) {
            this.destructurePattern(pattern, currentValue, true, variableKind);
          } else {
            this.environment.declare(variableName!, currentValue, variableKind!);
          }

          // Execute loop body
          result = this.evaluateNode(node.body);

          // Restore environment after iteration
          this.environment = iterEnv;
        } else {
          // For existing variables (for (x of arr)), just reassign in the current scope
          // No new scope needed since we're updating an existing variable
          if (pattern) {
            this.destructurePattern(pattern, currentValue, false);
          } else {
            this.environment.set(variableName!, currentValue);
          }

          // Execute loop body
          result = this.evaluateNode(node.body);
        }

        // Handle control flow
        if (isControlFlowKind(result, "break")) {
          // Call iterator.return() to allow cleanup (e.g., finally blocks in generators)
          if (typeof iterator.return === "function") {
            this.withImmediateExecutionLimitCheck(() => iterator.return!());
          }
          // Labeled break targeting a different label - propagate
          if (result.label !== null && result.label !== myLabel) {
            return result;
          }
          return undefined;
        }
        if (isControlFlowKind(result, "return")) {
          // Call iterator.return() to allow cleanup
          if (typeof iterator.return === "function") {
            this.withImmediateExecutionLimitCheck(() => iterator.return!());
          }
          return result;
        }
        // Labeled continue targeting a different label - propagate
        if (
          isControlFlowKind(result, "continue") &&
          result.label !== null &&
          result.label !== myLabel
        ) {
          if (typeof iterator.return === "function") {
            this.withImmediateExecutionLimitCheck(() => iterator.return!());
          }
          return result;
        }
        if (isControlFlowKind(result, "continue")) {
          result = undefined;
        }
        // continue signal (unlabeled or targeting this loop) just continues to the next iteration
      }

      return result;
    } finally {
      // Restore the previous environment
      this.environment = previousEnv;
      this.currentLoopLabel = myLabel;
    }
  }

  /**
   * Evaluate for...in statement: for (let key in obj) { ... }
   * Iterates over enumerable property names of an object
   */
  private evaluateForInStatement(node: ESTree.ForInStatement): any {
    if (!this.isFeatureEnabled("ForInStatement")) {
      throw new InterpreterError("ForInStatement is not enabled");
    }

    const myLabel = this.currentLoopLabel;
    this.currentLoopLabel = null;

    // Create a new environment for the for...in loop scope
    const previousEnv = this.environment;
    this.environment = new Environment(previousEnv);

    try {
      // Evaluate the object (right side)
      const obj = toForInObject(this.evaluateNode(node.right));

      // Extract variable information
      const { variableName, isDeclaration, variableKind } = extractForInVariable(node.left);

      let result: any = undefined;
      let iterations = 0;

      const keys = enumerateForInKeys(obj);

      for (const key of keys) {
        // Check execution limits at the start of each loop iteration
        this.checkExecutionLimits();
        this.checkLoopIterations(iterations++);

        if (isDeclaration) {
          // For declarations (let/const), create a NEW scope for EACH iteration
          const iterEnv = this.environment;
          this.environment = new Environment(iterEnv);

          // Declare the variable with the current key
          this.environment.declare(variableName, key, variableKind!);

          // Execute loop body
          result = this.evaluateNode(node.body);

          // Restore environment after iteration
          this.environment = iterEnv;
        } else {
          // For existing variables, just assign in the current scope
          this.environment.set(variableName, key);

          // Execute loop body
          result = this.evaluateNode(node.body);
        }

        // Handle control flow
        const controlFlow = this.handleLoopControlFlow(result, myLabel);
        if (controlFlow.shouldReturn) {
          return controlFlow.value;
        }
        if (isControlFlowKind(result, "continue")) {
          result = undefined;
        }
      }

      return result;
    } finally {
      // Restore the previous environment
      this.environment = previousEnv;
      this.currentLoopLabel = myLabel;
    }
  }

  /**
   * Evaluate switch statement: switch (expr) { case val: ...; break; default: ...; }
   *
   * Key implementation details:
   * - Evaluates discriminant once
   * - Uses strict equality (===) for case matching
   * - Supports fall-through (no break = continue to next case)
   * - Default case can be anywhere (doesn't have to be last)
   * - Break exits the entire switch
   * - Return propagates out of switch
   */
  private evaluateSwitchStatement(node: ESTree.SwitchStatement): any {
    if (!this.isFeatureEnabled("SwitchStatement")) {
      throw new InterpreterError("SwitchStatement is not enabled");
    }

    this.hoistFunctionDeclarationsInSwitchCases(node.cases);

    // Evaluate the discriminant (the expression being switched on)
    const discriminant = this.evaluateNode(node.discriminant);

    let matched = false; // Track if we've matched a case (enables fall-through behavior)
    let result: any = undefined;

    // Iterate through all cases in order
    for (const switchCase of node.cases) {
      // Check if this case matches (or if we're falling through from a previous match)
      if (!matched) {
        if (switchCase.test === null) {
          // Default case - always matches (can appear anywhere, not just at the end)
          matched = true;
        } else {
          // Regular case - check if discriminant === test value (uses strict equality)
          const testValue = this.evaluateNode(switchCase.test);
          if (discriminant === testValue) {
            matched = true;
          }
        }
      }

      // If matched (either this case or falling through), execute consequent statements
      if (matched) {
        for (const statement of switchCase.consequent) {
          if (statement.type === "FunctionDeclaration") {
            continue;
          }
          result = this.evaluateNode(statement);

          // If we hit a return statement, propagate it up
          if (isControlFlowKind(result, "return")) {
            return result;
          }

          // If we hit a break statement, exit the switch immediately
          if (isControlFlowKind(result, "break")) {
            return undefined;
          }

          // Continue is not valid in switch (only in loops)
          if (isControlFlowKind(result, "continue")) {
            throw new InterpreterError("Illegal continue statement");
          }
        }
        // After executing this case's statements, continue to next case (fall-through)
        // This is JavaScript's default behavior - break is needed to prevent fall-through
      }
    }

    return result;
  }

  private evaluateFunctionDeclaration(node: ESTree.FunctionDeclaration): any {
    if (!this.isFeatureEnabled("FunctionDeclarations")) {
      throw new InterpreterError("FunctionDeclarations is not enabled");
    }

    if (node.async && !this.isFeatureEnabled("AsyncAwait")) {
      throw new InterpreterError("AsyncAwait is not enabled");
    }
    if (node.generator) {
      if (node.async) {
        if (!this.isFeatureEnabled("AsyncGenerators")) {
          throw new InterpreterError("AsyncGenerators is not enabled");
        }
      } else if (!this.isFeatureEnabled("Generators")) {
        throw new InterpreterError("Generators is not enabled");
      }
    }

    if (!node.id) {
      throw new InterpreterError("Function declaration must have a name");
    }

    if (!node.body) {
      throw new InterpreterError("Function must have a body");
    }

    const name = node.id.name;
    const { params, restParamIndex, defaultValues, destructuredParams } = this.parseFunctionParams(
      node.params,
    );

    if (node.body.type !== "BlockStatement") {
      throw new InterpreterError("Function body must be a block statement");
    }

    // Capture the current environment as the closure
    const func = new FunctionValue(
      params,
      node.body as ESTree.BlockStatement,
      this.environment,
      node.async || false,
      restParamIndex,
      node.generator || false,
      defaultValues,
      null,
      false,
      destructuredParams,
    );

    // Declare the function in the current environment
    this.environment.declareFunctionDeclaration(name, func);

    return undefined;
  }

  private evaluateFunctionExpression(node: ESTree.FunctionExpression): any {
    if (!this.isFeatureEnabled("FunctionExpressions")) {
      throw new InterpreterError("FunctionExpressions is not enabled");
    }

    if (node.async && !this.isFeatureEnabled("AsyncAwait")) {
      throw new InterpreterError("AsyncAwait is not enabled");
    }
    if (node.generator) {
      if (node.async) {
        if (!this.isFeatureEnabled("AsyncGenerators")) {
          throw new InterpreterError("AsyncGenerators is not enabled");
        }
      } else if (!this.isFeatureEnabled("Generators")) {
        throw new InterpreterError("Generators is not enabled");
      }
    }

    if (!node.body) {
      throw new InterpreterError("Function must have a body");
    }

    const { params, restParamIndex, defaultValues, destructuredParams } = this.parseFunctionParams(
      node.params,
    );

    if (node.body.type !== "BlockStatement") {
      throw new InterpreterError("Function body must be a block statement");
    }

    // Capture the current environment as the closure
    // Return the function value directly (no declaration)
    return new FunctionValue(
      params,
      node.body as ESTree.BlockStatement,
      this.environment,
      node.async || false,
      restParamIndex,
      node.generator || false,
      defaultValues,
      null,
      false,
      destructuredParams,
    );
  }

  private evaluateArrowFunctionExpression(node: ESTree.ArrowFunctionExpression): any {
    if (!this.isFeatureEnabled("ArrowFunctions")) {
      throw new InterpreterError("ArrowFunctions is not enabled");
    }

    if (node.async && !this.isFeatureEnabled("AsyncAwait")) {
      throw new InterpreterError("AsyncAwait is not enabled");
    }
    if (node.generator) {
      throw new InterpreterError("Arrow functions cannot be generators");
    }

    const { params, restParamIndex, defaultValues, destructuredParams } = this.parseFunctionParams(
      node.params,
    );

    // Arrow functions can have expression body or block body
    let body: ESTree.BlockStatement;

    if (node.body.type === "BlockStatement") {
      // Block body: (x) => { return x * 2; }
      body = node.body as ESTree.BlockStatement;
    } else {
      // Expression body: (x) => x * 2
      // Wrap the expression in a block with implicit return
      body = {
        type: "BlockStatement",
        body: [
          {
            type: "ReturnStatement",
            argument: node.body,
          } as ESTree.ReturnStatement,
        ],
      } as ESTree.BlockStatement;
    }

    // Capture the current environment as the closure
    const func = new FunctionValue(
      params,
      body,
      this.environment,
      node.async || false,
      restParamIndex,
      false, // arrow functions are not generators
      defaultValues,
      null,
      false,
      destructuredParams,
      true,
      this.environment.getThis(),
    );

    return func;
  }

  private evaluateReturnStatement(node: ESTree.ReturnStatement): any {
    if (!this.isFeatureEnabled("ReturnStatement")) {
      throw new InterpreterError("ReturnStatement is not enabled");
    }

    const value = node.argument ? this.evaluateNode(node.argument) : undefined;
    return new ControlFlowSignal("return", value);
  }

  private evaluateLabeledStatement(node: ESTree.LabeledStatement): any {
    const labelName = node.label.name;
    const body = node.body;

    // For labeled loops, we need to handle labeled continue by re-entering the loop
    if (this.isLoopStatement(body)) {
      return this.evaluateLabeledLoop(labelName, body);
    }

    const result = this.evaluateNode(body);
    // If break targets this label, consume it
    if (isControlFlowKind(result, "break") && result.label === labelName) {
      return undefined;
    }
    return result;
  }

  private async evaluateLabeledStatementAsync(node: ESTree.LabeledStatement): Promise<any> {
    const labelName = node.label.name;
    const body = node.body;

    // For labeled loops, we need to handle labeled continue by re-entering the loop
    if (this.isLoopStatement(body)) {
      return await this.evaluateLabeledLoopAsync(labelName, body);
    }

    const result = await this.evaluateNodeAsync(body);
    // If break targets this label, consume it
    if (isControlFlowKind(result, "break") && result.label === labelName) {
      return undefined;
    }
    return result;
  }

  private isLoopStatement(node: ESTree.Statement): boolean {
    return (
      node.type === "WhileStatement" ||
      node.type === "DoWhileStatement" ||
      node.type === "ForStatement" ||
      node.type === "ForOfStatement" ||
      node.type === "ForInStatement"
    );
  }

  private evaluateLabeledLoop(label: string, body: ESTree.Statement): any {
    const previousLabel = this.currentLoopLabel;
    this.currentLoopLabel = label;
    try {
      const result = this.evaluateNode(body);
      if (isControlFlowKind(result, "break") && result.label === label) {
        return undefined;
      }
      return result;
    } finally {
      this.currentLoopLabel = previousLabel;
    }
  }

  private async evaluateLabeledLoopAsync(label: string, body: ESTree.Statement): Promise<any> {
    const previousLabel = this.currentLoopLabel;
    this.currentLoopLabel = label;
    try {
      const result = await this.evaluateNodeAsync(body);
      if (isControlFlowKind(result, "break") && result.label === label) {
        return undefined;
      }
      return result;
    } finally {
      this.currentLoopLabel = previousLabel;
    }
  }

  private evaluateBreakStatement(node: ESTree.BreakStatement): any {
    if (!this.isFeatureEnabled("BreakStatement")) {
      throw new InterpreterError("BreakStatement is not enabled");
    }

    return new ControlFlowSignal("break", undefined, node.label?.name ?? null);
  }

  private evaluateContinueStatement(node: ESTree.ContinueStatement): any {
    if (!this.isFeatureEnabled("ContinueStatement")) {
      throw new InterpreterError("ContinueStatement is not enabled");
    }

    return new ControlFlowSignal("continue", undefined, node.label?.name ?? null);
  }

  /**
   * Evaluate throw statement: throw expression
   * Throws an InterpreterError with the evaluated expression
   */
  private evaluateThrowStatement(node: ESTree.ThrowStatement): any {
    if (!this.isFeatureEnabled("ThrowStatement")) {
      throw new InterpreterError("ThrowStatement is not enabled");
    }

    const value = this.evaluateNode(node.argument);
    const error = new InterpreterError(`Uncaught ${String(value)}`);
    error.thrownValue = value;
    throw error;
  }

  /**
   * Evaluate try/catch/finally statement
   * Handles exception flow with proper cleanup
   */
  private evaluateTryStatement(node: ESTree.TryStatement): any {
    if (!this.isFeatureEnabled("TryCatchStatement")) {
      throw new InterpreterError("TryCatchStatement is not enabled");
    }

    let tryResult: any = undefined;
    let caughtError: any = null;
    let finallyHasOverride = false;
    let finallyOverrideValue: any = undefined;

    // Execute try block
    try {
      tryResult = this.evaluateBlockStatement(node.block);
    } catch (error) {
      caughtError = error;

      // If there's a catch clause, execute it
      if (node.handler) {
        // Create new scope for catch block
        const previousEnvironment = this.environment;
        this.environment = new Environment(previousEnvironment);

        try {
          // Bind error to catch parameter if provided
          if (node.handler.param) {
            if (node.handler.param.type === "Identifier") {
              this.environment.declare(node.handler.param.name, this.markSandboxHeld(error), "let");
            } else if (
              node.handler.param.type === "ObjectPattern" ||
              node.handler.param.type === "ArrayPattern"
            ) {
              // Use original thrown value for destructuring
              const value =
                error instanceof InterpreterError && "thrownValue" in error
                  ? error.thrownValue
                  : error;
              this.destructurePattern(node.handler.param, value, true, "let");
            }
          }

          // Execute catch block
          tryResult = this.evaluateBlockStatement(node.handler.body);
          caughtError = null; // Error was handled
        } finally {
          // Restore environment
          this.environment = previousEnvironment;
        }
      }
    } finally {
      // Always execute finally block if present
      if (node.finalizer) {
        const finallyResult = this.evaluateBlockStatement(node.finalizer);

        // If finally block has control flow (return/break/continue), it overrides try/catch
        if (this.shouldFinallyOverride(finallyResult)) {
          finallyHasOverride = true;
          finallyOverrideValue = finallyResult;
        }
      }
    }

    if (finallyHasOverride) {
      return finallyOverrideValue;
    }

    // Re-throw if error wasn't caught
    if (caughtError !== null) {
      throw caughtError;
    }

    return tryResult;
  }

  /**
   * Destructure a pattern and assign/declare variables
   * @param pattern - ArrayPattern or ObjectPattern node
   * @param value - The value to destructure from
   * @param declare - If true, declare new variables; if false, assign to existing
   * @param kind - Variable kind for declarations ("let" or "const")
   */
  // Public for GeneratorValue/AsyncGeneratorValue access. Internal use only.
  public destructurePattern(
    pattern: ESTree.ArrayPattern | ESTree.ObjectPattern,
    value: any,
    declare: boolean,
    kind?: "let" | "const" | "var",
  ): void {
    if (!this.isFeatureEnabled("Destructuring")) {
      throw new InterpreterError("Destructuring is not enabled");
    }

    if (pattern.type === "ArrayPattern") {
      this.destructureArrayPattern(pattern, value, declare, kind);
    } else if (pattern.type === "ObjectPattern") {
      this.destructureObjectPattern(pattern, value, declare, kind);
    }
  }

  /**
   * Destructure array pattern: [a, b, c]
   * Handles array destructuring in variable declarations and assignments
   * Examples: let [a, b] = [1, 2], [x, [y, z]] = [1, [2, 3]]
   */
  private destructureArrayPattern(
    pattern: ESTree.ArrayPattern,
    value: any,
    declare: boolean,
    kind?: "let" | "const" | "var",
  ): void {
    const iterator = this.arrayDestructuringIterator(value);

    // Process each element in the pattern
    for (let i = 0; i < pattern.elements.length; i++) {
      const element = pattern.elements[i];
      if (element === null || element === undefined) {
        // Hole in array pattern: let [a, , c] = [1, 2, 3] - skip this position
        this.nextArrayDestructuringValue(iterator);
        continue;
      }

      if (element.type === "Identifier") {
        // Simple identifier: a
        const elementValue = this.nextArrayDestructuringValue(iterator);
        this.bindDestructuredIdentifier(element.name, elementValue, declare, kind);
      } else if (element.type === "ArrayPattern" || element.type === "ObjectPattern") {
        // Nested destructuring: [a, [b, c]] or [a, {x, y}]
        // Recursively destructure the nested pattern
        const elementValue = this.nextArrayDestructuringValue(iterator);
        this.destructurePattern(element, elementValue, declare, kind);
      } else if (element.type === "RestElement") {
        // Rest element: [...rest] - collect remaining array elements
        const restName = this.getRestElementName(element);
        // Collect all remaining elements from current position
        const remainingValues = this.markSandboxContainer(
          this.remainingArrayDestructuringValues(iterator),
        );
        this.bindDestructuredIdentifier(restName, remainingValues, declare, kind);

        // Rest must be last element, so we break
        break;
      } else {
        // Must be AssignmentPattern (default value: a = 5)
        // TypeScript doesn't narrow this properly due to union type limitations
        // So we handle it as the else case with an assertion
        const elementValue = this.nextArrayDestructuringValue(iterator);
        this.handleAssignmentPattern(
          element as unknown as ESTree.AssignmentPattern,
          elementValue,
          declare,
          kind,
        );
      }
    }
  }

  /**
   * Destructure object pattern: {x, y}
   * Handles object destructuring in variable declarations and assignments
   * Examples: let {x, y} = obj, {a: newName, b = 5} = obj
   */
  private destructureObjectPattern(
    pattern: ESTree.ObjectPattern,
    value: any,
    declare: boolean,
    kind?: "let" | "const" | "var",
  ): void {
    const source = this.coerceObjectDestructuringSource(value);

    // Track which keys have been destructured (needed for rest)
    const destructuredKeys = new Set<string | symbol>();
    let restElement: ESTree.RestElement | null = null;

    // First pass: Process regular properties and track keys
    for (const property of pattern.properties) {
      if (property.type === "RestElement") {
        // Save rest element for later processing (must be processed after all other properties)
        restElement = property as ESTree.RestElement;
        continue;
      }

      if (property.type === "Property") {
        // Extract the key (property name in source object)
        let key: string | symbol;
        if (property.computed) {
          // Computed property: {[expr]: value} - evaluate the expression to get the key
          key = this.evaluateComputedPropertyKey(property.key as ESTree.Expression);
          this.validateDynamicPropertyKey(key);
        } else {
          // Static property: {x} or {x: newName} - key is an identifier
          key = (property.key as ESTree.Identifier).name;
        }

        // Track this key as destructured
        destructuredKeys.add(key);

        // Get the value from the source object (undefined if property doesn't exist)
        const propValue = source[key];

        // Extract the target (where to assign/declare the variable)
        const target = property.value;

        if (target.type === "Identifier") {
          // Simple: {x} or {x: newName}
          // In {x}, both key and target are "x"
          // In {x: newName}, key is "x" but target is "newName"
          this.bindDestructuredIdentifier(target.name, propValue, declare, kind);
        } else if (target.type === "AssignmentPattern") {
          // Default value: {x = 5} - use 5 if propValue is undefined
          this.handleAssignmentPattern(target, propValue, declare, kind);
        } else if (target.type === "ArrayPattern" || target.type === "ObjectPattern") {
          // Nested destructuring: {a: {b}} or {a: [x, y]}
          // Recursively destructure the nested pattern
          this.destructurePattern(target, propValue, declare, kind);
        } else {
          throw new InterpreterError(`Unsupported object pattern value: ${target.type}`);
        }
      } else {
        const propertyType = (property as ESTree.Node).type;
        throw new InterpreterError(`Unsupported object pattern property: ${propertyType}`);
      }
    }

    // Second pass: Handle rest element if present
    if (restElement) {
      const restName = this.getRestElementName(restElement);
      const restObj: Record<PropertyKey, any> = this.markSandboxContainer({});

      // Collect all non-destructured properties
      for (const key of Reflect.ownKeys(source)) {
        if (!destructuredKeys.has(key) && Object.prototype.propertyIsEnumerable.call(source, key)) {
          if (typeof key === "string") {
            validatePropertyName(key); // Security: prevent prototype pollution
          } else {
            this.validateSymbolProperty(key);
          }

          const val = source[key];
          restObj[key] = val;
        }
      }

      this.trackObjectAllocation(restObj);
      this.bindDestructuredIdentifier(restName, restObj, declare, kind);
    }
  }

  /**
   * Handle assignment pattern (default values): a = 5
   * Used in destructuring to provide default values when the source value is undefined
   * Examples: let [a = 1] = [], let {x = 5} = {}
   */
  private handleAssignmentPattern(
    pattern: ESTree.AssignmentPattern,
    value: any,
    declare: boolean,
    kind?: "let" | "const" | "var",
  ): void {
    if (!this.isFeatureEnabled("DefaultParameters")) {
      throw new InterpreterError("DefaultParameters is not enabled");
    }

    // Use default value if the actual value is undefined
    // Important: only undefined triggers default, not other falsy values like null, 0, ""
    const defaultExpr = pattern.right;
    if (!defaultExpr) {
      throw new InterpreterError("Assignment pattern must have a default value");
    }
    const finalValue = value === undefined ? this.evaluateNode(defaultExpr) : value;

    const left = pattern.left;

    if (left.type === "Identifier") {
      // Simple identifier with default: a = 5
      const name = left.name;
      if (declare) {
        this.environment.declare(name, finalValue, kind!);
      } else {
        this.environment.set(name, finalValue);
      }
    } else if (left.type === "ArrayPattern" || left.type === "ObjectPattern") {
      // Nested pattern with default: [a = [1, 2]] or {x = {y: 1}}
      // Recursively destructure the nested pattern with the final value
      this.destructurePattern(left, finalValue, declare, kind);
    }
    // Note: TypeScript exhaustively checks all valid types above
    // Any other type would be a parser error from Meriyah, not a runtime case
  }

  /**
   * Evaluate function call: func(args) or obj.method(args)
   *
   * Key responsibilities:
   * 1. Detect method calls (obj.method()) vs regular calls (func())
   * 2. For method calls, bind 'this' to the object
   * 3. Handle host functions (native JS functions from globals)
   * 4. Handle sandbox functions (interpreted functions)
   * 5. Create new environment with closure + parameter bindings
   * 6. Unwrap return signal if function returns
   */
  private evaluateCallExpression(node: ESTree.CallExpression): any {
    if (!this.isFeatureEnabled("CallExpression")) {
      throw new InterpreterError("CallExpression is not enabled");
    }

    // Handle super() constructor call
    if (node.callee.type === "Super") {
      if (!this.currentSuperBinding) {
        throw new InterpreterError("'super' keyword is only valid inside a class");
      }
      if (this.currentSuperBinding.isStatic) {
        throw new InterpreterError(
          "'super' constructor call is only valid inside a derived class constructor",
        );
      }
      const currentConstructor = this.constructorStack[this.constructorStack.length - 1] ?? null;
      if (!currentConstructor || currentConstructor !== this.currentSuperBinding.currentClass) {
        throw new InterpreterError(
          "'super' constructor call is only valid inside a derived class constructor",
        );
      }
      const args = this.evaluateArguments(node.arguments);
      const newThis = this.executeSuperConstructorCall(
        args,
        this.currentSuperBinding.thisValue,
        this.currentSuperBinding.currentClass,
      );
      if (newThis !== this.currentSuperBinding.thisValue) {
        this.currentSuperBinding = {
          parentClass: this.currentSuperBinding.parentClass,
          thisValue: newThis,
          currentClass: this.currentSuperBinding.currentClass,
          isStatic: this.currentSuperBinding.isStatic,
        };
        this.environment.setThis(newThis);
      }
      return newThis;
    }

    // Determine if this is a method call (obj.method()) or regular call
    let thisValue: any = undefined;
    let callee: any;

    if (node.callee.type === "MemberExpression") {
      // Method call: obj.method() - need to bind 'this'
      const memberExpr = node.callee as ESTree.MemberExpression;

      // Handle super.method() calls specially
      if (memberExpr.object.type === "Super") {
        // Get the bound super method
        callee = this.evaluateSuperMemberAccess(memberExpr);
        // super methods use the current instance as 'this'
        thisValue = this.currentSuperBinding?.thisValue;
      } else {
        thisValue = this.evaluateNode(memberExpr.object); // The object becomes 'this'
      }

      // Resolve the member value using the already-evaluated object to avoid double evaluation.
      if (memberExpr.object.type !== "Super") {
        callee = this.resolveMemberExpressionValue(memberExpr, thisValue);
      }
    } else {
      // Regular function call - no 'this' binding
      callee = this.evaluateNode(node.callee);
    }

    // Handle optional chaining short-circuit propagation from callee
    if (isControlFlowKind(callee, "optional-chain")) {
      return callee;
    }

    // Handle optional call: func?.() returns undefined if func is null/undefined
    if (node.optional && (callee === null || callee === undefined)) {
      return OPTIONAL_CHAIN_SHORT_CIRCUIT;
    }

    // Handle host functions
    if (callee instanceof HostFunctionValue) {
      // Check if async host function in sync mode
      if (callee.isAsync && this.syncNativeCallbackDepth === 0) {
        throw new InterpreterError(
          `Cannot call async host function '${callee.name}' in synchronous evaluate(). Use evaluateAsync() instead.`,
        );
      }

      // Evaluate all arguments, handling spread
      const args = this.evaluateArguments(node.arguments);
      const wrappedArgs = callee.skipArgWrapping ? args : this.wrapArgsForHost(args, false);

      // Call the host function
      try {
        const result = this.withImmediateExecutionLimitCheck(() => callee.hostFunc(...wrappedArgs));
        return this.wrapHostReturnValue(result, callee.name);
      } catch (error: any) {
        if (this.shouldRethrowExecutionControlError(error)) {
          throw error;
        }
        // If rethrowErrors is true, propagate the error directly (used by generator.throw())
        if (callee.rethrowErrors) {
          throw error;
        }
        throw new InterpreterError(
          this.formatHostError(`Host function '${callee.name}' threw error`, error),
        );
      }
    }

    // Handle native JavaScript functions (e.g., bound class methods)
    if (typeof callee === "function") {
      const args = this.evaluateArguments(node.arguments);
      return this.withImmediateExecutionLimitCheck(() =>
        thisValue !== undefined ? callee.call(thisValue, ...args) : callee(...args),
      );
    }

    if (callee instanceof ClassValue) {
      throw new InterpreterError("Class constructor cannot be invoked without 'new'");
    }

    // Handle sandbox functions
    if (!(callee instanceof FunctionValue)) {
      throw new InterpreterError("Callee is not a function");
    }

    // Check if async sandbox function in sync mode
    if (callee.isAsync && !callee.isGenerator) {
      if (this.syncNativeCallbackDepth > 0) {
        return this.callAwaitFreeAsyncFunction(callee, node.arguments, thisValue);
      }
      throw new InterpreterError(
        "Cannot call async function in synchronous evaluate(). Use evaluateAsync() instead.",
      );
    }

    // Evaluate all arguments, handling spread
    const args = this.evaluateArguments(node.arguments);

    // If generator function, return a generator instance
    if (callee.isGenerator) {
      if (callee.isAsync) {
        if (!this.isFeatureEnabled("AsyncGenerators")) {
          throw new InterpreterError("AsyncGenerators is not enabled");
        }
        throw new InterpreterError(
          "Cannot call async generator in synchronous evaluate(). Use evaluateAsync() instead.",
        );
      }
      if (!this.isFeatureEnabled("Generators")) {
        throw new InterpreterError("Generators is not enabled");
      }
      return new GeneratorValue(callee, args, this, thisValue, this.isFeatureEnabled.bind(this));
    }

    // Execute the sandbox function
    return this.executeSandboxFunction(callee, args, thisValue);
  }

  private evaluateNewExpression(node: ESTree.NewExpression): any {
    if (!this.isFeatureEnabled("NewExpression")) {
      throw new InterpreterError("NewExpression is not enabled");
    }

    // 1. Evaluate constructor
    const constructor = this.evaluateNode(node.callee);

    // 2. Validate constructor is callable
    this.validateConstructor(constructor);

    // 3. Handle ClassValue - use instantiateClass
    if (constructor instanceof ClassValue) {
      return this.instantiateClass(constructor, node.arguments as ESTree.Expression[]);
    }

    // 4. Create new instance object
    const instance: Record<string, any> = {};

    // 5. Evaluate arguments
    const args = this.evaluateArguments(node.arguments);

    // 6. Call constructor based on type
    let result: any;

    if (constructor instanceof HostFunctionValue) {
      // Host function constructor
      result = this.executeHostConstructor(constructor, args, false);
    } else {
      // Sandbox function constructor
      const callee = constructor as FunctionValue;

      this.instanceFunctionMap.set(instance, callee);

      // Execute with instance as 'this'
      result = this.executeSandboxFunction(callee, args, instance);
    }

    // 7. Return object or constructor's returned object
    return this.resolveConstructorReturn(result, instance);
  }

  private evaluateMetaProperty(node: ESTree.MetaProperty): any {
    if (node.meta.name === "import" && node.property.name === "meta") {
      return this.getCurrentModuleImportMeta();
    }
    throw new InterpreterError(
      `Unsupported meta property: ${node.meta.name}.${node.property.name}`,
    );
  }

  private evaluateMemberExpression(node: ESTree.MemberExpression): any {
    if (!this.isFeatureEnabled("MemberExpression")) {
      throw new InterpreterError("MemberExpression is not enabled");
    }

    // Handle super.method() or super.property access
    if (node.object.type === "Super") {
      return this.evaluateSuperMemberAccess(node);
    }

    const object = this.evaluateNode(node.object);
    return this.resolveMemberExpressionValue(node, object);
  }

  private resolveMemberExpressionValue(node: ESTree.MemberExpression, object: any): any {
    // Preserve optional chaining short-circuit semantics.
    if (isControlFlowKind(object, "optional-chain")) {
      return object;
    }
    if (node.optional && (object === null || object === undefined)) {
      return OPTIONAL_CHAIN_SHORT_CIRCUIT;
    }

    // Block property access on host functions
    this.validateMemberAccess(object);

    // Handle private field access (must check before ClassValue handling)
    if (node.property.type === "PrivateIdentifier") {
      if (!this.isFeatureEnabled("PrivateFields")) {
        throw new InterpreterError("PrivateFields is not enabled");
      }
      return this.accessPrivateField(object, (node.property as ESTree.PrivateIdentifier).name);
    }

    // Handle static member access on classes
    if (object instanceof ClassValue) {
      return this.accessClassStaticMember(object, node);
    }

    const instanceClass = this.getInstanceClass(object);
    if (instanceClass) {
      if (node.computed) {
        const property = this.evaluateComputedPropertyKey(node.property as ESTree.Expression);
        this.validateDynamicPropertyKey(property);
        return this.getInstanceProperty(
          object as Record<string | symbol, any>,
          instanceClass,
          property,
        );
      }

      if (node.property.type !== "Identifier") {
        throw new InterpreterError("Invalid property access");
      }
      const property = (node.property as ESTree.Identifier).name;
      if (
        !this.shouldSkipPropertyValidation(object) ||
        this.shouldForcePropertyValidation(property)
      ) {
        validatePropertyName(property);
      }
      return this.getInstanceProperty(
        object as Record<string | symbol, any>,
        instanceClass,
        property,
      );
    }

    if (node.computed) {
      // obj[expr] - computed property access (array indexing or object bracket notation)
      const property = this.evaluateNode(node.property);
      if (typeof property === "symbol") {
        return this.resolveSymbolPropertyAccess(object, property);
      }
      if (Array.isArray(object)) {
        return this.accessArrayProperty(object, property);
      }

      if (object === null || object === undefined) {
        throw new InterpreterError("Computed property access requires an array or object");
      }

      const propName = String(property);
      if (!(object instanceof HostFunctionValue)) {
        if (
          !this.shouldSkipPropertyValidation(object) ||
          this.shouldForcePropertyValidation(propName)
        ) {
          validatePropertyName(propName);
        }
      }
      return this.resolveStringPropertyAccess(object, propName);
    } else {
      // obj.prop - direct property access
      // Note: PrivateIdentifier is handled earlier in the function
      if (node.property.type !== "Identifier") {
        throw new InterpreterError("Invalid property access");
      }
      const property = (node.property as ESTree.Identifier).name;
      if (
        !this.shouldSkipPropertyValidation(object) ||
        this.shouldForcePropertyValidation(property)
      ) {
        validatePropertyName(property); // Security: prevent prototype pollution
      }
      return this.resolveStringPropertyAccess(object, property);
    }
  }

  /**
   * Get an array method as a HostFunctionValue
   * Returns null if the method is not supported
   */
  private createHostFunction(
    hostFunc: Function,
    name: string,
    isAsync: boolean = false,
    rethrowErrors: boolean = false,
    skipArgWrapping: boolean = false,
  ): HostFunctionValue {
    return new HostFunctionValue(
      hostFunc,
      name,
      isAsync,
      rethrowErrors,
      skipArgWrapping,
      this.securityOptions,
      this.ecmaPresetVersion,
    );
  }

  private getArrayMethod(arr: any[], methodName: string): HostFunctionValue | null {
    // Cache per array instance to avoid re-allocating HostFunctionValue wrappers.
    let cache = this.arrayMethodCache.get(arr);
    if (!cache) {
      cache = new Map();
      this.arrayMethodCache.set(arr, cache);
    }

    const cached = cache.get(methodName);
    if (cached) {
      return cached;
    }

    const method = this.buildArrayMethod(arr, methodName);
    if (method) {
      cache.set(methodName, method);
    }
    return method;
  }

  private getGeneratorMethod(
    generator: GeneratorValue,
    methodName: string,
  ): HostFunctionValue | null {
    let cache = this.generatorMethodCache.get(generator);
    if (!cache) {
      cache = new Map();
      this.generatorMethodCache.set(generator, cache);
    }

    const cached = cache.get(methodName);
    if (cached) {
      return cached;
    }

    const method = this.buildGeneratorMethod(generator, methodName);
    if (method) {
      cache.set(methodName, method);
    }
    return method;
  }

  private buildGeneratorMethod(
    generator: GeneratorValue,
    methodName: string,
  ): HostFunctionValue | null {
    switch (methodName) {
      case "next":
        return this.createHostFunction(generator.next.bind(generator), "next", false);
      case "return":
        return this.createHostFunction(generator.return.bind(generator), "return", false);
      case "throw":
        // rethrowErrors: true - errors from throw() should propagate directly
        return this.createHostFunction(generator.throw.bind(generator), "throw", false, true);
      default:
        return null;
    }
  }

  private getAsyncGeneratorMethod(
    generator: AsyncGeneratorValue,
    methodName: string,
  ): HostFunctionValue | null {
    let cache = this.asyncGeneratorMethodCache.get(generator);
    if (!cache) {
      cache = new Map();
      this.asyncGeneratorMethodCache.set(generator, cache);
    }

    const cached = cache.get(methodName);
    if (cached) {
      return cached;
    }

    const method = this.buildAsyncGeneratorMethod(generator, methodName);
    if (method) {
      cache.set(methodName, method);
    }
    return method;
  }

  private buildAsyncGeneratorMethod(
    generator: AsyncGeneratorValue,
    methodName: string,
  ): HostFunctionValue | null {
    switch (methodName) {
      case "next":
        return this.createHostFunction(generator.next.bind(generator), "next", true);
      case "return":
        return this.createHostFunction(generator.return.bind(generator), "return", true);
      case "throw":
        // rethrowErrors: true - errors from throw() should propagate directly
        return this.createHostFunction(generator.throw.bind(generator), "throw", true, true);
      default:
        return null;
    }
  }

  private getPrimitiveMethodEntries(
    value: string | number | boolean | bigint | symbol,
  ): Map<string, CachedHostFunctionWrapper> {
    switch (typeof value) {
      case "string":
        return this.getOrCreatePrimitiveMethodEntries(this.primitiveMethodCache.string, value);
      case "number":
        return this.getOrCreatePrimitiveMethodEntries(this.primitiveMethodCache.number, value);
      case "boolean":
        return this.getOrCreatePrimitiveMethodEntries(this.primitiveMethodCache.boolean, value);
      case "bigint":
        return this.getOrCreatePrimitiveMethodEntries(this.primitiveMethodCache.bigint, value);
      case "symbol":
        return this.getOrCreatePrimitiveMethodEntries(this.primitiveMethodCache.symbol, value);
      default:
        throw new InterpreterError("Primitive method cache requires a primitive value");
    }
  }

  private getOrCreatePrimitiveMethodEntries<K extends PrimitiveMethodCacheKey>(
    cache: PrimitiveMethodCache<K>,
    value: K,
  ): Map<string, CachedHostFunctionWrapper> {
    const existingEntries = cache.get(value);
    if (existingEntries) {
      // Refresh insertion order so eviction keeps the most recently used primitive caches.
      cache.delete(value);
      cache.set(value, existingEntries);
      return existingEntries;
    }

    if (cache.size >= MAX_PRIMITIVE_METHOD_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }

    const entries = new Map<string, CachedHostFunctionWrapper>();
    cache.set(value, entries);
    return entries;
  }

  private buildArrayMethod(arr: any[], methodName: string): HostFunctionValue | null {
    const hasIndex = (index: number): boolean => index in arr;
    const findNextPresentIndex = (startIndex: number, length: number): number => {
      for (let i = startIndex; i < length; i++) {
        if (hasIndex(i)) {
          return i;
        }
      }
      return -1;
    };
    const findPreviousPresentIndex = (startIndex: number): number => {
      for (let i = startIndex; i >= 0; i--) {
        if (hasIndex(i)) {
          return i;
        }
      }
      return -1;
    };

    switch (methodName) {
      // Mutation methods
      case "push":
        return this.createHostFunction(
          (...items: any[]) => {
            arr.push(...items);
            return arr.length;
          },
          "push",
          false,
        );

      case "pop":
        return this.createHostFunction(() => arr.pop(), "pop", false);

      case "shift":
        return this.createHostFunction(() => arr.shift(), "shift", false);

      case "unshift":
        return this.createHostFunction(
          (...items: any[]) => {
            arr.unshift(...items);
            return arr.length;
          },
          "unshift",
          false,
        );

      // Non-mutation methods
      case "slice":
        return this.createHostFunction(
          (start?: number, end?: number) => {
            const result = arr.slice(start, end);
            this.trackArrayAllocation(result);
            return this.markSandboxContainer(result);
          },
          "slice",
          false,
        );

      case "concat":
        return this.createHostFunction(
          (...items: any[]) => {
            const result = arr.concat(...items);
            this.trackArrayAllocation(result);
            return this.markSandboxContainer(result);
          },
          "concat",
          false,
        );

      case "indexOf":
        return this.createHostFunction(
          (searchElement: any, fromIndex?: number) => arr.indexOf(searchElement, fromIndex),
          "indexOf",
          false,
        );

      case "includes":
        return this.createHostFunction(
          (searchElement: any, fromIndex?: number) => arr.includes(searchElement, fromIndex),
          "includes",
          false,
        );

      case "join":
        return this.createHostFunction(
          (separator?: string) => {
            const result = arr.join(separator);
            this.trackStringAllocation(result);
            return result;
          },
          "join",
          false,
        );

      case "reverse":
        return this.createHostFunction(() => arr.reverse(), "reverse", false);

      // Higher-order methods - these need special handling to evaluate sandbox functions
      case "map":
        return this.createHostFunction(
          (callback: FunctionValue | Function, thisArg?: any) => {
            const length = arr.length;
            const result: any[] = [];
            result.length = length;
            for (let i = 0; i < length; i++) {
              if (!hasIndex(i)) {
                continue;
              }
              // Call the callback with (element, index, array)
              const value = this.callCallback(callback, thisArg, [arr[i], i, arr]);
              result[i] = value;
            }
            this.trackArrayAllocation(result);
            return this.markSandboxContainer(result);
          },
          "map",
          false,
          false,
          true, // skipArgWrapping - we handle FunctionValue callbacks directly
        );

      case "filter":
        return this.createHostFunction(
          (callback: FunctionValue | Function, thisArg?: any) => {
            const length = arr.length;
            const result: any[] = [];
            for (let i = 0; i < length; i++) {
              if (!hasIndex(i)) {
                continue;
              }
              const shouldInclude = this.callCallback(callback, thisArg, [arr[i], i, arr]);
              if (shouldInclude) {
                result.push(arr[i]);
              }
            }
            this.trackArrayAllocation(result);
            return this.markSandboxContainer(result);
          },
          "filter",
          false,
          false,
          true, // skipArgWrapping
        );

      case "reduce":
        return this.createHostFunction(
          (callback: FunctionValue | Function, ...rest: any[]) => {
            const length = arr.length;
            const hasInitialValue = rest.length > 0;
            let accumulator = rest[0];
            let startIndex = 0;

            // If no initial value, use first element as accumulator
            if (!hasInitialValue) {
              const firstPresentIndex = findNextPresentIndex(0, length);
              if (firstPresentIndex === -1) {
                throw new InterpreterError("Reduce of empty array with no initial value");
              }
              accumulator = arr[firstPresentIndex];
              startIndex = firstPresentIndex + 1;
            }

            for (let i = startIndex; i < length; i++) {
              if (!hasIndex(i)) {
                continue;
              }
              accumulator = this.callCallback(callback, undefined, [accumulator, arr[i], i, arr]);
            }
            return accumulator;
          },
          "reduce",
          false,
          false,
          true, // skipArgWrapping
        );

      case "find":
        return this.createHostFunction(
          (callback: FunctionValue | Function, thisArg?: any) => {
            const length = arr.length;
            for (let i = 0; i < length; i++) {
              const matches = this.callCallback(callback, thisArg, [arr[i], i, arr]);
              if (matches) {
                return arr[i];
              }
            }
            return undefined;
          },
          "find",
          false,
          false,
          true, // skipArgWrapping
        );

      case "findIndex":
        return this.createHostFunction(
          (callback: FunctionValue | Function, thisArg?: any) => {
            const length = arr.length;
            for (let i = 0; i < length; i++) {
              const matches = this.callCallback(callback, thisArg, [arr[i], i, arr]);
              if (matches) {
                return i;
              }
            }
            return -1;
          },
          "findIndex",
          false,
          false,
          true, // skipArgWrapping
        );

      case "every":
        return this.createHostFunction(
          (callback: FunctionValue | Function, thisArg?: any) => {
            const length = arr.length;
            for (let i = 0; i < length; i++) {
              if (!hasIndex(i)) {
                continue;
              }
              const result = this.callCallback(callback, thisArg, [arr[i], i, arr]);
              if (!result) {
                return false;
              }
            }
            return true;
          },
          "every",
          false,
          false,
          true, // skipArgWrapping
        );

      case "some":
        return this.createHostFunction(
          (callback: FunctionValue | Function, thisArg?: any) => {
            const length = arr.length;
            for (let i = 0; i < length; i++) {
              if (!hasIndex(i)) {
                continue;
              }
              const result = this.callCallback(callback, thisArg, [arr[i], i, arr]);
              if (result) {
                return true;
              }
            }
            return false;
          },
          "some",
          false,
          false,
          true, // skipArgWrapping
        );

      case "forEach":
        return this.createHostFunction(
          (callback: FunctionValue | Function, thisArg?: any) => {
            const length = arr.length;
            for (let i = 0; i < length; i++) {
              if (!hasIndex(i)) {
                continue;
              }
              this.callCallback(callback, thisArg, [arr[i], i, arr]);
            }
            return undefined;
          },
          "forEach",
          false,
          false,
          true, // skipArgWrapping
        );

      case "sort":
        return this.createHostFunction(
          (compareFn?: FunctionValue | Function) => {
            if (compareFn) {
              arr.sort((a: any, b: any) => this.callCallback(compareFn, undefined, [a, b]));
            } else {
              // eslint-disable-next-line @typescript-eslint/require-array-sort-compare -- intentional: match JS default sort behavior
              arr.sort();
            }
            return arr;
          },
          "sort",
          false,
          false,
          true, // skipArgWrapping
        );

      case "flat":
        return this.createHostFunction(
          (depth?: number) => {
            const result = arr.flat(depth);
            this.trackArrayAllocation(result);
            return this.markSandboxContainer(result);
          },
          "flat",
          false,
        );

      case "flatMap":
        return this.createHostFunction(
          (callback: FunctionValue | Function, thisArg?: any) => {
            const length = arr.length;
            const result: any[] = [];
            for (let i = 0; i < length; i++) {
              if (!hasIndex(i)) {
                continue;
              }
              const mapped = this.callCallback(callback, thisArg, [arr[i], i, arr]);
              if (Array.isArray(mapped)) {
                for (let j = 0; j < mapped.length; j++) {
                  if (j in mapped) {
                    result.push(mapped[j]);
                  }
                }
              } else {
                result.push(mapped);
              }
            }
            this.trackArrayAllocation(result);
            return this.markSandboxContainer(result);
          },
          "flatMap",
          false,
          false,
          true, // skipArgWrapping
        );

      case "at":
        return this.createHostFunction((index: number) => arr.at(index), "at", false);

      case "findLast":
        return this.createHostFunction(
          (callback: FunctionValue | Function, thisArg?: any) => {
            for (let i = arr.length - 1; i >= 0; i--) {
              const matches = this.callCallback(callback, thisArg, [arr[i], i, arr]);
              if (matches) {
                return arr[i];
              }
            }
            return undefined;
          },
          "findLast",
          false,
          false,
          true, // skipArgWrapping
        );

      case "findLastIndex":
        return this.createHostFunction(
          (callback: FunctionValue | Function, thisArg?: any) => {
            for (let i = arr.length - 1; i >= 0; i--) {
              const matches = this.callCallback(callback, thisArg, [arr[i], i, arr]);
              if (matches) {
                return i;
              }
            }
            return -1;
          },
          "findLastIndex",
          false,
          false,
          true, // skipArgWrapping
        );

      case "reduceRight":
        return this.createHostFunction(
          (callback: FunctionValue | Function, ...rest: any[]) => {
            const hasInitialValue = rest.length > 0;
            let accumulator = rest[0];
            let startIndex = arr.length - 1;

            if (!hasInitialValue) {
              const lastPresentIndex = findPreviousPresentIndex(arr.length - 1);
              if (lastPresentIndex === -1) {
                throw new InterpreterError("Reduce of empty array with no initial value");
              }
              accumulator = arr[lastPresentIndex];
              startIndex = lastPresentIndex - 1;
            }

            for (let i = startIndex; i >= 0; i--) {
              if (!hasIndex(i)) {
                continue;
              }
              accumulator = this.callCallback(callback, undefined, [accumulator, arr[i], i, arr]);
            }
            return accumulator;
          },
          "reduceRight",
          false,
          false,
          true, // skipArgWrapping
        );

      case "splice":
        return this.createHostFunction(
          (start: number, deleteCount?: number, ...items: any[]) => {
            const result =
              deleteCount === undefined
                ? arr.splice(start)
                : arr.splice(start, deleteCount, ...items);
            this.trackArrayAllocation(result);
            return this.markSandboxContainer(result);
          },
          "splice",
          false,
        );

      case "fill":
        return this.createHostFunction(
          (value: any, start?: number, end?: number) => {
            arr.fill(value, start, end);
            return arr;
          },
          "fill",
          false,
        );

      case "lastIndexOf":
        return this.createHostFunction(
          (searchElement: any, fromIndex?: number) =>
            fromIndex !== undefined
              ? arr.lastIndexOf(searchElement, fromIndex)
              : arr.lastIndexOf(searchElement),
          "lastIndexOf",
          false,
        );

      default:
        return null;
    }
  }

  /**
   * Get a string method as a HostFunctionValue
   * Returns null if the method is not supported
   */
  private getStringMethod(str: string, methodName: string): HostFunctionValue | null {
    const cache = this.getPrimitiveMethodEntries(str);
    const cached = cache.get(methodName);
    if (cached) {
      return cached.wrapper;
    }

    const method = this.buildStringMethod(str, methodName);
    if (method) {
      cache.set(methodName, { fn: null, wrapper: method });
    }
    return method;
  }

  private buildStringMethod(str: string, methodName: string): HostFunctionValue | null {
    switch (methodName) {
      // Extraction methods
      case "substring":
        return this.createHostFunction(
          (start: number, end?: number) => {
            const result = str.substring(start, end);
            this.trackStringAllocation(result);
            return result;
          },
          "substring",
          false,
        );

      case "slice":
        return this.createHostFunction(
          (start: number, end?: number) => {
            const result = str.slice(start, end);
            this.trackStringAllocation(result);
            return result;
          },
          "slice",
          false,
        );

      case "charAt":
        return this.createHostFunction(
          (index: number) => {
            const result = str.charAt(index);
            this.trackStringAllocation(result);
            return result;
          },
          "charAt",
          false,
        );

      // Search methods
      case "indexOf":
        return this.createHostFunction(
          (searchString: string, position?: number) => {
            return str.indexOf(searchString, position);
          },
          "indexOf",
          false,
        );

      case "lastIndexOf":
        return this.createHostFunction(
          (searchString: string, position?: number) => {
            return str.lastIndexOf(searchString, position);
          },
          "lastIndexOf",
          false,
        );

      case "includes":
        return this.createHostFunction(
          (searchString: string, position?: number) => {
            return str.includes(searchString, position);
          },
          "includes",
          false,
        );

      // Matching methods
      case "startsWith":
        return this.createHostFunction(
          (searchString: string, position?: number) => {
            return str.startsWith(searchString, position);
          },
          "startsWith",
          false,
        );

      case "endsWith":
        return this.createHostFunction(
          (searchString: string, length?: number) => {
            return str.endsWith(searchString, length);
          },
          "endsWith",
          false,
        );

      // Case methods
      case "toUpperCase":
        return this.createHostFunction(
          () => {
            const result = str.toUpperCase();
            this.trackStringAllocation(result);
            return result;
          },
          "toUpperCase",
          false,
        );

      case "toLowerCase":
        return this.createHostFunction(
          () => {
            const result = str.toLowerCase();
            this.trackStringAllocation(result);
            return result;
          },
          "toLowerCase",
          false,
        );

      // Trimming methods
      case "trim":
        return this.createHostFunction(
          () => {
            const result = str.trim();
            this.trackStringAllocation(result);
            return result;
          },
          "trim",
          false,
        );

      case "trimStart":
      case "trimLeft":
        return this.createHostFunction(
          () => {
            const result = str.trimStart();
            this.trackStringAllocation(result);
            return result;
          },
          "trimStart",
          false,
        );

      case "trimEnd":
      case "trimRight":
        return this.createHostFunction(
          () => {
            const result = str.trimEnd();
            this.trackStringAllocation(result);
            return result;
          },
          "trimEnd",
          false,
        );

      // Transformation methods
      case "split":
        return this.createHostFunction(
          (separator?: string | RegExp | null, limit?: number) => {
            let result: string[];
            if (separator === undefined) {
              result = [str];
            } else if (separator === null) {
              result = str.split("null", limit);
            } else {
              result = str.split(separator, limit);
            }
            this.trackArrayAllocation(result);
            if (separator !== undefined) {
              for (const part of result) {
                this.trackStringAllocation(part);
              }
            }
            return this.markSandboxContainer(result);
          },
          "split",
          false,
        );

      case "replace": {
        const replace = (searchValue: string, replaceValue: string) => {
          const result = str.replace(searchValue, replaceValue);
          this.trackStringAllocation(result);
          return result;
        };
        recordNativeSource(replace, Reflect.get(String.prototype, "replace") as Function);
        return this.createHostFunction(replace, "replace", false);
      }

      case "repeat":
        return this.createHostFunction(
          (count: number) => {
            const result = str.repeat(count);
            this.trackStringAllocation(result);
            return result;
          },
          "repeat",
          false,
        );

      // Padding methods
      case "padStart":
        return this.createHostFunction(
          (targetLength: number, padString?: string) => {
            const result = str.padStart(targetLength, padString);
            this.trackStringAllocation(result);
            return result;
          },
          "padStart",
          false,
        );

      case "padEnd":
        return this.createHostFunction(
          (targetLength: number, padString?: string) => {
            const result = str.padEnd(targetLength, padString);
            this.trackStringAllocation(result);
            return result;
          },
          "padEnd",
          false,
        );

      default:
        return null;
    }
  }

  /**
   * Get a property value from a native object/primitive.
   * Wraps functions as HostFunctionValue so they can be called safely from the sandbox.
   */
  private getNativePropertyValue(object: any, property: string): any {
    const value = this.withImmediateExecutionLimitCheck(() => (object as any)[property]);
    if (typeof value === "function") {
      if (this.isPrimitiveValue(object)) {
        const cache = this.getPrimitiveMethodEntries(object);
        const cached = cache.get(property);
        if (cached && cached.fn === value) {
          return cached.wrapper;
        }

        const forward = (...args: any[]) => value.apply(object, args);
        recordNativeSource(forward, value);
        const wrapper = this.createHostFunction(forward, property, false);
        cache.set(property, { fn: value, wrapper });
        return wrapper;
      }

      const forward = (...args: any[]) => value.apply(object, args);
      recordNativeSource(forward, value);
      return this.createHostFunction(forward, property, false);
    }
    return value;
  }

  private isBuiltinInstancePropertyAvailable(object: any, property: string): boolean {
    if (Array.isArray(object)) {
      if (Object.prototype.hasOwnProperty.call(object, property)) {
        return true;
      }
      return isEcmaBuiltinInstancePropertyAvailable(
        "Array.prototype",
        property,
        this.ecmaPresetVersion,
      );
    }

    if (typeof object === "string") {
      return isEcmaBuiltinInstancePropertyAvailable(
        "String.prototype",
        property,
        this.ecmaPresetVersion,
      );
    }

    if (object instanceof Promise) {
      return isEcmaBuiltinInstancePropertyAvailable(
        "Promise.prototype",
        property,
        this.ecmaPresetVersion,
      );
    }

    return true;
  }

  private resolveSymbolPropertyAccess(object: any, property: symbol): any {
    this.validateSymbolProperty(property);
    if (this.isReadOnlyProxyObject(object)) {
      return (object as any)[property];
    }
    if (typeof object === "object" && object !== null) {
      this.ensureNoInternalObjectAccess(object);
      this.ensureNoPrototypeAccessForSymbol(object, property);
      return (object as any)[property];
    }
    throw new InterpreterError("Computed property access requires an array or object");
  }

  private resolveStringPropertyAccess(object: any, property: string): any {
    if (object instanceof FunctionValue) {
      throw new InterpreterError("Cannot access properties on functions");
    }

    // Handle Symbol constructor - allow access to static properties (Symbol.iterator, etc.)
    if (object === Symbol) {
      return (Symbol as any)[property];
    }

    // Handle globalThis/global sentinel - return the sentinel's internal object
    if (object instanceof GlobalThisSentinel) {
      return (object as any)[property];
    }

    // Handle HostFunctionValue - allow static method access but block internal/meta properties
    if (object instanceof HostFunctionValue) {
      if (isDangerousProperty(property)) {
        throw new InterpreterError(
          `Cannot access ${String(property)} on host function '${object.name}'`,
        );
      }
      if (
        property === "hostFunc" ||
        property === "isAsync" ||
        property === "rethrowErrors" ||
        property === "name" ||
        property === "length"
      ) {
        throw new InterpreterError("Cannot access properties on host functions");
      }
      return (object as any)[property];
    }

    // Handle .length for strings and arrays
    const length = this.getLengthProperty(object, property);
    if (length !== null) {
      return length;
    }

    if (!this.isBuiltinInstancePropertyAvailable(object, property)) {
      return undefined;
    }

    // Handle generator methods (next, return, throw)
    if (object instanceof GeneratorValue) {
      const method = this.getGeneratorMethod(object, property);
      if (method) {
        return method;
      }
      throw new InterpreterError(`Generator method '${property}' not supported`);
    }

    // Handle async generator methods
    if (object instanceof AsyncGeneratorValue) {
      const method = this.getAsyncGeneratorMethod(object, property);
      if (method) {
        return method;
      }
      throw new InterpreterError(`Async generator method '${property}' not supported`);
    }

    // Handle array method overrides
    if (Array.isArray(object)) {
      if (Object.prototype.hasOwnProperty.call(object, property)) {
        return (object as any)[property];
      }
      const arrayMethod = this.getArrayMethod(object, property);
      if (arrayMethod) {
        return arrayMethod;
      }
    }

    // Handle string method overrides
    if (typeof object === "string") {
      const stringMethod = this.getStringMethod(object, property);
      if (stringMethod) {
        return stringMethod;
      }
    }

    // Allow read-only proxy objects to handle their own property access
    if (this.isReadOnlyProxyObject(object)) {
      return (object as any)[property];
    }

    if (this.isPrimitiveValue(object)) {
      return this.getNativePropertyValue(object, property);
    }

    if (typeof object === "object" && object !== null) {
      this.ensureNoInternalObjectAccess(object);
      return this.getNativePropertyValue(object, property);
    }

    throw new InterpreterError(`Property '${property}' not supported`);
  }

  private callCallback(callback: FunctionValue | Function, thisValue: any, args: any[]): any {
    if (callback instanceof FunctionValue) {
      return this.executeSandboxFunction(callback, args, thisValue);
    }
    if (typeof callback === "function") {
      return callback.apply(thisValue, args);
    }
    throw new InterpreterError("Callback must be a function");
  }

  private evaluateArrayExpression(node: ESTree.ArrayExpression): any {
    if (!this.isFeatureEnabled("ArrayLiterals")) {
      throw new InterpreterError("ArrayLiterals is not enabled");
    }

    const elements: any[] = [];

    for (const element of node.elements) {
      if (element === null) {
        // Sparse array element (e.g., [1, , 3]) should create a real hole.
        elements.length += 1;
      } else if (element.type === "SpreadElement") {
        // Spread element: [...arr] - expand array into individual elements
        if (!this.isFeatureEnabled("SpreadOperator")) {
          throw new InterpreterError("SpreadOperator is not enabled");
        }

        const spreadValue = this.evaluateNode((element as ESTree.SpreadElement).argument);
        const spreadArray = this.validateArraySpread(spreadValue);
        this.appendSpreadArgs(elements, spreadArray);
      } else {
        elements.push(this.evaluateNode(element));
      }
    }

    this.trackArrayAllocation(elements);

    return this.markSandboxContainer(elements);
  }

  private evaluateObjectExpression(node: ESTree.ObjectExpression): any {
    if (!this.isFeatureEnabled("ObjectLiterals")) {
      throw new InterpreterError("ObjectLiterals is not enabled");
    }

    const obj: Record<PropertyKey, any> = {};

    for (const property of node.properties) {
      if (property.type === "SpreadElement") {
        // Spread element: {...obj} - expand object properties
        if (!this.isFeatureEnabled("SpreadOperator")) {
          throw new InterpreterError("SpreadOperator is not enabled");
        }

        const spreadValue = this.evaluateNode((property as ESTree.SpreadElement).argument);
        const spreadSource = this.objectSpreadSource(spreadValue);
        if (spreadSource !== null) {
          this.copyObjectSpreadProperties(obj, spreadSource);
        }
      } else if (property.type === "Property") {
        // Get the property key - evaluate expression for computed properties
        const computedKey = property.computed ? this.evaluateNode(property.key) : null;
        const key =
          computedKey !== null
            ? typeof computedKey === "symbol"
              ? computedKey
              : String(computedKey)
            : this.extractPropertyKey(property.key);

        // Validate string keys for prototype pollution, skip for symbols
        if (typeof key === "string") {
          validatePropertyName(key);
        }

        if (property.kind === "get" || property.kind === "set") {
          // Getter/setter property
          const funcValue = this.evaluateNode(property.value) as FunctionValue;
          const descriptor = Object.getOwnPropertyDescriptor(obj, key) || {
            configurable: true,
            enumerable: true,
          };
          if (property.kind === "get") {
            descriptor.get = () => this.executeSandboxFunction(funcValue, [], obj);
          } else {
            descriptor.set = (v: any) => this.executeSandboxFunction(funcValue, [v], obj);
          }
          Object.defineProperty(obj, key, descriptor);
        } else {
          // Regular property or method shorthand
          const value = this.evaluateNode(property.value);
          (obj as any)[key] = value;
        }
      } else {
        const propertyType = (property as ESTree.Node).type;
        throw new InterpreterError(`Unsupported object property type: ${propertyType}`);
      }
    }

    this.trackObjectAllocation(obj);

    return this.markSandboxContainer(obj);
  }

  /**
   * Evaluate template literal: `hello ${name}`
   *
   * Template literals consist of:
   * - quasis: Array of TemplateElement (static text parts)
   * - expressions: Array of expressions to interpolate
   *
   * Pattern: quasi[0] ${expr[0]} quasi[1] ${expr[1]} ... quasi[n]
   * Example: `Hello ${name}!` = ["Hello ", "!"] + [name]
   * Note: quasis.length is always expressions.length + 1
   */
  private evaluateTemplateLiteral(node: ESTree.TemplateLiteral): string {
    if (!this.isFeatureEnabled("TemplateLiterals")) {
      throw new InterpreterError("TemplateLiterals is not enabled");
    }

    // Evaluate all expressions
    const expressionValues = this.collectNodeValues(node.expressions, (expr) => {
      if (!expr) {
        throw new InterpreterError("Template literal missing expression");
      }
      return this.evaluateNode(expr);
    });

    // Build the final string using shared logic
    return this.buildTemplateLiteralString(node.quasis, expressionValues);
  }

  private evaluateTaggedTemplateExpression(node: ESTree.TaggedTemplateExpression): any {
    if (!this.isFeatureEnabled("TemplateLiterals")) {
      throw new InterpreterError("TemplateLiterals is not enabled");
    }

    const tag = this.evaluateNode(node.tag);
    const strings = this.buildTaggedTemplateStrings(node.quasi);
    const values = this.collectNodeValues(node.quasi.expressions, (expr) =>
      this.evaluateNode(expr),
    );
    const args = [strings, ...values];
    return this.callTagFunction(tag, args, false);
  }

  private evaluateSequenceExpression(node: ESTree.SequenceExpression): any {
    return this.evaluateNodeList(node.expressions, (expr) => this.evaluateNode(expr));
  }

  /**
   * Evaluate optional chaining expression (obj?.prop, obj?.[key], func?.())
   * The chain expression wraps member/call expressions that may have optional access.
   * If any optional access encounters null/undefined, the entire chain returns undefined.
   */
  private evaluateChainExpression(node: ESTree.ChainExpression): any {
    if (!this.isFeatureEnabled("OptionalChaining")) {
      throw new InterpreterError("OptionalChaining is not enabled");
    }

    const result = this.evaluateNode(node.expression);
    return this.finalizeOptionalChain(result);
  }

  // ============================================================================
  // ASYNC EVALUATION METHODS
  // ============================================================================

  private async evaluateProgramAsync(node: ESTree.Program): Promise<any> {
    this.hoistFunctionDeclarationsInScope(node.body);
    this.hoistVarDeclarationsInScope(node.body);

    let result: any = undefined;
    for (const statement of node.body) {
      if (statement.type === "FunctionDeclaration") {
        continue;
      }
      result = await this.evaluateNodeAsync(statement);
      this.finalizeProgramControlFlow(result);
    }
    return result;
  }

  private async evaluateBinaryExpressionAsync(node: ESTree.BinaryExpression): Promise<any> {
    if (!this.isFeatureEnabled("BinaryOperators")) {
      throw new InterpreterError("BinaryOperators is not enabled");
    }
    if (node.operator === "**" && !this.isFeatureEnabled("ExponentiationOperator")) {
      throw new InterpreterError("ExponentiationOperator is not enabled");
    }

    if (node.operator === "in" && node.left.type === "PrivateIdentifier") {
      const right = await this.evaluateNodeAsync(node.right);
      return this.evaluatePrivateInExpression(node.left.name, right);
    }

    const left = await this.evaluateNodeAsync(node.left);
    if (isControlFlowKind(left, "yield")) return left;
    const right = await this.evaluateNodeAsync(node.right);
    if (isControlFlowKind(right, "yield")) return right;
    return this.applyBinaryOperator(node.operator, left, right);
  }

  private async evaluateUnaryExpressionAsync(node: ESTree.UnaryExpression): Promise<any> {
    if (!this.isFeatureEnabled("UnaryOperators")) {
      throw new InterpreterError("UnaryOperators is not enabled");
    }

    // Special case: typeof should not throw for undefined variables
    if (node.operator === "typeof") {
      return this.evaluateTypeofAsync(node.argument);
    }

    // Special case: delete operates on references, not values
    if (node.operator === "delete") {
      return this.evaluateDelete(node.argument);
    }

    // For other unary operators, evaluate normally
    const argument = await this.evaluateNodeAsync(node.argument);
    return this.applyUnaryOperator(node.operator, argument);
  }

  /**
   * Evaluate typeof operator, handling undefined variables gracefully.
   * Shared between sync and async paths via handleTypeof helper.
   */
  private async evaluateTypeofAsync(argument: ESTree.Expression): Promise<string> {
    try {
      const value = await this.evaluateNodeAsync(argument);
      return this.getTypeofValue(value);
    } catch (error) {
      if (error instanceof InterpreterError && error.message.includes("Undefined variable")) {
        return "undefined";
      }
      throw error;
    }
  }

  private async evaluateLogicalExpressionAsync(node: ESTree.LogicalExpression): Promise<any> {
    if (!this.isFeatureEnabled("LogicalOperators")) {
      throw new InterpreterError("LogicalOperators is not enabled");
    }
    if (node.operator === "??" && !this.isFeatureEnabled("NullishCoalescing")) {
      throw new InterpreterError("NullishCoalescing is not enabled");
    }

    const left = await this.evaluateNodeAsync(node.left);
    if (isControlFlowKind(left, "yield")) return left;

    switch (node.operator) {
      case "&&":
        if (!left) return left;
        return await this.evaluateNodeAsync(node.right);
      case "||":
        if (left) return left;
        return await this.evaluateNodeAsync(node.right);
      case "??":
        // Nullish coalescing: return right only if left is null or undefined
        if (left !== null && left !== undefined) return left;
        return await this.evaluateNodeAsync(node.right);
      default:
        throw new InterpreterError(`Unsupported logical operator: ${node.operator}`);
    }
  }

  private async evaluateConditionalExpressionAsync(
    node: ESTree.ConditionalExpression,
  ): Promise<any> {
    if (!this.isFeatureEnabled("ConditionalExpression")) {
      throw new InterpreterError("ConditionalExpression is not enabled");
    }

    // Evaluate the test condition
    const testValue = await this.evaluateNodeAsync(node.test);
    if (isControlFlowKind(testValue, "yield")) return testValue;

    // Return consequent if truthy, alternate if falsy
    if (testValue) {
      return await this.evaluateNodeAsync(node.consequent);
    } else {
      return await this.evaluateNodeAsync(node.alternate);
    }
  }

  private async evaluateCallExpressionAsync(node: ESTree.CallExpression): Promise<any> {
    if (!this.isFeatureEnabled("CallExpression")) {
      throw new InterpreterError("CallExpression is not enabled");
    }

    // Handle super() constructor call
    if (node.callee.type === "Super") {
      if (!this.currentSuperBinding) {
        throw new InterpreterError("'super' keyword is only valid inside a class");
      }
      if (this.currentSuperBinding.isStatic) {
        throw new InterpreterError(
          "'super' constructor call is only valid inside a derived class constructor",
        );
      }
      const currentConstructor = this.constructorStack[this.constructorStack.length - 1] ?? null;
      if (!currentConstructor || currentConstructor !== this.currentSuperBinding.currentClass) {
        throw new InterpreterError(
          "'super' constructor call is only valid inside a derived class constructor",
        );
      }
      const args = await this.evaluateArgumentsAsync(node.arguments);
      const newThis = await this.executeSuperConstructorCallAsync(
        args,
        this.currentSuperBinding.thisValue,
        this.currentSuperBinding.currentClass,
      );
      if (newThis !== this.currentSuperBinding.thisValue) {
        this.currentSuperBinding = {
          parentClass: this.currentSuperBinding.parentClass,
          thisValue: newThis,
          currentClass: this.currentSuperBinding.currentClass,
          isStatic: this.currentSuperBinding.isStatic,
        };
        this.environment.setThis(newThis);
      }
      return newThis;
    }

    let thisValue: any = undefined;
    let callee: any;

    if (node.callee.type === "MemberExpression") {
      const memberExpr = node.callee as ESTree.MemberExpression;

      // Handle super.method() calls specially
      if (memberExpr.object.type === "Super") {
        // Get the bound super method
        callee = this.evaluateSuperMemberAccess(memberExpr);
        // super methods use the current instance as 'this'
        thisValue = this.currentSuperBinding?.thisValue;
      } else {
        thisValue = await this.evaluateNodeAsync(memberExpr.object);
        // Unwrap RawValue to preserve Promise objects for method chaining
        // (e.g., Promise.resolve(1).then(...) - the Promise must not be auto-awaited)
        if (thisValue instanceof RawValue) {
          thisValue = thisValue.value;
        }
      }

      // Resolve the member value using the already-evaluated object to avoid double evaluation.
      if (memberExpr.object.type !== "Super") {
        callee = await this.resolveMemberExpressionValueAsync(memberExpr, thisValue);
      }
    } else {
      callee = await this.evaluateNodeAsync(node.callee);
    }

    // Unwrap RawValue from callee (e.g., when callee is from a call/new expression)
    if (callee instanceof RawValue) {
      callee = callee.value;
    }

    // Unwrap ReadOnlyProxy to get the actual callee
    if (this.isReadOnlyProxyObject(callee)) {
      callee = callee[PROXY_TARGET];
    }

    // Handle optional chaining short-circuit propagation from callee
    if (isControlFlowKind(callee, "optional-chain")) {
      return callee;
    }

    // Handle optional call: func?.() returns undefined if func is null/undefined
    if (node.optional && (callee === null || callee === undefined)) {
      return OPTIONAL_CHAIN_SHORT_CIRCUIT;
    }

    // Handle host functions (sync and async)
    if (callee instanceof HostFunctionValue) {
      const args = await this.evaluateArgumentsAsync(node.arguments);
      // Sandbox array methods (skipArgWrapping) also run their callbacks synchronously
      const syncCallbacks =
        callee.skipArgWrapping || invokesCallbacksSynchronously(callee.hostFunc);
      const wrappedArgs = callee.skipArgWrapping
        ? args
        : this.wrapArgsForHost(args, !syncCallbacks);

      try {
        // If async host function, await the promise
        if (callee.isAsync) {
          const resolved = await this.withImmediateExecutionLimitCheckAsync(async () =>
            callee.hostFunc(...wrappedArgs),
          );
          return this.wrapHostReturnValue(resolved, callee.name);
        }
        const result = this.withSyncNativeCallbacks(syncCallbacks, () =>
          this.withImmediateExecutionLimitCheck(() => callee.hostFunc(...wrappedArgs)),
        );
        const wrapped = this.wrapHostReturnValue(result, callee.name);
        // Wrap Promise results in RawValue to prevent auto-awaiting by async/await
        // This preserves Promise identity for chaining (e.g., Promise.resolve(1).then(...))
        if (wrapped instanceof Promise) {
          return new RawValue(wrapped);
        }
        return wrapped;
      } catch (error: any) {
        if (this.shouldRethrowExecutionControlError(error)) {
          throw error;
        }
        // If rethrowErrors is true, propagate the error directly (used by generator.throw())
        if (callee.rethrowErrors) {
          throw error;
        }
        throw new InterpreterError(
          this.formatHostError(`Host function '${callee.name}' threw error`, error),
        );
      }
    }

    // Handle native JavaScript functions (e.g., bound class methods like .then, .catch)
    if (typeof callee === "function") {
      const args = await this.evaluateArgumentsAsync(node.arguments);
      const syncCallbacks = invokesCallbacksSynchronously(callee);
      const wrappedArgs = this.wrapArgsForHost(args, !syncCallbacks);
      const result = this.withSyncNativeCallbacks(syncCallbacks, () =>
        this.withImmediateExecutionLimitCheck(() =>
          thisValue !== undefined ? callee.call(thisValue, ...wrappedArgs) : callee(...wrappedArgs),
        ),
      );
      // Wrap Promise results in RawValue to prevent auto-awaiting
      if (result instanceof Promise) {
        return new RawValue(result);
      }
      return result;
    }

    if (callee instanceof ClassValue) {
      throw new InterpreterError("Class constructor cannot be invoked without 'new'");
    }

    // Handle sandbox functions
    if (!(callee instanceof FunctionValue)) {
      throw new InterpreterError("Callee is not a function");
    }

    const args = await this.evaluateArgumentsAsync(node.arguments);

    // If generator function, return a generator instance
    if (callee.isGenerator) {
      if (callee.isAsync) {
        if (!this.isFeatureEnabled("AsyncGenerators")) {
          throw new InterpreterError("AsyncGenerators is not enabled");
        }
        return new AsyncGeneratorValue(
          callee,
          args,
          this,
          thisValue,
          this.isFeatureEnabled.bind(this),
        );
      }
      if (!this.isFeatureEnabled("Generators")) {
        throw new InterpreterError("Generators is not enabled");
      }
      return new GeneratorValue(callee, args, this, thisValue, this.isFeatureEnabled.bind(this));
    }

    // Execute the sandbox function (handles both sync and async functions)
    return await this.executeSandboxFunctionAsync(callee, args, thisValue);
  }

  private async evaluateNewExpressionAsync(node: ESTree.NewExpression): Promise<any> {
    if (!this.isFeatureEnabled("NewExpression")) {
      throw new InterpreterError("NewExpression is not enabled");
    }

    // 1. Evaluate constructor
    const constructor = await this.evaluateNodeAsync(node.callee);

    // 2. Validate constructor is callable
    this.validateConstructor(constructor);

    // 3. Handle ClassValue - use instantiateClassAsync
    if (constructor instanceof ClassValue) {
      return await this.instantiateClassAsync(constructor, node.arguments as ESTree.Expression[]);
    }

    // 4. Create new instance object
    const instance: Record<string, any> = {};

    // 5. Evaluate arguments
    const args = await this.evaluateArgumentsAsync(node.arguments);

    // 6. Call constructor based on type
    let result: any;

    if (constructor instanceof HostFunctionValue) {
      // Host function constructor
      result = this.executeHostConstructor(constructor, args, true);
    } else {
      // Sandbox function constructor
      const callee = constructor as FunctionValue;

      this.instanceFunctionMap.set(instance, callee);

      // Execute with instance as 'this'
      result = await this.executeSandboxFunctionAsync(callee, args, instance);
    }

    // 7. Return object or constructor's returned object
    const finalResult = this.resolveConstructorReturn(result, instance);
    // Only wrap Promises in RawValue to prevent auto-awaiting
    // Other objects (like Error) should pass through normally
    if (finalResult instanceof Promise) {
      return new RawValue(finalResult);
    }
    return finalResult;
  }

  private async evaluateAssignmentExpressionAsync(node: ESTree.AssignmentExpression): Promise<any> {
    // Handle logical assignment operators (||=, &&=, ??=) with short-circuit evaluation
    if (node.operator === "||=" || node.operator === "&&=" || node.operator === "??=") {
      if (!this.isFeatureEnabled("LogicalAssignment")) {
        throw new InterpreterError("LogicalAssignment is not enabled");
      }
      if (node.operator === "??=" && !this.isFeatureEnabled("NullishCoalescing")) {
        throw new InterpreterError("NullishCoalescing is not enabled");
      }
      return await this.evaluateLogicalAssignmentAsync(node);
    }

    // Handle compound assignment operators (+=, -=, *=, etc.)
    if (node.operator !== "=") {
      return this.evaluateCompoundAssignmentAsync(node);
    }

    let value = await this.evaluateNodeAsync(node.right);
    // Unwrap RawValue (used to prevent Promise auto-awaiting from call/new expressions)
    if (value instanceof RawValue) {
      value = value.value;
    }

    // Handle destructuring assignments
    if (node.left.type === "ArrayPattern" || node.left.type === "ObjectPattern") {
      await this.destructurePatternAsync(node.left, value, false);
      return value;
    }

    if (node.left.type === "MemberExpression") {
      const memberExpr = node.left as ESTree.MemberExpression;
      if (memberExpr.object.type === "Super") {
        return await this.assignSuperMemberAsync(memberExpr, value);
      }

      const object = await this.evaluateNodeAsync(memberExpr.object);

      if (object instanceof HostFunctionValue) {
        throw new InterpreterError("Cannot assign properties on host functions");
      }
      this.ensureNoInternalObjectMutation(object);

      if (memberExpr.property.type === "PrivateIdentifier") {
        if (!this.isFeatureEnabled("PrivateFields")) {
          throw new InterpreterError("PrivateFields is not enabled");
        }
        return this.assignPrivateField(
          object,
          (memberExpr.property as ESTree.PrivateIdentifier).name,
          value,
        );
      }

      if (memberExpr.computed) {
        const rawProperty = await this.evaluateNodeAsync(memberExpr.property as ESTree.Expression);
        if (Array.isArray(object)) {
          return this.assignArrayProperty(object, rawProperty, value);
        }

        const property = this.toPropertyKey(rawProperty);
        const instanceClass = this.getInstanceClass(object);
        if (typeof property === "symbol") {
          this.validateSymbolProperty(property);
          if (object instanceof ClassValue) {
            return await this.assignClassStaticMemberAsync(object, property, value);
          }
          if (instanceClass) {
            return this.assignInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
              value,
            );
          }
          if (typeof object === "object" && object !== null) {
            object[property] = value;
            return value;
          }
          throw new InterpreterError("Assignment target is not an array or object");
        }

        if (object instanceof ClassValue) {
          const propName = String(property);
          return await this.assignClassStaticMemberAsync(object, propName, value);
        } else if (instanceClass) {
          const propName = String(property);
          validatePropertyName(propName);
          return this.assignInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            propName,
            value,
          );
        } else if (typeof object === "object" && object !== null) {
          const propName = String(property);
          validatePropertyName(propName);
          object[propName] = value;
          return value;
        } else {
          throw new InterpreterError("Assignment target is not an array or object");
        }
      } else {
        if (memberExpr.property.type !== "Identifier") {
          throw new InterpreterError("Invalid property access");
        }

        const property = (memberExpr.property as ESTree.Identifier).name;
        validatePropertyName(property);

        if (object instanceof ClassValue) {
          return await this.assignClassStaticMemberAsync(object, property, value);
        }

        const instanceClass = this.getInstanceClass(object);
        if (instanceClass) {
          return this.assignInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            property,
            value,
          );
        }

        if (Array.isArray(object)) {
          return this.assignArrayProperty(object, property, value);
        }

        if (typeof object === "object" && object !== null) {
          object[property] = value;
          return value;
        } else {
          throw new InterpreterError("Cannot assign property to non-object");
        }
      }
    }

    if (node.left.type !== "Identifier") {
      throw new InterpreterError("Invalid assignment target");
    }

    this.environment.set((node.left as ESTree.Identifier).name, value);
    return value;
  }

  /**
   * Async version of evaluateLogicalAssignment for ||=, &&=, ??=
   */
  private async evaluateLogicalAssignmentAsync(node: ESTree.AssignmentExpression): Promise<any> {
    // Get the current value of the left-hand side
    let currentValue: any;

    if (node.left.type === "Identifier") {
      currentValue = this.environment.get((node.left as ESTree.Identifier).name);
    } else if (node.left.type === "MemberExpression") {
      const memberExpr = node.left as ESTree.MemberExpression;
      const object =
        memberExpr.object.type === "Super"
          ? this.evaluateSuperMemberAccess(memberExpr)
          : await this.evaluateNodeAsync(memberExpr.object);

      if (memberExpr.object.type === "Super") {
        currentValue = object;
      } else if (memberExpr.property.type === "PrivateIdentifier") {
        if (!this.isFeatureEnabled("PrivateFields")) {
          throw new InterpreterError("PrivateFields is not enabled");
        }
        currentValue = this.accessPrivateField(
          object,
          (memberExpr.property as ESTree.PrivateIdentifier).name,
        );
      } else if (object instanceof ClassValue) {
        currentValue = await this.accessClassStaticMemberAsync(object, memberExpr);
      } else {
        const instanceClass = this.getInstanceClass(object);
        if (instanceClass) {
          if (memberExpr.computed) {
            const property = await this.evaluateComputedPropertyKeyAsync(
              memberExpr.property as ESTree.Expression,
            );
            this.validateDynamicPropertyKey(property);
            currentValue = this.getInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
            );
          } else {
            if (memberExpr.property.type !== "Identifier") {
              throw new InterpreterError("Invalid property access");
            }
            const property = (memberExpr.property as ESTree.Identifier).name;
            validatePropertyName(property);
            currentValue = this.getInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
            );
          }
        } else {
          if (object instanceof HostFunctionValue) {
            throw new InterpreterError("Cannot access properties on host functions");
          }
          this.ensureNoInternalObjectAccess(object);

          if (memberExpr.computed) {
            const property = await this.evaluateNodeAsync(memberExpr.property);
            if (typeof property === "symbol") {
              this.validateSymbolProperty(property);
              if (typeof object === "object" && object !== null) {
                this.ensureNoPrototypeAccessForSymbol(object, property);
                currentValue = object[property];
              } else {
                throw new InterpreterError("Invalid property access");
              }
            } else {
              if (Array.isArray(object)) {
                currentValue = this.accessArrayProperty(object, property);
              } else {
                const propName = String(property);
                if (
                  typeof object === "object" &&
                  (!this.shouldSkipPropertyValidation(object) ||
                    this.shouldForcePropertyValidation(propName))
                ) {
                  validatePropertyName(propName);
                }
                if (typeof object === "object") {
                  this.ensureNoPrototypeAccess(object, propName);
                }
                currentValue = object[propName];
              }
            }
          } else {
            if (memberExpr.property.type !== "Identifier") {
              throw new InterpreterError("Invalid property access");
            }
            const property = (memberExpr.property as ESTree.Identifier).name;
            if (
              !this.shouldSkipPropertyValidation(object) ||
              this.shouldForcePropertyValidation(property)
            ) {
              validatePropertyName(property);
            }
            if (typeof object === "object") {
              this.ensureNoPrototypeAccess(object, property);
            }
            currentValue = object[property];
          }
        }
      }
    } else {
      throw new InterpreterError("Invalid logical assignment target");
    }

    // Check if we should assign based on the operator and current value
    let shouldAssign: boolean;
    switch (node.operator) {
      case "||=":
        shouldAssign = !currentValue;
        break;
      case "&&=":
        shouldAssign = !!currentValue;
        break;
      case "??=":
        shouldAssign = currentValue === null || currentValue === undefined;
        break;
      default:
        throw new InterpreterError(`Unsupported logical assignment operator: ${node.operator}`);
    }

    // Short-circuit: if we shouldn't assign, return the current value without evaluating right
    if (!shouldAssign) {
      return currentValue;
    }

    // Evaluate the right-hand side and assign
    const newValue = await this.evaluateNodeAsync(node.right);

    if (node.left.type === "Identifier") {
      this.environment.set((node.left as ESTree.Identifier).name, newValue);
    } else if (node.left.type === "MemberExpression") {
      const memberExpr = node.left as ESTree.MemberExpression;
      if (memberExpr.object.type === "Super") {
        return await this.assignSuperMemberAsync(memberExpr, newValue);
      }

      const object = await this.evaluateNodeAsync(memberExpr.object);

      if (object instanceof HostFunctionValue) {
        throw new InterpreterError("Cannot assign properties on host functions");
      }
      this.ensureNoInternalObjectMutation(object);

      if (memberExpr.property.type === "PrivateIdentifier") {
        if (!this.isFeatureEnabled("PrivateFields")) {
          throw new InterpreterError("PrivateFields is not enabled");
        }
        return this.assignPrivateField(
          object,
          (memberExpr.property as ESTree.PrivateIdentifier).name,
          newValue,
        );
      }

      if (memberExpr.computed) {
        const rawProperty = await this.evaluateNodeAsync(memberExpr.property as ESTree.Expression);
        if (Array.isArray(object)) {
          return this.assignArrayProperty(object, rawProperty, newValue);
        }

        const property = this.toPropertyKey(rawProperty);
        if (typeof property === "symbol") {
          this.validateSymbolProperty(property);
          if (object instanceof ClassValue) {
            return await this.assignClassStaticMemberAsync(object, property, newValue);
          }
          const instanceClass = this.getInstanceClass(object);
          if (instanceClass) {
            return this.assignInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
              newValue,
            );
          }
          if (typeof object === "object" && object !== null) {
            object[property] = newValue;
          }
          return newValue;
        }
        if (object instanceof ClassValue) {
          const propName = String(property);
          return await this.assignClassStaticMemberAsync(object, propName, newValue);
        } else {
          const instanceClass = this.getInstanceClass(object);
          if (instanceClass) {
            const propName = String(property);
            validatePropertyName(propName);
            return this.assignInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              propName,
              newValue,
            );
          } else if (typeof object === "object" && object !== null) {
            const propName = String(property);
            validatePropertyName(propName);
            object[propName] = newValue;
          }
        }
      } else {
        const property = (memberExpr.property as ESTree.Identifier).name;
        validatePropertyName(property);
        if (object instanceof ClassValue) {
          return await this.assignClassStaticMemberAsync(object, property, newValue);
        }
        const instanceClass = this.getInstanceClass(object);
        if (instanceClass) {
          return this.assignInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            property,
            newValue,
          );
        }
        if (Array.isArray(object)) {
          return this.assignArrayProperty(object, property, newValue);
        }
        object[property] = newValue;
      }
    }

    return newValue;
  }

  /**
   * Async version of evaluateCompoundAssignment.
   * Evaluates compound assignment operators: +=, -=, *=, /=, %=, **=, <<=, >>=, >>>=, &=, |=, ^=
   */
  private async evaluateCompoundAssignmentAsync(node: ESTree.AssignmentExpression): Promise<any> {
    if (node.operator === "**=" && !this.isFeatureEnabled("ExponentiationOperator")) {
      throw new InterpreterError("ExponentiationOperator is not enabled");
    }

    const rightValue = await this.evaluateNodeAsync(node.right);

    // Get the current value and compute the new value
    const computeNewValue = (currentValue: any): any => {
      switch (node.operator) {
        case "+=":
          return currentValue + rightValue;
        case "-=":
          return currentValue - rightValue;
        case "*=":
          return currentValue * rightValue;
        case "/=":
          return this.applyBinaryOperator("/", currentValue, rightValue);
        case "%=":
          return this.applyBinaryOperator("%", currentValue, rightValue);
        case "**=":
          return currentValue ** rightValue;
        case "<<=":
          return currentValue << rightValue;
        case ">>=":
          return currentValue >> rightValue;
        case ">>>=":
          return currentValue >>> rightValue;
        case "&=":
          return currentValue & rightValue;
        case "|=":
          return currentValue | rightValue;
        case "^=":
          return currentValue ^ rightValue;
        default:
          throw new InterpreterError(`Unsupported assignment operator: ${node.operator}`);
      }
    };

    // Handle identifier assignment: x += 1
    if (node.left.type === "Identifier") {
      const name = (node.left as ESTree.Identifier).name;
      const currentValue = this.environment.get(name);
      const newValue = computeNewValue(currentValue);
      this.environment.set(name, newValue);
      return newValue;
    }

    // Handle member expression assignment: obj.prop += 1 or arr[i] += 1
    if (node.left.type === "MemberExpression") {
      const memberExpr = node.left as ESTree.MemberExpression;

      // Handle super member assignment
      if (memberExpr.object.type === "Super") {
        const currentValue = this.evaluateSuperMemberAccess(memberExpr);
        const newValue = computeNewValue(currentValue);
        return await this.assignSuperMemberAsync(memberExpr, newValue);
      }

      const object = await this.evaluateNodeAsync(memberExpr.object);

      if (object instanceof HostFunctionValue) {
        throw new InterpreterError("Cannot assign properties on host functions");
      }
      this.ensureNoInternalObjectMutation(object);

      // Handle private field: this.#field += 1
      if (memberExpr.property.type === "PrivateIdentifier") {
        if (!this.isFeatureEnabled("PrivateFields")) {
          throw new InterpreterError("PrivateFields is not enabled");
        }
        const fieldName = (memberExpr.property as ESTree.PrivateIdentifier).name;
        const currentValue = this.accessPrivateField(object, fieldName);
        const newValue = computeNewValue(currentValue);
        return this.assignPrivateField(object, fieldName, newValue);
      }

      if (memberExpr.computed) {
        // Computed property: arr[i] += 1 or obj["key"] += 1
        const rawProperty = await this.evaluateNodeAsync(memberExpr.property as ESTree.Expression);

        if (Array.isArray(object)) {
          return this.updateArrayProperty(object, rawProperty, computeNewValue);
        }

        const property = this.toPropertyKey(rawProperty);

        if (typeof property === "symbol") {
          this.validateSymbolProperty(property);
          if (object instanceof ClassValue) {
            const currentValue = await this.accessClassStaticMemberAsync(object, memberExpr);
            const newValue = computeNewValue(currentValue);
            return await this.assignClassStaticMemberAsync(object, property, newValue);
          }
          const instanceClass = this.getInstanceClass(object);
          if (instanceClass) {
            const currentValue = this.getInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
            );
            const newValue = computeNewValue(currentValue);
            return this.assignInstanceProperty(
              object as Record<string, any>,
              instanceClass,
              property,
              newValue,
            );
          }
          if (typeof object === "object" && object !== null) {
            const currentValue = object[property];
            const newValue = computeNewValue(currentValue);
            object[property] = newValue;
            return newValue;
          }
          throw new InterpreterError("Invalid assignment target");
        }

        if (object instanceof ClassValue) {
          const propName = String(property);
          const currentValue = await this.accessClassStaticMemberAsync(object, memberExpr);
          const newValue = computeNewValue(currentValue);
          return await this.assignClassStaticMemberAsync(object, propName, newValue);
        }

        const instanceClass = this.getInstanceClass(object);
        if (instanceClass) {
          const propName = String(property);
          validatePropertyName(propName);
          const currentValue = this.getInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            propName,
          );
          const newValue = computeNewValue(currentValue);
          return this.assignInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            propName,
            newValue,
          );
        }

        // Regular object
        const propName = String(property);
        validatePropertyName(propName);
        const currentValue = object[propName];
        const newValue = computeNewValue(currentValue);
        object[propName] = newValue;
        return newValue;
      } else {
        // Non-computed property: obj.prop += 1
        if (memberExpr.property.type !== "Identifier") {
          throw new InterpreterError("Invalid property access");
        }
        const property = (memberExpr.property as ESTree.Identifier).name;
        validatePropertyName(property);

        if (object instanceof ClassValue) {
          const currentValue = await this.accessClassStaticMemberAsync(object, memberExpr);
          const newValue = computeNewValue(currentValue);
          return await this.assignClassStaticMemberAsync(object, property, newValue);
        }

        const instanceClass = this.getInstanceClass(object);
        if (instanceClass) {
          const currentValue = this.getInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            property,
          );
          const newValue = computeNewValue(currentValue);
          return this.assignInstanceProperty(
            object as Record<string, any>,
            instanceClass,
            property,
            newValue,
          );
        }

        if (Array.isArray(object)) {
          return this.updateArrayProperty(object, property, computeNewValue);
        }

        const currentValue = object[property];
        const newValue = computeNewValue(currentValue);
        object[property] = newValue;
        return newValue;
      }
    }

    throw new InterpreterError("Invalid compound assignment target");
  }

  private async evaluateVariableDeclarationAsync(node: ESTree.VariableDeclaration): Promise<any> {
    const kind = node.kind as "let" | "const" | "var";

    // Check feature enablement based on declaration kind
    if ((kind === "let" || kind === "const") && !this.isFeatureEnabled("LetConst")) {
      throw new InterpreterError("LetConst is not enabled");
    }
    if (!this.isFeatureEnabled("VariableDeclarations")) {
      throw new InterpreterError("VariableDeclarations is not enabled");
    }

    this.validateVariableDeclarationKind(kind);

    let lastValue: any = undefined;

    for (const declarator of node.declarations) {
      // Handle destructuring patterns
      if (declarator.id.type === "ArrayPattern" || declarator.id.type === "ObjectPattern") {
        // Destructuring declaration
        if (declarator.init === null) {
          throw new InterpreterError("Destructuring declaration must have an initializer");
        }

        const value = await this.evaluateNodeAsync(declarator.init);
        await this.destructurePatternAsync(declarator.id, value, true, kind);
        lastValue = value;
        continue;
      }

      // Handle simple identifier
      if (declarator.id.type !== "Identifier") {
        throw new InterpreterError(`Unsupported declaration pattern: ${declarator.id.type}`);
      }

      const name = (declarator.id as ESTree.Identifier).name;

      if (kind === "var" && declarator.init === null) {
        this.environment.hoistVarBinding(name);
        lastValue = undefined;
        continue;
      }

      // When resuming from a yield, skip variables that have already been declared
      // (their values have already been assigned from the yield expression)
      if (this.isResumingFromYield && this.environment.has(name)) {
        // The variable was already declared in the first evaluation pass.
        // Just evaluate the init (which will return the received value) but don't redeclare.
        const value = declarator.init ? await this.evaluateNodeAsync(declarator.init) : undefined;
        // Use forceSet to update even const variables during yield resumption
        this.environment.forceSet(name, value);
        lastValue = value;
        continue;
      }

      let value = declarator.init ? await this.evaluateNodeAsync(declarator.init) : undefined;
      // Unwrap RawValue (used to prevent Promise auto-awaiting from NewExpression)
      if (value instanceof RawValue) {
        value = value.value;
      }

      this.validateConstInitializer(declarator, kind);

      this.environment.declare(name, value, kind);
      lastValue = value;
    }

    return lastValue;
  }

  private async evaluateBlockStatementAsync(node: ESTree.BlockStatement): Promise<any> {
    const previousEnvironment = this.environment;
    this.environment = new Environment(previousEnvironment);

    let result: any = undefined;

    try {
      this.hoistFunctionDeclarationsInScope(node.body);

      for (const statement of node.body) {
        if (statement.type === "FunctionDeclaration") {
          continue;
        }
        result = await this.evaluateNodeAsync(statement);
        if (this.shouldPropagateControlFlow(result)) {
          return result;
        }
      }
    } finally {
      this.environment = previousEnvironment;
    }

    return result;
  }

  private async evaluateIfStatementAsync(node: ESTree.IfStatement): Promise<any> {
    if (!this.isFeatureEnabled("IfStatement")) {
      throw new InterpreterError("IfStatement is not enabled");
    }

    const condition = await this.evaluateNodeAsync(node.test);

    if (condition) {
      return await this.evaluateNodeAsync(node.consequent);
    } else if (node.alternate) {
      return await this.evaluateNodeAsync(node.alternate);
    }

    return undefined;
  }

  private async evaluateWhileStatementAsync(node: ESTree.WhileStatement): Promise<any> {
    if (!this.isFeatureEnabled("WhileStatement")) {
      throw new InterpreterError("WhileStatement is not enabled");
    }

    const myLabel = this.currentLoopLabel;
    this.currentLoopLabel = null;

    let result: any = undefined;
    let iterations = 0;

    while (await this.evaluateNodeAsync(node.test)) {
      // Check execution limits at the start of each loop iteration
      this.checkExecutionLimits();
      this.checkLoopIterations(iterations++);

      result = await this.evaluateNodeAsync(node.body);

      const controlFlow = this.handleLoopControlFlow(result, myLabel);
      if (controlFlow.shouldReturn) {
        this.currentLoopLabel = myLabel;
        return controlFlow.value;
      }
      if (isControlFlowKind(result, "continue")) {
        result = undefined;
      }
      // Continue to next iteration (for continue signal or normal result)
    }

    this.currentLoopLabel = myLabel;
    return result;
  }

  private async evaluateDoWhileStatementAsync(node: ESTree.DoWhileStatement): Promise<any> {
    if (!this.isFeatureEnabled("DoWhileStatement")) {
      throw new InterpreterError("DoWhileStatement is not enabled");
    }

    const myLabel = this.currentLoopLabel;
    this.currentLoopLabel = null;

    let result: any = undefined;
    let iterations = 0;

    do {
      // Check execution limits at the start of each loop iteration
      this.checkExecutionLimits();
      this.checkLoopIterations(iterations++);

      result = await this.evaluateNodeAsync(node.body);

      const controlFlow = this.handleLoopControlFlow(result, myLabel);
      if (controlFlow.shouldReturn) {
        this.currentLoopLabel = myLabel;
        return controlFlow.value;
      }
      if (isControlFlowKind(result, "continue")) {
        result = undefined;
      }
      // Continue to next iteration (for continue signal or normal result)
    } while (await this.evaluateNodeAsync(node.test));

    this.currentLoopLabel = myLabel;
    return result;
  }

  private async evaluateForStatementAsync(node: ESTree.ForStatement): Promise<any> {
    if (!this.isFeatureEnabled("ForStatement")) {
      throw new InterpreterError("ForStatement is not enabled");
    }

    const myLabel = this.currentLoopLabel;
    this.currentLoopLabel = null;

    const previousEnv = this.environment;
    this.environment = new Environment(previousEnv);

    try {
      if (node.init) {
        await this.evaluateNodeAsync(node.init);
      }

      let result: any = undefined;
      let iterations = 0;

      while (true) {
        // Check execution limits at the start of each loop iteration
        this.checkExecutionLimits();
        this.checkLoopIterations(iterations++);

        if (node.test) {
          const condition = await this.evaluateNodeAsync(node.test);
          if (!condition) {
            break;
          }
        }

        result = await this.evaluateNodeAsync(node.body);

        // Check for return or break (before update for proper semantics)
        if (isControlFlowKind(result, "return")) {
          return result;
        }
        if (isControlFlowKind(result, "break")) {
          // Labeled break targeting a different label - propagate
          if (result.label !== null && result.label !== myLabel) {
            return result;
          }
          return undefined;
        }
        // Labeled continue targeting a different label - propagate
        if (
          isControlFlowKind(result, "continue") &&
          result.label !== null &&
          result.label !== myLabel
        ) {
          return result;
        }
        if (isControlFlowKind(result, "continue")) {
          result = undefined;
        }

        // Execute update expression (e.g., i++)
        // Note: continue should execute update before next iteration
        if (node.update) {
          await this.evaluateNodeAsync(node.update);
        }

        // Continue to next iteration (for continue signal or normal result)
      }

      return result;
    } finally {
      this.environment = previousEnv;
      this.currentLoopLabel = myLabel;
    }
  }

  private async evaluateForOfStatementAsync(node: ESTree.ForOfStatement): Promise<any> {
    if (!this.isFeatureEnabled("ForOfStatement")) {
      throw new InterpreterError("ForOfStatement is not enabled");
    }

    const myLabel = this.currentLoopLabel;
    this.currentLoopLabel = null;

    const previousEnv = this.environment;
    this.environment = new Environment(previousEnv);

    try {
      // Evaluate the iterable (right side)
      const iterableValue = await this.evaluateNodeAsync(node.right);

      // Get an iterator from the value
      // Support: arrays, generators, and any object with [Symbol.iterator] or [Symbol.asyncIterator]
      const { iterator, isAsync } = getAsyncIterator(
        iterableValue,
        "for...of requires an iterable (array, generator, or object with [Symbol.iterator])",
      );
      const shouldAwait = isAsync || node.await;

      // Extract variable information
      const { variableName, pattern, isDeclaration, variableKind } = extractForOfVariable(
        node.left,
      );

      let result: any = undefined;
      let iterations = 0;

      // Iterate using the iterator protocol
      while (true) {
        const iterResult = shouldAwait
          ? await this.withImmediateExecutionLimitCheckAsync(async () =>
              (iterator as AsyncIterator<any>).next(),
            )
          : this.withImmediateExecutionLimitCheck(() => (iterator as Iterator<any>).next());
        if (iterResult.done) {
          break;
        }
        // Check execution limits at the start of each loop iteration
        this.checkExecutionLimits();
        this.checkLoopIterations(iterations++);

        let currentValue = iterResult.value;
        if (node.await) {
          if (currentValue instanceof RawValue) {
            currentValue = currentValue.value;
          }
          currentValue = await currentValue;
        }

        if (isDeclaration) {
          // For declarations (let/const), create a new scope for each iteration
          const iterEnv = this.environment;
          this.environment = new Environment(iterEnv);

          // Declare the variable(s) with the current element
          if (pattern) {
            await this.destructurePatternAsync(pattern, currentValue, true, variableKind);
          } else {
            this.environment.declare(variableName!, currentValue, variableKind!);
          }

          // Execute loop body
          result = await this.evaluateNodeAsync(node.body);

          // Restore environment after iteration
          this.environment = iterEnv;
        } else {
          // For existing variables, just assign
          if (pattern) {
            await this.destructurePatternAsync(pattern, currentValue, false);
          } else {
            this.environment.set(variableName!, currentValue);
          }

          // Execute loop body
          result = await this.evaluateNodeAsync(node.body);
        }

        // Handle control flow
        if (isControlFlowKind(result, "break")) {
          // Call iterator.return() to allow cleanup (e.g., finally blocks in generators)
          if (typeof iterator.return === "function") {
            if (shouldAwait) {
              await this.withImmediateExecutionLimitCheckAsync(async () =>
                (iterator as AsyncIterator<any>).return?.(),
              );
            } else {
              this.withImmediateExecutionLimitCheck(() => (iterator as Iterator<any>).return?.());
            }
          }
          // Labeled break targeting a different label - propagate
          if (result.label !== null && result.label !== myLabel) {
            return result;
          }
          return undefined;
        }
        if (isControlFlowKind(result, "return")) {
          // Call iterator.return() to allow cleanup
          if (typeof iterator.return === "function") {
            if (shouldAwait) {
              await this.withImmediateExecutionLimitCheckAsync(async () =>
                (iterator as AsyncIterator<any>).return?.(),
              );
            } else {
              this.withImmediateExecutionLimitCheck(() => (iterator as Iterator<any>).return?.());
            }
          }
          return result;
        }
        // Labeled continue targeting a different label - propagate
        if (
          isControlFlowKind(result, "continue") &&
          result.label !== null &&
          result.label !== myLabel
        ) {
          if (typeof iterator.return === "function") {
            if (shouldAwait) {
              await this.withImmediateExecutionLimitCheckAsync(async () =>
                (iterator as AsyncIterator<any>).return?.(),
              );
            } else {
              this.withImmediateExecutionLimitCheck(() => (iterator as Iterator<any>).return?.());
            }
          }
          return result;
        }
        if (isControlFlowKind(result, "continue")) {
          result = undefined;
        }
        // continue signal (unlabeled or targeting this loop) just continues to the next iteration
      }

      return result;
    } finally {
      this.environment = previousEnv;
      this.currentLoopLabel = myLabel;
    }
  }

  private async evaluateForInStatementAsync(node: ESTree.ForInStatement): Promise<any> {
    if (!this.isFeatureEnabled("ForInStatement")) {
      throw new InterpreterError("ForInStatement is not enabled");
    }

    const myLabel = this.currentLoopLabel;
    this.currentLoopLabel = null;

    // Create a new environment for the for...in loop scope
    const previousEnv = this.environment;
    this.environment = new Environment(previousEnv);

    try {
      // Evaluate the object (right side)
      const obj = toForInObject(await this.evaluateNodeAsync(node.right));

      // Extract variable information
      const { variableName, isDeclaration, variableKind } = extractForInVariable(node.left);

      let result: any = undefined;
      let iterations = 0;

      const keys = enumerateForInKeys(obj);

      for (const key of keys) {
        // Check execution limits at the start of each loop iteration
        this.checkExecutionLimits();
        this.checkLoopIterations(iterations++);

        if (isDeclaration) {
          // For declarations (let/const), create a NEW scope for EACH iteration
          const iterEnv = this.environment;
          this.environment = new Environment(iterEnv);

          // Declare the variable with the current key
          this.environment.declare(variableName, key, variableKind!);

          // Execute loop body
          result = await this.evaluateNodeAsync(node.body);

          // Restore environment after iteration
          this.environment = iterEnv;
        } else {
          // For existing variables, just assign in the current scope
          this.environment.set(variableName, key);

          // Execute loop body
          result = await this.evaluateNodeAsync(node.body);
        }

        // Handle control flow
        const controlFlow = this.handleLoopControlFlow(result, myLabel);
        if (controlFlow.shouldReturn) {
          return controlFlow.value;
        }
        if (isControlFlowKind(result, "continue")) {
          result = undefined;
        }
      }

      return result;
    } finally {
      this.environment = previousEnv;
      this.currentLoopLabel = myLabel;
    }
  }

  private async evaluateSwitchStatementAsync(node: ESTree.SwitchStatement): Promise<any> {
    if (!this.isFeatureEnabled("SwitchStatement")) {
      throw new InterpreterError("SwitchStatement is not enabled");
    }

    this.hoistFunctionDeclarationsInSwitchCases(node.cases);

    // Evaluate the discriminant
    const discriminant = await this.evaluateNodeAsync(node.discriminant);

    let matched = false;
    let result: any = undefined;

    // Iterate through all cases
    for (const switchCase of node.cases) {
      if (!matched) {
        if (switchCase.test === null) {
          // Default case
          matched = true;
        } else {
          // Regular case - check if discriminant === test value
          const testValue = await this.evaluateNodeAsync(switchCase.test);
          if (discriminant === testValue) {
            matched = true;
          }
        }
      }

      // If matched, execute consequent statements
      if (matched) {
        for (const statement of switchCase.consequent) {
          if (statement.type === "FunctionDeclaration") {
            continue;
          }
          result = await this.evaluateNodeAsync(statement);

          if (isControlFlowKind(result, "return")) {
            return result;
          }

          if (isControlFlowKind(result, "break")) {
            return undefined;
          }

          if (isControlFlowKind(result, "continue")) {
            throw new InterpreterError("Illegal continue statement");
          }
        }
      }
    }

    return result;
  }

  private async evaluateReturnStatementAsync(node: ESTree.ReturnStatement): Promise<any> {
    let value = node.argument ? await this.evaluateNodeAsync(node.argument) : undefined;
    // Unwrap RawValue (used to prevent Promise auto-awaiting from call/new expressions)
    if (value instanceof RawValue) {
      value = value.value;
    }
    return new ControlFlowSignal("return", value);
  }

  private async evaluateAwaitExpressionAsync(node: ESTree.AwaitExpression): Promise<any> {
    if (!this.isFeatureEnabled("AsyncAwait")) {
      throw new InterpreterError("AsyncAwait is not enabled");
    }

    // Evaluate the argument (which should be a promise)
    let value = await this.evaluateNodeAsync(node.argument);

    // Unwrap RawValue (used to prevent Promise auto-awaiting from call/new expressions)
    if (value instanceof RawValue) {
      value = value.value;
    }

    // Security: Block awaiting host functions directly
    // This prevents exposing the raw host function to the host via the HostFunctionValue wrapper
    if (value instanceof HostFunctionValue) {
      throw new InterpreterError("Cannot await a host function. Did you mean to call it with ()?");
    }

    // Note: We don't block awaiting FunctionValue (sandbox functions) because:
    // 1. They can be legitimately returned from async functions
    // 2. The information disclosure (params, body, closure) already exists when returning functions
    // 3. The host should treat returned values as opaque (documented security consideration)

    // Await the promise (or pass through non-promise values)
    return await this.withImmediateExecutionLimitCheckAsync(async () => value);
  }

  private async evaluateImportExpressionAsync(node: ESTree.ImportExpression): Promise<any> {
    if (!this.isFeatureEnabled("DynamicImport")) {
      throw new InterpreterError("DynamicImport is not enabled");
    }
    if (!this.moduleSystem) {
      throw new InterpreterError("Module system is not enabled");
    }

    let sourceValue = await this.evaluateNodeAsync(node.source);
    if (isControlFlowKind(sourceValue, "yield")) {
      return sourceValue;
    }
    if (sourceValue instanceof RawValue) {
      sourceValue = sourceValue.value;
    }
    if (typeof sourceValue !== "string") {
      throw new InterpreterError("Dynamic import specifier must resolve to a string");
    }

    const importerChain = this.moduleSystem.getImporterChain();
    const importerPath =
      importerChain.length > 0 ? (importerChain[importerChain.length - 1] ?? null) : null;
    const promise = this.resolveModuleExports(sourceValue, importerPath).then((exports) =>
      ReadOnlyProxy.wrap(exports, `import("${sourceValue}")`, this.securityOptions),
    );
    this.trackPendingDynamicImport(promise);

    return new RawValue(promise);
  }

  /**
   * Evaluate yield expression (sync): yield value or yield* iterable
   * Returns a yield signal that will be caught by the generator executor
   */
  private evaluateYieldExpression(node: ESTree.YieldExpression): any {
    if (!this.isFeatureEnabled("YieldExpression")) {
      throw new InterpreterError("YieldExpression is not enabled");
    }
    if (!this.isFeatureEnabled("Generators") && !this.isFeatureEnabled("AsyncGenerators")) {
      throw new InterpreterError(
        "YieldExpression requires Generators or AsyncGenerators to be enabled",
      );
    }

    // Track which yield we're at in the current evaluation
    const currentYieldIndex = this.yieldCurrentIndex++;

    // If we're resuming from a yield, check if this yield has already been satisfied
    if (this.isResumingFromYield) {
      // If this yield's index is less than the resume index, it was already satisfied
      // Return the stored received value
      if (currentYieldIndex < this.yieldResumeIndex) {
        return this.yieldReceivedValues[currentYieldIndex];
      }

      // If this is the yield we're resuming at, return the received value
      if (currentYieldIndex === this.yieldResumeIndex && this.pendingYieldReceivedValue?.hasValue) {
        const receivedValue = this.pendingYieldReceivedValue.value;
        this.pendingYieldReceivedValue = undefined;
        // Store the received value for future re-evaluations
        this.yieldReceivedValues[currentYieldIndex] = receivedValue;
        this.yieldResumeIndex++; // Mark this yield as satisfied
        return receivedValue;
      }
    }

    const value = node.argument ? this.evaluateNode(node.argument) : undefined;
    const delegate = node.delegate || false;

    return new ControlFlowSignal("yield", value, null, delegate);
  }

  /**
   * Evaluate yield expression (async): yield value or yield* iterable
   * Returns a yield signal that will be caught by the async generator executor
   */
  private async evaluateYieldExpressionAsync(node: ESTree.YieldExpression): Promise<any> {
    if (!this.isFeatureEnabled("YieldExpression")) {
      throw new InterpreterError("YieldExpression is not enabled");
    }
    if (!this.isFeatureEnabled("Generators") && !this.isFeatureEnabled("AsyncGenerators")) {
      throw new InterpreterError(
        "YieldExpression requires Generators or AsyncGenerators to be enabled",
      );
    }

    // Track which yield we're at in the current evaluation
    const currentYieldIndex = this.yieldCurrentIndex++;

    // If we're resuming from a yield, check if this yield has already been satisfied
    if (this.isResumingFromYield) {
      // If this yield's index is less than the resume index, it was already satisfied
      // Return the stored received value
      if (currentYieldIndex < this.yieldResumeIndex) {
        return this.yieldReceivedValues[currentYieldIndex];
      }

      // If this is the yield we're resuming at, return the received value
      if (currentYieldIndex === this.yieldResumeIndex && this.pendingYieldReceivedValue?.hasValue) {
        const receivedValue = this.pendingYieldReceivedValue.value;
        this.pendingYieldReceivedValue = undefined;
        // Store the received value for future re-evaluations
        this.yieldReceivedValues[currentYieldIndex] = receivedValue;
        this.yieldResumeIndex++; // Mark this yield as satisfied
        return receivedValue;
      }
    }

    const value = node.argument ? await this.evaluateNodeAsync(node.argument) : undefined;
    const delegate = node.delegate || false;

    return new ControlFlowSignal("yield", value, null, delegate);
  }

  /**
   * Evaluate throw statement (async): throw expression
   * Throws an InterpreterError with the evaluated expression
   */
  private async evaluateThrowStatementAsync(node: ESTree.ThrowStatement): Promise<any> {
    if (!this.isFeatureEnabled("ThrowStatement")) {
      throw new InterpreterError("ThrowStatement is not enabled");
    }

    const value = await this.evaluateNodeAsync(node.argument);
    const error = new InterpreterError(`Uncaught ${String(value)}`);
    error.thrownValue = value;
    throw error;
  }

  /**
   * Evaluate try/catch/finally statement (async)
   * Handles exception flow with proper cleanup
   */
  private async evaluateTryStatementAsync(node: ESTree.TryStatement): Promise<any> {
    if (!this.isFeatureEnabled("TryCatchStatement")) {
      throw new InterpreterError("TryCatchStatement is not enabled");
    }

    let tryResult: any = undefined;
    let caughtError: any = null;
    let finallyHasOverride = false;
    let finallyOverrideValue: any = undefined;

    // Execute try block
    try {
      tryResult = await this.evaluateBlockStatementAsync(node.block);
    } catch (error) {
      caughtError = error;

      // If there's a catch clause, execute it
      if (node.handler) {
        // Create new scope for catch block
        const previousEnvironment = this.environment;
        this.environment = new Environment(previousEnvironment);

        try {
          // Bind error to catch parameter if provided
          if (node.handler.param) {
            if (node.handler.param.type === "Identifier") {
              this.environment.declare(node.handler.param.name, this.markSandboxHeld(error), "let");
            } else if (
              node.handler.param.type === "ObjectPattern" ||
              node.handler.param.type === "ArrayPattern"
            ) {
              // Use original thrown value for destructuring
              const value =
                error instanceof InterpreterError && "thrownValue" in error
                  ? error.thrownValue
                  : error;
              await this.destructurePatternAsync(node.handler.param, value, true, "let");
            }
          }

          // Execute catch block
          tryResult = await this.evaluateBlockStatementAsync(node.handler.body);
          caughtError = null; // Error was handled
        } finally {
          // Restore environment
          this.environment = previousEnvironment;
        }
      }
    } finally {
      // Always execute finally block if present
      if (node.finalizer) {
        const finallyResult = await this.evaluateBlockStatementAsync(node.finalizer);

        // If finally block has control flow (return/break/continue), it overrides try/catch
        if (this.shouldFinallyOverride(finallyResult)) {
          finallyHasOverride = true;
          finallyOverrideValue = finallyResult;
        }
      }
    }

    if (finallyHasOverride) {
      return finallyOverrideValue;
    }

    // Re-throw if error wasn't caught
    if (caughtError !== null) {
      throw caughtError;
    }

    return tryResult;
  }

  /**
   * Destructure a pattern and assign/declare variables (async)
   */
  // Public for GeneratorValue/AsyncGeneratorValue access. Internal use only.
  public async destructurePatternAsync(
    pattern: ESTree.ArrayPattern | ESTree.ObjectPattern,
    value: any,
    declare: boolean,
    kind?: "let" | "const" | "var",
  ): Promise<void> {
    if (!this.isFeatureEnabled("Destructuring")) {
      throw new InterpreterError("Destructuring is not enabled");
    }

    if (pattern.type === "ArrayPattern") {
      await this.destructureArrayPatternAsync(pattern, value, declare, kind);
    } else if (pattern.type === "ObjectPattern") {
      await this.destructureObjectPatternAsync(pattern, value, declare, kind);
    }
  }

  /**
   * Destructure array pattern (async): [a, b, c]
   */
  private async destructureArrayPatternAsync(
    pattern: ESTree.ArrayPattern,
    value: any,
    declare: boolean,
    kind?: "let" | "const" | "var",
  ): Promise<void> {
    const iterator = this.arrayDestructuringIterator(value);

    // Process each element in the pattern
    for (let i = 0; i < pattern.elements.length; i++) {
      const element = pattern.elements[i];
      if (element === null || element === undefined) {
        // Hole in array pattern: let [a, , c] = [1, 2, 3]
        this.nextArrayDestructuringValue(iterator);
        continue;
      }

      if (element.type === "Identifier") {
        // Simple identifier: a
        const elementValue = this.nextArrayDestructuringValue(iterator);
        this.bindDestructuredIdentifier(element.name, elementValue, declare, kind);
      } else if (element.type === "ArrayPattern" || element.type === "ObjectPattern") {
        // Nested destructuring: [a, [b, c]]
        const elementValue = this.nextArrayDestructuringValue(iterator);
        await this.destructurePatternAsync(element, elementValue, declare, kind);
      } else if (element.type === "RestElement") {
        // Rest element: [...rest] - collect remaining array elements
        const restName = this.getRestElementName(element);
        // Collect all remaining elements from current position
        const remainingValues = this.markSandboxContainer(
          this.remainingArrayDestructuringValues(iterator),
        );
        this.bindDestructuredIdentifier(restName, remainingValues, declare, kind);

        // Rest must be last element, so we break
        break;
      } else {
        // Must be AssignmentPattern (default value: a = 5)
        // TypeScript doesn't narrow this properly, so we handle it as the else case
        const elementValue = this.nextArrayDestructuringValue(iterator);
        await this.handleAssignmentPatternAsync(
          element as unknown as ESTree.AssignmentPattern,
          elementValue,
          declare,
          kind,
        );
      }
    }
  }

  /**
   * Destructure object pattern (async): {x, y}
   */
  private async destructureObjectPatternAsync(
    pattern: ESTree.ObjectPattern,
    value: any,
    declare: boolean,
    kind?: "let" | "const" | "var",
  ): Promise<void> {
    const source = this.coerceObjectDestructuringSource(value);

    // Track which keys have been destructured (needed for rest)
    const destructuredKeys = new Set<string | symbol>();
    let restElement: ESTree.RestElement | null = null;

    // First pass: Process regular properties and track keys
    for (const property of pattern.properties) {
      if (property.type === "RestElement") {
        // Save rest element for later processing (must be processed after all other properties)
        restElement = property as ESTree.RestElement;
        continue;
      }

      if (property.type === "Property") {
        // Extract the key (property name in source object)
        let key: string | symbol;
        if (property.computed) {
          // Computed property: {[expr]: value}
          key = await this.evaluateComputedPropertyKeyAsync(property.key as ESTree.Expression);
          this.validateDynamicPropertyKey(key);
        } else {
          // Static property: {x} or {x: newName}
          key = (property.key as ESTree.Identifier).name;
        }

        // Track this key as destructured
        destructuredKeys.add(key);

        // Get the value from the source object
        const propValue = source[key];

        // Extract the target (where to assign)
        const target = property.value;

        if (target.type === "Identifier") {
          // Simple: {x} or {x: newName}
          this.bindDestructuredIdentifier(target.name, propValue, declare, kind);
        } else if (target.type === "AssignmentPattern") {
          // Default value: {x = 5}
          await this.handleAssignmentPatternAsync(target, propValue, declare, kind);
        } else if (target.type === "ArrayPattern" || target.type === "ObjectPattern") {
          // Nested destructuring: {a: {b}}
          await this.destructurePatternAsync(target, propValue, declare, kind);
        } else {
          throw new InterpreterError(`Unsupported object pattern value: ${target.type}`);
        }
      } else {
        const propertyType = (property as ESTree.Node).type;
        throw new InterpreterError(`Unsupported object pattern property: ${propertyType}`);
      }
    }

    // Second pass: Handle rest element if present
    if (restElement) {
      const restName = this.getRestElementName(restElement);
      const restObj: Record<PropertyKey, any> = this.markSandboxContainer({});

      // Collect all non-destructured properties
      for (const key of Reflect.ownKeys(source)) {
        if (!destructuredKeys.has(key) && Object.prototype.propertyIsEnumerable.call(source, key)) {
          if (typeof key === "string") {
            validatePropertyName(key); // Security: prevent prototype pollution
          } else {
            this.validateSymbolProperty(key);
          }

          const val = source[key];
          restObj[key] = val;
        }
      }

      this.trackObjectAllocation(restObj);
      this.bindDestructuredIdentifier(restName, restObj, declare, kind);
    }
  }

  /**
   * Handle assignment pattern (async) (default values): a = 5
   */
  private async handleAssignmentPatternAsync(
    pattern: ESTree.AssignmentPattern,
    value: any,
    declare: boolean,
    kind?: "let" | "const" | "var",
  ): Promise<void> {
    if (!this.isFeatureEnabled("DefaultParameters")) {
      throw new InterpreterError("DefaultParameters is not enabled");
    }

    // Use default if value is undefined
    const defaultExpr = pattern.right;
    if (!defaultExpr) {
      throw new InterpreterError("Assignment pattern must have a default value");
    }
    const finalValue = value === undefined ? await this.evaluateNodeAsync(defaultExpr) : value;

    const left = pattern.left;

    if (left.type === "Identifier") {
      const name = left.name;
      if (declare) {
        this.environment.declare(name, finalValue, kind!);
      } else {
        this.environment.set(name, finalValue);
      }
    } else if (left.type === "ArrayPattern" || left.type === "ObjectPattern") {
      // Nested pattern with default: [a = [1, 2]]
      await this.destructurePatternAsync(left, finalValue, declare, kind);
    }
    // Note: TypeScript exhaustively checks all valid types above
    // Any other type would be a parser error, not a runtime case
  }

  private async evaluateMetaPropertyAsync(node: ESTree.MetaProperty): Promise<any> {
    return this.evaluateMetaProperty(node);
  }

  private async evaluateMemberExpressionAsync(node: ESTree.MemberExpression): Promise<any> {
    if (!this.isFeatureEnabled("MemberExpression")) {
      throw new InterpreterError("MemberExpression is not enabled");
    }

    // Handle super.method() or super.property access
    if (node.object.type === "Super") {
      return this.evaluateSuperMemberAccess(node);
    }

    let object = await this.evaluateNodeAsync(node.object);
    // Unwrap RawValue (used to prevent Promise auto-awaiting from call/new expressions)
    if (object instanceof RawValue) {
      object = object.value;
    }
    return this.resolveMemberExpressionValueAsync(node, object);
  }

  private async resolveMemberExpressionValueAsync(
    node: ESTree.MemberExpression,
    object: any,
  ): Promise<any> {
    // Preserve optional chaining short-circuit semantics.
    if (isControlFlowKind(object, "optional-chain")) {
      return object;
    }
    if (node.optional && (object === null || object === undefined)) {
      return OPTIONAL_CHAIN_SHORT_CIRCUIT;
    }

    this.validateMemberAccess(object);

    // Handle private field access (must check before ClassValue handling)
    if (node.property.type === "PrivateIdentifier") {
      if (!this.isFeatureEnabled("PrivateFields")) {
        throw new InterpreterError("PrivateFields is not enabled");
      }
      return this.accessPrivateField(object, (node.property as ESTree.PrivateIdentifier).name);
    }

    // Handle static member access on classes
    if (object instanceof ClassValue) {
      return this.accessClassStaticMember(object, node);
    }

    const instanceClass = this.getInstanceClass(object);
    if (instanceClass) {
      if (node.computed) {
        const property = await this.evaluateComputedPropertyKeyAsync(
          node.property as ESTree.Expression,
        );
        this.validateDynamicPropertyKey(property);
        return this.getInstanceProperty(
          object as Record<string | symbol, any>,
          instanceClass,
          property,
        );
      }

      if (node.property.type !== "Identifier") {
        throw new InterpreterError("Invalid property access");
      }
      const property = (node.property as ESTree.Identifier).name;
      if (
        !this.shouldSkipPropertyValidation(object) ||
        this.shouldForcePropertyValidation(property)
      ) {
        validatePropertyName(property);
      }
      return this.getInstanceProperty(
        object as Record<string | symbol, any>,
        instanceClass,
        property,
      );
    }

    if (node.computed) {
      const property = await this.evaluateNodeAsync(node.property);
      if (typeof property === "symbol") {
        return this.resolveSymbolPropertyAccess(object, property);
      }
      if (Array.isArray(object)) {
        return this.accessArrayProperty(object, property);
      }

      if (object === null || object === undefined) {
        throw new InterpreterError("Computed property access requires an array or object");
      }

      const propName = String(property);
      if (!(object instanceof HostFunctionValue)) {
        if (
          !this.shouldSkipPropertyValidation(object) ||
          this.shouldForcePropertyValidation(propName)
        ) {
          validatePropertyName(propName);
        }
      }
      return this.resolveStringPropertyAccess(object, propName);
    } else {
      // obj.prop - direct property access
      // Note: PrivateIdentifier is handled earlier in the function
      if (node.property.type !== "Identifier") {
        throw new InterpreterError("Invalid property access");
      }
      const property = (node.property as ESTree.Identifier).name;
      if (
        !this.shouldSkipPropertyValidation(object) ||
        this.shouldForcePropertyValidation(property)
      ) {
        validatePropertyName(property);
      }

      return this.resolveStringPropertyAccess(object, property);
    }
  }

  private async evaluateArrayExpressionAsync(node: ESTree.ArrayExpression): Promise<any> {
    if (!this.isFeatureEnabled("ArrayLiterals")) {
      throw new InterpreterError("ArrayLiterals is not enabled");
    }

    const elements: any[] = [];

    for (const element of node.elements) {
      if (element === null) {
        elements.length += 1;
      } else if (element.type === "SpreadElement") {
        // Spread element: [...arr] - expand array into individual elements
        if (!this.isFeatureEnabled("SpreadOperator")) {
          throw new InterpreterError("SpreadOperator is not enabled");
        }

        const spreadValue = await this.evaluateNodeAsync(
          (element as ESTree.SpreadElement).argument,
        );
        const spreadArray = this.validateArraySpread(spreadValue);
        this.appendSpreadArgs(elements, spreadArray);
      } else {
        let val = await this.evaluateNodeAsync(element);
        // Unwrap RawValue (used to prevent Promise auto-awaiting from call/new expressions)
        if (val instanceof RawValue) {
          val = val.value;
        }
        elements.push(val);
      }
    }

    this.trackArrayAllocation(elements);

    return this.markSandboxContainer(elements);
  }

  private async evaluateObjectExpressionAsync(node: ESTree.ObjectExpression): Promise<any> {
    if (!this.isFeatureEnabled("ObjectLiterals")) {
      throw new InterpreterError("ObjectLiterals is not enabled");
    }

    const obj: Record<PropertyKey, any> = {};

    for (const property of node.properties) {
      if (property.type === "SpreadElement") {
        // Spread element: {...obj} - expand object properties
        if (!this.isFeatureEnabled("SpreadOperator")) {
          throw new InterpreterError("SpreadOperator is not enabled");
        }

        const spreadValue = await this.evaluateNodeAsync(
          (property as ESTree.SpreadElement).argument,
        );
        const spreadSource = this.objectSpreadSource(spreadValue);
        if (spreadSource !== null) {
          this.copyObjectSpreadProperties(obj, spreadSource);
        }
      } else if (property.type === "Property") {
        // Evaluate expression for computed properties
        const computedKey = property.computed ? await this.evaluateNodeAsync(property.key) : null;
        const key =
          computedKey !== null
            ? typeof computedKey === "symbol"
              ? computedKey
              : String(computedKey)
            : this.extractPropertyKey(property.key);

        // Validate string keys for prototype pollution, skip for symbols
        if (typeof key === "string") {
          validatePropertyName(key);
        }

        if (property.kind === "get" || property.kind === "set") {
          // Getter/setter property
          const funcValue = (await this.evaluateNodeAsync(property.value)) as FunctionValue;
          const descriptor = Object.getOwnPropertyDescriptor(obj, key) || {
            configurable: true,
            enumerable: true,
          };
          if (property.kind === "get") {
            descriptor.get = () => this.executeSandboxFunction(funcValue, [], obj);
          } else {
            descriptor.set = (v: any) => this.executeSandboxFunction(funcValue, [v], obj);
          }
          Object.defineProperty(obj, key, descriptor);
        } else {
          // Regular property or method shorthand
          const value = await this.evaluateNodeAsync(property.value);
          (obj as any)[key] = value;
        }
      } else {
        const propertyType = (property as ESTree.Node).type;
        throw new InterpreterError(`Unsupported object property type: ${propertyType}`);
      }
    }

    this.trackObjectAllocation(obj);

    return this.markSandboxContainer(obj);
  }

  /**
   * Evaluate template literal (async): `hello ${name}`
   */
  private async evaluateTemplateLiteralAsync(node: ESTree.TemplateLiteral): Promise<string> {
    if (!this.isFeatureEnabled("TemplateLiterals")) {
      throw new InterpreterError("TemplateLiterals is not enabled");
    }

    // Evaluate all expressions asynchronously
    const expressionValues = await this.collectNodeValuesAsync(node.expressions, async (expr) => {
      if (!expr) {
        throw new InterpreterError("Template literal missing expression");
      }
      return await this.evaluateNodeAsync(expr);
    });

    // Build the final string using shared logic
    return this.buildTemplateLiteralString(node.quasis, expressionValues);
  }

  private async evaluateTaggedTemplateExpressionAsync(
    node: ESTree.TaggedTemplateExpression,
  ): Promise<any> {
    if (!this.isFeatureEnabled("TemplateLiterals")) {
      throw new InterpreterError("TemplateLiterals is not enabled");
    }

    const tag = await this.evaluateNodeAsync(node.tag);
    const strings = this.buildTaggedTemplateStrings(node.quasi);
    const values = await this.collectNodeValuesAsync(node.quasi.expressions, (expr) =>
      this.evaluateNodeAsync(expr),
    );
    const args = [strings, ...values];
    return await this.callTagFunction(tag, args, true);
  }

  private async evaluateSequenceExpressionAsync(node: ESTree.SequenceExpression): Promise<any> {
    return await this.evaluateNodeListAsync(node.expressions, (expr) =>
      this.evaluateNodeAsync(expr),
    );
  }

  /**
   * Async version of evaluateChainExpression for optional chaining
   */
  private async evaluateChainExpressionAsync(node: ESTree.ChainExpression): Promise<any> {
    if (!this.isFeatureEnabled("OptionalChaining")) {
      throw new InterpreterError("OptionalChaining is not enabled");
    }

    const result = await this.evaluateNodeAsync(node.expression);
    return this.finalizeOptionalChain(result);
  }

  // ============================================================================
  // CLASS SUPPORT (ES6)
  // ============================================================================

  /**
   * Evaluate a class declaration: class Foo { }
   * Binds the class to the environment and returns undefined.
   */
  private evaluateClassDeclaration(node: ESTree.ClassDeclaration): undefined {
    if (!this.isFeatureEnabled("Classes")) {
      throw new InterpreterError("Classes is not enabled");
    }

    const classValue = this.buildClassValue(node);

    // For declarations, bind to the environment
    if (node.id) {
      this.environment.declare(node.id.name, classValue, "let");
    }

    return undefined;
  }

  /**
   * Async version of evaluateClassDeclaration
   */
  private async evaluateClassDeclarationAsync(node: ESTree.ClassDeclaration): Promise<undefined> {
    if (!this.isFeatureEnabled("Classes")) {
      throw new InterpreterError("Classes is not enabled");
    }

    const classValue = await this.buildClassValueAsync(node);

    if (node.id) {
      this.environment.declare(node.id.name, classValue, "let");
    }

    return undefined;
  }

  /**
   * Evaluate a class expression: const Foo = class { }
   * Returns the ClassValue.
   */
  private evaluateClassExpression(node: ESTree.ClassExpression): ClassValue {
    if (!this.isFeatureEnabled("Classes")) {
      throw new InterpreterError("Classes is not enabled");
    }

    return this.buildClassValue(node);
  }

  /**
   * Async version of evaluateClassExpression
   */
  private async evaluateClassExpressionAsync(node: ESTree.ClassExpression): Promise<ClassValue> {
    if (!this.isFeatureEnabled("Classes")) {
      throw new InterpreterError("Classes is not enabled");
    }

    return await this.buildClassValueAsync(node);
  }

  /**
   * Handle the super keyword.
   * Returns a marker that CallExpression/MemberExpression can detect.
   */
  private evaluateSuper(): SuperBinding {
    if (!this.currentSuperBinding) {
      throw new InterpreterError("'super' keyword is only valid inside a class");
    }

    return this.currentSuperBinding;
  }

  /**
   * Build a ClassValue from a class declaration or expression AST node.
   */
  private buildClassValue(node: ESTree.ClassDeclaration | ESTree.ClassExpression): ClassValue {
    // Evaluate superclass if present
    let parentClass: ClassValue | null = null;
    if (node.superClass) {
      const superValue = this.evaluateNode(node.superClass);
      if (!(superValue instanceof ClassValue)) {
        throw new InterpreterError("Class extends clause requires a class constructor");
      }
      parentClass = superValue;
    }

    return this.processClassBody(node, parentClass);
  }

  /**
   * Async version of buildClassValue
   */
  private async buildClassValueAsync(
    node: ESTree.ClassDeclaration | ESTree.ClassExpression,
  ): Promise<ClassValue> {
    let parentClass: ClassValue | null = null;
    if (node.superClass) {
      const superValue = await this.evaluateNodeAsync(node.superClass);
      if (!(superValue instanceof ClassValue)) {
        throw new InterpreterError("Class extends clause requires a class constructor");
      }
      parentClass = superValue;
    }

    return await this.processClassBodyAsync(node, parentClass);
  }

  /**
   * Process the class body and create maps of methods, getters, setters.
   */
  private processClassBody(
    node: ESTree.ClassDeclaration | ESTree.ClassExpression,
    parentClass: ClassValue | null,
  ): ClassValue {
    const instanceMethods = new Map<string | symbol, FunctionValue>();
    const staticMethods = new Map<string | symbol, FunctionValue>();
    const instanceGetters = new Map<string | symbol, FunctionValue>();
    const instanceSetters = new Map<string | symbol, FunctionValue>();
    const staticGetters = new Map<string | symbol, FunctionValue>();
    const staticSetters = new Map<string | symbol, FunctionValue>();
    const instanceFields: ClassFieldInitializer[] = [];
    const staticFields = new Map<string | symbol, any>();
    const privateInstanceMethods = new Map<string, FunctionValue>();
    const privateStaticMethods = new Map<string, FunctionValue>();
    const privateStaticFields = new Map<string, any>();
    let constructorMethod: FunctionValue | null = null;

    const previousEnvironment = this.environment;
    const classEnv = new Environment(this.environment);
    const className = node.id?.name ?? null;

    const classValue = new ClassValue(
      className,
      null,
      instanceMethods,
      staticMethods,
      instanceGetters,
      instanceSetters,
      staticGetters,
      staticSetters,
      parentClass,
      classEnv,
      instanceFields,
      staticFields,
      privateInstanceMethods,
      privateStaticMethods,
      privateStaticFields,
    );

    if (className) {
      classEnv.declare(className, classValue, "const");
    }

    this.environment = classEnv;

    try {
      for (const element of node.body.body) {
        if (element.type === "MethodDefinition") {
          const methodDef = element as ESTree.MethodDefinition;
          const isPrivate = methodDef.key?.type === "PrivateIdentifier";

          if (isPrivate) {
            if (!this.isFeatureEnabled("PrivateFields")) {
              throw new InterpreterError("PrivateFields is not enabled");
            }

            const methodName = (methodDef.key as ESTree.PrivateIdentifier).name;
            const funcValue = this.createMethodFunction(
              methodDef.value as ESTree.FunctionExpression,
            );

            if (methodDef.static) {
              privateStaticMethods.set(methodName, funcValue);
            } else {
              privateInstanceMethods.set(methodName, funcValue);
            }
          } else {
            const methodName = this.extractClassMethodName(methodDef);

            if (methodDef.kind !== "constructor") {
              this.validateDynamicPropertyKey(methodName);
            }

            const funcValue = this.createMethodFunction(
              methodDef.value as ESTree.FunctionExpression,
            );

            if (methodDef.kind === "constructor") {
              constructorMethod = funcValue;
            } else if (methodDef.kind === "get") {
              if (methodDef.static) {
                staticMethods.delete(methodName);
                staticGetters.set(methodName, funcValue);
              } else {
                instanceMethods.delete(methodName);
                instanceGetters.set(methodName, funcValue);
              }
            } else if (methodDef.kind === "set") {
              if (methodDef.static) {
                staticMethods.delete(methodName);
                staticSetters.set(methodName, funcValue);
              } else {
                instanceMethods.delete(methodName);
                instanceSetters.set(methodName, funcValue);
              }
            } else {
              if (methodDef.static) {
                staticGetters.delete(methodName);
                staticSetters.delete(methodName);
                staticMethods.set(methodName, funcValue);
              } else {
                instanceGetters.delete(methodName);
                instanceSetters.delete(methodName);
                instanceMethods.set(methodName, funcValue);
              }
            }
          }
        } else if (element.type === "PropertyDefinition") {
          const propDef = element as ESTree.PropertyDefinition;
          const isPrivate = propDef.key?.type === "PrivateIdentifier";

          if (isPrivate) {
            if (!this.isFeatureEnabled("PrivateFields")) {
              throw new InterpreterError("PrivateFields is not enabled");
            }

            const fieldName = (propDef.key as ESTree.PrivateIdentifier).name;

            if (propDef.static) {
              const value = propDef.value
                ? this.evaluateStaticFieldInitializer(classValue, propDef.value)
                : undefined;
              privateStaticFields.set(fieldName, value);
            } else {
              instanceFields.push({
                name: fieldName,
                initializer: propDef.value,
                computed: false,
                keyNode: propDef.key,
                isPrivate: true,
              });
            }
          } else {
            if (!this.isFeatureEnabled("ClassFields")) {
              throw new InterpreterError("ClassFields is not enabled");
            }

            const fieldName = this.extractPropertyDefinitionName(propDef);

            this.validateDynamicPropertyKey(fieldName);

            if (propDef.static) {
              const value = propDef.value
                ? this.evaluateStaticFieldInitializer(classValue, propDef.value)
                : undefined;
              staticFields.set(fieldName, value);
            } else {
              instanceFields.push({
                name: fieldName,
                initializer: propDef.value,
                computed: propDef.computed,
                keyNode: propDef.key,
                isPrivate: false,
              });
            }
          }
        } else if (element.type === "StaticBlock") {
          if (!this.isFeatureEnabled("StaticBlocks")) {
            throw new InterpreterError("StaticBlocks is not enabled");
          }
          this.executeStaticBlock(element as ESTree.StaticBlock, classValue);
        }
      }
    } finally {
      this.environment = previousEnvironment;
    }

    classValue.constructorMethod = constructorMethod;
    this.tagClassMethods(classValue);

    return classValue;
  }

  /**
   * Async version of processClassBody.
   */
  private async processClassBodyAsync(
    node: ESTree.ClassDeclaration | ESTree.ClassExpression,
    parentClass: ClassValue | null,
  ): Promise<ClassValue> {
    const instanceMethods = new Map<string | symbol, FunctionValue>();
    const staticMethods = new Map<string | symbol, FunctionValue>();
    const instanceGetters = new Map<string | symbol, FunctionValue>();
    const instanceSetters = new Map<string | symbol, FunctionValue>();
    const staticGetters = new Map<string | symbol, FunctionValue>();
    const staticSetters = new Map<string | symbol, FunctionValue>();
    const instanceFields: ClassFieldInitializer[] = [];
    const staticFields = new Map<string | symbol, any>();
    const privateInstanceMethods = new Map<string, FunctionValue>();
    const privateStaticMethods = new Map<string, FunctionValue>();
    const privateStaticFields = new Map<string, any>();
    let constructorMethod: FunctionValue | null = null;

    const previousEnvironment = this.environment;
    const classEnv = new Environment(this.environment);
    const className = node.id?.name ?? null;

    const classValue = new ClassValue(
      className,
      null,
      instanceMethods,
      staticMethods,
      instanceGetters,
      instanceSetters,
      staticGetters,
      staticSetters,
      parentClass,
      classEnv,
      instanceFields,
      staticFields,
      privateInstanceMethods,
      privateStaticMethods,
      privateStaticFields,
    );

    if (className) {
      classEnv.declare(className, classValue, "const");
    }

    this.environment = classEnv;

    try {
      for (const element of node.body.body) {
        if (element.type === "MethodDefinition") {
          const methodDef = element as ESTree.MethodDefinition;
          const isPrivate = methodDef.key?.type === "PrivateIdentifier";

          if (isPrivate) {
            if (!this.isFeatureEnabled("PrivateFields")) {
              throw new InterpreterError("PrivateFields is not enabled");
            }

            const methodName = (methodDef.key as ESTree.PrivateIdentifier).name;
            const funcValue = this.createMethodFunction(
              methodDef.value as ESTree.FunctionExpression,
            );

            if (methodDef.static) {
              privateStaticMethods.set(methodName, funcValue);
            } else {
              privateInstanceMethods.set(methodName, funcValue);
            }
          } else {
            const methodName = await this.extractClassMethodNameAsync(methodDef);

            if (methodDef.kind !== "constructor") {
              this.validateDynamicPropertyKey(methodName);
            }

            const funcValue = this.createMethodFunction(
              methodDef.value as ESTree.FunctionExpression,
            );

            if (methodDef.kind === "constructor") {
              constructorMethod = funcValue;
            } else if (methodDef.kind === "get") {
              if (methodDef.static) {
                staticMethods.delete(methodName);
                staticGetters.set(methodName, funcValue);
              } else {
                instanceMethods.delete(methodName);
                instanceGetters.set(methodName, funcValue);
              }
            } else if (methodDef.kind === "set") {
              if (methodDef.static) {
                staticMethods.delete(methodName);
                staticSetters.set(methodName, funcValue);
              } else {
                instanceMethods.delete(methodName);
                instanceSetters.set(methodName, funcValue);
              }
            } else {
              if (methodDef.static) {
                staticGetters.delete(methodName);
                staticSetters.delete(methodName);
                staticMethods.set(methodName, funcValue);
              } else {
                instanceGetters.delete(methodName);
                instanceSetters.delete(methodName);
                instanceMethods.set(methodName, funcValue);
              }
            }
          }
        } else if (element.type === "PropertyDefinition") {
          const propDef = element as ESTree.PropertyDefinition;
          const isPrivate = propDef.key?.type === "PrivateIdentifier";

          if (isPrivate) {
            if (!this.isFeatureEnabled("PrivateFields")) {
              throw new InterpreterError("PrivateFields is not enabled");
            }

            const fieldName = (propDef.key as ESTree.PrivateIdentifier).name;

            if (propDef.static) {
              const value = propDef.value
                ? await this.evaluateStaticFieldInitializerAsync(classValue, propDef.value)
                : undefined;
              privateStaticFields.set(fieldName, value);
            } else {
              instanceFields.push({
                name: fieldName,
                initializer: propDef.value,
                computed: false,
                keyNode: propDef.key,
                isPrivate: true,
              });
            }
          } else {
            if (!this.isFeatureEnabled("ClassFields")) {
              throw new InterpreterError("ClassFields is not enabled");
            }

            const fieldName = await this.extractPropertyDefinitionNameAsync(propDef);

            this.validateDynamicPropertyKey(fieldName);

            if (propDef.static) {
              const value = propDef.value
                ? await this.evaluateStaticFieldInitializerAsync(classValue, propDef.value)
                : undefined;
              staticFields.set(fieldName, value);
            } else {
              instanceFields.push({
                name: fieldName,
                initializer: propDef.value,
                computed: propDef.computed,
                keyNode: propDef.key,
                isPrivate: false,
              });
            }
          }
        } else if (element.type === "StaticBlock") {
          if (!this.isFeatureEnabled("StaticBlocks")) {
            throw new InterpreterError("StaticBlocks is not enabled");
          }
          await this.executeStaticBlockAsync(element as ESTree.StaticBlock, classValue);
        }
      }
    } finally {
      this.environment = previousEnvironment;
    }

    classValue.constructorMethod = constructorMethod;
    this.tagClassMethods(classValue);

    return classValue;
  }

  /**
   * Execute a static initialization block in the context of the class.
   * Static blocks have access to the class via 'this' and can access private static members.
   */
  private executeStaticBlock(block: ESTree.StaticBlock, classValue: ClassValue): void {
    const previousEnvironment = this.environment;
    const previousSuperBinding = this.currentSuperBinding;

    // Create environment with 'this' as the class itself
    this.environment = new Environment(classValue.closure, classValue, true);

    // Set super binding for private static field access
    this.currentSuperBinding = {
      parentClass: classValue.parentClass,
      thisValue: classValue,
      currentClass: classValue,
      isStatic: true,
    };

    try {
      // Execute all statements in the static block
      for (const statement of block.body) {
        const result = this.evaluateNode(statement);
        // Static blocks don't return values, but we need to handle control flow
        if (isControlFlowKind(result, "return")) {
          throw new InterpreterError(
            "Return statement is not allowed in static initialization block",
          );
        }
      }
    } finally {
      this.environment = previousEnvironment;
      this.currentSuperBinding = previousSuperBinding;
    }
  }

  private evaluateStaticFieldInitializer(
    classValue: ClassValue,
    initializer: ESTree.Expression,
  ): any {
    const previousEnvironment = this.environment;
    const previousSuperBinding = this.currentSuperBinding;

    this.environment = new Environment(classValue.closure, classValue, true);
    this.currentSuperBinding = {
      parentClass: classValue.parentClass,
      thisValue: classValue,
      currentClass: classValue,
      isStatic: true,
    };

    try {
      return this.evaluateNode(initializer);
    } finally {
      this.environment = previousEnvironment;
      this.currentSuperBinding = previousSuperBinding;
    }
  }

  /**
   * Async version of executeStaticBlock.
   */
  private async executeStaticBlockAsync(
    block: ESTree.StaticBlock,
    classValue: ClassValue,
  ): Promise<void> {
    const previousEnvironment = this.environment;
    const previousSuperBinding = this.currentSuperBinding;

    this.environment = new Environment(classValue.closure, classValue, true);
    this.currentSuperBinding = {
      parentClass: classValue.parentClass,
      thisValue: classValue,
      currentClass: classValue,
      isStatic: true,
    };

    try {
      for (const statement of block.body) {
        const result = await this.evaluateNodeAsync(statement);
        if (isControlFlowKind(result, "return")) {
          throw new InterpreterError(
            "Return statement is not allowed in static initialization block",
          );
        }
      }
    } finally {
      this.environment = previousEnvironment;
      this.currentSuperBinding = previousSuperBinding;
    }
  }

  private async evaluateStaticFieldInitializerAsync(
    classValue: ClassValue,
    initializer: ESTree.Expression,
  ): Promise<any> {
    const previousEnvironment = this.environment;
    const previousSuperBinding = this.currentSuperBinding;

    this.environment = new Environment(classValue.closure, classValue, true);
    this.currentSuperBinding = {
      parentClass: classValue.parentClass,
      thisValue: classValue,
      currentClass: classValue,
      isStatic: true,
    };

    try {
      return await this.evaluateNodeAsync(initializer);
    } finally {
      this.environment = previousEnvironment;
      this.currentSuperBinding = previousSuperBinding;
    }
  }

  /**
   * Extract method name from a MethodDefinition, handling computed properties.
   */
  private extractClassMethodName(methodDef: ESTree.MethodDefinition): string | symbol {
    if (methodDef.key === null) {
      throw new InterpreterError("Method key is null");
    }
    if (methodDef.computed) {
      // Computed property: [expr]() { }
      return this.evaluateComputedPropertyKey(methodDef.key as ESTree.Expression);
    } else if (methodDef.key.type === "Identifier") {
      return (methodDef.key as ESTree.Identifier).name;
    } else if (methodDef.key.type === "Literal") {
      return String((methodDef.key as ESTree.Literal).value);
    }
    throw new InterpreterError("Unsupported method key type");
  }

  /**
   * Async version of extractClassMethodName.
   */
  private async extractClassMethodNameAsync(
    methodDef: ESTree.MethodDefinition,
  ): Promise<string | symbol> {
    if (methodDef.key === null) {
      throw new InterpreterError("Method key is null");
    }
    if (methodDef.computed) {
      return this.evaluateComputedPropertyKeyAsync(methodDef.key as ESTree.Expression);
    } else if (methodDef.key.type === "Identifier") {
      return (methodDef.key as ESTree.Identifier).name;
    } else if (methodDef.key.type === "Literal") {
      return String((methodDef.key as ESTree.Literal).value);
    }
    throw new InterpreterError("Unsupported method key type");
  }

  /**
   * Extract field name from a PropertyDefinition, handling computed properties.
   */
  private extractPropertyDefinitionName(propDef: ESTree.PropertyDefinition): string | symbol {
    if (propDef.key === null) {
      throw new InterpreterError("Property definition key is null");
    }
    if (propDef.computed) {
      // Computed property: [expr] = value
      return this.evaluateComputedPropertyKey(propDef.key as ESTree.Expression);
    } else if (propDef.key.type === "Identifier") {
      return (propDef.key as ESTree.Identifier).name;
    } else if (propDef.key.type === "Literal") {
      return String((propDef.key as ESTree.Literal).value);
    }
    throw new InterpreterError("Unsupported property definition key type");
  }

  /**
   * Async version of extractPropertyDefinitionName.
   */
  private async extractPropertyDefinitionNameAsync(
    propDef: ESTree.PropertyDefinition,
  ): Promise<string | symbol> {
    if (propDef.key === null) {
      throw new InterpreterError("Property definition key is null");
    }
    if (propDef.computed) {
      return this.evaluateComputedPropertyKeyAsync(propDef.key as ESTree.Expression);
    } else if (propDef.key.type === "Identifier") {
      return (propDef.key as ESTree.Identifier).name;
    } else if (propDef.key.type === "Literal") {
      return String((propDef.key as ESTree.Literal).value);
    }
    throw new InterpreterError("Unsupported property definition key type");
  }

  /**
   * Create a FunctionValue from a method's FunctionExpression.
   */
  private createMethodFunction(func: ESTree.FunctionExpression): FunctionValue {
    const { params, restParamIndex, defaultValues, destructuredParams } = this.parseFunctionParams(
      func.params,
    );

    // Make sure the body is a BlockStatement (methods should always have one)
    if (!func.body || func.body.type !== "BlockStatement") {
      throw new InterpreterError("Method body must be a block statement");
    }

    return new FunctionValue(
      params,
      func.body as ESTree.BlockStatement,
      this.environment,
      func.async ?? false,
      restParamIndex,
      func.generator ?? false,
      defaultValues,
      null,
      false,
      destructuredParams,
    );
  }

  private tagClassMethods(classValue: ClassValue): void {
    if (classValue.constructorMethod) {
      classValue.constructorMethod.homeClass = classValue;
      classValue.constructorMethod.homeIsStatic = false;
    }

    this.tagClassMethodMap(classValue.instanceMethods, classValue, false);
    this.tagClassMethodMap(classValue.instanceGetters, classValue, false);
    this.tagClassMethodMap(classValue.instanceSetters, classValue, false);
    this.tagClassMethodMap(classValue.staticMethods, classValue, true);
    this.tagClassMethodMap(classValue.staticGetters, classValue, true);
    this.tagClassMethodMap(classValue.staticSetters, classValue, true);
    this.tagClassMethodMap(classValue.privateInstanceMethods, classValue, false);
    this.tagClassMethodMap(classValue.privateStaticMethods, classValue, true);
  }

  private tagClassMethodMap(
    methods: Map<string | symbol, FunctionValue>,
    classValue: ClassValue,
    isStatic: boolean,
  ): void {
    for (const func of methods.values()) {
      func.homeClass = classValue;
      func.homeIsStatic = isStatic;
    }
  }

  /**
   * Instantiate a class by creating an instance and running the constructor.
   */
  private instantiateClass(classValue: ClassValue, argNodes: ESTree.Expression[]): any {
    // Create instance object
    let instance: Record<string | symbol, any> = Object.create(null);
    this.instanceClassMap.set(instance, classValue);

    // Evaluate arguments
    const args = this.evaluateArguments(argNodes);

    const constructor = classValue.constructorMethod;

    // Execute constructor if there is one
    if (constructor) {
      const { result, thisValue } = this.executeClassConstructorBody(
        constructor,
        classValue,
        instance,
        args,
      );
      const finalInstance = thisValue ?? instance;
      if (isControlFlowKind(result, "return")) {
        return this.resolveConstructorReturn(result.value, finalInstance);
      }
      return finalInstance;
    } else if (classValue.parentClass) {
      this.thisInitStack.push(false);
      try {
        instance = this.executeSuperConstructorCall(args, instance, classValue);
        const isInitialized = this.thisInitStack[this.thisInitStack.length - 1] ?? true;
        if (!isInitialized) {
          throw new InterpreterError(
            "Derived class constructor must call super() before returning",
          );
        }
      } finally {
        this.thisInitStack.pop();
      }
    } else {
      this.initializeInstanceFieldsForClass(instance, classValue);
    }

    return instance;
  }

  /**
   * Async version of instantiateClass
   */
  private async instantiateClassAsync(
    classValue: ClassValue,
    argNodes: ESTree.Expression[],
  ): Promise<any> {
    let instance: Record<string | symbol, any> = Object.create(null);
    this.instanceClassMap.set(instance, classValue);

    const args = await this.evaluateArgumentsAsync(argNodes);

    const constructor = classValue.constructorMethod;

    if (constructor) {
      const { result, thisValue } = await this.executeClassConstructorBodyAsync(
        constructor,
        classValue,
        instance,
        args,
      );
      const finalInstance = thisValue ?? instance;
      if (isControlFlowKind(result, "return")) {
        return this.resolveConstructorReturn(result.value, finalInstance);
      }
      return finalInstance;
    } else if (classValue.parentClass) {
      this.thisInitStack.push(false);
      try {
        instance = await this.executeSuperConstructorCallAsync(args, instance, classValue);
        const isInitialized = this.thisInitStack[this.thisInitStack.length - 1] ?? true;
        if (!isInitialized) {
          throw new InterpreterError(
            "Derived class constructor must call super() before returning",
          );
        }
      } finally {
        this.thisInitStack.pop();
      }
    } else {
      await this.initializeInstanceFieldsForClassAsync(instance, classValue);
    }

    return instance;
  }

  /**
   * Find the constructor for a class, walking up the inheritance chain if needed.
   * Returns the constructor and the class that defines it.
   */
  private findClassConstructor(classValue: ClassValue): {
    constructor: FunctionValue | null;
    definingClass: ClassValue;
  } {
    let current: ClassValue | null = classValue;
    while (current) {
      if (current.constructorMethod) {
        return {
          constructor: current.constructorMethod,
          definingClass: current,
        };
      }
      current = current.parentClass;
    }
    return { constructor: null, definingClass: classValue };
  }

  /**
   * Set up instance methods, getters, and setters on an instance object.
   * Walks the inheritance chain (parent first) so child methods override parent methods.
   */
  private setupInstanceMethods(
    instance: Record<string | symbol, any>,
    classValue: ClassValue,
  ): void {
    // Build inheritance chain (root first)
    const classChain: ClassValue[] = [];
    let current: ClassValue | null = classValue;
    while (current) {
      classChain.unshift(current);
      current = current.parentClass;
    }

    for (const cls of classChain) {
      // Add instance methods
      for (const [name, func] of cls.instanceMethods) {
        instance[name] = this.createBoundClassMethod(func, instance, cls);
      }

      // Add getters/setters via Object.defineProperty
      const processedProps = new Set<string | symbol>();

      for (const [name, getter] of cls.instanceGetters) {
        const setter = cls.instanceSetters.get(name);
        processedProps.add(name);

        Object.defineProperty(instance, name, {
          get: () => this.executeClassMethod(getter, instance, cls, []),
          set: setter
            ? (value: any) => this.executeClassMethod(setter, instance, cls, [value])
            : undefined,
          enumerable: true,
          configurable: true,
        });
      }

      // Handle setters without corresponding getters
      for (const [name, setter] of cls.instanceSetters) {
        if (!processedProps.has(name)) {
          Object.defineProperty(instance, name, {
            get: undefined,
            set: (value: any) => this.executeClassMethod(setter, instance, cls, [value]),
            enumerable: true,
            configurable: true,
          });
        }
      }
    }
  }

  /**
   * Initialize instance fields on an instance object.
   * Walks the inheritance chain (parent first) so child fields can override parent fields.
   */
  private initializeInstanceFields(
    instance: Record<string | symbol, any>,
    classValue: ClassValue,
  ): void {
    // Build inheritance chain (root first)
    const classChain: ClassValue[] = [];
    let current: ClassValue | null = classValue;
    while (current) {
      classChain.unshift(current);
      current = current.parentClass;
    }

    // Initialize fields in order: parent first, then child
    for (const cls of classChain) {
      this.initializeInstanceFieldsForClass(instance, cls);
    }
  }

  private initializeInstanceFieldsForClass(
    instance: Record<string | symbol, any>,
    classValue: ClassValue,
  ): void {
    const previousEnvironment = this.environment;
    const previousSuperBinding = this.currentSuperBinding;
    this.environment = new Environment(classValue.closure, instance, true);
    this.currentSuperBinding = {
      parentClass: classValue.parentClass,
      thisValue: instance,
      currentClass: classValue,
      isStatic: false,
    };

    try {
      if (
        classValue.privateInstanceMethods.size > 0 &&
        !classValue.privateFieldStorage.has(instance)
      ) {
        // Seed a brand marker so private instance methods can validate membership.
        classValue.privateFieldStorage.set(instance, new Map<string, any>());
      }

      for (const field of classValue.instanceFields) {
        const value = field.initializer ? this.evaluateNode(field.initializer) : undefined;

        if (field.isPrivate) {
          let privateFields = classValue.privateFieldStorage.get(instance);
          if (!privateFields) {
            privateFields = new Map<string, any>();
            classValue.privateFieldStorage.set(instance, privateFields);
          }
          privateFields.set(field.name as string, value);
        } else {
          let fieldName = field.name;
          if (field.computed && field.keyNode) {
            fieldName = this.evaluateComputedPropertyKey(field.keyNode as ESTree.Expression);
          }
          instance[fieldName] = value;
        }
      }
    } finally {
      this.environment = previousEnvironment;
      this.currentSuperBinding = previousSuperBinding;
    }
  }

  /**
   * Async version of initializeInstanceFields.
   */
  private async initializeInstanceFieldsAsync(
    instance: Record<string | symbol, any>,
    classValue: ClassValue,
  ): Promise<void> {
    // Build inheritance chain (root first)
    const classChain: ClassValue[] = [];
    let current: ClassValue | null = classValue;
    while (current) {
      classChain.unshift(current);
      current = current.parentClass;
    }

    // Initialize fields in order: parent first, then child
    for (const cls of classChain) {
      await this.initializeInstanceFieldsForClassAsync(instance, cls);
    }
  }

  private async initializeInstanceFieldsForClassAsync(
    instance: Record<string | symbol, any>,
    classValue: ClassValue,
  ): Promise<void> {
    const previousEnvironment = this.environment;
    const previousSuperBinding = this.currentSuperBinding;
    this.environment = new Environment(classValue.closure, instance, true);
    this.currentSuperBinding = {
      parentClass: classValue.parentClass,
      thisValue: instance,
      currentClass: classValue,
      isStatic: false,
    };

    try {
      if (
        classValue.privateInstanceMethods.size > 0 &&
        !classValue.privateFieldStorage.has(instance)
      ) {
        // Seed a brand marker so private instance methods can validate membership.
        classValue.privateFieldStorage.set(instance, new Map<string, any>());
      }

      for (const field of classValue.instanceFields) {
        const value = field.initializer
          ? await this.evaluateNodeAsync(field.initializer)
          : undefined;

        if (field.isPrivate) {
          let privateFields = classValue.privateFieldStorage.get(instance);
          if (!privateFields) {
            privateFields = new Map<string, any>();
            classValue.privateFieldStorage.set(instance, privateFields);
          }
          privateFields.set(field.name as string, value);
        } else {
          let fieldName = field.name;
          if (field.computed && field.keyNode) {
            fieldName = await this.evaluateComputedPropertyKeyAsync(
              field.keyNode as ESTree.Expression,
            );
          }
          instance[fieldName] = value;
        }
      }
    } finally {
      this.environment = previousEnvironment;
      this.currentSuperBinding = previousSuperBinding;
    }
  }

  /**
   * Create a bound class method that captures this and super context.
   */
  private createBoundClassMethod(
    func: FunctionValue,
    instance: any,
    definingClass: ClassValue,
  ): (...args: any[]) => any {
    // Return a callable function that binds the right context
    return (...args: any[]) => {
      return this.executeClassMethod(func, instance, definingClass, args);
    };
  }

  /**
   * Execute a class method with proper this and super binding.
   */
  private executeClassMethod(
    func: FunctionValue,
    instance: any,
    definingClass: ClassValue,
    args: any[],
  ): any {
    const previousEnvironment = this.environment;
    const previousSuperBinding = this.currentSuperBinding;

    this.environment = new Environment(func.closure, instance, true);
    this.currentSuperBinding = {
      parentClass: definingClass.parentClass,
      thisValue: instance,
      currentClass: definingClass,
      isStatic: func.homeIsStatic,
    };

    try {
      this.bindFunctionParameters(func, args);
      const result = this.evaluateNode(func.body);

      if (isControlFlowKind(result, "return")) {
        return result.value;
      }
      return undefined;
    } finally {
      this.environment = previousEnvironment;
      this.currentSuperBinding = previousSuperBinding;
    }
  }

  /**
   * Execute super() constructor call.
   */
  private executeSuperConstructorCall(args: any[], instance: any, currentClass: ClassValue): any {
    const parentClass = currentClass.parentClass;
    if (!parentClass) {
      throw new InterpreterError("'super' constructor call requires a parent class");
    }

    // Note: Instance methods are already set up in instantiateClass
    // We only need to execute the parent constructor here

    if (this.thisInitStack.length > 0) {
      const isInitialized = this.thisInitStack[this.thisInitStack.length - 1] ?? true;
      if (isInitialized) {
        throw new InterpreterError("super() has already been called");
      }
    }

    const { constructor: parentConstructor, definingClass } =
      this.findClassConstructor(parentClass);

    let currentInstance = instance;

    if (parentConstructor) {
      const { result, thisValue } = this.executeClassConstructorBody(
        parentConstructor,
        definingClass,
        instance,
        args,
      );
      currentInstance = thisValue ?? instance;
      if (isControlFlowKind(result, "return")) {
        currentInstance = this.resolveConstructorReturn(result.value, currentInstance);
      }
    } else if (parentClass.parentClass) {
      this.thisInitStack.push(false);
      try {
        currentInstance = this.executeSuperConstructorCall(args, instance, parentClass);
        const isInitialized = this.thisInitStack[this.thisInitStack.length - 1] ?? true;
        if (!isInitialized) {
          throw new InterpreterError(
            "Derived class constructor must call super() before returning",
          );
        }
      } finally {
        this.thisInitStack.pop();
      }
    } else {
      this.initializeInstanceFieldsForClass(currentInstance, parentClass);
    }

    if (this.thisInitStack.length > 0) {
      this.thisInitStack[this.thisInitStack.length - 1] = true;
    }

    this.initializeInstanceFieldsForClass(currentInstance, currentClass);
    return currentInstance;
  }

  /**
   * Async version of executeSuperConstructorCall.
   */
  private async executeSuperConstructorCallAsync(
    args: any[],
    instance: any,
    currentClass: ClassValue,
  ): Promise<any> {
    const parentClass = currentClass.parentClass;
    if (!parentClass) {
      throw new InterpreterError("'super' constructor call requires a parent class");
    }

    // Note: Instance methods are already set up in instantiateClassAsync
    // We only need to execute the parent constructor here

    if (this.thisInitStack.length > 0) {
      const isInitialized = this.thisInitStack[this.thisInitStack.length - 1] ?? true;
      if (isInitialized) {
        throw new InterpreterError("super() has already been called");
      }
    }

    const { constructor: parentConstructor, definingClass } =
      this.findClassConstructor(parentClass);

    let currentInstance = instance;

    if (parentConstructor) {
      const { result, thisValue } = await this.executeClassConstructorBodyAsync(
        parentConstructor,
        definingClass,
        instance,
        args,
      );
      currentInstance = thisValue ?? instance;
      if (isControlFlowKind(result, "return")) {
        currentInstance = this.resolveConstructorReturn(result.value, currentInstance);
      }
    } else if (parentClass.parentClass) {
      this.thisInitStack.push(false);
      try {
        currentInstance = await this.executeSuperConstructorCallAsync(args, instance, parentClass);
        const isInitialized = this.thisInitStack[this.thisInitStack.length - 1] ?? true;
        if (!isInitialized) {
          throw new InterpreterError(
            "Derived class constructor must call super() before returning",
          );
        }
      } finally {
        this.thisInitStack.pop();
      }
    } else {
      await this.initializeInstanceFieldsForClassAsync(currentInstance, parentClass);
    }

    if (this.thisInitStack.length > 0) {
      this.thisInitStack[this.thisInitStack.length - 1] = true;
    }

    await this.initializeInstanceFieldsForClassAsync(currentInstance, currentClass);
    return currentInstance;
  }

  private executeClassConstructorBody(
    constructor: FunctionValue,
    definingClass: ClassValue,
    instance: any,
    args: any[],
  ): ConstructorExecutionResult {
    const previousEnvironment = this.environment;
    const previousSuperBinding = this.currentSuperBinding;
    const isDerived = !!definingClass.parentClass;

    this.thisInitStack.push(!isDerived);
    this.constructorStack.push(definingClass);
    this.environment = new Environment(constructor.closure, instance, true);
    this.currentSuperBinding = {
      parentClass: definingClass.parentClass,
      thisValue: instance,
      currentClass: definingClass,
      isStatic: false,
    };

    try {
      this.bindFunctionParameters(constructor, args);
      if (!isDerived) {
        this.initializeInstanceFieldsForClass(instance, definingClass);
      }
      const result = this.evaluateNode(constructor.body);
      if (isDerived) {
        const isInitialized = this.thisInitStack[this.thisInitStack.length - 1] ?? true;
        if (!isInitialized) {
          throw new InterpreterError(
            "Derived class constructor must call super() before returning",
          );
        }
      }
      return { result, thisValue: this.environment.getThis() };
    } finally {
      this.environment = previousEnvironment;
      this.currentSuperBinding = previousSuperBinding;
      this.thisInitStack.pop();
      this.constructorStack.pop();
    }
  }

  private async executeClassConstructorBodyAsync(
    constructor: FunctionValue,
    definingClass: ClassValue,
    instance: any,
    args: any[],
  ): Promise<ConstructorExecutionResult> {
    const previousEnvironment = this.environment;
    const previousSuperBinding = this.currentSuperBinding;
    const isDerived = !!definingClass.parentClass;

    this.thisInitStack.push(!isDerived);
    this.constructorStack.push(definingClass);
    this.environment = new Environment(constructor.closure, instance, true);
    this.currentSuperBinding = {
      parentClass: definingClass.parentClass,
      thisValue: instance,
      currentClass: definingClass,
      isStatic: false,
    };

    try {
      await this.bindFunctionParametersAsync(constructor, args);
      if (!isDerived) {
        await this.initializeInstanceFieldsForClassAsync(instance, definingClass);
      }
      const result = await this.evaluateNodeAsync(constructor.body);
      if (isDerived) {
        const isInitialized = this.thisInitStack[this.thisInitStack.length - 1] ?? true;
        if (!isInitialized) {
          throw new InterpreterError(
            "Derived class constructor must call super() before returning",
          );
        }
      }
      return { result, thisValue: this.environment.getThis() };
    } finally {
      this.environment = previousEnvironment;
      this.currentSuperBinding = previousSuperBinding;
      this.thisInitStack.pop();
      this.constructorStack.pop();
    }
  }

  /**
   * Look up a method in the parent class chain for super.method() calls.
   */
  private lookupSuperMethod(
    superBinding: SuperBinding,
    methodName: string | symbol,
  ): { method: FunctionValue; definingClass: ClassValue } | null {
    const result = this.lookupClassMember(superBinding.parentClass, methodName, "instanceMethods");
    return result ? { method: result.member, definingClass: result.definingClass } : null;
  }

  private lookupInstanceMethod(
    classValue: ClassValue,
    methodName: string | symbol,
  ): { method: FunctionValue; definingClass: ClassValue } | null {
    const result = this.lookupClassMember(classValue, methodName, "instanceMethods");
    return result ? { method: result.member, definingClass: result.definingClass } : null;
  }

  /**
   * Look up a getter in the parent class chain for super.property access.
   */
  private lookupSuperGetter(
    superBinding: SuperBinding,
    propertyName: string | symbol,
  ): { getter: FunctionValue; definingClass: ClassValue } | null {
    const result = this.lookupClassMember(
      superBinding.parentClass,
      propertyName,
      "instanceGetters",
    );
    return result ? { getter: result.member, definingClass: result.definingClass } : null;
  }

  private lookupInstanceGetter(
    classValue: ClassValue,
    propertyName: string | symbol,
  ): { getter: FunctionValue; definingClass: ClassValue } | null {
    const result = this.lookupClassMember(classValue, propertyName, "instanceGetters");
    return result ? { getter: result.member, definingClass: result.definingClass } : null;
  }

  /**
   * Look up a setter in the parent class chain for super.property = value.
   */
  private lookupSuperSetter(
    superBinding: SuperBinding,
    propertyName: string | symbol,
  ): { setter: FunctionValue; definingClass: ClassValue } | null {
    const result = this.lookupClassMember(
      superBinding.parentClass,
      propertyName,
      "instanceSetters",
    );
    return result ? { setter: result.member, definingClass: result.definingClass } : null;
  }

  private lookupInstanceSetter(
    classValue: ClassValue,
    propertyName: string | symbol,
  ): { setter: FunctionValue; definingClass: ClassValue } | null {
    const result = this.lookupClassMember(classValue, propertyName, "instanceSetters");
    return result ? { setter: result.member, definingClass: result.definingClass } : null;
  }

  private lookupSuperStaticMethod(
    superBinding: SuperBinding,
    methodName: string | symbol,
  ): { method: FunctionValue; definingClass: ClassValue } | null {
    const result = this.lookupClassMember(superBinding.parentClass, methodName, "staticMethods");
    return result ? { method: result.member, definingClass: result.definingClass } : null;
  }

  private lookupSuperStaticGetter(
    superBinding: SuperBinding,
    propertyName: string | symbol,
  ): { getter: FunctionValue; definingClass: ClassValue } | null {
    const result = this.lookupClassMember(superBinding.parentClass, propertyName, "staticGetters");
    return result ? { getter: result.member, definingClass: result.definingClass } : null;
  }

  private lookupSuperStaticSetter(
    superBinding: SuperBinding,
    propertyName: string | symbol,
  ): { setter: FunctionValue; definingClass: ClassValue } | null {
    const result = this.lookupClassMember(superBinding.parentClass, propertyName, "staticSetters");
    return result ? { setter: result.member, definingClass: result.definingClass } : null;
  }

  private lookupClassMember(
    classValue: ClassValue | null,
    propertyName: string | symbol,
    memberMap:
      | "instanceMethods"
      | "instanceGetters"
      | "instanceSetters"
      | "staticMethods"
      | "staticGetters"
      | "staticSetters",
  ): { member: FunctionValue; definingClass: ClassValue } | null {
    let current: ClassValue | null = classValue;
    while (current) {
      const member = current[memberMap].get(propertyName);
      if (member) {
        return { member, definingClass: current };
      }
      current = current.parentClass;
    }

    return null;
  }

  private getInstanceProperty(
    instance: Record<string | symbol, any>,
    classValue: ClassValue,
    propertyName: string | symbol,
  ): any {
    if (Object.prototype.hasOwnProperty.call(instance, propertyName)) {
      return instance[propertyName];
    }

    const getterResult = this.lookupInstanceGetter(classValue, propertyName);
    if (getterResult) {
      return this.executeClassMethod(getterResult.getter, instance, getterResult.definingClass, []);
    }

    const methodResult = this.lookupInstanceMethod(classValue, propertyName);
    if (methodResult) {
      return methodResult.method;
    }

    return undefined;
  }

  private assignInstanceProperty(
    instance: Record<string | symbol, any>,
    classValue: ClassValue,
    propertyName: string | symbol,
    value: any,
  ): any {
    const setterResult = this.lookupInstanceSetter(classValue, propertyName);
    if (setterResult) {
      this.executeClassMethod(setterResult.setter, instance, setterResult.definingClass, [value]);
      return value;
    }

    instance[propertyName] = value;
    return value;
  }

  /**
   * Access a static member (method, getter, or setter) on a class.
   */
  private accessClassStaticMember(classValue: ClassValue, node: ESTree.MemberExpression): any {
    const propertyName = node.computed
      ? this.evaluateComputedPropertyKey(node.property as ESTree.Expression)
      : (node.property as ESTree.Identifier).name;

    return this.getClassStaticMember(classValue, propertyName);
  }

  /**
   * Async version of accessClassStaticMember.
   */
  private async accessClassStaticMemberAsync(
    classValue: ClassValue,
    node: ESTree.MemberExpression,
  ): Promise<any> {
    const propertyName = node.computed
      ? await this.evaluateComputedPropertyKeyAsync(node.property as ESTree.Expression)
      : (node.property as ESTree.Identifier).name;

    return this.getClassStaticMember(classValue, propertyName);
  }

  private getClassStaticMember(classValue: ClassValue, propertyName: string | symbol): any {
    this.validateDynamicPropertyKey(propertyName);

    let current: ClassValue | null = classValue;
    while (current) {
      const method = current.staticMethods.get(propertyName);
      if (method) {
        return method;
      }

      const getter = current.staticGetters.get(propertyName);
      if (getter) {
        return this.executeClassMethod(getter, classValue, current, []);
      }

      if (current.staticFields.has(propertyName)) {
        return current.staticFields.get(propertyName);
      }

      if (current.staticSetters.has(propertyName)) {
        return undefined;
      }

      current = current.parentClass;
    }

    return undefined;
  }

  /**
   * Assign a value to a static class member.
   */
  private assignClassStaticMember(
    classValue: ClassValue,
    propertyName: string | symbol,
    value: any,
  ): any {
    return this.setClassStaticMember(classValue, propertyName, value);
  }

  /**
   * Async version of assignClassStaticMember.
   */
  private async assignClassStaticMemberAsync(
    classValue: ClassValue,
    propertyName: string | symbol,
    value: any,
  ): Promise<any> {
    return this.setClassStaticMember(classValue, propertyName, value);
  }

  private setClassStaticMember(
    classValue: ClassValue,
    propertyName: string | symbol,
    value: any,
  ): any {
    this.validateDynamicPropertyKey(propertyName);

    let current: ClassValue | null = classValue;
    while (current) {
      const setter = current.staticSetters.get(propertyName);
      if (setter) {
        this.executeClassMethod(setter, classValue, current, [value]);
        return value;
      }

      if (
        current.staticMethods.has(propertyName) ||
        current.staticGetters.has(propertyName) ||
        current.staticFields.has(propertyName)
      ) {
        break;
      }

      current = current.parentClass;
    }

    classValue.staticFields.set(propertyName, value);
    return value;
  }

  /**
   * Assign a value to a super member.
   */
  private assignSuperMember(node: ESTree.MemberExpression, value: any): any {
    if (!this.currentSuperBinding) {
      throw new InterpreterError("'super' keyword is only valid inside a class");
    }

    if (!this.currentSuperBinding.parentClass) {
      throw new InterpreterError("'super' member assignment requires a parent class");
    }

    if (node.property.type === "PrivateIdentifier") {
      throw new InterpreterError("Private fields are not accessible via super");
    }

    const propertyName = node.computed
      ? this.evaluateComputedPropertyKey(node.property as ESTree.Expression)
      : (node.property as ESTree.Identifier).name;

    this.validateDynamicPropertyKey(propertyName);

    if (this.currentSuperBinding.isStatic) {
      const setterResult = this.lookupSuperStaticSetter(this.currentSuperBinding, propertyName);

      if (setterResult) {
        const { setter, definingClass } = setterResult;
        this.executeClassMethod(setter, this.currentSuperBinding.thisValue, definingClass, [value]);
        return value;
      }

      const receiver = this.currentSuperBinding.thisValue;
      if (receiver instanceof ClassValue) {
        return this.assignClassStaticMember(receiver, propertyName, value);
      }
    } else {
      const setterResult = this.lookupSuperSetter(this.currentSuperBinding, propertyName);

      if (setterResult) {
        const { setter, definingClass } = setterResult;
        this.executeClassMethod(setter, this.currentSuperBinding.thisValue, definingClass, [value]);
        return value;
      }

      const instance = this.currentSuperBinding.thisValue;
      if (typeof instance === "object" && instance !== null) {
        instance[propertyName] = value;
        return value;
      }
    }

    throw new InterpreterError("Cannot assign property to non-object");
  }

  /**
   * Async version of assignSuperMember.
   */
  private async assignSuperMemberAsync(node: ESTree.MemberExpression, value: any): Promise<any> {
    if (!this.currentSuperBinding) {
      throw new InterpreterError("'super' keyword is only valid inside a class");
    }

    if (!this.currentSuperBinding.parentClass) {
      throw new InterpreterError("'super' member assignment requires a parent class");
    }

    if (node.property.type === "PrivateIdentifier") {
      throw new InterpreterError("Private fields are not accessible via super");
    }

    const propertyName = node.computed
      ? await this.evaluateComputedPropertyKeyAsync(node.property as ESTree.Expression)
      : (node.property as ESTree.Identifier).name;

    this.validateDynamicPropertyKey(propertyName);

    if (this.currentSuperBinding.isStatic) {
      const setterResult = this.lookupSuperStaticSetter(this.currentSuperBinding, propertyName);

      if (setterResult) {
        const { setter, definingClass } = setterResult;
        this.executeClassMethod(setter, this.currentSuperBinding.thisValue, definingClass, [value]);
        return value;
      }

      const receiver = this.currentSuperBinding.thisValue;
      if (receiver instanceof ClassValue) {
        return await this.assignClassStaticMemberAsync(receiver, propertyName, value);
      }
    } else {
      const setterResult = this.lookupSuperSetter(this.currentSuperBinding, propertyName);

      if (setterResult) {
        const { setter, definingClass } = setterResult;
        this.executeClassMethod(setter, this.currentSuperBinding.thisValue, definingClass, [value]);
        return value;
      }

      const instance = this.currentSuperBinding.thisValue;
      if (typeof instance === "object" && instance !== null) {
        instance[propertyName] = value;
        return value;
      }
    }

    throw new InterpreterError("Cannot assign property to non-object");
  }

  /**
   * Access a private field on an object.
   * Private fields are stored in the ClassValue's WeakMap, not on the instance itself.
   * We need to find the class in the current context that has this private field.
   */
  private accessPrivateField(object: any, fieldName: string): any {
    if (typeof object !== "object" || object === null) {
      throw new InterpreterError(`Cannot access private field #${fieldName} on non-object`);
    }

    // We need to know which class context we're in to access private fields
    // The currentSuperBinding tells us which class we're executing in
    if (!this.currentSuperBinding) {
      throw new InterpreterError(`Cannot access private field #${fieldName} outside of class`);
    }

    const currentClass = this.currentSuperBinding.currentClass;

    // Check if accessing static private members (when object is a ClassValue)
    if (object instanceof ClassValue) {
      // Check static private fields
      if (currentClass.privateStaticFields.has(fieldName)) {
        return currentClass.privateStaticFields.get(fieldName);
      }

      // Check private static methods
      const privateStaticMethod = currentClass.privateStaticMethods.get(fieldName);
      if (privateStaticMethod) {
        return privateStaticMethod;
      }

      throw new InterpreterError(`Private field #${fieldName} is not defined`);
    }

    // Check instance private fields
    const privateFields = currentClass.privateFieldStorage.get(object);
    if (privateFields && privateFields.has(fieldName)) {
      return privateFields.get(fieldName);
    }

    // Check private instance methods
    const privateMethod = currentClass.privateInstanceMethods.get(fieldName);
    if (privateMethod) {
      return privateMethod;
    }

    throw new InterpreterError(`Private field #${fieldName} is not defined`);
  }

  /**
   * Assign a value to a private field on an object.
   * Private fields are stored in the ClassValue's WeakMap.
   */
  private assignPrivateField(object: any, fieldName: string, value: any): any {
    if (typeof object !== "object" || object === null) {
      throw new InterpreterError(`Cannot assign to private field #${fieldName} on non-object`);
    }

    if (!this.currentSuperBinding) {
      throw new InterpreterError(`Cannot assign to private field #${fieldName} outside of class`);
    }

    const currentClass = this.currentSuperBinding.currentClass;

    // Check if this is an instance private field
    const privateFields = currentClass.privateFieldStorage.get(object);
    if (privateFields && privateFields.has(fieldName)) {
      privateFields.set(fieldName, value);
      return value;
    }

    // Check if this is a static private field
    if (currentClass.privateStaticFields.has(fieldName)) {
      currentClass.privateStaticFields.set(fieldName, value);
      return value;
    }

    throw new InterpreterError(`Private field #${fieldName} is not defined`);
  }

  private evaluatePrivateInExpression(fieldName: string, right: any): boolean {
    if (!this.isFeatureEnabled("PrivateFields")) {
      throw new InterpreterError("PrivateFields is not enabled");
    }

    if ((typeof right !== "object" || right === null) && !(right instanceof ClassValue)) {
      throw new InterpreterError(
        "Cannot use 'in' operator to search for '#" + fieldName + "' in " + right,
      );
    }

    if (!this.currentSuperBinding) {
      throw new InterpreterError(`Cannot check private field #${fieldName} outside of class`);
    }

    const currentClass = this.currentSuperBinding.currentClass;
    if (
      currentClass.privateStaticFields.has(fieldName) ||
      currentClass.privateStaticMethods.has(fieldName)
    ) {
      return right === currentClass;
    }

    const privateFields = currentClass.privateFieldStorage.get(right);
    return (
      privateFields?.has(fieldName) === true ||
      (currentClass.privateFieldStorage.has(right) &&
        currentClass.privateInstanceMethods.has(fieldName))
    );
  }

  /**
   * Evaluate super.method or super.property access.
   * Returns a bound method or executes a getter.
   */
  private evaluateSuperMemberAccess(node: ESTree.MemberExpression): any {
    if (!this.currentSuperBinding) {
      throw new InterpreterError("'super' keyword is only valid inside a class");
    }

    if (!this.currentSuperBinding.parentClass) {
      throw new InterpreterError("'super' member access requires a parent class");
    }

    // Get the property name
    const propertyName = node.computed
      ? this.evaluateComputedPropertyKey(node.property as ESTree.Expression)
      : (node.property as ESTree.Identifier).name;

    this.validateDynamicPropertyKey(propertyName);

    // First check for a method
    if (this.currentSuperBinding.isStatic) {
      const methodResult = this.lookupSuperStaticMethod(this.currentSuperBinding, propertyName);
      if (methodResult) {
        return methodResult.method;
      }

      const getterResult = this.lookupSuperStaticGetter(this.currentSuperBinding, propertyName);
      if (getterResult) {
        const { getter, definingClass } = getterResult;
        return this.executeClassMethod(
          getter,
          this.currentSuperBinding.thisValue,
          definingClass,
          [],
        );
      }

      let current: ClassValue | null = this.currentSuperBinding.parentClass;
      while (current) {
        if (current.staticFields.has(propertyName)) {
          return current.staticFields.get(propertyName);
        }
        current = current.parentClass;
      }
    } else {
      const methodResult = this.lookupSuperMethod(this.currentSuperBinding, propertyName);
      if (methodResult) {
        return methodResult.method;
      }

      const getterResult = this.lookupSuperGetter(this.currentSuperBinding, propertyName);
      if (getterResult) {
        const { getter, definingClass } = getterResult;
        return this.executeClassMethod(
          getter,
          this.currentSuperBinding.thisValue,
          definingClass,
          [],
        );
      }
    }

    return undefined;
  }
}

// Re-export interpreter-facing error types for use in tests and public API
export { ExecutionAbortedError, InterpreterError };
