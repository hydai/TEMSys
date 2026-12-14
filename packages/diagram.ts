// Mermaid flowchart subset rendered to static SVG without scripts, DOM measurement or network access.
// The same output is used for the author preview, editorial checks and the offline reader rebuild.

export type Direction = 'TB' | 'BT' | 'LR' | 'RL'
export type Shape =
  | 'rect'
  | 'round'
  | 'stadium'
  | 'subroutine'
  | 'cylinder'
  | 'circle'
  | 'diamond'
  | 'hexagon'
  | 'flag'
  | 'lean-r'
  | 'lean-l'
  | 'trap'
  | 'trap-inv'
export type FlowNode = { id: string; label: string; shape: Shape }
export type FlowEdge = {
  from: string
  to: string
  label: string
  line: 'solid' | 'dotted' | 'thick'
  head: boolean
  tail: boolean
}
export type Flow = { direction: Direction; nodes: FlowNode[]; edges: FlowEdge[] }

export const limits = { source: 20000, nodes: 80, edges: 160, label: 200 }

export class DiagramError extends Error {}

const fail = (line: number, reason: string): never => {
  throw new DiagramError(line ? '第 ' + line + ' 行' + reason : reason)
}

// Styling statements do not change structure; the published palette is fixed.
const ignored = new Set(['classDef', 'class', 'style', 'linkStyle'])
const unsupported = new Set(['subgraph', 'end', 'click', 'direction', 'callback', 'href'])

const shapes: [string, string[], Shape][] = [
  ['(((', [')))'], 'circle'],
  ['([', ['])'], 'stadium'],
  ['[[', [']]'], 'subroutine'],
  ['[(', [')]'], 'cylinder'],
  ['((', ['))'], 'circle'],
  ['{{', ['}}'], 'hexagon'],
  ['[/', ['/]', '\\]'], 'lean-r'],
  ['[\\', ['\\]', '/]'], 'lean-l'],
  ['(', [')'], 'round'],
  ['[', [']'], 'rect'],
  ['{', ['}'], 'diamond'],
  ['>', [']'], 'flag'],
]

const entities: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', nbsp: ' ' }
function label(raw: string, line: number) {
  let text = raw.trim()
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1)
  if (text.length >= 2 && text.startsWith('`') && text.endsWith('`')) text = text.slice(1, -1)
  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/#(\d{1,6}|[a-z]+);/gi, (all, code: string) => {
      if (/^\d+$/.test(code)) {
        const n = Number(code)
        return n > 31 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : all
      }
      return entities[code.toLowerCase()] ?? all
    })
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .trim()
  if (text.length > limits.label) fail(line, '的文字超過 ' + limits.label + ' 字')
  return text
}

// Split on ';' only where a new statement could start.
function statements(source: string) {
  const out: { text: string; line: number }[] = []
  source.split(/\r?\n/).forEach((row, index) => {
    const trimmed = row.trim()
    if (!trimmed || trimmed.startsWith('%%')) return
    let quote = false,
      pipe = false,
      depth = 0,
      start = 0
    for (let i = 0; i < row.length; i++) {
      const c = row[i]
      if (c === '"') quote = !quote
      if (quote) continue
      if ('[({'.includes(c)) depth++
      else if ('])}'.includes(c)) depth = Math.max(0, depth - 1)
      else if (c === '|' && !depth) pipe = !pipe
      else if (c === ';' && !depth && !pipe) {
        out.push({ text: row.slice(start, i), line: index + 1 })
        start = i + 1
      }
    }
    out.push({ text: row.slice(start), line: index + 1 })
  })
  return out.filter((s) => s.text.trim())
}

const idPattern = /[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)*/uy
const arrow = /(<?)(-{2,}>|-{3,}|={2,}>|={3,}|-\.+->|-\.+-)/y
const textArrows: [RegExp, RegExp][] = [
  [/(<?)--(?![->])\s*/y, /\s*(-{2,}>|-{3,})/y],
  [/(<?)==(?![=>])\s*/y, /\s*(={2,}>|={3,})/y],
  [/(<?)-\.(?![-.])\s*/y, /\s*(\.-+>|\.-+)/y],
]
const pipeLabel = /\s*\|([^|]*)\|/y

