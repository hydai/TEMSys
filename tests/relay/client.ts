import { extname } from 'node:path'
import { createServer, type IncomingMessage } from 'node:http'
import { request } from 'node:https'
import type { verifyAuthorRelease } from '../../packages/author-release.ts'
import { padJson, requestLimit, responseLimit, unpadResponse } from './padding.ts'

type Endpoint = { port: number; cert: string }
type Trust = { issuer: Endpoint; editorial: Endpoint }

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}
async function bounded(stream: IncomingMessage, limit: number) {
  const parts: Buffer[] = []
  for await (const part of stream) {
    limit -= part.length
    if (limit < 0) throw Error('超過實驗容量')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

// A fresh TLS connection per operation. The endpoint, trust anchor, method,
// and path come from the fixture, never from a browser-provided destination.
export function exchange(target: Endpoint, path: string, body?: Uint8Array, timeout = 10000) {
  return new Promise<{ status: number; bytes: Buffer }>((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port: target.port,
        ca: target.cert,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.3',
        agent: false,
        method: body ? 'POST' : 'GET',
        path,
        signal: AbortSignal.timeout(timeout),
        headers: {
          Host: '127.0.0.1',
          Connection: 'close',
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}),
        },
      },
      (response) => {
        const status = response.statusCode ?? 0
        if (
          ![200, 201, 400, 401, 403, 404, 409, 422, 429].includes(status) ||
          response.headers['content-type']?.split(';')[0] !== 'application/json'
        ) {
          response.destroy()
          reject(Error('轉送回應不符'))
          return
        }
        bounded(response, responseLimit).then((bytes) => resolve({ status, bytes }), reject)
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

export function launcher(
  { files, publicKey }: ReturnType<typeof verifyAuthorRelease>,
  trust: Trust,
  mode: 'baseline' | 'padded',
) {
  const issuer = JSON.stringify(publicKey)
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src data: blob:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
    )
    const addr = server.address()
    const host = addr && typeof addr !== 'string' && '127.0.0.1:' + addr.port
    const path = req.url ?? ''
    const post = req.method === 'POST'
    const get = req.method === 'GET'
    try {
      if (
        !host ||
        req.headers.host !== host ||
        (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) ||
        (post &&
          (req.headers.origin !== 'http://' + host || req.headers['content-type'] !== 'application/json'))
      ) {
        res.writeHead(403).end()
        return
      }
      if (get && path.startsWith('/')) {
        const file = path === '/' ? 'index.html' : path.slice(1)
        const bytes = files.get(file)
        if (bytes) {
          res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'text/plain' }).end(bytes)
          return
        }
      }
      res.setHeader('Content-Type', 'application/json')
      // Pin the shared blind-signing key out of band. The issuer cannot choose
      // a per-request key by varying the response to a browser lookup.
      if (get && path === '/api/issuer') {
        res.end(issuer)
        return
      }
      const issue = post && path === '/api/issue'
      if (
        !issue &&
        !(get && path === '/api/glossary') &&
        !(post && (path === '/api/challenge' || path === '/api/message'))
      ) {
        res.writeHead(404).end('{}')
        return
      }
      const body = post ? await bounded(req, requestLimit) : undefined
      const wire = body && mode === 'padded' ? padJson(body, requestLimit) : body
      const result = await exchange(issue ? trust.issuer : trust.editorial, path, wire)
      // Only JSON and the status may cross back. No cookies or redirects.
      const bytes = mode === 'padded' ? unpadResponse(result.bytes) : result.bytes
      res.writeHead(result.status).end(bytes)
    } catch {
      res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"轉送中斷"}')
    }
  })
  return server
}
