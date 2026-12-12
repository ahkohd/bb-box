import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { adviceIn } from "../src/core/advice.ts";

export interface AgentText {
  readonly file: string;
  readonly line: number;
  readonly from: string;
  readonly text: string;
}

export interface AdviceHit extends AgentText {
  readonly advice: readonly string[];
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_DIRS = ["src/core", "src/plugin", "src/backends", "src/transports"];
const AGENT_TOOL_FILE = /^src\/plugin\/(?:[a-z-]+-)?tools\.ts$/;
const AGENT_PARAMETER = /^(?:agentMessage|agent|hint)$/;
const AGENT_PROPERTY = /^(?:agent|agentMessage|agentProblem|agentWords|agentError|hint|hints)$/;
const AGENT_VARIABLE = /^(?:[A-Z_]*HINTS|hints?)$/;
const AGENT_FUNCTION = /^agent[A-Z]|ForAgent$/;
const AGENT_CONDITION = /(?:audience|to|for|reader|\.is)\s*===\s*"agent"|\bforAgent\b/;
const TELLS_A_THREAD = /^(?:tell|tellThread)$/;
const PLACEHOLDER = "{}";
const DEVICE_SERVER_WORDS_AGENTS_READ_THROUGH_FACTS_ONLY = new Set(["PERSON_HAS_CONTROL_WORDS"]);

interface Source {
  readonly file: string;
  readonly tree: ts.SourceFile;
  readonly imported: ReadonlySet<string>;
}

const ADVICE_PATTERNS_FILE = "src/core/advice.ts";

function importedNames(tree: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of tree.statements) {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) names.add(element.name.text);
  }
  return names;
}

function sourceFiles(): string[] {
  const found: string[] = [];
  const walkDir = (dir: string) => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walkDir(path);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) found.push(path);
    }
  };
  for (const dir of SOURCE_DIRS) walkDir(dir);
  return found.sort();
}

function textOf(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => `${PLACEHOLDER}${span.literal.text}`)].join("");
  return null;
}

function calledName(call: ts.CallExpression | ts.NewExpression): string | null {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return null;
}

function nameOf(node: ts.Node): string | null {
  const name = (node as { readonly name?: ts.Node }).name;
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null;
}

const PERSON_PROPERTY = /^(?:person|people|personMessage)$/;

function kindDescription(node: ts.Node): boolean {
  return ts.isPropertyAssignment(node) && nameOf(node) === "description" && ts.isObjectLiteralExpression(node.parent) && node.parent.properties.some((property) => nameOf(property) === "label") && node.parent.properties.some((property) => nameOf(property) === "capabilities");
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function forPeople(node: ts.Node): boolean {
  return ts.isPropertyAssignment(node) && PERSON_PROPERTY.test(nameOf(node) ?? "");
}

function walkAgentText(node: ts.Node, visit: (node: ts.Node) => void): void {
  if (forPeople(node)) return;
  visit(node);
  ts.forEachChild(node, (child) => walkAgentText(child, visit));
}

function agentArguments(sources: readonly Source[]): Map<string, number> {
  const own = new Map<string, number>();
  const parents = new Map<string, string>();
  for (const { tree } of sources) {
    walk(tree, (node) => {
      if (!ts.isClassDeclaration(node) || !node.name) return;
      const parent = node.heritageClauses?.flatMap((clause) => clause.types).map((type) => type.expression.getText(tree))[0];
      if (parent) parents.set(node.name.text, parent);
      const constructor = node.members.find(ts.isConstructorDeclaration);
      if (!constructor) return;
      own.set(node.name.text, constructor.parameters.findIndex((parameter) => AGENT_PARAMETER.test(parameter.name.getText(tree))));
    });
  }
  const find = (name: string, seen: Set<string>): number => {
    if (own.has(name)) return own.get(name)!;
    const parent = parents.get(name);
    return parent && !seen.has(parent) ? find(parent, seen.add(parent)) : -1;
  };
  const resolved = new Map<string, number>();
  for (const name of new Set([...own.keys(), ...parents.keys()])) {
    const at = find(name, new Set([name]));
    if (at >= 0) resolved.set(name, at);
  }
  return resolved;
}

interface Named {
  readonly source: Source;
  readonly node: ts.Node;
  readonly helper: boolean;
}

function topLevelNames(sources: readonly Source[]): Map<string, Named[]> {
  const found = new Map<string, Named[]>();
  const add = (name: string, named: Named): void => {
    found.set(name, [...(found.get(name) ?? []), named]);
  };
  for (const source of sources) {
    for (const statement of source.tree.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) add(statement.name.text, { source, node: statement.body, helper: true });
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer) add(declaration.name.text, { source, node: declaration.initializer, helper: false });
      }
    }
  }
  return found;
}

