/**
 * The Liquid Glass gate — runs inside `bun test` (unit mirror + CI), no DOM,
 * no dev server. Enforces the design system's invariants on the stylesheets:
 *
 *  1. Blur budgets: every blur(Npx) under a .glass-* rule resolves ≤ the
 *     per-surface ceiling in packages/core/glass-tokens.ts (var() refs resolved
 *     against :root token definitions; unresolved vars fail).
 *  2. Fallbacks: every .glass-* material selector has a reduced-transparency/
 *     contrast media rule AND an @supports not (backdrop-filter) rule.
 *  3. Gating: every .glass-* rule is scoped under a frost attribute
 *     (data-ios-shell / data-android-shell / data-macos-shell) — never bare,
 *     never under a takeover attribute.
 *  4. Frost never hides: no visibility:hidden / display:none under a frost
 *     attribute. Hide rules may key only on takeover attributes.
 *  5. No glass near images: a .glass-* selector may not contain an <img>
 *     descendant. DOM-level ancestry is covered by specs/glass-freeze.playwright.ts.
 * Named exempt dims (glassExemptDims) are skipped for budget checks — they are
 * not .glass-* surfaces and keep their owner's filters.
 */

import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  frostGateAttributes,
  glassBlurMaxPx,
  glassExemptDims,
  takeoverGateAttributes,
} from '../packages/core/glass-tokens'

const repo = fileURLToPath(new URL('..', import.meta.url))

const cssFiles = (): string[] => {
  const files: string[] = []
  const push = (dir: string, suffix = '.css') => {
    for (const name of readdirSync(join(repo, dir))) {
      if (name.endsWith(suffix)) files.push(join(dir, name))
    }
  }
  files.push('app/styles.css', 'app/home.css', 'native/styles.css', 'desktop/styles.css')
  push('app/styles')
  push('native/styles')
  return files
}

type CssRule = {
  selector: string
  body: string
  atRules: string[]
  file: string
}

/** Naive block parser — good enough for declarations, at-rule stacks and
 *  nested media/supports. Comments stripped; strings left intact. */
const parseCss = (css: string, file: string): CssRule[] => {
  const rules: CssRule[] = []
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const stack: string[] = []
  let i = 0
  while (i < stripped.length) {
    const open = stripped.indexOf('{', i)
    const close = stripped.indexOf('}', i)
    if (open === -1 && close === -1) break
    if (close !== -1 && (open === -1 || close < open)) {
      stack.pop()
      i = close + 1
      continue
    }
    const head = stripped.slice(i, open).trim()
    if (head.startsWith('@')) {
      stack.push(head)
      i = open + 1
      continue
    }
    // Normal rule: capture it, then skip past its matching close so the '}'
    // is not mistaken for the end of a containing at-rule.
    let depthCursor = 1
    let j = open + 1
    while (j < stripped.length && depthCursor > 0) {
      if (stripped[j] === '{') depthCursor++
      else if (stripped[j] === '}') depthCursor--
      j++
    }
    rules.push({ selector: head, body: stripped.slice(open + 1, j - 1), atRules: [...stack], file })
    i = j
  }
  return rules
}

const allRules = cssFiles().flatMap((file) => parseCss(readFileSync(join(repo, file), 'utf8'), file))
const isGlassRule = (r: CssRule) => /\.glass-[a-z-]+/i.test(r.selector)
const hasFrostAttr = (r: CssRule) => frostGateAttributes.some((a) => r.selector.includes(`[${a}]`))
const hasTakeoverAttr = (r: CssRule) => takeoverGateAttributes.some((a) => r.selector.includes(`[${a}]`))
const isExempt = (r: CssRule) => glassExemptDims.some((d) => r.selector.includes(d))
const inReducedTransparency = (r: CssRule) =>
  r.atRules.some((a) => /prefers-reduced-transparency|prefers-contrast/.test(a))
const inNoBackdropSupports = (r: CssRule) =>
  r.atRules.some((a) => /@supports\s+not\b/.test(a) && /backdrop-filter/.test(a))

