import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { controlsSources } from './repo'

/**
 * v0.12.19: the files of the control surface call each other, so they import each other in cycles (`.dependency-cruiser.cjs` allows
 * that for them alone). A cycle is safe while the imported thing is only used inside a function that runs later. Used while the module
 * is still loading, it may not exist yet, and the app fails to start, or not, depending on which file happened to load first.
 */
// Any relative path counts too: inside `controls/`, `./sync` is a sibling.
const fromSurface = (spec: string): boolean => /^(@\/controls(\/|$)|\.\.?\/)/.test(spec) && !/(^|\/)state$/.test(spec)

/**
 * Names a file imports, as values, from another file of the control surface, and uses outside any function body. It does not follow
 * calls: a function that runs while loading (an immediately invoked one, a top-level `.map` callback, or a local function called at
 * the top level) is not seen, so keep sibling values out of those by hand.
 */
export function loadTimeReads(text: string): string[] {
  const sf = ts.createSourceFile('m.ts', text, ts.ScriptTarget.Latest, true)
  const names = new Set<string>()
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier) || !fromSurface(s.moduleSpecifier.text)) continue
    const clause = s.importClause
    if (!clause || clause.isTypeOnly) continue
    if (clause.name) names.add(clause.name.text)
    const bound = clause.namedBindings
    if (bound && ts.isNamespaceImport(bound)) names.add(bound.name.text)
    if (bound && ts.isNamedImports(bound)) for (const e of bound.elements) if (!e.isTypeOnly) names.add(e.name.text)
  }
  const found: string[] = []
  const walk = (node: ts.Node): void => {
    // `class X extends Sibling` reads Sibling while loading, though the parser files that clause under types.
    if (ts.isImportDeclaration(node) || ts.isFunctionLike(node) || (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node))) return
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return
    if (ts.isIdentifier(node) && names.has(node.text)) found.push(node.text)
    ts.forEachChild(node, walk)
  }
  sf.statements.forEach(walk)
  return found
}

describe('no file of the control surface reads a sibling while loading', () => {
  it('sees a load-time read', () => {
    expect(loadTimeReads(`import { a } from '@/controls/x'\nconst b = a + 1`)).toEqual(['a'])
    expect(loadTimeReads(`import { a } from '@/controls/x'\na()`)).toEqual(['a'])
    expect(loadTimeReads(`import { a } from './x'\na()`)).toEqual(['a'])
    expect(loadTimeReads(`import * as s from '@/controls/x'\ns.a()`)).toEqual(['s'])
    expect(loadTimeReads(`import d from '@/controls/x'\nd()`)).toEqual(['d'])
    expect(loadTimeReads(`import { B } from '@/controls/x'\nclass C extends B {}`)).toEqual(['B'])
    expect(loadTimeReads(`import { a } from '@/controls/x'\nexport function f() { a() }\nconst g = () => a`)).toEqual([])
  })

  it('finds none', () => {
    expect(controlsSources().flatMap(loadTimeReads)).toEqual([])
  })
})
