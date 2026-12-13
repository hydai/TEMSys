import { escape, render } from './render.ts'
import { passages } from './passages.ts'
import { licenseURL, type Medium, type Revision } from './shared.ts'
import { clipLimit, type Clip } from './clips.ts'
import { ensure } from './store.ts'
import { playback, player, slideStyle } from './presentation.ts'

// Use the reader's anchors. Keep the tails of long sentences available, even
// when the opening excerpt has already filled the storyboard.
export function mediaSources(r: Revision) {
  const clips: Clip[] = []
  for (const { anchor, text } of passages(render(r).html)) {
    let part = 0
    for (const sentence of text.split(/(?<=[。！？])\s*/u))
      for (const [piece] of sentence.matchAll(/.{1,86}/gu))
        if (piece.trim()) clips.push({ id: anchor + '/' + ++part, text: piece.trim() })
  }
  return clips
}

export function storyboard(r: Revision, kind: Medium, ids?: string[], sources = mediaSources(r)) {
  const clips = ids ?? sources.slice(0, clipLimit(kind)).map((c) => c.id)
  ensure(
    clips.length && clips.length <= clipLimit(kind) && new Set(clips).size === clips.length,
    '請選擇符合數量限制且不重複的原文片段',
    422,
  )
  const captions = clips.map((id) => {
    const source = sources.find((c) => c.id === id)
    ensure(source, '找不到本版原文片段', 422)
    return source.text
  })
  return { clips, content: [r.title.replace(/\s+/gu, ' '), ...captions].join('\n') }
}
export function adaptation(r: Revision, article: string, kind: Medium, content: string, clips?: string[]) {
  const captions = content.split('\n')
  const path = 'read/' + article + '/v' + r.number + '/'
  const references = clips?.map((id, i) => {
    const [anchor, part] = id.split('/')
    return i + 1 + ' · ' + path + 'index.html#' + anchor + ' · 片段 ' + part
  })
  const credit = `${r.byline} · ${r.title} · v${r.number} · 改作摘錄`
  const sources = [path, r.root, ...(references ? ['', '摘錄出處（依出場順序）', ...references] : [])].join(
    '\n',
  )
  if (kind === '摘要')
    return {
      filename: 'summary.txt',
      content: `${content}\n\n${credit} · CC BY-SA 4.0\n${sources}\n${licenseURL}`,
    }
  const narration = kind === '音訊'
  const frames = captions
    .map((caption, i) => {
      const progress = (((i + 1) * 100) / captions.length).toFixed(2)
      const source = clips?.[i - 1]?.split('/')[0].replace('passage-', '段落 ')
      const label = source ?? (i ? kind : '篇名')
      return `<li style="--progress:${progress}%"><small>${i + 1} / ${captions.length}　·　${escape(label)}</small><p>${escape(caption)}</p></li>`
    })
    .join('')
  const controls = narration
    ? '<button type="button">以本機語音朗讀</button><span role="status"></span>'
    : `<header><b>TEM</b><span>專欄${kind}　/　v${r.number}</span></header>` + playback
  const script = narration
    ? `<script>
 document.querySelector("button").onclick=()=>{
 const engine=window.speechSynthesis,voice=engine?.getVoices().find(v=>v.localService&&v.lang.startsWith(document.documentElement.lang.split("-")[0]))
 if(!voice){document.querySelector("span").textContent=" 沒有對應本機語音，提供文字稿。";return}
 engine.cancel()
 for(const p of document.querySelectorAll("li p")){
 const utterance=new SpeechSynthesisUtterance(p.textContent)
 utterance.voice=voice
 engine.speak(utterance)
 }
 }
 </script>`
    : player
  return {
    filename: 'tem-' + kind + '.html',
    content:
      `<!doctype html><html lang="` +
      r.language +
      `"><head><meta charset="utf-8">
 <meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
 <title>` +
      escape(r.title) +
      `</title><style>
 body{background:#103834;color:#fff7eb;font-family:system-ui,sans-serif;padding:5vw;margin:auto;max-width:1100px}ol{padding:0;list-style:none}li{align-self:center;border-left:4px solid #ed995e;padding:3vw;overflow-wrap:anywhere}p{font-size:clamp(1.4rem,4vw,3.2rem);margin:.5em 0}small{color:#ffbd84;letter-spacing:.2em}footer{white-space:pre-wrap;overflow-wrap:anywhere}a{color:#ffbd84}button{padding:1em}` +
      (narration ? '' : slideStyle) +
      `</style></head><body>` +
      controls +
      '<ol>' +
      frames +
      '</ol><footer>' +
      escape(credit) +
      '\n<a rel="noreferrer" href="' +
      licenseURL +
      '">CC BY-SA 4.0</a><details><summary>' +
      (references ? '刊出版與摘錄出處' : '刊出版資訊') +
      '</summary>' +
      escape(sources) +
      '</details></footer>' +
      script +
      '</body></html>',
  }
}
