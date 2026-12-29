# AST Parser

This interpreter ships with a zero-dependency JavaScript parser implemented in `src/ast.ts`. It produces a strict ESTree-compatible AST for the supported feature set.

## Scope and Design

- Target: only the syntax the interpreter can execute.
- Output: ESTree nodes used by the evaluator and validators.
- Performance: zero allocations per token (numeric token kinds + current/lookahead fields).
- Simplicity: single-pass recursive descent with small, explicit helpers.
- TypeScript annotations are accepted and stripped (types-as-comments).

## Tokenizer

- The tokenizer tracks `current` and `lookahead` token fields instead of allocating token objects.
- `snapshot()`/`restore()` support limited backtracking (used for arrow lookahead).
- ECMAScript whitespace, including a BOM, separates tokens. LF, CR, CRLF, U+2028 and U+2029 each count as one line break in comments and between tokens.
- Quoted strings reject raw CR and LF. A backslash followed by a line break continues the string without adding a character. Literal U+2028 and U+2029 are preserved.
- Minimal string and template escape handling; identifier scanning supports Unicode characters and `\u` escapes, but broader escape handling is intentionally limited.
- Leading **Hashbang (`#!`)** lines are stripped in parser entry points (`parseModule`, `parseScript`).
- **Numeric separators** (`1_000_000`) are automatically stripped before parsing numeric literals.

## TypeScript Annotations (Stripped)

Type syntax is parsed and discarded so runtime behavior matches plain JavaScript. This covers:

- Generic parameter lists on functions, classes, and methods
- Variable/parameter/property annotations and function return types
- `as` assertions and `satisfies` expressions (parsed at relational precedence; exactly one type is consumed structurally, so following runtime operators such as `1 as number + (n = 2)` are preserved)
- Optional (`?`) and definite assignment (`!`) markers
- `abstract` class modifiers and runtime-less abstract members
- `implements` clauses
- Ambient `declare` declarations
- `type` and `interface` declarations (parsed and dropped)
- Type-only module syntax (`import type`, `export type`, and mixed `type` specifiers)

Deliberately unsupported:

- TSX/JSX
- `enum` / `namespace`
- ES module `import` / `export` are parsed, but only allowed during module evaluation (see [MODULES](MODULES.md))

## Expression Parsing

- Uses precedence climbing:
  - Binary operators by `getBinaryPrecedence()`.
  - Logical operators by `getLogicalPrecedence()` (`&&` binds tighter than `||`/`??`).
- `allowIn` flag suppresses the `in` operator when parsing `for (x in obj)` initializers.
- Assignment parsing tries arrow function parsing first because arrow syntax shares prefixes with grouping.

## Statements

- Standard block/if/while/do/for/for-in/for-of/switch/try/catch/finally/return/throw/break/continue.
- `for (x in obj)` vs `for (x; ... )` distinction is handled by disallowing `in` in the init expression.

## Optional Chaining

- Member/call chains with optional access are wrapped in `ChainExpression`.
- Optional call vs optional member are tracked with the `optional` flag on `CallExpression`/`MemberExpression`.

## Templates

- `readTemplateElement()` returns `{ raw, cooked, tail }`.
- Escape handling is intentionally minimal and mirrors the supported feature set.

## Errors

- Parser throws `ParseError` for unsupported or malformed syntax.
- Some errors are intentionally aligned with existing tests (e.g., invalid assignment target).

## Profiling

- `parseModuleWithProfile()` returns parse timings and token counts.
