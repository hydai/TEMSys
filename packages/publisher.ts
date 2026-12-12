import {
  mkdirSync,
  existsSync,
  readdirSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  cpSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Store, ensure, hour } from './store.ts'
import { catalogSchema, list, inspect, trustMessage, type Catalog } from './archive.ts'
import { canonical, randomID, releaseMessage, signatureSchema, type Row } from './shared.ts'
import { pack, keypair, signed, valid } from './proofs.ts'
import { notify } from './editorial.ts'
import { royaltyTitle } from './royalty.ts'

export const here = (db: Store) => resolve(db.dir, 'library')
export function git(dir: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'commit.gpgSign=false',
      '-c',
      'tag.gpgSign=false',
      '-c',
      'user.name=TEM Publisher',
      '-c',
      'user.email=publication@invalid.example',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    {
      env: { PATH: process.env.PATH, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    },
  ).trim()
}
function write(dir: string, file: string, data: string | Buffer) {
  const path = join(dir, file),
    temp = path + '.' + randomID() + '.tmp'
  writeFileSync(temp, data, { flag: 'wx' })
  renameSync(temp, path)
}
export function setup(db: Store) {
  const dir = here(db)
  mkdirSync(dir, { recursive: true })
  if (!existsSync(join(dir, '.git'))) git(dir, 'init', '-q', '-b', 'main')
  if (!db.get('sign'))
    db.tx(() => {
      if (!db.get('sign')) {
        const { key, privateKey } = keypair()
        db.set('sign', privateKey)
        db.set('public', key)
      }
    })
  return dir
}
// Derive the next index from the signed Git tip, never from a half-written working file.
function baseline(db: Store) {
  const dir = setup(db)
  ensure(lstatSync(dir).isDirectory() && lstatSync(join(dir, '.git')).isDirectory())
  const allowed = new Set([
    '.git',
    'articles',
    'reader',
    'catalog.json',
    'catalog.sig',
    'publisher.pub',
    'glossary.json',
    'README.md',
  ])
  for (const name of readdirSync(dir)) {
    ensure(allowed.has(name), '出版庫出現未授權檔案')
    const path = join(dir, name)
    if (name === 'articles' || name === 'reader') list(path)
    else if (name !== '.git') ensure(lstatSync(path).isFile())
  }
  if (!git(dir, 'branch', '--list', 'main')) {
    ensure(!db.papers().some((r) => r.releases.length), '找不到已發行的 Git 歷史，請先復原')
    return []
  }
  const read = (name: string) => JSON.parse(git(dir, 'show', 'HEAD:' + name))
  const catalog = catalogSchema.parse(read('catalog.json'))
  const auth = signatureSchema.parse(read('catalog.sig'))
  ensure(
    auth.key === db.get('public') &&
      valid(auth.key, trustMessage(catalog, read('glossary.json')), auth.signature),
    '已提交的目錄未通過驗證',
  )
  return catalog
}
function commit(db: Store, catalog: Catalog, action: string) {
  const dir = here(db)
  const glossary = db.terms().map(({ from, to, context, language, version, exceptions, aliases }) => ({
    from,
    to,
    context,
    language,
    version,
    exceptions,
    aliases,
  }))
  write(dir, 'glossary.json', canonical(glossary))
  write(dir, 'catalog.json', canonical(catalog))
  write(dir, 'catalog.sig', canonical(signed(trustMessage(catalog, glossary), db.get('sign')!)))
  write(dir, 'publisher.pub', db.get('public')!)
  ensure(existsSync('dist/reader/rebuild.mjs'), '請先建置閱讀器')
  {
    cpSync('dist/reader', join(dir, 'reader'), { recursive: true })
    write(
      dir,
      'README.md',
      '# TEM 文章庫\n\n請從獨立來源核對出版者公鑰與建置工具。使用 Node.js 24 執行下列指令，參數為另行核對的公鑰及新的輸出目錄。\n\n    node reader/rebuild.mjs <publisher-key> ../site\n\n文章依各版 metadata 與圖片權利清單授權。保留署名、來源與修改說明。程式碼授權請見 reader/LICENSE。\n',
    )
  }
  const files = list('dist/reader')
  ensure(
    canonical(files) === canonical(list(join(dir, 'reader'))) &&
      files.every((f) => readFileSync(join(dir, 'reader', f)).equals(readFileSync(join('dist/reader', f)))),
    '閱讀器檔案不符',
  )
  inspect(dir, new Set([db.get('public')!]))
  git(dir, 'add', '--all', '--', '.')
  if (git(dir, 'status', '--porcelain')) {
    const title = 'docs(publication): ' + action
    if (!/^docs\(publication\): [a-z]+ [a-z0-9 -]+$/.test(title)) throw Error('提交標題格式錯誤')
    git(dir, 'commit', '-q', '-m', title)
    if (git(dir, 'log', '-1', '--pretty=%s') !== title) throw Error('核對提交標題失敗')
  }
  return git(dir, 'rev-parse', 'HEAD')
}
export function publish(db: Store, r: Row) {
  const dir = setup(db),
    catalog = baseline(db)
  const rev = r.revision
  ensure(r.status === 'Publishing' && rev.root === r.consent?.root && !r.locked)
  const { files, root } = pack(r.article, rev, rev.number, rev.previous)
  ensure(root === rev.root)
  let item = catalog.find((i) => i.article === r.article)
  if (!item) {
    item = { article: r.article, entries: [], removed: 0, reason: '' }
    catalog.push(item)
  }
  ensure(!item.removed)
  const entry = item.entries.find((e) => e.number === rev.number)
  if (entry) ensure(entry.root === root, '公開版本衝突', 409)
  else {
    ensure((item.entries.at(-1)?.root ?? null) === rev.previous, '前一版不符', 409)
    const folder = join(dir, 'articles', r.article, 'v' + rev.number)
    mkdirSync(join(folder, 'assets'), { recursive: true })
    for (const [name, bytes] of Object.entries(files)) write(folder, name, bytes)
    const pub = signed(releaseMessage(r.article, rev, 'publisher'), db.get('sign')!)
    write(
      folder,
      'signatures.json',
      canonical({ publisher: pub, ...(r.consent.signature ? { author: r.consent.signature } : {}) }),
    )
    item.entries.push({ root, number: rev.number, summary: r.correction, at: db.clock() })
  }
  const hash = commit(db, catalog, 'publish ' + r.article + ' v' + rev.number)
  return { hash, at: item.entries.at(-1)!.at }
}
function retract(db: Store, r: Row) {
  const catalog = baseline(db),
    item = catalog.find((i) => i.article === r.article)
  ensure(item && r.status === 'Retracted')
  item.removed = item.removed || db.clock()
  item.reason = r.reason
  rmSync(join(here(db), 'articles', item.article), { recursive: true, force: true })
  return commit(db, catalog, 'retract ' + item.article)
}
export function mirror(db: Store) {
  const dir = here(db)
  const dest = resolve(process.env.TEM_MIRROR ?? join(db.dir, 'mirror'))
  mkdirSync(dest, { recursive: true })
  const name = git(dir, 'rev-parse', 'HEAD')
  ensure(git(dir, 'rev-parse', 'main') === name, '鏡像來源分支不符')
  if (!existsSync(join(dest, name + '.bundle')))
    git(dir, 'bundle', 'create', join(dest, name + '.bundle'), 'main', 'HEAD')
  git(dir, 'bundle', 'verify', join(dest, name + '.bundle'))
  write(dest, 'LATEST', name)
  return name
}
export function buildSite(db: Store) {
  const dir = setup(db)
  const hash = commit(db, baseline(db), 'update catalog')
  const site = resolve(db.dir, 'sites', hash)
  if (!existsSync(join(site, 'index.html'))) {
    const tmp = site + '-' + randomID()
    const builder = resolve('dist/reader/rebuild.mjs')
    execFileSync(
      process.execPath,
      [
        '--permission',
        '--allow-fs-read=' + builder,
        '--allow-fs-read=' + dir,
        '--allow-fs-read=' + tmp + '*',
        '--allow-fs-write=' + tmp + '*',
        builder,
        db.get('public')!,
        tmp,
      ],
      { cwd: dir, timeout: 120000, env: { PATH: process.env.PATH } },
    )
    renameSync(tmp, site)
  }
  const link = join(db.dir, '.next')
  if (existsSync(link)) unlinkSync(link)
  symlinkSync(join('sites', hash), link, 'dir')
  renameSync(link, join(db.dir, 'site'))
  return hash
}

