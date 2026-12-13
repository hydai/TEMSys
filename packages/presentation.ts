// Static assets for a self-contained HTML download. Keep all manuscript data in
// escaped text nodes outside the script, with a readable transcript without JS.
export const playback = `<nav hidden aria-label="播放控制">
  <button type="button" id="back">上一張</button>
  <button type="button" id="play">暫停</button>
  <button type="button" id="forward">下一張</button>
  <button type="button" id="transcript">逐字稿</button>
</nav>`

export const player = `<script>
const cards = [...document.querySelectorAll('li')]
const nav = document.querySelector('nav')
const back = document.getElementById('back')
const forward = document.getElementById('forward')
const play = document.getElementById('play')
const transcript = document.getElementById('transcript')
const motion = matchMedia('(prefers-reduced-motion: reduce)')
let current = 0, timer, playing = false
function show(i, autoplay = false) {
  clearTimeout(timer)
  current = i
  cards.forEach((card, j) => { card.hidden = j !== i })
  document.body.classList.add('slides')
  back.disabled = i === 0
  forward.disabled = i === cards.length - 1
  playing = autoplay && !forward.disabled
  play.textContent = playing ? '暫停' : forward.disabled ? '重播' : '播放'
  transcript.textContent = '逐字稿'
  if (playing) timer = setTimeout(() => show(i + 1, true), 6000)
}
function read() {
  clearTimeout(timer)
  document.body.classList.remove('slides')
  cards.forEach(card => { card.hidden = false })
  transcript.textContent = '返回字卡'
}
function layout() {
  nav.hidden = motion.matches
  if (motion.matches) read()
  else show(current, !document.hidden)
}
back.onclick = () => show(current - 1)
forward.onclick = () => show(current + 1)
play.onclick = () => show(forward.disabled ? 0 : current, !playing)
transcript.onclick = () => document.body.classList.contains('slides') ? read() : show(current)
motion.addEventListener('change', layout)
document.addEventListener('visibilitychange', () => {
  if (document.hidden && document.body.classList.contains('slides')) show(current)
})
layout()
</script>`

export const slideStyle = `
  :root{color-scheme:dark}
  body{max-width:1000px;padding:clamp(16px,4vw,56px);background:#082e2d;color:#fbf7ea}
  header,nav{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
  header{padding-bottom:1.25rem;border-bottom:1px solid #ffffff40;font-weight:600;letter-spacing:.1em}
  header b{color:#fdac78;font-size:1.3rem}
  header span,footer{color:#bfd6cd;font-size:.85rem}
  ol{margin:0}
  li{position:relative;overflow:hidden;border:0;border-bottom:1px solid #ffffff40;padding:2rem 0}
  li p{margin-bottom:0;font-weight:550;font-size:clamp(1.4rem,3.25vw,2.35rem);line-height:1.55}
  .slides li{min-height:54svh;display:flex;flex-direction:column;justify-content:center}
  .slides li p{position:relative;text-wrap:balance;font-size:clamp(1.55rem,4.2vw,3.2rem)}
  .slides li:first-child p{font-size:clamp(2.05rem,6vw,4.6rem)}
  .slides li:before{content:"";position:absolute;right:0;top:5%;width:34%;height:75%;
    mask-image:linear-gradient(200deg,black,transparent 72%);
    background:radial-gradient(circle,#8bcab980 1.4px,transparent 1.8px) 0 0/17px 17px}
  .slides li:after{content:"";position:absolute;left:0;bottom:0;height:3px;background:#fdac78;width:var(--progress)}
  nav{justify-content:flex-start;margin:1.25rem 0}
  nav button{border:1px solid #ffffff50;border-radius:100px;padding:.7em 1em;background:transparent;color:inherit;font:inherit;font-size:.875rem;cursor:pointer}
  nav button:disabled{opacity:.45;cursor:auto}
  #play{background:#ffb689;color:#142d29;font-weight:700}
  #transcript{margin-left:auto}
  body:not(.slides) nav button:not(#transcript),[hidden],.slides li[hidden]{display:none}
  footer{line-height:1.6;margin:2rem 0}
  details{margin-top:1rem}
  summary{color:#fbf7ea;cursor:pointer;min-height:2rem}
  @media (prefers-reduced-motion:no-preference){
    .slides li p{animation:frame .45s ease-out both}
    @keyframes frame{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}
  }
`
