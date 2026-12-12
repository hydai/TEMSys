import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'

type Node = DefaultTreeAdapterMap['node']
function plain(node: Node): string {
  if ('value' in node) return node.value
  if ('childNodes' in node) return node.childNodes.map(plain).join('')
  return ''
}
// Match the Range API and textContent, including inline formatting and newlines.
export const renderedText = (html: string) => plain(parseFragment(html))
export function passages(html: string) {
  const blocks: { anchor: string; text: string }[] = []
  function visit(node: Node) {
    if ('attrs' in node) {
      const anchor = node.attrs.find((a) => a.name === 'id')?.value
      if (anchor?.startsWith('passage-')) {
        const text = plain(node).replace(/\s+/gu, ' ').trim()
        if (text) blocks.push({ anchor, text })
        return
      }
    }
    if ('childNodes' in node) node.childNodes.forEach(visit)
  }
  visit(parseFragment(html))
  return blocks
}