type Job = { k: string; id: string; dest: string; message: string; tries: number }
export function due(db: Store) {
  const now = db.clock()
  db.tx(() => {
    for (const r of db.papers()) {
      if (r.status === 'Scheduled' && r.scheduled <= now && !r.locked) {
        r.status = 'Publishing'
        r.version++
        db.save(r)
        db.enqueue('pub/' + r.article + '/' + r.revision.root, r.id, 'publish', '出版')
      }
      if (
        (!r.responded || r.status === 'Delayed') &&
        now >= r.followUp &&
        ['Submitted', 'Delayed'].includes(r.status)
      ) {
        db.enqueue('follow/' + r.id + '/' + r.followUp + '/' + r.editor, r.id, r.editor, '請跟進審稿進度')
      }
      if (
        ['InReview', 'ChangesRequested'].includes(r.status) &&
        r.threads.some((t) => t.required && t.state === 'open' && now - t.messages.at(-1)!.at >= 24 * hour)
      ) {
        const k = 'author/' + r.id + '/' + Math.floor(now / (24 * hour))
        if (!db.get(k)) {
          db.set(k, 'sent')
          r.inbox.unshift({ at: now, message: '尚有必要意見待回覆' })
          db.save(r)
        }
      }
    }
    db.run('DELETE FROM sessions WHERE expires<=?', now)
    db.run('DELETE FROM challenges WHERE expires<=?', now)
  })
}
function deliver(db: Store, job: Job) {
  const { k, id, dest } = job
  const r = db.getPaper(id)?.row
  if (dest === 'publish') {
    if (!r || r.status !== 'Publishing') return 'cancelled'
    const result = publish(db, r)
    db.tx(() => {
      r.releases.push({
        consent: structuredClone(r.consent),
        number: r.revision.number,
        seq: r.revision.seq,
        root: r.revision.root,
        commit: result.hash,
        at: result.at,
        summary: r.correction,
      })
      r.royaltyTitle ??= royaltyTitle(
        r.revision.title + ' by ' + r.revision.byline + '-' + r.article.slice(0, 8),
      ).title
      r.status = 'Published'
      r.version++
      r.updated = db.clock()
      notify(db, r, '文章已出刊，正式領款暫緩')
      db.record('system', r.id, 'published', r.status)
      db.save(r)
      db.enqueue(k + '/site', id, 'site', '更新閱讀站')
      db.enqueue(k + '/mirror', id, 'mirror', '同步鏡像')
    })
  } else if (dest === 'retract') {
    if (!r || r.status !== 'Retracted') return 'cancelled'
    retract(db, r)
    db.enqueue(k + '/site', id, 'site', '移除已撤稿文章')
    db.enqueue(k + '/mirror', id, 'mirror', '同步撤稿')
  } else if (dest === 'site') {
    buildSite(db)
    if (k.startsWith('remove/')) db.run('DELETE FROM settings WHERE k=?', 'pending-retraction/' + id)
  } else if (dest === 'mirror') mirror(db)
  else if (
    !r ||
    !db.user(dest) ||
    (!r.reviewers.includes(dest) && r.editor !== dest) ||
    (k.startsWith('follow/') && ((r.responded && r.status !== 'Delayed') || !k.endsWith('/' + r.editor)))
  )
    return 'cancelled'
  return 'done'
}
export function work(db: Store, limit = 50) {
  ensure(db.get('restored') !== 'hold', '復原尚未核對')
  const now = db.clock()
  // A single lease protects the Git worktree even when two schedulers start together.
  const lease = db.tx(() => {
    if (Number(db.get('worker') ?? 0) > now) return false
    db.set('worker', String(now + 300000))
    return true
  })
  if (!lease) return
  try {
    due(db)
    for (let i = 0; i < limit; i++) {
      const job = db.one<Job>(
        `UPDATE outbox SET state='running',until_at=? WHERE k=(SELECT k FROM outbox
 WHERE (state='pending' AND due<=?) OR (state='running' AND until_at<=?) ORDER BY due,rowid LIMIT 1) RETURNING *`,
        db.clock() + 300000,
        db.clock(),
        db.clock(),
      )
      if (!job) break
      try {
        const state = deliver(db, job)
        db.run('UPDATE outbox SET state=? WHERE k=?', state, job.k)
      } catch (e) {
        db.run(
          'UPDATE outbox SET state=?,tries=tries+1,due=? WHERE k=?',
          job.tries >= 4 ? 'failed' : 'pending',
          db.clock() + 1000 * 2 ** job.tries,
          job.k,
        )
        if (process.env.NODE_ENV === 'test') console.error(e)
      }
      db.set('worker', String(db.clock() + 300000))
    }
  } finally {
    db.set('worker', '0')
  }
}
