import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { diagram, layout, limits, parseFlowchart } from '../packages/diagram.ts'
import { render } from '../packages/render.ts'
import { passages } from '../packages/passages.ts'
import { blank } from '../packages/shared.ts'
import { parseFragment } from 'parse5'

const page = (source: string) =>
  render({ ...blank(), title: '合成圖表', markdown: '```mermaid\n' + source + '\n```' }).html
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').match(
  /```mermaid\n([\s\S]*?)```/,
)![1]

test('the README architecture diagram renders as SVG with every label', () => {
  const html = page(readme)
  assert.match(html, /^<div id="passage-1"><figure class="diagram"><svg /)
  assert.doesNotMatch(html, /diagram-source/)
  for (const text of [
    '作者的逐稿工作區',
    'VPS 私有編輯服務',
    '社群自架站',
    '投稿、修訂、查收',
    '僅合成資料',
    'Telegram bot',
    'Email 寄件服務',
    'RoyaltyAutoClaim v2',
  ])
    assert.ok(html.includes('>' + text + '<'), text)
  const flow = parseFlowchart(readme)
  assert.equal(flow.nodes.length, 12)
  assert.equal(flow.edges.length, 11)
  assert.equal(flow.edges.find((e) => e.to === 'mock')!.line, 'dotted')
  // One searchable, citable passage for the whole figure.
  const parts = passages(html)
  assert.equal(parts.length, 1)
  assert.match(parts[0].text, /作者的逐稿工作區 .*社群自架站/)
})

test('flowchart syntax: shapes, chains, groups, link styles and labels', () => {
  const flow = parseFlowchart(
    [
      'flowchart LR',
      '%% comment line',
      '  A[Start] --> B{Is it ok?} -- Yes --> C((Done))',
      '  B -. No .-> D([Retry]); D ==> A',
      '  C --- E[(DB)] & F{{"hex"}}',
      '  E <-->|"雙向 #quot;同步#quot;"| G[[sub]]',
      '  G --> H[/lean/] --> I[\\back\\] --> J[/trap\\] --> K[\\inv/] --> L>flag]',
      '  L -->|第一行<br>第二行| M(round):::warn',
      '  style A fill:#f00',
      '  classDef warn stroke:#f00',
      '  A["新標籤"]',
    ].join('\n'),
  )
  assert.equal(flow.direction, 'LR')
  const shape = Object.fromEntries(flow.nodes.map((n) => [n.id, n.shape]))
  assert.deepEqual(shape, {
    A: 'rect',
    B: 'diamond',
    C: 'circle',
    D: 'stadium',
    E: 'cylinder',
    F: 'hexagon',
    G: 'subroutine',
    H: 'lean-r',
    I: 'lean-l',
    J: 'trap',
    K: 'trap-inv',
    L: 'flag',
    M: 'round',
  })
  assert.equal(flow.nodes[0].label, '新標籤')
  const edge = (from: string, to: string) => flow.edges.find((e) => e.from === from && e.to === to)!
  assert.deepEqual(edge('B', 'C'), {
    from: 'B',
    to: 'C',
    label: 'Yes',
    line: 'solid',
    head: true,
    tail: false,
  })
  assert.equal(edge('B', 'D').line, 'dotted')
  assert.equal(edge('B', 'D').label, 'No')
  assert.equal(edge('D', 'A').line, 'thick')
  assert.equal(edge('C', 'E').head, false)
  assert.ok(edge('C', 'F'))
  assert.equal(edge('E', 'G').tail, true)
  assert.equal(edge('E', 'G').label, '雙向 "同步"')
  assert.equal(edge('L', 'M').label, '第一行\n第二行')
  assert.equal(parseFlowchart('graph\nA-->B').direction, 'TB')
  assert.equal(parseFlowchart('graph TD;A-->B;B-->C').edges.length, 2)
})

