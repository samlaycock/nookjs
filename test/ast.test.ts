import { describe, it, expect } from "bun:test";

import type { ESTree } from "../src/ast";

import { parseModule, parseModuleWithProfile, parseScript } from "../src/ast";
import { Interpreter } from "../src/interpreter";

const parseFirstStatement = (code: string): ESTree.Statement => {
  const ast = parseModule(code);
  const first = ast.body[0];
  if (!first) {
    throw new Error("Expected at least one statement");
  }
  return first;
};

const parseFirstExpression = (code: string): ESTree.Expression => {
  const stmt = parseFirstStatement(code);
  if (stmt.type !== "ExpressionStatement") {
    throw new Error("Expected expression statement");
  }
  return stmt.expression;
};

describe("AST", () => {
  describe("Parser", () => {
    describe("Program + basic statements", () => {
      it("parses empty program", () => {
        const ast = parseModule("");
        expect(ast.type).toBe("Program");
        expect(ast.body.length).toBe(0);
      });

      it("parses block statements", () => {
        const stmt = parseFirstStatement("{ let x = 1; x; }");
        expect(stmt.type).toBe("BlockStatement");
        expect((stmt as ESTree.BlockStatement).body.length).toBe(2);
      });

      it("parses if/else", () => {
        const stmt = parseFirstStatement("if (a) { b; } else { c; }");
        expect(stmt.type).toBe("IfStatement");
        const node = stmt as ESTree.IfStatement;
        expect(node.test.type).toBe("Identifier");
        expect(node.alternate?.type).toBe("BlockStatement");
      });

      it("parses while/do-while", () => {
        const whileStmt = parseFirstStatement("while (x) { x; }");
        expect(whileStmt.type).toBe("WhileStatement");
        const doWhile = parseFirstStatement("do { x; } while (x);");
        expect(doWhile.type).toBe("DoWhileStatement");
      });

      it("parses for/for-in/for-of", () => {
        const forStmt = parseFirstStatement("for (let i = 0; i < 2; i++) {}");
        expect(forStmt.type).toBe("ForStatement");
        const forIn = parseFirstStatement("for (let k in obj) {}");
        expect(forIn.type).toBe("ForInStatement");
        const forInExisting = parseFirstStatement("for (k in obj) {}");
        expect(forInExisting.type).toBe("ForInStatement");
        expect((forInExisting as ESTree.ForInStatement).left.type).toBe("Identifier");
        const forOf = parseFirstStatement("for (let v of arr) {}");
        expect(forOf.type).toBe("ForOfStatement");
      });

      it("parses variable declarations and binary expressions", () => {
        const ast = parseModule("let x = 1; x + 2;");
        expect(ast.type).toBe("Program");
        expect(ast.body.length).toBe(2);

        const decl = ast.body[0] as ESTree.VariableDeclaration;
        expect(decl.type).toBe("VariableDeclaration");
        expect(decl.declarations[0]?.id.type).toBe("Identifier");

        const expr = ast.body[1] as ESTree.ExpressionStatement;
        expect(expr.expression.type).toBe("BinaryExpression");
      });

      it("parses switch/case/default", () => {
        const stmt = parseFirstStatement("switch (x) { case 1: x; break; default: x; }");
        expect(stmt.type).toBe("SwitchStatement");
        const sw = stmt as ESTree.SwitchStatement;
        expect(sw.cases.length).toBe(2);
        expect(sw.cases[0]?.test?.type).toBe("Literal");
        expect(sw.cases[1]?.test).toBeNull();
      });

      it("ignores leading hashbang in module parsing with LF line endings", () => {
        const ast = parseModule("#!/usr/bin/env node\nconsole.log('ok');");
        expect(ast.body.length).toBe(1);
        expect(ast.body[0]?.type).toBe("ExpressionStatement");
      });

      it("ignores leading hashbang in script parsing with CRLF line endings", () => {
        const ast = parseScript("#!/usr/bin/env node\r\nconsole.log('ok');");
        expect(ast.body.length).toBe(1);
        expect(ast.body[0]?.type).toBe("ExpressionStatement");
      });

      it("returns script sourceType for parseScript", () => {
        const ast = parseScript("1;");
        expect(ast.sourceType).toBe("script");
      });

      it("returns module sourceType for parseModule", () => {
        const ast = parseModule("export const x = 1;");
        expect(ast.sourceType).toBe("module");
      });
    });

    describe("Whitespace and line terminators", () => {
      it("accepts a BOM and whitespace around ASCII, Unicode and escaped identifiers", () => {
        const interpreter = new Interpreter();
        expect(interpreter.evaluate("\uFEFF1\u00A0+\u00A02")).toBe(3);
        expect(interpreter.evaluate("let\u2003café\v=\f1; café\u3000+\u202F2")).toBe(3);
        expect(interpreter.evaluate("let a\u00A0= 1; \\u0061\uFEFF+2")).toBe(3);
      });

      const newlines = { LF: "\n", CR: "\r", CRLF: "\r\n", LS: "\u2028", PS: "\u2029" };
      for (const [name, newline] of Object.entries(newlines)) {
        it(`ends comments and counts ${name} once`, () => {
          const ast = parseScript(`#!tool${newline}1;// note${newline}2;/*${newline}*/3;`);
          expect(ast.body.map((statement) => statement.line)).toEqual([2, 3, 4]);
        });

        it(`recognizes ${name} in restricted productions`, () => {
          const interpreter = new Interpreter();
          expect(
            interpreter.evaluate(`function f() { return/*${newline}*/1; } f();`),
          ).toBeUndefined();
          expect(() => parseScript(`throw${newline}1;`)).toThrow("Line terminator");
        });

        it(`handles a line continuation with ${name}`, () => {
          const ast = parseScript(`'a\\${newline}b'; 2;`);
          expect(ast.body[0]).toMatchObject({ expression: { value: "ab" }, line: 1 });
          expect(ast.body[1]?.line).toBe(2);
          expect(new Interpreter().evaluate("`a\\" + newline + "b`")).toBe("ab");
        });
      }

      it("rejects unescaped CR and LF with or without an earlier escape", () => {
        for (const newline of ["\n", "\r", "\r\n"]) {
          expect(() => parseScript(`'a${newline}b'`)).toThrow("Unterminated string literal");
          expect(() => parseScript(`"\\t${newline}b"`)).toThrow("Unterminated string literal");
        }
      });

      it("preserves literal Unicode separators in strings and counts their lines", () => {
        const ast = parseScript("'a\u2028b\u2029c'; 2;");
        expect(ast.body[0]).toMatchObject({ expression: { value: "a\u2028b\u2029c" }, line: 1 });
        expect(ast.body[1]?.line).toBe(3);
      });

      it("counts a line only once when parsing backtracks", () => {
        expect(parseScript("(a,\nb);\n3;").body[1]?.line).toBe(3);
      });

      it("tracks lines inside a multiline template", () => {
        expect(parseScript("`a\r\nb\u2028c`; 2;").body[1]?.line).toBe(3);
      });
    });

    describe("Control flow", () => {
      it("parses return with and without value", () => {
        const withValue = parseFirstStatement("function f(){ return 1; }");
        expect(withValue.type).toBe("FunctionDeclaration");
        const fn = withValue as ESTree.FunctionDeclaration;
        const ret = fn.body.body[0] as ESTree.ReturnStatement;
        expect(ret.argument?.type).toBe("Literal");

        const withoutValue = parseFirstStatement("function f(){ return; }");
        const fn2 = withoutValue as ESTree.FunctionDeclaration;
        const ret2 = fn2.body.body[0] as ESTree.ReturnStatement;
        expect(ret2.argument).toBeNull();
      });

      it("parses break/continue", () => {
        const brk = parseFirstStatement("while(true){ break; }");
        expect(brk.type).toBe("WhileStatement");
        const cont = parseFirstStatement("while(true){ continue; }");
        expect(cont.type).toBe("WhileStatement");
      });

      it("parses throw/try/catch/finally", () => {
        const thr = parseFirstStatement("throw new Error('x');");
        expect(thr.type).toBe("ThrowStatement");
        const tri = parseFirstStatement("try { x; } catch (e) { y; } finally { z; }");
        expect(tri.type).toBe("TryStatement");
        const triNode = tri as ESTree.TryStatement;
        expect(triNode.handler?.param?.type).toBe("Identifier");
        expect(triNode.finalizer?.type).toBe("BlockStatement");
      });
    });

    describe("Expressions", () => {
      it("parses literals and identifiers", () => {
        const num = parseFirstExpression("42;");
        expect(num.type).toBe("Literal");
        const hex = parseFirstExpression("0x10;");
        expect((hex as ESTree.Literal).value).toBe(16);
        const bin = parseFirstExpression("0b10;");
        expect((bin as ESTree.Literal).value).toBe(2);
        const oct = parseFirstExpression("0o10;");
        expect((oct as ESTree.Literal).value).toBe(8);
        const str = parseFirstExpression('"hi";');
        expect((str as ESTree.Literal).value).toBe("hi");
        const bool = parseFirstExpression("true;");
        expect((bool as ESTree.Literal).value).toBe(true);
        const nul = parseFirstExpression("null;");
        expect((nul as ESTree.Literal).value).toBeNull();
        const id = parseFirstExpression("value;");
        expect(id.type).toBe("Identifier");
      });

      it("parses unicode identifiers", () => {
        const ast = parseModule("const cafe = caf\u00e9 + \u03c0;");
        const declaration = ast.body[0] as ESTree.VariableDeclaration;
        const declarator = declaration.declarations[0];
        expect(declarator).toBeDefined();
        if (!declarator) {
          throw new Error("Expected a variable declarator");
        }
        expect(declarator.id.type).toBe("Identifier");
        expect((declarator.id as ESTree.Identifier).name).toBe("cafe");

        const init = declarator.init as ESTree.BinaryExpression;
        expect(init.left.type).toBe("Identifier");
        expect((init.left as ESTree.Identifier).name).toBe("caf\u00e9");
        expect(init.right.type).toBe("Identifier");
        expect((init.right as ESTree.Identifier).name).toBe("\u03c0");
      });

      it("parses unicode escape sequences inside identifiers", () => {
        const ast = parseModule("const caf\\u00e9 = 1; caf\\u{00e9} + \\u{03c0};");
        const declaration = ast.body[0] as ESTree.VariableDeclaration;
        const declarator = declaration.declarations[0];
        expect(declarator).toBeDefined();
        if (!declarator) {
          throw new Error("Expected a variable declarator");
        }
        expect(declarator.id.type).toBe("Identifier");
        expect((declarator.id as ESTree.Identifier).name).toBe("caf\u00e9");

        const expression = (ast.body[1] as ESTree.ExpressionStatement)
          .expression as ESTree.BinaryExpression;
        expect(expression.left.type).toBe("Identifier");
        expect((expression.left as ESTree.Identifier).name).toBe("caf\u00e9");
        expect(expression.right.type).toBe("Identifier");
        expect((expression.right as ESTree.Identifier).name).toBe("\u03c0");
      });

      it("treats escaped keywords as identifiers", () => {
        const expression = parseFirstExpression("\\u0069\\u0066(true);");
        expect(expression.type).toBe("CallExpression");

        const callee = (expression as ESTree.CallExpression).callee;
        expect(callee.type).toBe("Identifier");
        expect((callee as ESTree.Identifier).name).toBe("if");
      });

      it("decodes hex and unicode escapes in string literals", () => {
        const hex = parseFirstExpression('"\\x41";');
        expect((hex as ESTree.Literal).value).toBe("A");

        const unicode = parseFirstExpression('"\\u0041";');
        expect((unicode as ESTree.Literal).value).toBe("A");

        const codePoint = parseFirstExpression('"\\u{1F600}";');
        expect((codePoint as ESTree.Literal).value).toBe(String.fromCodePoint(0x1f600));
      });

      it("parses this/super", () => {
        const thisExpr = parseFirstExpression("this;");
        expect(thisExpr.type).toBe("ThisExpression");
        const superExpr = parseFirstExpression("super;");
        expect(superExpr.type).toBe("Super");
      });

      it("parses binary/logical/conditional", () => {
        const bin = parseFirstExpression("1 + 2;");
        expect(bin.type).toBe("BinaryExpression");
        const log = parseFirstExpression("a && b;");
        expect(log.type).toBe("LogicalExpression");
        const cond = parseFirstExpression("a ? b : c;");
        expect(cond.type).toBe("ConditionalExpression");
      });

      it("parses unary/update", () => {
        const un = parseFirstExpression("!flag;");
        expect(un.type).toBe("UnaryExpression");
        const pre = parseFirstExpression("++x;");
        expect(pre.type).toBe("UpdateExpression");
        const post = parseFirstExpression("x++;\n");
        expect(post.type).toBe("UpdateExpression");
      });

      it("parses assignment and logical assignment", () => {
        const assign = parseFirstExpression("a = 1;");
        expect(assign.type).toBe("AssignmentExpression");
        const logAssign = parseFirstExpression("a ||= b;");
        expect(logAssign.type).toBe("AssignmentExpression");
        expect((logAssign as ESTree.AssignmentExpression).operator).toBe("||=");
      });

      it("parses call/new/member expressions", () => {
        const call = parseFirstExpression("fn(1, 2);");
        expect(call.type).toBe("CallExpression");
        const newExpr = parseFirstExpression("new Foo(1);");
        expect(newExpr.type).toBe("NewExpression");
        const mem = parseFirstExpression("obj.prop;");
        expect(mem.type).toBe("MemberExpression");
        const comp = parseFirstExpression('obj["key"];');
        expect(comp.type).toBe("MemberExpression");
        expect((comp as ESTree.MemberExpression).computed).toBe(true);
      });

      it("parses dynamic import expressions", () => {
        const dynamicImport = parseFirstExpression('import("./dep.js");');
        expect(dynamicImport.type).toBe("ImportExpression");
        const importExpression = dynamicImport as ESTree.ImportExpression;
        expect(importExpression.source.type).toBe("Literal");
        expect((importExpression.source as ESTree.Literal).value).toBe("./dep.js");
      });
    });

    describe("Functions and arrows", () => {
      it("parses function declarations/expressions", () => {
        const decl = parseFirstStatement("function add(a, b) { return a + b; }");
        expect(decl.type).toBe("FunctionDeclaration");
        const expr = parseFirstExpression("(function named() { return 1; });");
        expect(expr.type).toBe("FunctionExpression");
      });

      it("parses async + generator functions", () => {
        const asyncDecl = parseFirstStatement("async function f() { return 1; }");
        expect(asyncDecl.type).toBe("FunctionDeclaration");
        expect((asyncDecl as ESTree.FunctionDeclaration).async).toBe(true);
        const gen = parseFirstStatement("function* g(){ yield 1; }");
        expect(gen.type).toBe("FunctionDeclaration");
        expect((gen as ESTree.FunctionDeclaration).generator).toBe(true);
      });

      it("parses arrow functions (expression and block)", () => {
        const expr = parseFirstExpression("x => x * 2;");
        expect(expr.type).toBe("ArrowFunctionExpression");
        const block = parseFirstExpression("(x, y) => { return x + y; };");
        expect(block.type).toBe("ArrowFunctionExpression");
      });

      it("parses rest + default params", () => {
        const expr = parseFirstExpression("(a = 1, ...rest) => a + rest[0];");
        const fn = expr as ESTree.ArrowFunctionExpression;
        expect(fn.params[0]?.type).toBe("AssignmentPattern");
        expect(fn.params[1]?.type).toBe("RestElement");
      });

      it("parses await/yield", () => {
        const awaitExpr = parseFirstExpression("await 1;");
        expect(awaitExpr.type).toBe("AwaitExpression");
        const yieldExpr = parseFirstStatement("function* g(){ yield 1; }");
        const g = yieldExpr as ESTree.FunctionDeclaration;
        const y = g.body.body[0] as ESTree.ExpressionStatement;
        expect(y.expression.type).toBe("YieldExpression");
      });
    });

    describe("TypeScript annotations (stripped)", () => {
      it("parses variable and parameter type annotations", () => {
        const ast = parseModule(
          "let x: number = 1; function f(a: string, b?: number): void { return; }",
        );
        expect(ast.type).toBe("Program");
        expect(ast.body.length).toBe(2);
        const decl = ast.body[0] as ESTree.VariableDeclaration;
        expect(decl.declarations[0]?.id.type).toBe("Identifier");
      });

      it("parses arrow return types and as-assertions", () => {
        const ast = parseModule(
          "const f = (a: number): number => a as number; const g = a: number => a;",
        );
        const decl = ast.body[0] as ESTree.VariableDeclaration;
        const init = decl.declarations[0]?.init as ESTree.ArrowFunctionExpression;
        expect(init.type).toBe("ArrowFunctionExpression");
      });

      it("strips angle-bracket type assertions", () => {
        const ast = parseModule("const x = <number>1; x;");

        expect(ast.body).toHaveLength(2);
        expect(ast.body[0]?.type).toBe("VariableDeclaration");
        expect(ast.body[1]?.type).toBe("ExpressionStatement");
      });

      it("strips angle-bracket type assertions with nested generic closers", () => {
        const ast = parseModule("const x = <Box<Result<number>>>1; x;");

        expect(ast.body).toHaveLength(2);
        expect(ast.body[0]?.type).toBe("VariableDeclaration");
        expect(ast.body[1]?.type).toBe("ExpressionStatement");
      });

      it("strips satisfies expressions", () => {
        const ast = parseModule("const x = { a: 1 } satisfies { a: number }; x.a;");

        expect(ast.body).toHaveLength(2);
        expect(ast.body[0]?.type).toBe("VariableDeclaration");
        expect(ast.body[1]?.type).toBe("ExpressionStatement");
      });

      it("parses class fields with modifiers and implements clauses", () => {
        const stmt = parseFirstStatement(`
        class Box implements Sized {
          public readonly value!: number;
          optional?: string;
        }
      `);
        expect(stmt.type).toBe("ClassDeclaration");
        const cls = stmt as ESTree.ClassDeclaration;
        expect(cls.body.body.some((node) => node.type === "PropertyDefinition")).toBe(true);
      });

      it("strips generic parameter lists on functions, classes, and methods", () => {
        const ast = parseModule(`
          function id<T>(x: T): T { return x; }

          class Box<T> {
            value: T;

            constructor(value: T) {
              this.value = value;
            }

            get<U>(fallback: U): T | U {
              return this.value ?? fallback;
            }
          }
        `);

        expect(ast.body[0]?.type).toBe("FunctionDeclaration");
        const fn = ast.body[0] as ESTree.FunctionDeclaration;
        expect(fn.params).toHaveLength(1);
        expect(fn.params[0]?.type).toBe("Identifier");

        expect(ast.body[1]?.type).toBe("ClassDeclaration");
        const cls = ast.body[1] as ESTree.ClassDeclaration;
        expect(cls.body.body).toHaveLength(3);
        expect(cls.body.body[1]?.type).toBe("MethodDefinition");
        expect(cls.body.body[2]?.type).toBe("MethodDefinition");
      });

      it("strips abstract modifiers and abstract members on classes", () => {
        const ast = parseModule(`
          abstract class Base {
            abstract value(): number;
            abstract label: string;
            abstract data(): { id: number };
            abstract get size(): number;
            abstract set size(value: number);
          }

          class Impl extends Base {
            value() { return 1; }
            get size() { return 1; }
            set size(value) {}
          }
        `);

        expect(ast.body).toHaveLength(2);
        expect(ast.body[0]?.type).toBe("ClassDeclaration");
        const base = ast.body[0] as ESTree.ClassDeclaration;
        expect(base.body.body).toHaveLength(0);

        expect(ast.body[1]?.type).toBe("ClassDeclaration");
        const impl = ast.body[1] as ESTree.ClassDeclaration;
        expect(impl.body.body).toHaveLength(3);
      });

      it("strips abstract modifiers on exported classes", () => {
        const ast = parseModule(`
          export abstract class Base {
            abstract value(): number;
          }

          export default abstract class Impl {
            value() { return 1; }
          }
        `);

        expect(ast.body).toHaveLength(2);
        expect(ast.body[0]?.type).toBe("ExportNamedDeclaration");
        const named = ast.body[0] as ESTree.ExportNamedDeclaration;
        expect(named.declaration?.type).toBe("ClassDeclaration");
        const base = named.declaration as ESTree.ClassDeclaration;
        expect(base.body.body).toHaveLength(0);

        expect(ast.body[1]?.type).toBe("ExportDefaultDeclaration");
        const defaultExport = ast.body[1] as ESTree.ExportDefaultDeclaration;
        const defaultDeclaration = defaultExport.declaration as ESTree.ClassDeclaration;
        expect(defaultDeclaration.type).toBe("ClassDeclaration");
      });

      it("drops type and interface declarations", () => {
        const ast = parseModule("type Foo = { a: number }; interface Bar { b: string } let x = 1;");
        expect(ast.body.length).toBe(1);
        expect(ast.body[0]?.type).toBe("VariableDeclaration");
      });

      it("drops ambient declare declarations", () => {
        const ast = parseModule(`
          declare const foo: number;
          declare class Box {
            value: number;
          }
          let x = 1;
        `);

        expect(ast.body).toHaveLength(1);
        expect(ast.body[0]?.type).toBe("VariableDeclaration");
      });

      it("drops ambient declare classes with method signatures", () => {
        const ast = parseModule(`
          declare class Box {
            constructor(value: number);
            getValue(): number;
            setValue(value: number): void;
            get size(): number;
            set size(value: number);
          }
          let x = 1;
        `);

        expect(ast.body).toHaveLength(1);
        expect(ast.body[0]?.type).toBe("VariableDeclaration");
      });

      it("drops standalone ambient declare function declarations", () => {
        const ast = parseModule(`
          declare function greet(name: string): string;
          let x = 1;
        `);

        expect(ast.body).toHaveLength(1);
        expect(ast.body[0]?.type).toBe("VariableDeclaration");
      });

      it("drops standalone ambient declare async function declarations", () => {
        const ast = parseModule(`
          declare async function greet(name: string): Promise<string>;
          let x = 1;
        `);

        expect(ast.body).toHaveLength(1);
        expect(ast.body[0]?.type).toBe("VariableDeclaration");
      });

      it("preserves labeled statements that start with declare", () => {
        const statement = parseFirstStatement("declare: while(false){}");

        expect(statement.type).toBe("LabeledStatement");
        expect((statement as ESTree.LabeledStatement).label.name).toBe("declare");
      });

      it("parses labeled statements that start with type/interface", () => {
        const typeLabel = parseFirstStatement("type: while(false){}");
        expect(typeLabel.type).toBe("LabeledStatement");
        expect((typeLabel as ESTree.LabeledStatement).label.name).toBe("type");
        expect((typeLabel as ESTree.LabeledStatement).body.type).toBe("WhileStatement");

        const interfaceLabel = parseFirstStatement("interface: x = 1;");
        expect(interfaceLabel.type).toBe("LabeledStatement");
        expect((interfaceLabel as ESTree.LabeledStatement).label.name).toBe("interface");
        expect((interfaceLabel as ESTree.LabeledStatement).body.type).toBe("ExpressionStatement");
      });

      it("drops type-only imports/exports and strips mixed type specifiers", () => {
        const ast = parseModule(`
          import type { Foo } from "./types";
          import { value, type Hidden } from "./values";
          export type { Foo } from "./types";
          export { value, type Hidden };
        `);

        expect(ast.body.length).toBe(2);

        const importDecl = ast.body[0] as ESTree.ImportDeclaration;
        expect(importDecl.type).toBe("ImportDeclaration");
        expect((importDecl.source as ESTree.Literal).value).toBe("./values");
        expect(importDecl.specifiers.length).toBe(1);
        expect(importDecl.specifiers[0]?.type).toBe("ImportSpecifier");
        expect((importDecl.specifiers[0] as ESTree.NamedImportSpecifier).local.name).toBe("value");

        const exportDecl = ast.body[1] as ESTree.ExportNamedDeclaration;
        expect(exportDecl.type).toBe("ExportNamedDeclaration");
        expect(exportDecl.source).toBeUndefined();
        expect(exportDecl.specifiers?.length).toBe(1);
        const exportSpecifier = exportDecl.specifiers?.[0] as
          | ESTree.NamedExportSpecifier
          | undefined;
        expect(exportSpecifier?.type).toBe("ExportSpecifier");
        expect(exportSpecifier?.exported.name).toBe("value");
      });

      it("applies type-only import stripping in parseScript for strip-mode compatibility", () => {
        const ast = parseScript(`
          import type { Foo } from "./types";
          import { value, type Hidden } from "./values";
        `);

        expect(ast.body.length).toBe(1);
        const importDecl = ast.body[0] as ESTree.ImportDeclaration;
        expect(importDecl.type).toBe("ImportDeclaration");
        expect(importDecl.specifiers.length).toBe(1);
        expect((importDecl.specifiers[0] as ESTree.NamedImportSpecifier).imported.name).toBe(
          "value",
        );
      });

      it("preserves runtime behavior when stripping generic parameter lists", () => {
        const interpreter = new Interpreter();
        const result = interpreter.evaluate(`
          function id<T>(x: T): T { return x; }

          class Box<T> {
            value: T;

            constructor(value: T) {
              this.value = value;
            }

            get<U>(fallback: U): T | U {
              return this.value ?? fallback;
            }
          }

          [id(1), new Box(2).get(3)];
        `);

        expect(result).toEqual([1, 2]);
      });

      it("preserves runtime behavior when stripping abstract modifiers and members", () => {
        const interpreter = new Interpreter();
        const result = interpreter.evaluate(`
          abstract class Base {
            abstract value(): number;
            abstract data(): { id: number };
          }

          class Impl extends Base {
            value() {
              return 1;
            }

            data() {
              return { id: 1 };
            }
          }

          [new Impl().value(), new Impl().data().id];
        `);

        expect(result).toEqual([1, 1]);
      });

      it("preserves runtime behavior when stripping satisfies expressions", () => {
        const interpreter = new Interpreter();
        const result = interpreter.evaluate(`
          const x = { a: 1 } satisfies { a: number };
          x.a;
        `);

        expect(result).toBe(1);
      });

      describe("type assertion and satisfies erasure", () => {
        it("keeps arithmetic and assignments that follow an as assertion", () => {
          const interpreter = new Interpreter();
          const result = interpreter.evaluate(`
            let n = 0;
            const x = 1 as number + (n = 2);
            [x, n];
          `);

          expect(result).toEqual([3, 2]);
        });

        it("keeps arithmetic and assignments that follow a satisfies expression", () => {
          const interpreter = new Interpreter();
          const result = interpreter.evaluate(`
            let n = 0;
            const x = 1 satisfies number + (n = 2);
            [x, n];
          `);

          expect(result).toEqual([3, 2]);
        });

        it("keeps comparisons that follow an assertion", () => {
          const interpreter = new Interpreter();
          const result = interpreter.evaluate(`
            [1 as number === 1, 3 as number > 2, 2 as number >= 3];
          `);

          expect(result).toEqual([true, true, false]);
        });

        it("keeps logical operators that follow an assertion", () => {
          const interpreter = new Interpreter();
          const result = interpreter.evaluate(`
            let k = 0;
            const a = false as boolean || (k = 3);
            const b = null as unknown ?? "fallback";
            [a, k, b];
          `);

          expect(result).toEqual([3, 3, "fallback"]);
        });

        it("keeps conditional expressions that follow an assertion", () => {
          const interpreter = new Interpreter();
          const result = interpreter.evaluate(`
            true as boolean ? "yes" : "no";
          `);

          expect(result).toBe("yes");
        });

        it("consumes complex nested types without swallowing following operators", () => {
          const interpreter = new Interpreter();
          const result = interpreter.evaluate(`
            let n = 0;
            const obj = { a: 1 };
            const fn = (a: number) => a * 2;
            [
              obj as Record<string, Array<Map<string, number>>> | null ?? "fallback",
              (fn as (a: number) => number)(4) + (fn as unknown as { (a: number): number })(1),
              (fn as <T extends number = 1>(a: T) => T)(1) + (fn as Box<string extends T ? 1 : 2>)(2),
              (1 as unknown as number) * 3 - (2 as any as number),
              obj.a as number & {} | [string, number?][] | (keyof typeof obj)[] | \`id-\${string}\` + (n = 5),
              obj as typeof obj extends { a: number } ? { a: 1 } : never === obj,
              n,
            ];
          `);

          expect(result).toEqual([{ a: 1 }, 10, 6, 1, 6, true, 5]);
        });

        it("keeps less-than comparisons that follow keyword types", () => {
          const interpreter = new Interpreter();
          const result = interpreter.evaluate(`
            [1 as number < 2, 3 satisfies number < 2, 1 as any < 2, null as null < 1];
          `);

          expect(result).toEqual([true, false, true, true]);
        });

        it("consumes type guard and assertion return types in function types", () => {
          const interpreter = new Interpreter();
          const result = interpreter.evaluate(`
            const isString = (x: unknown) => typeof x === "string";
            const check = (x: unknown) => {};
            [
              (isString as (x: unknown) => x is string)("a"),
              (check as (x: unknown) => asserts x is string)("a") === undefined,
              (check as (x: unknown) => asserts x)(1) === undefined,
            ];
          `);

          expect(result).toEqual([true, true, true]);
        });

        it("consumes constrained infer types in conditional types", () => {
          const interpreter = new Interpreter();
          const result = interpreter.evaluate(`
            [
              1 as number extends infer U extends number ? U : never,
              2 as Box<number extends infer U extends number ? U : never>,
            ];
          `);

          expect(result).toEqual([1, 2]);
        });

        it("parses an assertion as the left operand of a following binary operator", () => {
          const expr = parseFirstExpression("x as number + (n = 2);");

          expect(expr).toMatchObject({
            type: "BinaryExpression",
            operator: "+",
            left: { type: "Identifier", name: "x" },
            right: { type: "AssignmentExpression", operator: "=" },
          });
        });
      });

      it("preserves runtime behavior when stripping angle-bracket type assertions", () => {
        const interpreter = new Interpreter();
        const result = interpreter.evaluate(`
          const x = <number>1;
          x;
        `);

        expect(result).toBe(1);
      });

      it("preserves runtime behavior when stripping nested generic angle-bracket assertions", () => {
        const interpreter = new Interpreter();
        const result = interpreter.evaluate(`
          const x = <Box<Result<number>>>1;
          x;
        `);

        expect(result).toBe(1);
      });

      it("preserves runtime behavior when stripping ambient declare declarations", () => {
        const interpreter = new Interpreter();
        const result = interpreter.evaluate(`
          declare const foo: number;
          declare function greet(name: string): string;
          declare async function later(): Promise<void>;
          declare class Box {
            constructor(value: number);
            getValue(): number;
          }
          1;
        `);

        expect(result).toBe(1);
      });
    });

    describe("Arrays, objects, patterns, and templates", () => {
      it("parses array literals and spread", () => {
        const expr = parseFirstExpression("[1, , 2, ...rest];");
        const arr = expr as ESTree.ArrayExpression;
        expect(arr.elements.length).toBe(4);
        expect(arr.elements[1]).toBeNull();
        expect(arr.elements[3]?.type).toBe("SpreadElement");
      });

      it("parses object literals with shorthand, computed, and spread", () => {
        const expr = parseFirstExpression("({ a, ['b']: 2, ...c });\n");
        const obj = expr as ESTree.ObjectExpression;
        expect(obj.properties.length).toBe(3);
        expect(obj.properties[0]?.type).toBe("Property");
        expect((obj.properties[1] as ESTree.Property).computed).toBe(true);
        expect(obj.properties[2]?.type).toBe("SpreadElement");
      });

      it("parses object pattern destructuring", () => {
        const stmt = parseFirstStatement("let { a, b: c = 2, ...rest } = obj;");
        const decl = stmt as ESTree.VariableDeclaration;
        const pattern = decl.declarations[0]?.id as ESTree.ObjectPattern;
        expect(pattern.type).toBe("ObjectPattern");
        expect(pattern.properties.some((p) => p.type === "RestElement")).toBe(true);
      });

      it("parses array pattern destructuring", () => {
        const stmt = parseFirstStatement("let [a, b = 2, ...rest] = arr;");
        const decl = stmt as ESTree.VariableDeclaration;
        const pattern = decl.declarations[0]?.id as ESTree.ArrayPattern;
        expect(pattern.type).toBe("ArrayPattern");
        expect(pattern.elements.some((e) => e?.type === "RestElement")).toBe(true);
      });

      it("parses template literals", () => {
        const expr = parseFirstExpression("`hello ${name}`;");
        expect(expr.type).toBe("TemplateLiteral");
        const tpl = expr as ESTree.TemplateLiteral;
        expect(tpl.quasis.length).toBe(2);
        expect(tpl.expressions.length).toBe(1);
      });

      it("decodes hex and unicode escapes in template quasis", () => {
        const expr = parseFirstExpression("`\\x41 \\u0042 \\u{43}`;");
        const tpl = expr as ESTree.TemplateLiteral;
        expect(tpl.quasis[0]?.value.raw).toBe("\\x41 \\u0042 \\u{43}");
        expect(tpl.quasis[0]?.value.cooked).toBe("A B C");
      });
    });

    describe("Classes", () => {
      it("parses class declarations with fields, methods, getters, and static blocks", () => {
        const stmt = parseFirstStatement(`
        class Box extends Base {
          static count = 0;
          #value = 1;
          constructor(v) { this.#value = v; }
          get value() { return this.#value; }
          set value(v) { this.#value = v; }
          static { Box.count = Box.count + 1; }
        }
      `);
        expect(stmt.type).toBe("ClassDeclaration");
        const cls = stmt as ESTree.ClassDeclaration;
        expect(cls.superClass?.type).toBe("Identifier");
        const body = cls.body.body;
        expect(body.some((node) => node.type === "MethodDefinition")).toBe(true);
        expect(body.some((node) => node.type === "PropertyDefinition")).toBe(true);
        expect(body.some((node) => node.type === "StaticBlock")).toBe(true);
      });

      it("parses class expressions", () => {
        const expr = parseFirstExpression("(class { method() {} });");
        expect(expr.type).toBe("ClassExpression");
      });
    });

    describe("Optional chaining + chain expression", () => {
      it("wraps optional chaining in ChainExpression", () => {
        const expr = parseFirstExpression("obj?.method?.(1);");
        expect(expr.type).toBe("ChainExpression");
        const chain = expr as ESTree.ChainExpression;
        expect(chain.expression.type).toBe("CallExpression");
      });
    });

    describe("Errors", () => {
      it("parses labeled break/continue", () => {
        expect(() => parseModule("break label;")).not.toThrow();
        expect(() => parseModule("continue label;")).not.toThrow();
      });

      it("rejects unsupported TypeScript enum declarations", () => {
        expect(() => parseScript("enum Color { Red, Blue }")).toThrow(
          "TypeScript 'enum' declarations are not supported",
        );
      });

      it("rejects unsupported TypeScript namespace declarations", () => {
        expect(() => parseScript("namespace Foo { export const x = 1; }")).toThrow(
          "TypeScript 'namespace' declarations are not supported",
        );
      });

      it("rejects private identifiers in object literals", () => {
        expect(() => parseModule("let obj = { #x: 1 };")).toThrow();
      });

      it("parses private identifiers in in-expressions", () => {
        expect(() =>
          parseModule("class Box { #value; has(obj) { return #value in obj; } }"),
        ).not.toThrow();
      });

      it("rejects private identifiers outside in-expressions", () => {
        expect(() => parseModule("class Box { #value; read() { return #value; } }")).toThrow();
        expect(() => parseModule("class Box { #value; add(x) { return #value + x; } }")).toThrow();
      });

      it("rejects invalid assignment targets", () => {
        expect(() => parseModule("1 = 2;")).toThrow();
      });

      it("rejects invalid binding patterns", () => {
        expect(() => parseModule("let 1 = 2;")).toThrow();
      });

      it("rejects unterminated strings/templates", () => {
        expect(() => parseModule("'unterminated")).toThrow();
        expect(() => parseModule("`unterminated ${1}")).toThrow();
      });

      it("rejects throw with line break", () => {
        expect(() => parseModule("throw\n1")).toThrow();
      });

      it("rejects non-leading hashbang syntax", () => {
        expect(() => parseModule("const x = 1;\n#!/usr/bin/env node")).toThrow();
        expect(() => parseScript("const x = 1;\n#!/usr/bin/env node")).toThrow();
      });
    });

    describe("Profiling helper", () => {
      it("reports profile data", () => {
        const result = parseModuleWithProfile("let x = 1; x + 2;");
        expect(result.ast.type).toBe("Program");
        expect(result.profile.tokens).toBeGreaterThan(0);
        expect(result.profile.tokenizeMs).toBeGreaterThanOrEqual(0);
        expect(result.profile.parseMs).toBeGreaterThanOrEqual(0);
      });
    });
  });

  describe("Pre-parsed", () => {
    describe("parse() method", () => {
      it("returns valid ESTree.Program", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse("const x = 1 + 2;");

        expect(ast).toBeDefined();
        expect(ast.type).toBe("Program");
        expect(ast.sourceType).toBe("script");
        expect(Array.isArray(ast.body)).toBe(true);
      });

      it("parses simple expressions", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse("2 + 2");

        expect(ast.body.length).toBe(1);
        expect(ast.body[0]?.type).toBe("ExpressionStatement");
      });

      it("parses complex code with functions", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse(`
        function factorial(n) {
          if (n <= 1) return 1;
          return n * factorial(n - 1);
        }
        factorial(5)
      `);

        expect(ast.body.length).toBe(2);
        expect(ast.body[0]?.type).toBe("FunctionDeclaration");
        expect(ast.body[1]?.type).toBe("ExpressionStatement");
      });

      it("throws ParseError on invalid syntax", () => {
        const interpreter = new Interpreter();
        expect(() => interpreter.parse("let x =")).toThrow();
      });

      it("accepts and applies validator option", () => {
        const interpreter = new Interpreter();
        const noLoopsValidator = (ast: ESTree.Program) => {
          const code = JSON.stringify(ast);
          return !code.includes('"WhileStatement"');
        };

        const ast = interpreter.parse("let x = 5; x + 3", {
          validator: noLoopsValidator,
        });

        expect(ast).toBeDefined();
      });

      it("throws when validator rejects", () => {
        const interpreter = new Interpreter();
        const rejectAllValidator = () => false;

        expect(() => interpreter.parse("let x = 5", { validator: rejectAllValidator })).toThrow(
          "AST validation failed",
        );
      });
    });

    describe("evaluate() with pre-parsed AST", () => {
      it("accepts AST as first argument", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse("2 + 2");

        const result = interpreter.evaluate(ast);
        expect(result).toBe(4);
      });

      it("skips parsing when AST is provided", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse(`
        function factorial(n) {
          if (n <= 1) return 1;
          return n * factorial(n - 1);
        }
        factorial(5)
      `);

        const result = interpreter.evaluate(ast);
        expect(result).toBe(120);
      });

      it("still applies per-call validator if provided", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse("let x = 5; while (false) { x = 10; }");

        const noLoopsValidator = (ast: ESTree.Program) => {
          const code = JSON.stringify(ast);
          return !code.includes('"WhileStatement"');
        };

        expect(() => interpreter.evaluate(ast, { validator: noLoopsValidator })).toThrow(
          "AST validation failed",
        );
      });

      it("maintains existing behavior for string input", () => {
        const interpreter = new Interpreter();
        expect(interpreter.evaluate("2 + 2")).toBe(4);
        expect(interpreter.evaluate("let x = 10; x * 2")).toBe(20);
      });

      it("works with multiple evaluations of same AST", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse("const x = 42; x * 2");

        const result1 = interpreter.evaluate(ast);
        const result2 = interpreter.evaluate(ast);
        const result3 = interpreter.evaluate(ast);

        expect(result1).toBe(84);
        expect(result2).toBe(84);
        expect(result3).toBe(84);
      });

      it("works with mixed string and AST inputs", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse("10 + 5");

        expect(interpreter.evaluate("2 + 2")).toBe(4);
        expect(interpreter.evaluate(ast)).toBe(15);
        expect(interpreter.evaluate("3 * 3")).toBe(9);
      });

      it("applies constructor validator to pre-parsed AST", () => {
        const noLoopsValidator = (ast: ESTree.Program) => {
          const code = JSON.stringify(ast);
          return !code.includes('"WhileStatement"');
        };

        const interpreter = new Interpreter({ validator: noLoopsValidator });
        const ast = interpreter.parse("let x = 5; x + 3");

        expect(interpreter.evaluate(ast)).toBe(8);

        const astWithLoop = interpreter.parse("let i = 0; while (false) { i = 1; }");
        expect(() => interpreter.evaluate(astWithLoop)).toThrow("AST validation failed");
      });

      it("per-call validator overrides constructor validator", () => {
        const rejectAllConstructor = () => false;
        const allowAllPerCall = () => true;

        const interpreter = new Interpreter({
          validator: rejectAllConstructor,
        });
        const ast = interpreter.parse("2 + 2");

        expect(interpreter.evaluate(ast, { validator: allowAllPerCall })).toBe(4);
      });
    });

    describe("evaluateAsync() with pre-parsed AST", () => {
      it("accepts AST as first argument", async () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse("2 + 2");

        const result = await interpreter.evaluateAsync(ast);
        expect(result).toBe(4);
      });

      it("works with async/await code in AST", async () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse(`
        async function foo() {
          return 42;
        }
        foo()
      `);

        const result = await interpreter.evaluateAsync(ast);
        expect(result).toBe(42);
      });

      it("skips parsing when AST is provided", async () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse(`
        const add = async (a, b) => {
          return a + b;
        };
        add(10, 20)
      `);

        const result = await interpreter.evaluateAsync(ast);
        expect(result).toBe(30);
      });

      it("still applies per-call validator if provided", async () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse("let x = 5; while (false) { x = 10; }");

        const noLoopsValidator = (ast: ESTree.Program) => {
          const code = JSON.stringify(ast);
          return !code.includes('"WhileStatement"');
        };

        expect(interpreter.evaluateAsync(ast, { validator: noLoopsValidator })).rejects.toThrow(
          "AST validation failed",
        );
      });

      it("maintains existing behavior for string input", async () => {
        const interpreter = new Interpreter();
        expect(await interpreter.evaluateAsync("2 + 2")).toBe(4);
        expect(await interpreter.evaluateAsync("let x = 10; x * 2")).toBe(20);
      });

      it("works with AbortSignal", async () => {
        const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        const controller = new AbortController();
        const interpreter = new Interpreter({ globals: { delay } });

        const ast = interpreter.parse(`
        async function run() {
          let count = 0;
          while (true) {
            count = count + 1;
            await delay(1);
          }
        }
        run()
      `);

        setTimeout(() => controller.abort(), 25);

        expect(interpreter.evaluateAsync(ast, { signal: controller.signal })).rejects.toThrow(
          "Execution aborted",
        );
      });
    });

    describe("edge cases", () => {
      it("handles AST from parse with validation in evaluate without validation", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse("2 + 2", { validator: () => true });

        expect(interpreter.evaluate(ast)).toBe(4);
      });

      it("validator failing on pre-parsed AST still throws", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse("2 + 2");

        const failValidator = () => false;
        expect(() => interpreter.evaluate(ast, { validator: failValidator })).toThrow(
          "AST validation failed",
        );
      });

      it("empty AST body evaluates correctly", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse("");

        const result = interpreter.evaluate(ast);
        expect(result).toBe(undefined);
      });

      it("complex nested AST evaluates correctly", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse(`
        const arr = [1, 2, 3, 4, 5];
        let sum = 0;
        for (let i = 0; i < arr.length; i++) {
          sum += arr[i];
        }
        sum
      `);

        const result = interpreter.evaluate(ast);
        expect(result).toBe(15);
      });
    });

    describe("performance optimization", () => {
      it("parse once, evaluate multiple times", () => {
        const interpreter = new Interpreter();
        const ast = interpreter.parse(`
        function fib(n) {
          if (n <= 1) return n;
          return fib(n - 1) + fib(n - 2);
        }
        fib(10)
      `);

        const iterations = 100;
        for (let i = 0; i < iterations; i++) {
          const result = interpreter.evaluate(ast);
          expect(result).toBe(55);
        }
      });
    });
  });
});
