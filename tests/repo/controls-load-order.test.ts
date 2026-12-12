import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { controlsSources } from './repo'

/**
 * v0.12.19: the files of the control surface call each other, so they import each other in cycles (`.dependency-cruiser.cjs` allows
 * that for them alone). A cycle is safe while the imported thing is only used inside a function that runs later. Used while the module
 * is still loading, it may not exist yet, and the app fails to start, or not, depending on which file happened to load first.
 */
const fromSurface = (spec: string): boolean => /^(@\/controls|\.\/controls)(\/|$)/.test(spec) && spec !== '@/controls/state'

/** Names a file imports, as values, from another file of the control surface, and uses outside any function body. */
export function loadTimeReads(text: string): string[] {
  const sf = ts.createSourceFile('m.ts', text, ts.ScriptTarget.Latest, true)
  const names = new Set<string>()
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier) || !fromSurface(s.moduleSpecifier.text)) continue
    const clause = s.importClause
    if (!clause?.namedBindings || clause.isTypeOnly || !ts.isNamedImports(clause.namedBindings)) continue
    for (const e of clause.namedBindings.elements) if (!e.isTypeOnly) names.add(e.name.text)
  }
  const found: string[] = []
  const walk = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isFunctionLike(node) || ts.isTypeNode(node)) return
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
    expect(loadTimeReads(`import { a } from '@/controls/x'\nexport function f() { a() }\nconst g = () => a`)).toEqual([])
  })

  it('finds none', () => {
    expect(controlsSources().flatMap(loadTimeReads)).toEqual([])
  })
})
