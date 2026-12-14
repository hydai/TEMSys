import MarkdownIt from 'markdown-it'
import footnote from 'markdown-it-footnote'
import { katex } from '@mdit/plugin-katex'
import { createHighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import theme from 'shiki/themes/github-light.mjs'
import rust from 'shiki/langs/rust.mjs'
import solidity from 'shiki/langs/solidity.mjs'
import js from 'shiki/langs/javascript.mjs'
import ts from 'shiki/langs/typescript.mjs'
import python from 'shiki/langs/python.mjs'
import json from 'shiki/langs/json.mjs'
import bash from 'shiki/langs/bash.mjs'
import type { Draft, Term } from './shared.ts'
import { diagram } from './diagram.ts'

const highlighter = await createHighlighterCore({
  themes: [theme],
  langs: [rust, solidity, js, ts, python, json, bash],
  engine: createJavaScriptRegexEngine(),
})
const md: InstanceType<typeof MarkdownIt> = new MarkdownIt({
  html: false,
  linkify: false,
  maxNesting: 32,
  highlight(source, lang) {
    if (!lang || source.length > 20000 || !highlighter.getLoadedLanguages().includes(lang)) return ''
    return highlighter.codeToHtml(source, { lang, theme: 'github-light' })
  },
})
  .use(footnote)
  .use(katex, {
    trust: false,
    maxSize: 20,
    maxExpand: 500,
    throwOnError: false,
    logger: () => 'ignore' as const,
  })
export const escape = (v: string) => md.utils.escapeHtml(v)
type Env = { draft: Draft; missing: boolean; publicPath: string; links: Set<string>; images: Set<string> }
md.renderer.rules.image = (tokens, i, _o, ctx) => {
  const env = ctx as Env
  const t = tokens[i],
    src = String(t.attrGet('src') ?? '')
  const asset = env.draft.assets.find((a: { name: string }) => 'assets/' + a.name === src)
  if (!asset || !t.content.trim()) {
    env.missing = true
    return '<em>圖片必須附在本稿並有替代文字</em>'
  }
  env.images.add(asset.name)
  const source = env.publicPath
    ? 'src="' + escape(env.publicPath + src) + '"'
    : 'data-asset="' + escape(asset.name) + '"'
  return '<img alt="' + escape(t.content) + '" ' + source + '>'
}
md.renderer.rules.link_open = (tokens, i, _o, ctx) => {
  const env = ctx as Env
  const url = String(tokens[i].attrGet('href') ?? '')
  if (!/^https?:\/\/|^#/i.test(url)) return '<a>'
  env.links.add(url)
  return env.publicPath
    ? '<a rel="noreferrer noopener" href="' + escape(url) + '">'
    : '<a title="' + escape(url) + '">'
}
// Mermaid flowcharts become processor-generated SVG; anything else keeps its source with the reason.
const fence = md.renderer.rules.fence!
md.renderer.rules.fence = (tokens, i, options, env, renderer) => {
  const t = tokens[i]
  if (t.info.trim().split(/\s+/)[0] !== 'mermaid') return fence(tokens, i, options, env, renderer)
  const out = diagram(t.content)
  if ('svg' in out) return '<figure class="diagram">' + out.svg + '</figure>\n'
  return (
    '<pre class="diagram-source"><span class="diagram-note">圖表無法繪製：' +
    escape(out.error) +
    '，以下顯示原始碼</span>\n<code>' +
    escape(t.content) +
    '</code></pre>\n'
  )
}
const wrappedBlocks = ['fence', 'code_block', 'math_block']
// Assign anchors in the parse pipeline so md.render runs KaTeX's per-document cleanup.
md.core.ruler.push('tem_passages', ({ tokens }) => {
  let passage = 0
  for (const t of tokens) {
    if (t.hidden) continue
    if (['paragraph_open', 'heading_open', 'list_item_open', 'table_open'].includes(t.type))
      t.attrSet('id', 'passage-' + ++passage)
    if (wrappedBlocks.includes(t.type)) t.meta = { ...t.meta, passage: 'passage-' + ++passage }
  }
})
// Highlighting and display math supply their own markup, bypassing token attributes.
for (const type of wrappedBlocks) {
  const block = md.renderer.rules[type]!
  md.renderer.rules[type] = (tokens, i, options, env, renderer) =>
    '<div id="' + tokens[i].meta!.passage + '">' + block(tokens, i, options, env, renderer) + '</div>'
}
export function render(draft: Draft, publicPath = '') {
  const env: Env = { draft, publicPath, missing: false, links: new Set(), images: new Set() }
  const html = md.render(draft.markdown, env)
  const unused = draft.assets.some((asset) => !env.images.has(asset.name))
  return { html, missing: env.missing, unused, links: [...env.links] }
}
export function lint(d: Draft, terms: Term[]) {
  const results: { line: number; rule: string; detail: string }[] = []
  let quote = 0
  for (const token of md.parse(d.markdown, {})) {
    if (token.type === 'blockquote_open') quote++
    if (token.type === 'blockquote_close') quote--
    if (quote || token.type !== 'inline') continue
    let linking = 0
    let line = (token.map?.[0] ?? 0) + 1
    for (const t of token.children ?? []) {
      if (t.type === 'link_open') linking++
      if (t.type === 'link_close') linking--
      if (t.type === 'softbreak' || t.type === 'hardbreak') line++
      if (t.type !== 'text' || linking) continue
      const value = t.content.replace(/https?:\/\/\S+/g, '')
      if (d.language === 'zh-TW' && /的的|以太坊坊|區快鏈/.test(value))
        results.push({ line, rule: '疑似錯字', detail: '請確認重複字或「區塊鏈」拼法' })
      for (const term of terms) {
        if (!term.approved || term.language !== d.language || term.exceptions.some((s) => value.includes(s)))
          continue
        if ([term.from, ...term.aliases].some((v) => value.toLowerCase().includes(v.toLowerCase())))
          results.push({
            line,
            rule: '用詞 v' + term.version,
            detail: term.from + ' → ' + term.to + '　' + term.context,
          })
      }
      if (d.language === 'zh-TW' && /\b[A-Za-z]{5,}(?: [A-Za-z]{3,})+\b/.test(value))
        results.push({ line, rule: '翻譯', detail: '可確認英文詞組是否需要譯名' })
    }
  }
  return results.slice(0, 100)
}

export function checkLinks(output: ReturnType<typeof render>, status: Record<string, number> = {}) {
  return output.links.map((url, i) => {
    let state = '未驗證'
    if (url.startsWith('#')) {
      try {
        state = output.html.includes('id="' + escape(decodeURIComponent(url.slice(1))) + '"')
          ? '有效'
          : '失效'
      } catch {
        state = '失效'
      }
    } else {
      try {
        const u = new URL(url)
        if (!u.hostname || u.username || u.password) state = '失效'
        else if (Object.hasOwn(status, url)) state = status[url] >= 200 && status[url] < 400 ? '有效' : '失效'
      } catch {
        state = '失效'
      }
    }
    return { index: i + 1, state }
  })
}