export function parseFlowchart(source: string): Flow {
  if (source.length > limits.source) fail(0, '圖表原文超過 ' + limits.source + ' 字')
  const list = statements(source)
  const first = list.shift()
  const header = first?.text.trim().match(/^(flowchart|graph)(?:\s+(TD|TB|BT|LR|RL))?$/)
  if (!header) {
    const kind = first?.text.trim().split(/\s+/)[0] ?? ''
    fail(
      first?.line ?? 0,
      kind ? '的「' + kind + '」不是支援的圖表，只能使用 flowchart 或 graph' : '沒有圖表內容',
    )
  }
  const direction = (header![2] === 'TD' || !header![2] ? 'TB' : header![2]) as Direction
  const nodes = new Map<string, FlowNode>()
  const edges: FlowEdge[] = []

  for (const { text, line } of list) {
    const s = text.trim()
    const keyword = s.match(/^[A-Za-z]+/)?.[0] ?? ''
    if (ignored.has(keyword) && /^[A-Za-z]+\s/.test(s)) continue
    if (unsupported.has(keyword) && (s === keyword || /^[A-Za-z]+\s/.test(s)))
      fail(line, '的「' + keyword + '」尚未支援')
    let i = 0
    const space = () => {
      while (i < s.length && /\s/.test(s[i])) i++
    }
    const node = () => {
      idPattern.lastIndex = i
      const m = idPattern.exec(s)
      if (!m) return null
      const id = m[0]
      i = idPattern.lastIndex
      let found: FlowNode | undefined
      for (const [open, closers, shape] of shapes) {
        if (!s.startsWith(open, i)) continue
        let j = i + open.length,
          end = -1,
          close = ''
        if (s[j] === '"') {
          const q = s.indexOf('"', j + 1)
          if (q < 0) fail(line, '的引號沒有結束')
          for (const c of closers)
            if (s.startsWith(c, q + 1)) {
              end = q + 1
              close = c
            }
        } else {
          for (const c of closers) {
            const k = s.indexOf(c, j)
            if (k >= 0 && (end < 0 || k < end)) {
              end = k
              close = c
            }
          }
        }
        if (end < 0) fail(line, '的節點 ' + id + ' 外框沒有結束')
        let kind = shape
        if (shape === 'lean-r' && close === '\\]') kind = 'trap'
        if (shape === 'lean-l' && close === '/]') kind = 'trap-inv'
        found = { id, label: label(s.slice(j, end), line), shape: kind }
        i = end + close.length
        break
      }
      if (s.startsWith(':::', i)) {
        i += 3
        idPattern.lastIndex = i
        if (!idPattern.exec(s)) fail(line, '的樣式名稱無法解析')
        i = idPattern.lastIndex
      }
      const known = nodes.get(id)
      if (!known) {
        if (nodes.size >= limits.nodes) fail(line, '超過 ' + limits.nodes + ' 個節點')
        nodes.set(id, found ?? { id, label: id, shape: 'rect' })
      } else if (found) {
        known.shape = found.shape
        if (found.label) known.label = found.label
      }
      return id
    }
    const group = () => {
      const ids: string[] = []
      for (;;) {
        space()
        const id = node()
        if (!id) return ids.length ? fail(line, '的「&」後面缺少節點') : null
        ids.push(id)
        space()
        if (s[i] !== '&') return ids
        i++
      }
    }
    const link = () => {
      let text = ''
      let found: RegExpExecArray | null = null
      arrow.lastIndex = i
      found = arrow.exec(s)
      if (found) i = arrow.lastIndex
      else {
        for (const [open, close] of textArrows) {
          open.lastIndex = i
          const o = open.exec(s)
          if (!o) continue
          for (let j = open.lastIndex + 1; j <= s.length; j++) {
            close.lastIndex = j
            const c = close.exec(s)
            if (!c) continue
            text = s.slice(open.lastIndex, j)
            found = [o[0] + text + c[0], o[1], c[1]] as unknown as RegExpExecArray
            i = close.lastIndex
            break
          }
          if (found) break
        }
      }
      if (!found) return null
      const tail = found[1] === '<'
      const body = found[2]
      pipeLabel.lastIndex = i
      const piped = pipeLabel.exec(s)
      if (piped) {
        text = piped[1]
        i = pipeLabel.lastIndex
      }
      return {
        tail,
        head: body.endsWith('>'),
        line: body.includes('=') ? 'thick' : body.includes('.') ? 'dotted' : 'solid',
        label: label(text, line),
      } as const
    }

    let from = group()
    if (!from) fail(line, '無法解析')
    for (;;) {
      space()
      if (i >= s.length) break
      const l = link()
      if (!l) fail(line, '在「' + s.slice(i, i + 12) + '」附近無法解析')
      const to = group()
      if (!to) fail(line, '的連線缺少終點')
      for (const a of from!)
        for (const b of to!) {
          if (edges.length >= limits.edges) fail(line, '超過 ' + limits.edges + ' 條連線')
          edges.push({ from: a, to: b, label: l!.label, line: l!.line, head: l!.head, tail: l!.tail })
        }
      from = to
    }
  }
  if (!nodes.size) fail(0, '沒有節點')
  return { direction, nodes: [...nodes.values()], edges }
}

