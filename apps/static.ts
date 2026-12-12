import { serveStatic } from '@hono/node-server/serve-static'
import type { MiddlewareHandler } from 'hono'
import { lstatSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'

function activeRoot(dir: string) {
  try {
    const target = readlinkSync(join(dir, 'site'))
    if (!/^sites\/[a-f0-9]{32}$/.test(target)) return
    const root = join(dir, target)
    if (lstatSync(join(dir, 'sites')).isDirectory() && lstatSync(root).isDirectory()) return root
  } catch {
    // A missing or invalid generation must not fall back to the shared link.
  }
}

export function readerFiles(dir: string): MiddlewareHandler {
  return async (c, next) => {
    // Pin one immutable path for both Hono's stat and its asynchronous stream.
    const root = activeRoot(dir)
    if (!root) return c.text('無法取得閱讀站版本，請稍後再試。', 503)
    return serveStatic({ root })(c, next)
  }
}
