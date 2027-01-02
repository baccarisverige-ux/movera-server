import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * v0.18.352 (contract.json#accountDeletion.erase): the erase empties the rider's name in the titles of the alerts about
 * her, by alert kind (RIDER_IN_ALERT_TITLE in src/accounts/deletion.ts). This reads the source: an alert title that takes
 * a rider's name under a kind, or at a place, that the erase does not know fails here.
 */
const source = (path: string, text = readFileSync(resolve(import.meta.dirname, "../..", path), "utf8")) => ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}
const has = (node: ts.Node, test: (n: ts.Node) => boolean): boolean => {
  let found = false;
  walk(node, (n) => { if (test(n)) found = true; });
  return found;
};
const property = (o: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined => {
  for (const p of o.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText() === key) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p) && p.name.getText() === key) return p.name;
  }
  return undefined;
};
/** The declaration an identifier stands for: the nearest enclosing block that declares it. */
function declared(id: ts.Identifier): ts.Expression | undefined {
  for (let scope: ts.Node | undefined = id.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const s of scope.statements) {
      if (!ts.isVariableStatement(s)) continue;
      for (const d of s.declarationList.declarations) if (d.name.getText() === id.text && d.initializer) return d.initializer;
    }
  }
  return undefined;
}
const reaches = (node: ts.Node, test: (n: ts.Node) => boolean, depth = 0): boolean =>
  has(node, (n) => test(n) || (depth < 4 && ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && reachesDeclaration(n, test, depth)));
function reachesDeclaration(id: ts.Identifier, test: (n: ts.Node) => boolean, depth: number): boolean {
  const init = declared(id);
  return init !== undefined && init !== id.parent && reaches(init, test, depth + 1);
}
/** name(x, "Rider"): the one way the detector writes a rider's name; or a rider's first-name field used bare. */
const isRiderName = (n: ts.Node): boolean =>
  (ts.isCallExpression(n) && n.expression.getText() === "name" && n.arguments[1]?.getText() === '"Rider"')
  || (ts.isPropertyAccessExpression(n) && n.name.text === "rider");

const kindsOf = (e: ts.Expression): string[] => {
  const out: string[] = [];
  const read = (x: ts.Expression, depth = 0): void => {
    if (ts.isStringLiteral(x)) out.push(x.text);
    else if (ts.isConditionalExpression(x)) { read(x.whenTrue, depth); read(x.whenFalse, depth); }
    else if (ts.isParenthesizedExpression(x) || ts.isAsExpression(x)) read(x.expression, depth);
    else if (ts.isIdentifier(x) && depth < 4 && declared(x)) read(declared(x)!, depth + 1);
    else out.push(`? ${x.getText()}`);
  };
  read(e);
  return out;
};

/** "kind: place" for every rider's name in an alert title, and the kinds whose detail names a rider. */
function riderNames(file: ts.SourceFile): { titles: string[]; details: string[]; alerts: number } {
  const titles = new Set<string>();
  const details = new Set<string>();
  let alerts = 0;
  walk(file, (o) => {
    if (!ts.isObjectLiteralExpression(o)) return;
    const [kind, title, detail] = [property(o, "kind"), property(o, "title"), property(o, "detail")];
    if (!kind || !title) return;
    alerts++;
    const calls: ts.CallExpression[] = [];
    const collect = (e: ts.Node, depth = 0): void => walk(e, (n) => {
      if (ts.isCallExpression(n) && n.expression.getText() === "T") calls.push(n);
      else if (depth < 4 && ts.isIdentifier(n) && declared(n)) collect(declared(n)!, depth + 1);
    });
    collect(title);
    for (const call of calls) {
      const args = call.arguments[1];
      if (!args) continue;
      if (!ts.isArrayLiteralExpression(args)) { if (reaches(args, isRiderName)) for (const k of kindsOf(kind)) titles.add(`${k}: ?`); continue; }
      args.elements.forEach((a, i) => { if (reaches(a, isRiderName)) for (const k of kindsOf(kind)) titles.add(`${k}: ${i}`); });
    }
    if (detail && reaches(detail, isRiderName)) for (const k of kindsOf(kind)) details.add(k);
  });
  return { titles: [...titles].sort(), details: [...details].sort(), alerts };
}

function erased(): string[] {
  let out: string[] = [];
  walk(source("src/accounts/deletion.ts"), (n) => {
    if (ts.isVariableDeclaration(n) && n.name.getText() === "RIDER_IN_ALERT_TITLE" && n.initializer && ts.isObjectLiteralExpression(n.initializer))
      out = n.initializer.properties.map((p) => p.getText());
  });
  return out.sort();
}

describe("the erase knows every alert title with a rider's name", () => {
  it("the titles of src/alerts/detector.ts and RIDER_IN_ALERT_TITLE are the same list, kind and place", () => {
    const found = riderNames(source("src/alerts/detector.ts"));
    expect(found.alerts).toBeGreaterThan(20);
    expect(found.titles).toEqual(erased());
    expect(found.details).toEqual([]);
  });

  it("the guard sees a new kind, another place and a name behind a variable", () => {
    const made = riderNames(source("made.ts", `
      const who = name(r.rider, "Rider");
      out.push({ kind: "new_kind", title: T("{0} of {1}", [3, name(r.first_name, "Rider")]) });
      out.push({ kind: "behind", title: T("{0}", [who]), detail: T("{0}", [who]) });
      out.push({ kind: r.a ? "one" : "two", title: r.b ? T("x") : T("{0}", [r.rider]) });
      out.push({ kind: "driver_only", title: T("{0}", [name(r.driver, "Driver")]) });`));
    expect(made.titles).toEqual(["behind: 0", "new_kind: 1", "one: 0", "two: 0"]);
    expect(made.details).toEqual(["behind"]);
  });
});
