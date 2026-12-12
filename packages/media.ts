import { escape, render } from './render.ts'
import { passages } from './passages.ts'
import { licenseURL, type Medium, type Revision } from './shared.ts'

// Only extract text from the public projection. Images and voices need their own clearance.
export function storyboard(r: Revision, kind: Medium) {
  const notes = passages(render(r).html).flatMap((p) => p.text.split(/(?<=[。！？])\s*/u))
  const count = kind === '宣傳' ? 2 : kind === '摘要' ? 4 : 6
  return [
    r.title,
    ...notes
      .filter(Boolean)
      .slice(0, count)
      .map((x) => Array.from(x).slice(0, 86).join('')),
  ].join('\n')
}
export function adaptation(r: Revision, article: string, kind: Medium, content: string) {
  const captions = content.split('\n')
  const credit =
    r.byline +
    ' · ' +
    r.title +
    ' · v' +
    r.number +
    ' · 改作摘錄 · CC BY-SA 4.0\nread/' +
    article +
    '/v' +
    r.number +
    '/\n' +
    r.root
  if (kind === '摘要')
    return { filename: 'summary.txt', content: content + '\n\n' + credit + '\n' + licenseURL }
  const narration = kind === '音訊'
  const frames = captions
    .map(
      (caption, i) =>
        '<li style="--i:' +
        i +
        '"><small>TEM　/　' +
        (i + 1) +
        '　' +
        kind +
        '</small><p>' +
        escape(caption) +
        '</p></li>',
    )
    .join('')
  const controls = narration ? '<button type="button">以本機語音朗讀</button><span role="status"></span>' : ''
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
    : ''
  const animated = narration
    ? ''
    : `@media (prefers-reduced-motion:no-preference){
 ol{display:grid;min-height:62vh} li{grid-area:1/1;opacity:0;animation:frame 6s ease both;animation-delay:calc(var(--i)*6s)}li:last-child{animation-name:last}
 @keyframes frame{0%,100%{opacity:0;transform:translateY(15px)}10%,90%{opacity:1;transform:none}}
 @keyframes last{0%{opacity:0;transform:translateY(15px)}10%,100%{opacity:1;transform:none}}}`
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
      animated +
      `</style></head><body>` +
      controls +
      '<ol>' +
      frames +
      '</ol><footer>' +
      escape(credit) +
      '\n<a rel="noreferrer" href="' +
      licenseURL +
      '">授權條款</a></footer>' +
      script +
      '</body></html>',
  }
}