/** Splits a selector prelude into its comma-separated branches. Commas
 *  inside :is()/:not()/:where() parens and [attr="a,b"] brackets do not
 *  split — only top-level ones do. */
const selectorBranches = (selector: string): string[] => {
  const branches: string[] = []
  let depth = 0
  let attr = 0
  let start = 0
  let quote: string | null = null
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i]
    // Backslash escapes consume the next char before anything reads it —
    // a \" inside a quoted string must not close the quote, and an escaped
    // comma in an ident must not split the list.
    if (c === '\\') {
      i++
      continue
    }
    if (quote) {
      if (c === quote) quote = null
    } else if (c === '"' || c === "'") {
      quote = c
    } else if (c === '[') {
      attr++
    } else if (c === ']') {
      attr--
    } else if (attr === 0 && c === '(') {
      depth++
    } else if (attr === 0 && c === ')') {
      depth--
    } else if (attr === 0 && depth === 0 && c === ',') {
      branches.push(selector.slice(start, i))
      start = i + 1
    }
  }
  branches.push(selector.slice(start))
  return branches.map((b) => b.trim()).filter(Boolean)
}

// Resolve --glass-* token values (px only) from :root blocks.
const glassVars = new Map<string, number>()
for (const r of allRules) {
  if (!r.selector.includes(':root')) continue
  for (const m of r.body.matchAll(/--glass-[a-z-]+:\s*(\d+(?:\.\d+)?)px/gi)) {
    const name = /--glass-[a-z-]+/i.exec(m[0])![0]
    glassVars.set(name, Number.parseFloat(m[1]))
  }
}

const blurPx = (body: string): number[] => {
  const out: number[] = []
  for (const m of body.matchAll(/blur\(\s*([0-9.]+)px\s*\)/g)) out.push(Number.parseFloat(m[1]))
  for (const m of body.matchAll(/blur\(\s*var\((--glass-[a-z-]+)\)\s*\)/g)) {
    const v = glassVars.get(m[1])
    if (v !== undefined) out.push(v)
  }
  return out
}
const hasUnresolvedGlassVar = (body: string) =>
  /blur\(\s*var\((--glass-[a-z-]+)\)\s*\)/.test(body) &&
  [...body.matchAll(/blur\(\s*var\((--glass-[a-z-]+)\)\s*\)/g)].some((m) => !glassVars.has(m[1]))

const glassRules = allRules.filter(isGlassRule)
const glassClasses = new Set<string>()
for (const r of glassRules) {
  for (const m of r.selector.matchAll(/\.glass-[a-z-]+/gi)) glassClasses.add(m[0])
}
// Only classes that actually paint a backdrop need a Tier-0 fallback —
// flat fills and transition helpers are solid already.
const backdropClasses = new Set<string>()
for (const r of glassRules) {
  if (!/backdrop-filter\s*:/.test(r.body) || inReducedTransparency(r) || inNoBackdropSupports(r)) continue
  for (const m of r.selector.matchAll(/\.glass-[a-z-]+/gi)) backdropClasses.add(m[0])
}

describe('glass gate — blur budgets', () => {
  test('every .glass-* blur resolves at or under the larger ceiling', () => {
    const violations = glassRules
      .filter((r) => !isExempt(r) && !inReducedTransparency(r) && !inNoBackdropSupports(r))
      .flatMap((r) =>
        blurPx(r.body)
          .filter((px) => px > glassBlurMaxPx.larger)
          .map((px) => `${r.file} ${r.selector} blur(${px}px) > ${glassBlurMaxPx.larger}`),
      )
    expect(violations).toEqual([])
  })

  test('no blur(var(--glass-*)) reference is unresolved', () => {
    const bad = glassRules.filter((r) => hasUnresolvedGlassVar(r.body)).map((r) => `${r.file} ${r.selector}`)
    expect(bad).toEqual([])
  })
})