// Text is measured without fonts: full-width glyphs take one em, other glyphs are overestimated.
const font = 14,
  lineHeight = 20
function wide(c: number) {
  return (
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe4f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    c >= 0x1f300
  )
}
export function textWidth(text: string) {
  let w = 0
  for (const ch of text) {
    const c = ch.codePointAt(0)!
    w += wide(c) ? font : /[il.,:;|!'`]/.test(ch) ? 4.5 : /[A-Z@%&MWmw]/.test(ch) ? 10 : 8
  }
  return w
}
const lines = (text: string) => (text ? text.split('\n') : [])
const measure = (text: string) => {
  const rows = lines(text)
  return { w: Math.max(0, ...rows.map(textWidth)), h: rows.length * lineHeight }
}

function nodeSize(n: FlowNode) {
  const t = measure(n.label)
  const p = t.w / 2 + 14,
    q = Math.max(t.h, lineHeight) / 2 + 9
  switch (n.shape) {
    case 'circle': {
      const r = Math.max(Math.hypot(p - 4, q - 4), 22)
      return { a: r, b: r }
    }
    case 'diamond':
      return { a: p + 2 * q, b: (p + 2 * q) / 2 }
    case 'hexagon':
    case 'flag':
    case 'lean-r':
    case 'lean-l':
    case 'trap':
    case 'trap-inv':
      return { a: p + q / 2, b: q }
    case 'subroutine':
      return { a: p + 8, b: q }
    case 'cylinder':
      return { a: p, b: q + 6 }
    case 'stadium':
      return { a: p + q / 2, b: q }
    default:
      return { a: p, b: q }
  }
}

type Point = [number, number]
type Item = {
  rank: number
  order: number
  cross: number
  half: number
  main: number
  space: number
  node?: FlowNode
  label?: boolean
}

const round = (v: number) => Math.round(v * 10) / 10
const fmt = (v: number) => String(round(v) || 0)

function clip(center: Point, toward: Point, n: FlowNode, size: { a: number; b: number }): Point {
  const dx = toward[0] - center[0],
    dy = toward[1] - center[1]
  if (!dx && !dy) return center
  let t: number
  if (n.shape === 'circle') t = size.a / Math.hypot(dx, dy)
  else if (n.shape === 'diamond') t = 1 / (Math.abs(dx) / size.a + Math.abs(dy) / size.b)
  else t = Math.min(dx ? size.a / Math.abs(dx) : Infinity, dy ? size.b / Math.abs(dy) : Infinity)
  return [center[0] + dx * t, center[1] + dy * t]
}

function crossings(layers: Item[][], links: [Item, Item][]) {
  let total = 0
  for (let r = 0; r + 1 < layers.length; r++) {
    const between = links.filter(([u]) => u.rank === r)
    for (let i = 0; i < between.length; i++)
      for (let j = i + 1; j < between.length; j++) {
        const [a, b] = between[i],
          [c, d] = between[j]
        if ((a.order - c.order) * (b.order - d.order) < 0) total++
      }
  }
  return total
}

export function layout(flow: Flow) {
  const horizontal = flow.direction === 'LR' || flow.direction === 'RL'
  const sizes = new Map(flow.nodes.map((n) => [n.id, nodeSize(n)]))
  const index = new Map(flow.nodes.map((n, i) => [n.id, i]))
  const loops = new Set(flow.edges.filter((e) => e.from === e.to).map((e) => e.from))

  // Reverse back edges found by depth-first search so ranking sees an acyclic graph.
  const out = flow.nodes.map(() => [] as number[])
  flow.edges.forEach((e, k) => {
    if (e.from !== e.to) out[index.get(e.from)!].push(k)
  })
  const state = flow.nodes.map(() => 0)
  const reversed = new Set<number>()
  const visit = (v: number) => {
    state[v] = 1
    for (const k of out[v]) {
      const w = index.get(flow.edges[k].to)!
      if (state[w] === 1) reversed.add(k)
      else if (!state[w]) visit(w)
    }
    state[v] = 2
  }
  flow.nodes.forEach((_, v) => state[v] || visit(v))
  const dag = flow.edges
    .map((e, k) => ({ k, from: index.get(e.from)!, to: index.get(e.to)!, rev: reversed.has(k) }))
    .filter((d) => d.from !== d.to)
    .map((d) => (d.rev ? { ...d, from: d.to, to: d.from } : d))

  // Longest-path ranking.
  const rank = flow.nodes.map(() => 0)
  const indegree = flow.nodes.map(() => 0)
  for (const d of dag) indegree[d.to]++
  const queue = flow.nodes.map((_, v) => v).filter((v) => !indegree[v])
  while (queue.length) {
    const v = queue.shift()!
    for (const d of dag)
      if (d.from === v) {
        rank[d.to] = Math.max(rank[d.to], rank[v] + 1)
        if (!--indegree[d.to]) queue.push(d.to)
      }
  }

  // Labels get their own rank between nodes so they are spaced like nodes and never overlap.
  const step = flow.edges.some((e) => e.label && e.from !== e.to) ? 2 : 1
  for (let v = 0; v < rank.length; v++) rank[v] *= step

  const half = (n: FlowNode) => {
    const s = sizes.get(n.id)!
    return horizontal ? s.b : s.a
  }
  const items: Item[] = flow.nodes.map((n, v) => {
    const h = half(n)
    const s = sizes.get(n.id)!
    return {
      rank: rank[v],
      order: v,
      cross: 0,
      half: h,
      main: horizontal ? s.a : s.b,
      space: h + (loops.has(n.id) ? 34 : 0),
      node: n,
    }
  })
  const chains = new Map<number, Item[]>()
  const links: [Item, Item][] = []
  const labelItems = new Map<number, Item>()
  for (const d of dag) {
    const chain = [items[d.from]]
    const text = flow.edges[d.k].label
    const middle = (rank[d.from] + rank[d.to]) / 2
    let labelRank = -1
    if (text)
      for (let r = rank[d.from] + 1; r < rank[d.to]; r++)
        if (r % 2 && (labelRank < 0 || Math.abs(r - middle) < Math.abs(labelRank - middle))) labelRank = r
    for (let r = rank[d.from] + 1; r < rank[d.to]; r++) {
      const dummy: Item = { rank: r, order: items.length, cross: 0, half: 0, main: 0, space: 6 }
      if (r === labelRank) {
        const t = measure(text)
        const w = (t.w + 12) / 2,
          h = (t.h + 6) / 2
        Object.assign(dummy, { half: horizontal ? h : w, main: horizontal ? w : h, label: true })
        dummy.space = dummy.half + 2
        labelItems.set(d.k, dummy)
      }
      items.push(dummy)
      chain.push(dummy)
    }
    chain.push(items[d.to])
    for (let i = 0; i + 1 < chain.length; i++) links.push([chain[i], chain[i + 1]])
    chains.set(d.k, chain)
  }

  const depth = Math.max(0, ...items.map((it) => it.rank)) + 1
  const layers: Item[][] = Array.from({ length: depth }, () => [])
  for (const it of items) layers[it.rank].push(it)
  const renumber = () => layers.forEach((layer) => layer.forEach((it, i) => (it.order = i)))
  renumber()

  // Barycenter sweeps; keep the ordering with the fewest crossings.
  const up = new Map<Item, Item[]>(),
    down = new Map<Item, Item[]>()
  for (const it of items) {
    up.set(it, [])
    down.set(it, [])
  }
  for (const [u, v] of links) {
    down.get(u)!.push(v)
    up.get(v)!.push(u)
  }
  let best = layers.map((l) => [...l]),
    fewest = crossings(layers, links)
  for (let iter = 0; iter < 12 && fewest; iter++) {
    const downward = iter % 2 === 0
    const range = downward ? [...layers.keys()].slice(1) : [...layers.keys()].reverse().slice(1)
    for (const r of range) {
      const score = new Map(
        layers[r].map((it) => {
          const ns = (downward ? up : down).get(it)!
          return [it, ns.length ? ns.reduce((s, n) => s + n.order, 0) / ns.length : it.order] as const
        }),
      )
      layers[r].sort((a, b) => score.get(a)! - score.get(b)! || a.order - b.order)
      layers[r].forEach((it, i) => (it.order = i))
    }
    const count = crossings(layers, links)
    if (count < fewest) {
      fewest = count
      best = layers.map((l) => [...l])
    }
  }
  best.forEach((l, r) => (layers[r] = l))
  renumber()

  // Cross-axis placement: pack, then pull towards neighbours while keeping order and spacing.
  const gap = horizontal ? 22 : 30
  const separation = (a: Item, b: Item) => a.space + b.space + (a.node && b.node ? gap : 10)
  for (const layer of layers) {
    let x = 0
    layer.forEach((it, i) => {
      if (i) x += separation(layer[i - 1], it)
      it.cross = x
    })
    const shift = x / 2
    for (const it of layer) it.cross -= shift
  }
  const settle = (layer: Item[], desired: number[]) => {
    const left = [...desired],
      right = [...desired]
    for (let i = 1; i < layer.length; i++)
      left[i] = Math.max(left[i], left[i - 1] + separation(layer[i - 1], layer[i]))
    for (let i = layer.length - 2; i >= 0; i--)
      right[i] = Math.min(right[i], right[i + 1] - separation(layer[i], layer[i + 1]))
    const mid = layer.map((_, i) => (left[i] + right[i]) / 2)
    for (let i = 1; i < layer.length; i++)
      mid[i] = Math.max(mid[i], mid[i - 1] + separation(layer[i - 1], layer[i]))
    layer.forEach((it, i) => (it.cross = mid[i]))
  }
  for (let iter = 0; iter < 16; iter++) {
    const downward = iter % 2 === 0
    const range = downward ? [...layers.keys()] : [...layers.keys()].reverse()
    for (const r of range) {
      const layer = layers[r]
      settle(
        layer,
        layer.map((it) => {
          const ns = [...up.get(it)!, ...down.get(it)!]
          return ns.length ? ns.reduce((s, n) => s + n.cross, 0) / ns.length : it.cross
        }),
      )
    }
  }

  // Main-axis placement.
  const thickness = layers.map((l) => Math.max(0, ...l.map((it) => it.main)))
  const spacing = step === 2 ? (horizontal ? 24 : 16) : horizontal ? 56 : 46
  const start: number[] = []
  let main = 0
  layers.forEach((_, r) => {
    start[r] = main
    main += 2 * thickness[r] + (r + 1 < depth ? spacing : 0)
  })

  const total = main
  const place = (it: Item): Point => {
    let m = start[it.rank] + thickness[it.rank]
    if (flow.direction === 'BT' || flow.direction === 'RL') m = total - m
    return horizontal ? [m, it.cross] : [it.cross, m]
  }
  const center = new Map(flow.nodes.map((n, v) => [n.id, place(items[v])]))
  const routes = flow.edges.map((e, k) => {
    if (e.from === e.to) return null
    const chain = chains.get(k)!
    let points = chain.map(place)
    const ends = reversed.has(k) ? [e.to, e.from] : [e.from, e.to]
    points[0] = clip(points[0], points[1], nodeOf(flow, ends[0]), sizes.get(ends[0])!)
    const last = points.length - 1
    points[last] = clip(points[last], points[last - 1], nodeOf(flow, ends[1]), sizes.get(ends[1])!)
    if (reversed.has(k)) points = points.reverse()
    const labelled = labelItems.get(k)
    return { points, label: labelled ? place(labelled) : null }
  })
  return { horizontal, sizes, center, routes }
}

const nodeOf = (flow: Flow, id: string) => flow.nodes.find((n) => n.id === id)!

const colors = { fill: '#e5f1ec', stroke: '#408279', edge: '#4f625f', text: '#192d30', label: '#ffffff' }

function textBlock(text: string, x: number, y: number) {
  const rows = lines(text)
  if (!rows.length) return ''
  const top = y - ((rows.length - 1) * lineHeight) / 2
  return (
    '<text x="' +
    fmt(x) +
    '" y="' +
    fmt(top) +
    '" text-anchor="middle" dominant-baseline="central" font-size="' +
    font +
    '" fill="' +
    colors.text +
    '">' +
    rows
      .map(
        (row, i) =>
          '<tspan x="' + fmt(x) + '" y="' + fmt(top + i * lineHeight) + '">' + escapeXml(row) + '</tspan>',
      )
      .join('') +
    '</text>'
  )
}

export const escapeXml = (v: string) =>
  v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const polygon = (points: Point[]) =>
  '<polygon points="' + points.map(([x, y]) => fmt(x) + ',' + fmt(y)).join(' ') + '"'

function shapeMarkup(n: FlowNode, [x, y]: Point, { a, b }: { a: number; b: number }) {
  const paint = ' fill="' + colors.fill + '" stroke="' + colors.stroke + '" stroke-width="1.5"/>'
  const rect = (rx: number) =>
    '<rect x="' +
    fmt(x - a) +
    '" y="' +
    fmt(y - b) +
    '" width="' +
    fmt(2 * a) +
    '" height="' +
    fmt(2 * b) +
    '" rx="' +
    fmt(rx) +
    '"' +
    paint
  const c = b / 2
  switch (n.shape) {
    case 'round':
      return rect(10)
    case 'stadium':
      return rect(b)
    case 'subroutine':
      return (
        rect(2) +
        '<path d="M' +
        fmt(x - a + 8) +
        ' ' +
        fmt(y - b) +
        'V' +
        fmt(y + b) +
        'M' +
        fmt(x + a - 8) +
        ' ' +
        fmt(y - b) +
        'V' +
        fmt(y + b) +
        '" fill="none" stroke="' +
        colors.stroke +
        '" stroke-width="1.5"/>'
      )
    case 'cylinder': {
      const e = 6
      const arc = ' ' + fmt(a) + ' ' + e + ' 0 0 '
      return (
        '<path d="M' +
        fmt(x - a) +
        ' ' +
        fmt(y - b + e) +
        'A' +
        arc +
        '1 ' +
        fmt(x + a) +
        ' ' +
        fmt(y - b + e) +
        'V' +
        fmt(y + b - e) +
        'A' +
        arc +
        '1 ' +
        fmt(x - a) +
        ' ' +
        fmt(y + b - e) +
        'Z"' +
        paint +
        '<path d="M' +
        fmt(x - a) +
        ' ' +
        fmt(y - b + e) +
        'A' +
        arc +
        '0 ' +
        fmt(x + a) +
        ' ' +
        fmt(y - b + e) +
        '" fill="none" stroke="' +
        colors.stroke +
        '" stroke-width="1.5"/>'
      )
    }
    case 'circle':
      return '<circle cx="' + fmt(x) + '" cy="' + fmt(y) + '" r="' + fmt(a) + '"' + paint
    case 'diamond':
      return (
        polygon([
          [x, y - b],
          [x + a, y],
          [x, y + b],
          [x - a, y],
        ]) + paint
      )
    case 'hexagon':
      return (
        polygon([
          [x - a, y],
          [x - a + c, y - b],
          [x + a - c, y - b],
          [x + a, y],
          [x + a - c, y + b],
          [x - a + c, y + b],
        ]) + paint
      )
    case 'flag':
      return (
        polygon([
          [x - a, y - b],
          [x + a, y - b],
          [x + a, y + b],
          [x - a, y + b],
          [x - a + c, y],
        ]) + paint
      )
    case 'lean-r':
      return (
        polygon([
          [x - a + c, y - b],
          [x + a, y - b],
          [x + a - c, y + b],
          [x - a, y + b],
        ]) + paint
      )
    case 'lean-l':
      return (
        polygon([
          [x - a, y - b],
          [x + a - c, y - b],
          [x + a, y + b],
          [x - a + c, y + b],
        ]) + paint
      )
    case 'trap':
      return (
        polygon([
          [x - a + c, y - b],
          [x + a - c, y - b],
          [x + a, y + b],
          [x - a, y + b],
        ]) + paint
      )
    case 'trap-inv':
      return (
        polygon([
          [x - a, y - b],
          [x + a, y - b],
          [x + a - c, y + b],
          [x - a + c, y + b],
        ]) + paint
      )
    default:
      return rect(2)
  }
}

function head(tip: Point, from: Point, thick: boolean) {
  const dx = tip[0] - from[0],
    dy = tip[1] - from[1],
    d = Math.hypot(dx, dy) || 1
  const ux = dx / d,
    uy = dy / d,
    len = thick ? 11 : 9,
    w = thick ? 6 : 5
  const bx = tip[0] - ux * len,
    by = tip[1] - uy * len
  return (
    polygon([tip, [bx - uy * w, by + ux * w], [bx + uy * w, by - ux * w]]) + ' fill="' + colors.edge + '"/>'
  )
}

function stroke(e: FlowEdge) {
  return (
    ' fill="none" stroke="' +
    colors.edge +
    '" stroke-width="' +
    (e.line === 'thick' ? 3 : 1.5) +
    '"' +
    (e.line === 'dotted' ? ' stroke-dasharray="4 4"' : '') +
    '/>'
  )
}

// Shorten a segment so the stroke ends under the arrowhead instead of past its tip.
function trim(points: Point[], atEnd: boolean, by: number): Point[] {
  const p = [...points]
  const [i, j] = atEnd ? [p.length - 1, p.length - 2] : [0, 1]
  const dx = p[j][0] - p[i][0],
    dy = p[j][1] - p[i][1],
    d = Math.hypot(dx, dy)
  if (d > by) p[i] = [p[i][0] + (dx / d) * by, p[i][1] + (dy / d) * by]
  return p
}

export function flowchartSvg(flow: Flow) {
  const { horizontal, sizes, center, routes } = layout(flow)
  const parts: string[] = []
  const bounds = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
  const include = (x: number, y: number) => {
    bounds.x0 = Math.min(bounds.x0, x)
    bounds.y0 = Math.min(bounds.y0, y)
    bounds.x1 = Math.max(bounds.x1, x)
    bounds.y1 = Math.max(bounds.y1, y)
  }
  for (const n of flow.nodes) {
    const [x, y] = center.get(n.id)!,
      s = sizes.get(n.id)!
    include(x - s.a, y - s.b)
    include(x + s.a, y + s.b)
  }
  const labels: string[] = []
  const placeLabel = (text: string, [x, y]: Point) => {
    if (!text) return
    const t = measure(text)
    const w = t.w + 12,
      h = t.h + 6
    include(x - w / 2, y - h / 2)
    include(x + w / 2, y + h / 2)
    labels.push(
      '<rect x="' +
        fmt(x - w / 2) +
        '" y="' +
        fmt(y - h / 2) +
        '" width="' +
        fmt(w) +
        '" height="' +
        fmt(h) +
        '" rx="3" fill="' +
        colors.label +
        '" fill-opacity="0.92"/>' +
        textBlock(text, x, y),
    )
  }
  flow.edges.forEach((e, k) => {
    const route = routes[k]
    const thick = e.line === 'thick'
    if (!route) {
      // Self loop on the side facing away from the flow.
      const [x, y] = center.get(e.from)!,
        s = sizes.get(e.from)!
      const reach = 30
      const a: Point = horizontal ? [x - s.a / 3, y + s.b] : [x + s.a, y - s.b / 3]
      const b: Point = horizontal ? [x + s.a / 3, y + s.b] : [x + s.a, y + s.b / 3]
      const c1: Point = horizontal ? [a[0] - 12, a[1] + reach] : [a[0] + reach, a[1] - 12]
      const c2: Point = horizontal ? [b[0] + 12, b[1] + reach] : [b[0] + reach, b[1] + 12]
      include(...c1)
      include(...c2)
      parts.push(
        '<path d="M' +
          fmt(a[0]) +
          ' ' +
          fmt(a[1]) +
          'C' +
          [c1, c2, b].map(([px, py]) => fmt(px) + ' ' + fmt(py)).join(' ') +
          '"' +
          stroke(e),
      )
      if (e.head) parts.push(head(b, c2, thick))
      if (e.tail) parts.push(head(a, c1, thick))
      placeLabel(e.label, horizontal ? [x, y + s.b + reach + 4] : [x + s.a + reach + 4, y])
      return
    }
    let points = route.points
    for (const p of points) include(...p)
    const tip = points[points.length - 1],
      before = points[points.length - 2]
    const tail = points[0],
      after = points[1]
    if (e.head) points = trim(points, true, thick ? 8 : 6)
    if (e.tail) points = trim(points, false, thick ? 8 : 6)
    parts.push('<path d="M' + points.map(([x, y]) => fmt(x) + ' ' + fmt(y)).join('L') + '"' + stroke(e))
    if (e.head) parts.push(head(tip, before, thick))
    if (e.tail) parts.push(head(tail, after, thick))
    if (route.label) placeLabel(e.label, route.label)
  })
  for (const n of flow.nodes) {
    const c = center.get(n.id)!
    parts.push(shapeMarkup(n, c, sizes.get(n.id)!) + textBlock(n.label, c[0], c[1]))
  }
  const margin = 6
  const x0 = bounds.x0 - margin,
    y0 = bounds.y0 - margin
  const w = bounds.x1 - bounds.x0 + 2 * margin,
    h = bounds.y1 - bounds.y0 + 2 * margin
  const summary =
    '流程圖，' +
    flow.nodes.length +
    ' 個節點、' +
    flow.edges.length +
    ' 條連線：' +
    flow.nodes.map((n) => n.label.replace(/\n/g, ' ')).join('、')
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' +
    [x0, y0, w, h].map(fmt).join(' ') +
    '" width="' +
    fmt(w) +
    '" height="' +
    fmt(h) +
    '" role="img" aria-label="' +
    escapeXml(summary) +
    '">\n' +
    [...parts, ...labels].join('\n') +
    '\n</svg>'
  )
}

export function diagram(source: string): { svg: string } | { error: string } {
  try {
    return { svg: flowchartSvg(parseFlowchart(source)) }
  } catch (e) {
    if (e instanceof DiagramError) return { error: e.message }
    throw e
  }
}
