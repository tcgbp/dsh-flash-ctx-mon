// test/client-scope.test.js — guard against out-of-scope references in the
// client bundle's IIFE body.
//
// src-client/factory-body.js is a raw function body (not a module): every UI
// component and runner helper shares one giant closure, so a reference to a
// helper that is actually declared inside a *sibling* closure (for example a
// private function of createSessionEventTokenSource) is silently accepted by
// esbuild and only explodes at runtime with "X is not defined". That is
// exactly how the MonitorConfigModal crash shipped: the armed-session list
// called `_listArmedSessions()`, which only exists inside the token source's
// closure.
//
// TypeScript's checker resolves JavaScript scope correctly, so we use it as a
// linter for this one file and fail on unresolved identifiers. Errors are
// filtered to this file because the program also pulls in the imported
// pure modules (which have their own, unrelated, JSDoc quirks).
import { describe, it, expect } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const target = path.join(root, 'src-client', 'factory-body.js')

// 2304: Cannot find name 'X'
// 2552: Cannot find name 'X'. Did you mean 'Y'?
// 2448: Block-scoped variable 'X' used before its declaration
const UNRESOLVED = new Set([2304, 2552, 2448])

function unresolvedIn(file) {
  const program = ts.createProgram([file], {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    types: [],
  })
  return ts.getPreEmitDiagnostics(program)
    .filter((d) => d.file && path.resolve(d.file.fileName) === path.resolve(file))
    .filter((d) => UNRESOLVED.has(d.code))
    .map((d) => {
      const { line } = d.file.getLineAndCharacterOfPosition(d.start)
      return 'line ' + (line + 1) + ': ' + ts.flattenDiagnosticMessageText(d.messageText, ' ')
    })
}

describe('client bundle scope', () => {
  it('factory-body.js references only names that are in scope', () => {
    expect(unresolvedIn(target)).toEqual([])
  })
})