import { existsSync, readFileSync, writeFileSync, copyFileSync, cpSync, mkdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { zipSync } from 'fflate'
import { inspect, list, type Edition } from '../packages/archive.ts'
import { passages } from '../packages/passages.ts'
import type { SearchEntry } from '../packages/topics.ts'
import { escape, render } from '../packages/render.ts'
import { canonical, licenseURL } from '../packages/shared.ts'
import { sha } from '../packages/proofs.ts'

// Embedded by tools/build.ts before the builder itself is written.
declare const TEM_READER_ASSETS: [string, string][]

const [, , key, output, origin = 'https://example.invalid'] = process.argv
if (!key || !output || existsSync(output) || !/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(origin))
  throw Error('請指定已核對的公鑰、新輸出資料夾與選用的網址')
const dir = resolve('.'),
  out = resolve(output)
const { editions, catalog, batch, glossary, snapshot } = inspect(dir, new Set([key]))
const assets = TEM_READER_ASSETS.map(([name, digest]) => {
  const bytes = readFileSync(join(dir, 'reader', name))
  if (sha(bytes) !== digest) throw Error('閱讀器檔案不符 ' + name)
  return { name, bytes }
})
function write(file: string, data: string | Uint8Array) {
  mkdirSync(dirname(join(out, file)), { recursive: true })
  writeFileSync(join(out, file), data)
}
const live = editions
  .filter((e) => e.entry.root === e.item.entries.at(-1)?.root)
  .sort((a, b) => b.entry.at - a.entry.at)
const taipei = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})
const date = (t: number) => taipei.format(t)
const articleURL = (e: Edition) => 'read/' + e.item.article + '/'
function evidence(prefix: string, article: string, entry?: Edition['entry']) {
  const instructions = entry
    ? `<p>第 ${entry.number} 版${entry.authorHash ? '附有作者簽章' : '未附作者簽章'}。解開原文庫後，以 Node.js 24 核對這一版的內容、簽章與批次收錄。</p>
<p class="digest"><code>node verify.mjs 原文庫目錄 出版公鑰 ${article} ${entry.number}</code></p>`
    : '<p>先前保存的版本仍可驗證。比對本次目錄時，請使用原有的文章編號和版次。</p>'
  return `<details><summary>離線驗證發表紀錄</summary>
<p>請先從獨立管道核對<a download href="${prefix}reader/verify.mjs">驗證工具</a>與<a href="${prefix}publisher.pub">出版公鑰</a>。</p>
${instructions}
<p class="digest">文章編號　${article}</p>
<p class="digest">目錄與詞典摘要　${snapshot}</p>
<p>結果只反映指定快照。要查核後續更正或撤稿，請另行核對參照快照的摘要，在指令末尾加上 <code>--against 參照目錄 摘要</code>。</p></details>`
}
function page(title: string, p: string, content: string, lang = 'zh-TW', original = '') {
  const body =
    `<!doctype html><html lang="` +
    escape(lang) +
    `"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'none'">
 <title>` +
    escape(title) +
    ` · TEM 專欄</title><link rel="stylesheet" href="` +
    p +
    `reader/style.css"><link rel="stylesheet" href="` +
    p +
    `reader/katex.min.css">` +
    (original ? '<link rel="canonical" href="' + origin + '/' + original + '">' : '') +
    (p ? '' : '<link rel="stylesheet" href="reader/search.css">') +
    `
 <link rel="alternate" type="application/rss+xml" href="` +
    p +
    `feed.xml"></head><body class="library">
 <header><div class="bar"><a class="brand" href="` +
    p +
    `index.html"><b>◈</b> TEM <span>技術專欄</span></a>
 <nav><a href="` +
    p +
    `index.html">文章</a><a href="` +
    p +
    `feed.xml">RSS</a><a download href="` +
    p +
    `source.zip">下載原文庫 ↓</a></nav></div></header>
 <main class="reader">` +
    content +
    `</main><footer>TAIPEI ETHEREUM MEETUP　 /　 本機合成展示　 ·　 <a href="` +
    p +
    `batch.json">發表證明</a>　<a href="` +
    p +
    `catalog.json">目錄</a>`
  return { body, p }
}
const offlinePages: Record<string, Buffer> = {}
function writePage(file: string, { body, p }: ReturnType<typeof page>) {
  const end = '</footer></body></html>'
  write(file, body + '　<a download href="' + p + 'offline.zip">離線閱讀包 ↓</a>' + end)
  offlinePages[file] = Buffer.from(body + end)
}
for (const name of ['catalog.json', 'catalog.sig', 'glossary.json', 'publisher.pub']) copy(name)
function copy(name: string) {
  mkdirSync(dirname(join(out, name)), { recursive: true })
  copyFileSync(join(dir, name), join(out, name))
}
for (const { name, bytes } of assets) write('reader/' + name, bytes)
write('reader/rebuild.mjs', readFileSync(new URL(import.meta.url)))
if (existsSync('articles')) cpSync('articles', join(out, 'articles'), { recursive: true })
write('batch.json', canonical(batch))
write('README.md', readFileSync('README.md'))
const sourceFiles = Object.fromEntries(list(out).map((file) => [file, readFileSync(join(out, file))]))
write('source.zip', zipSync(sourceFiles))
const index: SearchEntry[] = []
for (const e of editions) {
  const { item, entry, draft: d, path } = e
  const link = articleURL(e)
  const when = date(entry.at)
  const version = (prefix: string) => {
    const { html } = render(d, prefix + path)
    const credits = d.assets
      .map((a) => '<li>' + escape(a.name + ' · ' + a.credit + ' · ' + a.rights) + '</li>')
      .join('')
    return page(
      d.title,
      prefix,
      `<article><a class="back" href="` +
        prefix +
        `index.html">← 專欄目錄</a>
 <p class="eyebrow">` +
        escape(d.tags.join(' / ') || 'TEM') +
        '　·　' +
        when +
        `</p><h1>` +
        escape(d.title) +
        `</h1>
 <p class="meta">` +
        escape(d.byline) +
        '　／　第 ' +
        entry.number +
        ` 版</p>` +
        (entry.summary ? '<aside>更正　' + escape(entry.summary) + '</aside>' : '') +
        '<div class="prose">' +
        html +
        '</div><hr><p>本文由 ' +
        escape(d.byline) +
        ' 以 <a rel="noreferrer" href="' +
        licenseURL +
        '">CC BY-SA 4.0</a> 授權。轉載請標示來源，註明修改並以相同方式分享。</p><ul>' +
        credits +
        '</ul><p><a download href="' +
        prefix +
        path +
        'article.md">Markdown ↓</a>　<a href="' +
        prefix +
        path +
        'manifest.json">檔案清單</a>　<a href="' +
        prefix +
        path +
        'signatures.json">簽章</a></p><p class="digest">' +
        entry.root +
        '</p><p>版本　' +
        item.entries
          .map((v) => '<a href="' + prefix + link + 'v' + v.number + '/index.html">v' + v.number + '</a>')
          .join('　') +
        '</p>' +
        evidence(prefix, item.article, entry) +
        '</article>',
      d.language,
      link,
    )
  }
  writePage(link + 'v' + entry.number + '/index.html', version('../../../'))
  if (entry.root === item.entries.at(-1)?.root) {
    writePage(link + 'index.html', version('../../'))
    index.push({
      id: item.article,
      title: d.title,
      byline: d.byline,
      date: when,
      number: entry.number,
      root: entry.root,
      tags: d.tags,
      paragraphs: passages(render(d, '../../' + path).html),
    })
  }
}
for (const i of catalog.filter((x) => x.removed)) {
  const html = (p: string) =>
    page(
      '撤稿聲明',
      p,
      '<article><h1>這篇文章已撤稿</h1><p>' +
        date(i.removed) +
        '</p><p>' +
        escape(i.reason) +
        '</p>' +
        evidence(p, i.article) +
        '</article>',
    )
  writePage('read/' + i.article + '/index.html', html('../../'))
  for (const v of i.entries)
    writePage('read/' + i.article + '/v' + v.number + '/index.html', html('../../../'))
}
writePage(
  'index.html',
  page(
    '技術專欄',
    '',
    `<div class="intro"><p class="eyebrow">TAIPEI ETHEREUM MEETUP　 /　 PUBLICATION</p><h1>以太坊技術專欄</h1>
 <p>從實作經驗出發，讀懂協議與密碼學。</p></div>
 <div class="search"><input maxlength="240" id="search" type="search" aria-label="搜尋專欄" aria-describedby="search-hint" placeholder="輸入題材、技術詞或問題"><button id="ask">找出相關段落</button></div>
 <small id="search-hint">輸入關鍵詞即可比對已刊題材。查詢只在本機處理。</small>
 <div class="inline"><label><input type="checkbox" id="local-ai"> 使用已安裝的裝置端 AI 挑選引文</label><button id="clear" hidden>清除問答</button></div><div id="answers" aria-live="polite"></div>
 <div class="list-title"><h2>所有文章</h2><span aria-live="polite">` +
      live.length +
      ` 篇</span></div><div id="entries">` +
      live
        .map(
          (e) =>
            '<a class="entry" data-id="' +
            e.item.article +
            '" href="' +
            articleURL(e) +
            'index.html"><span class="eyebrow">' +
            date(e.entry.at) +
            '　·　' +
            escape(e.draft.tags.join(' / ')) +
            '</span><h2>' +
            escape(e.draft.title) +
            '</h2><span>' +
            escape(e.draft.byline) +
            '　↗</span></a>',
        )
        .join('') +
      (live.length ? '' : '<p>還沒有已出刊的文章。</p>') +
      '</div><script src="search-data.js"></script><script src="reader/search.js" defer></script>',
  ),
)
const byId = new Map(index.map((e) => [e.id, e]))
const searchData = JSON.stringify({ index: live.map((e) => byId.get(e.item.article)!), glossary })
write('search.json', searchData)
write('search-data.js', 'window.temData=' + searchData)
write(
  'feed.xml',
  '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>TEM 技術專欄</title><link>' +
    origin +
    '</link><description>Taipei Ethereum Meetup</description>' +
    live
      .map(
        (e) =>
          '<item><title>' +
          escape(e.draft.title) +
          '</title><link>' +
          origin +
          '/' +
          articleURL(e) +
          '</link><guid isPermaLink="false">' +
          e.entry.root +
          '</guid><pubDate>' +
          new Date(e.entry.at).toUTCString() +
          '</pubDate></item>',
      )
      .join('') +
    '</channel></rss>',
)
write(
  'sitemap.xml',
  '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/2009">' +
    live.map((e) => '<url><loc>' + origin + '/' + articleURL(e) + '</loc></url>').join('') +
    '</urlset>',
)
// The extracted copy has its own footer and must verify against its own bytes.
const files = Object.fromEntries(list(out).map((p) => [p, readFileSync(join(out, p))]))
function checksums() {
  return Buffer.from(
    Object.entries(files)
      .map(([p, data]) => sha(data) + '  ' + p + '\n')
      .join(''),
  )
}
write('checksums.txt', checksums())
Object.assign(files, offlinePages)
files['checksums.txt'] = checksums()
write('offline.zip', zipSync(files))