test('untrusted labels stay inert text and the SVG has no active content', () => {
  const html = page(
    [
      'graph TD',
      '  A["<script>alert(1)</script>"] -->|"<img src=x onerror=alert(1)>"| B["a & b \' #quot; ok"]',
      '  B --> C["#60;svg onload=alert(1)#62;"]',
    ].join('\n'),
  )
  const svg = html.match(/<svg[\s\S]*<\/svg>/)![0]
  assert.match(svg, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(svg, /&lt;svg onload=alert\(1\)&gt;/)
  assert.match(svg, />a &amp; b &#39; &quot; ok</)
  // Only processor-generated elements and presentation attributes survive parsing.
  const tags = new Set<string>(),
    attrs = new Set<string>()
  const walk = (node: any) => {
    if (node.tagName) tags.add(node.tagName)
    for (const a of node.attrs ?? []) attrs.add(a.name)
    for (const child of node.childNodes ?? []) walk(child)
  }
  walk(parseFragment(html))
  assert.deepEqual([...tags].sort(), ['div', 'figure', 'path', 'polygon', 'rect', 'svg', 'text', 'tspan'])
  for (const name of attrs) assert.doesNotMatch(name, /^on|href|style|src/i)
})

test('unsupported diagrams keep their escaped source and name the reason', () => {
  const cases: [string, RegExp][] = [
    ['sequenceDiagram\n  A->>B: <b>hi</b>', /第 1 行的「sequenceDiagram」不是支援的圖表/],
    ['graph TD\n  subgraph one\n  a-->b\n  end', /第 2 行的「subgraph」尚未支援/],
    ['graph TD\n  A --> B\n  click A "javascript:alert(1)"', /第 3 行的「click」尚未支援/],
    ['graph TD\n  A --o B', /第 2 行在「--o B」附近無法解析/],
    ['graph TD\n  A[open', /第 2 行的節點 A 外框沒有結束/],
    ['graph TD\n  A -->', /第 2 行的連線缺少終點/],
    ['', /沒有圖表內容/],
  ]
  for (const [source, reason] of cases) {
    const html = page(source)
    assert.doesNotMatch(html, /<svg/)
    assert.match(html, /<pre class="diagram-source"><span class="diagram-note">圖表無法繪製：/)
    assert.match(html, reason)
    assert.doesNotMatch(html, /<b>|javascript:alert\(1\)"/)
  }
  const many = 'graph LR\n' + Array.from({ length: limits.nodes + 1 }, (_, i) => 'n' + i).join(' --> ')
  assert.match(page(many), new RegExp('超過 ' + limits.nodes + ' 個節點'))
  assert.match(page('graph TD\n A["' + 'x'.repeat(limits.label + 1) + '"]'), /文字超過/)
})

test('layout is deterministic, follows the direction and never overlaps nodes', () => {
  const sources = [
    readme,
    'graph TD\n a --> b --> c --> a\n a --> d --> c\n c --> c\n b -->|label| d',
    'graph LR\n x --> y --> z\n x -->|很長的中文說明文字| z',
    'graph BT\n A-->B-->C\n A-->C',
    'graph RL\n A-->B & C-->D',
    'graph TD\n solo',
  ]
  for (const source of sources) {
    assert.equal(page(source), page(source))
    const flow = parseFlowchart(source)
    const { center, sizes } = layout(flow)
    const boxes = flow.nodes.map((n) => {
      const [x, y] = center.get(n.id)!,
        s = sizes.get(n.id)!
      return { id: n.id, x0: x - s.a, x1: x + s.a, y0: y - s.b, y1: y + s.b }
    })
    for (let i = 0; i < boxes.length; i++)
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i],
          b = boxes[j]
        const overlap = a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1
        assert.equal(overlap, false, source + ': ' + a.id + ' overlaps ' + b.id)
      }
  }
  const along = (source: string, axis: 0 | 1) => {
    const { center } = layout(parseFlowchart(source))
    return ['A', 'B', 'C'].map((id) => center.get(id)![axis])
  }
  const [ta, tb, tc] = along('graph TD\nA-->B-->C', 1)
  assert.ok(ta < tb && tb < tc)
  const [ba, bb, bc] = along('graph BT\nA-->B-->C', 1)
  assert.ok(ba > bb && bb > bc)
  const [la, lb, lc] = along('graph LR\nA-->B-->C', 0)
  assert.ok(la < lb && lb < lc)
  const [ra, rb, rc] = along('graph RL\nA-->B-->C', 0)
  assert.ok(ra > rb && rb > rc)
})

test('diagram errors are reported without throwing from the renderer', () => {
  assert.deepEqual(diagram('pie\n "a": 1'), {
    error: '第 1 行的「pie」不是支援的圖表，只能使用 flowchart 或 graph',
  })
  assert.ok('svg' in diagram('graph TD\nA-->B'))
  assert.deepEqual(diagram('x'.repeat(limits.source + 1)), { error: '圖表原文超過 20000 字' })
})
