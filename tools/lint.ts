// Offline CI adapter. It never requests an author's URLs.
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { blank, draftSchema } from '../packages/shared.ts'
import { lint, render, checkLinks } from '../packages/render.ts'
const [, , file, dictionary, statuses] = process.argv
if (!file) throw Error('lint:article <article.md> [glossary.json] [status.json]')
function json(path: string) {
  return JSON.parse(readFileSync(path, 'utf8'))
}
const draft = draftSchema.parse({ ...blank(), title: '本機檢查', markdown: readFileSync(file, 'utf8') })
const terms = dictionary
  ? z
      .array(
        z.object({
          version: z.int(),
          language: z.string(),
          from: z.string(),
          to: z.string(),
          aliases: z.array(z.string()),
          exceptions: z.array(z.string()),
          context: z.string(),
        }),
      )
      .parse(json(dictionary))
  : []
const status = statuses ? z.record(z.string(), z.int()).parse(json(statuses)) : {}
const checks = lint(
  draft,
  terms.map((t) => ({ ...t, approved: true })),
)
const links = checkLinks(render(draft), status)
console.log(JSON.stringify({ checks, links }, null, 2))
if (links.some((l) => l.state === '失效')) process.exitCode = 1