function resolve(names: Map<string, Named[]>, name: string, from: Source): Named | undefined {
  const all = (names.get(name) ?? []).filter((named) => named.source.file !== ADVICE_PATTERNS_FILE);
  return all.find((named) => named.source === from) ?? (from.imported.has(name) && all.length === 1 ? all[0] : undefined);
}

export function agentTexts(): AgentText[] {
  const sources: Source[] = sourceFiles().map((file) => {
    const tree = ts.createSourceFile(file, readFileSync(join(ROOT, file), "utf8"), ts.ScriptTarget.Latest, true);
    return { file, tree, imported: importedNames(tree) };
  });
  const agentArgument = agentArguments(sources);
  const names = topLevelNames(sources);
  const found = new Map<string, AgentText>();
  const taken = new Set<ts.Node>();
  const take = (source: Source, node: ts.Node, from: string): void => {
    if (taken.has(node)) return;
    taken.add(node);
    walkAgentText(node, (child) => {
      const named = ts.isIdentifier(child) && !DEVICE_SERVER_WORDS_AGENTS_READ_THROUGH_FACTS_ONLY.has(child.text) && !(ts.isPropertyAccessExpression(child.parent) && child.parent.name === child) ? resolve(names, child.text, source) : undefined;
      if (named) take(named.source, named.node, `${from}, through ${(child as ts.Identifier).text}`);
      const text = textOf(child);
      if (text === null || !/[A-Za-z]+ [A-Za-z]+/.test(text)) return;
      const key = `${source.file}:${child.getStart(source.tree)}`;
      if (!found.has(key)) found.set(key, { file: source.file, line: source.tree.getLineAndCharacterOfPosition(child.getStart(source.tree)).line + 1, from, text });
    });
  };
  for (const source of sources) {
    const wholeFile = AGENT_TOOL_FILE.test(source.file);
    walk(source.tree, (node) => {
      if (wholeFile && textOf(node) !== null) take(source, node, "agent tool");
      else if (ts.isCallExpression(node) && calledName(node) === "next") take(source, node, "Next: line");
      else if (ts.isCallExpression(node) && TELLS_A_THREAD.test(calledName(node) ?? "")) take(source, node, "message to a thread");
      else if (ts.isNewExpression(node) && node.arguments) {
        const at = agentArgument.get(calledName(node) ?? "");
        const said = at === undefined ? undefined : node.arguments[at];
        if (said) take(source, said, "refusal, agent's text");
      } else if (ts.isVariableDeclaration(node) && AGENT_VARIABLE.test(nameOf(node) ?? "") && node.initializer) take(source, node.initializer, "hints");
      else if (ts.isPropertyAssignment(node) && AGENT_PROPERTY.test(nameOf(node) ?? "")) take(source, node.initializer, `${nameOf(node)} text`);
      else if (kindDescription(node)) take(source, (node as ts.PropertyAssignment).initializer, "kind description in box_list");
      else if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && AGENT_FUNCTION.test(nameOf(node) ?? "") && node.body) take(source, node.body, `${nameOf(node)}()`);
      else if (ts.isConditionalExpression(node) && AGENT_CONDITION.test(node.condition.getText(source.tree))) take(source, node.whenTrue, "agent's side");
    });
  }
  return [...found.values()];
}

export function adviceInAgentText(texts: readonly AgentText[] = agentTexts()): AdviceHit[] {
  return texts.map((text) => ({ ...text, advice: adviceIn(text.text) })).filter((hit) => hit.advice.length);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const hits = adviceInAgentText();
  for (const hit of hits) console.log(`${hit.file}:${hit.line} [${hit.from}; ${hit.advice.join(", ")}] ${hit.text.replace(/\s*\n\s*/g, " / ").slice(0, 300)}`);
  console.log(`${hits.length} pieces of advice in what agents read.`);
  process.exitCode = hits.length ? 1 : 0;
}