describe('glass gate — fallbacks', () => {
  test('every backdrop-filter .glass-* class has a reduced-transparency/contrast override', () => {
    const covered = new Set(
      glassRules.filter(inReducedTransparency).flatMap((r) => [...r.selector.matchAll(/\.glass-[a-z-]+/gi)].map((m) => m[0])),
    )
    const missing = [...backdropClasses].filter((c) => !covered.has(c))
    expect(missing).toEqual([])
  })

  test('every backdrop-filter .glass-* class has an @supports no-backdrop-filter fallback', () => {
    const covered = new Set(
      glassRules.filter(inNoBackdropSupports).flatMap((r) => [...r.selector.matchAll(/\.glass-[a-z-]+/gi)].map((m) => m[0])),
    )
    const missing = [...backdropClasses].filter((c) => !covered.has(c))
    expect(missing).toEqual([])
  })
})

describe('glass gate — gating', () => {
  test('selector branches split on top-level commas only, escapes intact', () => {
    // Regression: [data-note="a\",b"] — the \" escape inside the attr
    // string must not close the quote. Without escape handling the comma
    // inside the string mis-splits and a later branch's gate attribute can
    // be swallowed into an ungated branch — a hidden ungated rule.
    expect(selectorBranches('[data-note="a\\",b"] .glass-x, .glass-regular')).toEqual([
      '[data-note="a\\",b"] .glass-x',
      '.glass-regular',
    ])
    // An escaped comma in an ident never splits at all.
    expect(selectorBranches('.glass-a\\,b')).toEqual(['.glass-a\\,b'])
  })

  test('every .glass-* selector branch is frost-gated and never takeover-gated', () => {
    // A selector LIST is only as safe as its weakest branch — a combined
    // ":root[data-x] .glass-a, .glass-b" leaves the second branch bare.
    const violations: string[] = []
    for (const r of glassRules) {
      for (const branch of selectorBranches(r.selector)) {
        if (!/\.glass-[a-z-]+/i.test(branch)) continue
        if (!frostGateAttributes.some((a) => branch.includes(`[${a}]`))) {
          violations.push(`${r.file} ${branch} — no frost attribute`)
        }
        if (takeoverGateAttributes.some((a) => branch.includes(`[${a}]`))) {
          violations.push(`${r.file} ${branch} — takeover attribute`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  test('no rule hides an element under a frost attribute', () => {
    const hiding = allRules
      .filter((r) => hasFrostAttr(r) && /(visibility\s*:\s*hidden|display\s*:\s*none)/.test(r.body))
      .map((r) => `${r.file} ${r.selector}`)
    expect(hiding).toEqual([])
  })

  test('hide rules on shell attributes key only on takeover attributes', () => {
    const bad = allRules
      .filter(
        (r) =>
          /visibility\s*:\s*hidden/.test(r.body) &&
          /\[data-/.test(r.selector) &&
          !hasTakeoverAttr(r),
      )
      .map((r) => `${r.file} ${r.selector}`)
    expect(bad).toEqual([])
  })
})

describe('glass gate — images', () => {
  test('no .glass-* selector contains an img descendant', () => {
    const bad = glassRules.filter((r) => /(^|[\s>+~])img([\s>+~.#:[\]]|$)/i.test(r.selector)).map((r) => `${r.file} ${r.selector}`)
    expect(bad).toEqual([])
  })
})

describe('glass gate — backdrop-filter spelling order (Android parity B1)', () => {
  // Vite/LightningCSS dedupes a prefixed/unprefixed property pair by keeping
  // the LAST spelling. With unprefixed first (the historical order here),
  // bundles shipped only `-webkit-backdrop-filter` — and Android WebView
  // understands only the unprefixed property, so every glass surface
  // silently lost its blur on Android (proven on-device 2026-12-10).
  // Therefore, in every rule body, the unprefixed declaration must come
  // AFTER the prefixed one. Property names inside `transition` value lists
  // are not declarations and are exempt.
  const declarationProperties = (body: string): string[] => {
    const properties: string[] = []
    let depth = 0
    let start = 0
    const flush = (chunk: string) => {
      const colon = chunk.indexOf(':')
      if (colon === -1) return
      const name = chunk.slice(0, colon).trim().toLowerCase()
      if (/^-?[a-z][a-z-]*$/.test(name)) properties.push(name)
    }
    for (let i = 0; i < body.length; i++) {
      const c = body[i]
      if (c === '(') depth++
      else if (c === ')') depth--
      else if (c === ';' && depth === 0) {
        flush(body.slice(start, i))
        start = i + 1
      }
    }
    flush(body.slice(start))
    return properties
  }

  test('no rule declares backdrop-filter before -webkit-backdrop-filter', () => {
    const bad: string[] = []
    for (const r of allRules) {
      const props = declarationProperties(r.body)
      const unprefixed = props.lastIndexOf('backdrop-filter')
      const prefixed = props.lastIndexOf('-webkit-backdrop-filter')
      if (unprefixed !== -1 && prefixed !== -1 && prefixed > unprefixed) {
        bad.push(`${r.file} ${r.selector}`)
      }
    }
    expect(bad).toEqual([])
  })

  test('the compiled native bundle keeps the unprefixed backdrop-filter spelling', () => {
    // The source-order check above is necessary but not sufficient: the
    // bundler, not the source, decides which spelling survives. After a
    // native build every rule that declares the prefixed property must
    // also declare the unprefixed one — a prefixed-only rule loses its
    // blur on Android WebView (B1). Counting raw text would also match
    // @supports feature queries (`@supports not (backdrop-filter: …)`),
    // so bundle CSS goes through the same rule parser as the sources and
    // only parsed rule bodies are counted.
    //
    // Stand-down is narrowly scoped so it can never mask a broken build:
    // only a MISSING assets directory (an artifact-free checkout — CI's
    // verify job unit-tests before building) skips this test, and only
    // when MANORAMA_REQUIRE_GLASS_BUNDLE is unset. The post-build CI step
    // sets that variable, after which missing assets or a missing
    // stylesheet FAIL instead of skipping. An assets directory that
    // exists but holds no CSS is a broken build in every mode.
    const requireBundle = process.env.MANORAMA_REQUIRE_GLASS_BUNDLE === '1'
    const assetsDir = join(repo, 'native/dist/assets')
    let names: string[]
    try {
      names = readdirSync(assetsDir)
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT' && !requireBundle) return
      throw error
    }
    const cssNames = names.filter((name) => name.endsWith('.css'))
    expect(cssNames.length).toBeGreaterThan(0)
    let css = ''
    for (const name of cssNames) css += readFileSync(join(assetsDir, name), 'utf8')
    const bundleRules = parseCss(css, 'native/dist')
    const unprefixedRules = bundleRules.filter((r) => declarationProperties(r.body).includes('backdrop-filter'))
    const prefixedOnly = bundleRules
      .filter((r) => {
        const props = declarationProperties(r.body)
        return props.includes('-webkit-backdrop-filter') && !props.includes('backdrop-filter')
      })
      .map((r) => r.selector)
    expect(unprefixedRules.length).toBeGreaterThan(0)
    expect(prefixedOnly).toEqual([])
  })

  // B2: the shell frost card behind "The End." (and the ad plate wearing
  // .viewer-endcap) is retired — no fill, no blur, no rim in any arm.
  // Legibility on light canvases comes from the base stylesheet's --ink,
  // which bg-light forces dark against the canvas.
  test('shell .viewer-endcap carries no fill, blur or rim in any arm', () => {
    const bad = allRules
      .filter((r) => hasFrostAttr(r) && r.selector.includes('.viewer-endcap'))
      .flatMap((r) => {
        const found: string[] = []
        if (/blur\(/.test(r.body)) found.push('blur')
        if (/color-mix|var\(--glass-(rim|shadow|fill)/.test(r.body)) found.push('glass fill/rim')
        const bg = /background\s*:\s*([^;]+);/.exec(r.body)?.[1]?.trim()
        if (bg !== undefined && bg !== 'transparent') found.push(`background:${bg}`)
        return found.map((f) => `${r.file} ${r.selector} — ${f}`)
      })
    expect(bad).toEqual([])
  })
})
