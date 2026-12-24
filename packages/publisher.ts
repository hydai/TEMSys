import {
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  existsSync,
  readdirSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
  renameSync,
  rmSync,
  cpSync,
  symlinkSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { Store, Problem, ensure, hour } from './store.ts'
import {
  authorHash,
  readerDigest,
  catalogSchema,
  loadCatalog,
  list,
  inspect,
  trustMessage,
  type Catalog,
} from './archive.ts'
import { canonical, eligibility, randomID, releaseMessage, signatureSchema, type Row } from './shared.ts'
import { pack, keypair, sha, signed, valid } from './proofs.ts'
import { access, notify, reviewPrefix } from './editorial.ts'
import { queueMail } from './accounts.ts'
import { startPayout, ratingReminders } from './payouts.ts'
import { royaltyTitle } from './royalty.ts'

export const here = (db: Store) => resolve(db.dir, 'library')
export function git(dir: string, ...args: string[]) {
  return runGit(dir, args)!.trim()
}
function runGit(dir: string, args: string[], output: 'pipe' | number = 'pipe') {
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
      env: {
        PATH: process.env.PATH,
        LANG: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1',
      },
      stdio: ['ignore', output, 'pipe'],
      encoding: 'utf8',
    },
  )
}
// Catalogs, glossaries and commit lists can exceed execFileSync's stdout limit.
function gitOutput(db: Store, dir: string, ...args: string[]) {
  const path = join(db.dir, 'blob-' + randomID())
  const fd = openSync(path, 'wx', 0o600)
  try {
    runGit(dir, args, fd)
    return readFileSync(path, 'utf8')
  } finally {
    closeSync(fd)
    rmSync(path, { force: true })
  }
}
function write(dir: string, file: string, data: string | Buffer) {
  const path = join(dir, file),
    temp = path + '.' + randomID() + '.tmp'
  writeFileSync(temp, data, { flag: 'wx' })
  renameSync(temp, path)
}
// The SQLite lock lives for the entire synchronous operation and is released
// by the OS on exit. A slow build cannot outlive this lock. A separate file
// leaves the editorial database available while Git and the reader run.
function exclusive<T>(
  db: Store,
  fn: () => T,
  busy: () => T = () => {
    throw new Problem(409, '其他出版工作執行中')
  },
): T {
  const lock = new DatabaseSync(join(db.dir, 'publisher.lock.db'))
  try {
    try {
      lock.exec('BEGIN IMMEDIATE')
    } catch (error) {
      if ((error as { errcode?: number }).errcode === 5) return busy()
      throw error
    }
    // Respect a lease left by a worker from the previous release.
    if (Number(db.get('worker') ?? 0) > db.clock()) return busy()
    return fn()
  } finally {
    lock.close()
  }
}
function setup(db: Store) {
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
function signedCatalog(db: Store, ref: string) {
  const read = (name: string) => JSON.parse(gitOutput(db, here(db), 'cat-file', 'blob', ref + ':' + name))
  const catalog = catalogSchema.parse(read('catalog.json'))
  const auth = signatureSchema.parse(read('catalog.sig'))
  ensure(
    auth.key === db.get('public') &&
      valid(auth.key, trustMessage(catalog, read('glossary.json')), auth.signature),
    '已提交的目錄未通過驗證',
  )
  return catalog
}
type Purpose = 'check' | 'update' | 'retract'
function reconcile(db: Store, catalog: Catalog, purpose: Purpose = 'check') {
  const mismatch = '目錄與發行紀錄不符，請先復原'
  const items = new Map(catalog.map((item) => [item.article, item]))
  ensure(items.size === catalog.length, mismatch)
  for (const r of db.papers()) {
    const item = items.get(r.article)
    if (!item) {
      ensure(!r.releases.length, mismatch)
      continue
    }
    items.delete(r.article)
    ensure(item.entries.length >= r.releases.length, mismatch)
    for (const [i, entry] of item.entries.entries()) {
      const published = r.releases[i]
      let consent
      if (published) {
        ensure(
          entry.number === published.number &&
            entry.root === published.root &&
            entry.at === published.at &&
            entry.summary === published.summary,
          mismatch,
        )
        consent = published.consent
      } else {
        // Only a crash between a matching Git publication and its SQLite
        // transaction may put Git exactly one release ahead.
        ensure(
          i === r.releases.length &&
            r.status === 'Publishing' &&
            !r.locked &&
            entry.number === r.revision.number &&
            entry.root === r.revision.root &&
            entry.root === r.consent?.root &&
            entry.summary === r.correction,
          mismatch,
        )
        consent = r.consent
      }
      const expected = authorHash(consent?.signature)
      // Upgrade v1 entries only from private approvals, never signatures.json.
      if (entry.authorHash === undefined && purpose !== 'check' && consent) entry.authorHash = expected
      ensure(entry.authorHash === expected, '作者簽章與發行紀錄不符')
    }
    if (r.status === 'Retracted') {
      const pending =
        purpose === 'retract' &&
        db.get('pending-retraction/' + r.id) === 'hold' &&
        db.one(
          "SELECT 1 FROM outbox WHERE k=? AND id=? AND dest='retract' AND state IN ('pending','running')",
          'remove/' + r.article,
          r.id,
        )
      ensure(
        item.removed
          ? item.reason === r.reason && (!r.retractedAt || item.removed === r.retractedAt)
          : pending,
        '目錄與撤稿紀錄不符，請先完成撤稿同步',
      )
    } else ensure(!item.removed && !item.reason, mismatch)
  }
  ensure(!items.size, mismatch)
}
export function mainTip(db: Store) {
  const dir = here(db)
  ensure(git(dir, 'rev-parse', '--symbolic-full-name', 'HEAD') === 'refs/heads/main', '出版庫分支不符')
  return git(dir, 'rev-parse', 'HEAD')
}
export function createPublicationBundle(db: Store, path: string, tip: string) {
  const dir = here(db)
  ensure(git(dir, 'rev-parse', '--is-shallow-repository') === 'false', '請復原完整發行歷史')
  git(dir, 'bundle', 'create', path, 'refs/heads/main', 'HEAD')
  git(dir, 'bundle', 'verify', path)
  const refs = git(dir, 'bundle', 'list-heads', path).split('\n').sort()
  ensure(canonical(refs) === canonical([tip + ' HEAD', tip + ' refs/heads/main']), '出版套件版本不符')
}
function checkTree(dir: string) {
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
}
// Pin the exact commit whose signed catalog passed reconciliation.
function baseline(db: Store, purpose: Purpose = 'update') {
  const dir = setup(db)
  checkTree(dir)
  if (!git(dir, 'branch', '--list', 'main')) {
    ensure(git(dir, 'symbolic-ref', 'HEAD') === 'refs/heads/main', '出版庫分支不符')
    ensure(!db.papers().some((r) => r.releases.length), '找不到已發行的 Git 歷史，請先復原')
    return { catalog: [] as Catalog, tip: null }
  }
  const tip = mainTip(db)
  const catalog = signedCatalog(db, tip)
  reconcile(db, catalog, purpose)
  return { catalog, tip }
}
export function verifyLibrary(db: Store) {
  const result = inspect(here(db), new Set([db.get('public')!]))
  reconcile(db, result.catalog)
  return result
}
// Only used in a private, held restore after the checkpoint has been verified.
// Older bundles did not commit to author proofs. Require the original approvals.
export function verifyRestoredLibrary(db: Store) {
  ensure(db.get('restored') === 'hold')
  if (loadCatalog(here(db)).some((item) => item.entries.some((e) => e.authorHash === undefined))) {
    exclusive(db, () => commit(db, baseline(db), 'update catalog'))
  }
  verifyLibrary(db)
}
function checkout(db: Store, dir: string, tip: string) {
  git(dir, 'clone', '--local', '--quiet', '--no-tags', '--branch', 'main', here(db), '.')
  ensure(git(dir, 'rev-parse', 'HEAD') === tip, '準備期間出版庫已更新')
  checkTree(dir)
}
function commit(
  db: Store,
  { catalog, tip }: ReturnType<typeof baseline>,
  action: string,
  prepare?: (dir: string) => void,
) {
  const dir = here(db)
  // Never stage partial editions, retractions or catalog files in the shared
  // checkout. A failed attempt can be discarded without touching other jobs.
  const stage = mkdtempSync(join(db.dir, 'publication-'))
  try {
    if (tip) checkout(db, stage, tip)
    else git(stage, 'init', '-q', '-b', 'main')
    prepare?.(stage)
    const hash = stageCatalog(db, stage, catalog, action)
    if (git(dir, 'status', '--porcelain')) {
      if (tip) inspect(dir, new Set([db.get('public')!]))
      throw new Problem(409, '出版庫有待處理變更')
    }
    ensure(tip ? mainTip(db) === tip : !git(dir, 'branch', '--list', 'main'), '準備期間出版庫已更新')
    if (hash !== tip) {
      // Only a commit produced by this verified staging operation gets a
      // private record. Persist before promotion so a crash cannot orphan an
      // authorized commit. Never grant trust to an unchanged or imported tip.
      const parent = tip ?? ''
      ensure(git(stage, 'log', '-1', '--format=%P', hash) === parent, '出版庫父提交不符')
      db.set('publication-parent/' + hash, parent)
      git(dir, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', stage, hash)
      git(dir, 'merge', '--quiet', '--ff-only', hash)
      ensure(mainTip(db) === hash, '出版庫提交不符')
    }
    return hash
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
function approvedGlossary(db: Store) {
  return db.terms().map(({ from, to, context, language, version, exceptions, aliases }) => ({
    from,
    to,
    context,
    language,
    version,
    exceptions,
    aliases,
  }))
}
function stageCatalog(db: Store, dir: string, catalog: Catalog, action: string) {
  const glossary = approvedGlossary(db)
  write(dir, 'glossary.json', canonical(glossary))
  write(dir, 'catalog.json', canonical(catalog))
  write(dir, 'catalog.sig', canonical(signed(trustMessage(catalog, glossary), db.get('sign')!)))
  write(dir, 'publisher.pub', db.get('public')!)
  ensure(existsSync('dist/reader/rebuild.mjs'), '請先建置閱讀器')
  const digest = readFileSync('dist/reader.sha256', 'utf8')
  ensure(readerDigest('dist/reader') === digest, '閱讀器建置清單不符')
  const output = join(dir, 'reader')
  rmSync(output, { recursive: true, force: true })
  cpSync('dist/reader', output, { recursive: true })
  ensure(readerDigest(output) === digest, '閱讀器檔案不符')
  write(
    dir,
    'README.md',
    `# TEM 文章庫

請從獨立來源核對出版公鑰、建置器與驗證工具。使用 Node.js 24.13 以上版本重建至新目錄。

    node reader/rebuild.mjs <publisher-key> ../site

從重建結果核對指定文章和版次。若已解開原文庫或離線包，可直接以解開的目錄取代 ../site。

    node reader/verify.mjs ../site <publisher-key> <article-id> <edition>

結果只反映指定快照。若另有已核對摘要的參照目錄，可在指令末尾加上 --against <reference-dir> <snapshot-sha256> 查核後續更正或撤稿。

文章依各版 metadata 與圖片權利清單授權。保留署名、來源與修改說明。程式碼授權請見 reader/LICENSE。
`,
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
  return exclusive(db, () => publishLocked(db, r))
}
function publishLocked(db: Store, r: Row) {
  const dir = here(db),
    base = baseline(db),
    { catalog } = base
  const current = db.getPaper(r.id)?.row
  ensure(current?.status === 'Publishing' && current.version === r.version && current.article === r.article)
  r = current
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
  if (entry) {
    const { tip } = base
    ensure(tip && entry.root === root, '公開版本衝突', 409)
    const edition = 'articles/' + r.article + '/v' + rev.number
    const path = edition + '/manifest.json'
    ensure(git(dir, 'rev-parse', '--is-shallow-repository') === 'false', '請復原完整發行歷史')
    const hash = git(dir, 'log', '--first-parent', '--diff-filter=A', '--format=%H', tip, '--', path)
      .split('\n')
      .at(-1)
    ensure(hash && sha(git(dir, 'show', hash + ':' + path)) === root, '原始出刊提交不符')
    const first = signedCatalog(db, hash)
      .find((i) => i.article === r.article)
      ?.entries.find((e) => e.number === rev.number)
    ensure(
      first &&
        first.root === entry.root &&
        first.at === entry.at &&
        first.summary === entry.summary &&
        (first.authorHash === undefined || first.authorHash === entry.authorHash),
      '原始出刊目錄不符',
    )
    // A signed catalog alone does not prove the committed files are intact.
    // Verify the exact tip and bind the original release to the same file tree.
    const stage = mkdtempSync(join(db.dir, 'publication-'))
    try {
      checkout(db, stage, tip)
      const verified = inspect(stage, new Set([db.get('public')!]))
      ensure(canonical(verified.catalog) === canonical(catalog), '重試出刊目錄不符')
      ensure(
        git(stage, 'rev-parse', hash + ':' + edition) === git(stage, 'rev-parse', tip + ':' + edition),
        '原始出刊檔案不符',
      )
      ensure(mainTip(db) === tip, '核對期間出版庫已更新')
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
    return { hash, at: entry.at }
  }
  ensure((item.entries.at(-1)?.root ?? null) === rev.previous, '前一版不符', 409)
  const author = r.consent.signature
  item.entries.push({
    root,
    authorHash: authorHash(r.consent.signature),
    number: rev.number,
    summary: r.correction,
    at: db.clock(),
  })
  const hash = commit(db, base, 'publish ' + r.article + ' v' + rev.number, (stage) => {
    const folder = join(stage, 'articles', r.article, 'v' + rev.number)
    mkdirSync(join(folder, 'assets'), { recursive: true })
    for (const [name, bytes] of Object.entries(files)) write(folder, name, bytes)
    const publisher = signed(releaseMessage(r.article, rev, 'publisher'), db.get('sign')!)
    write(folder, 'signatures.json', canonical({ publisher, ...(author ? { author } : {}) }))
  })
  return { hash, at: item.entries.at(-1)!.at }
}
function retract(db: Store, r: Row) {
  const base = baseline(db, 'retract'),
    item = base.catalog.find((i) => i.article === r.article)
  ensure(item && r.status === 'Retracted')
  item.removed = item.removed || r.retractedAt || db.clock()
  item.reason = r.reason
  return commit(db, base, 'retract ' + item.article, (stage) => {
    rmSync(join(stage, 'articles', item.article), { recursive: true, force: true })
  })
}
export function mirror(db: Store) {
  return exclusive(db, () => mirrorLocked(db))
}
export function verifyHistory(db: Store, dir: string, tip: string, ledger = db.db) {
  // A bundle exports every ancestor, even if a later commit removed a file.
  // Compare the actual bundle's complete linear history to the private ledger.
  const mismatch = '套件含未核准的出版歷史，請先復原'
  ensure(git(dir, 'rev-parse', '--is-shallow-repository') === 'false', mismatch)
  const lookup = ledger.prepare('SELECT v FROM settings WHERE k=?')
  let expected = tip
  let legacy = false
  for (const line of gitOutput(db, dir, 'rev-list', '--parents', tip).trim().split('\n')) {
    const [hash, parent = '', extra] = line.split(' ')
    ensure(hash === expected && !extra, mismatch)
    const recorded = lookup.get('publication-parent/' + hash)?.v
    // An independently audited, pinned legacy tip authenticates only the
    // pre-ledger prefix. It cannot excuse a gap between recorded publications.
    if (recorded === undefined && hash === process.env.TEM_REVIEWED_LEGACY_TIP) legacy = true
    ensure(legacy ? recorded === undefined : recorded === parent, mismatch)
    expected = parent
  }
  ensure(!expected, mismatch)
}
function mirrorLocked(db: Store) {
  const { catalog, tip: name } = baseline(db, 'check')
  ensure(name, '找不到出版庫版本')
  const dest = resolve(process.env.TEM_MIRROR ?? join(db.dir, 'mirror'))
  mkdirSync(dest, { recursive: true })
  // Recreate even an existing bundle in staging. The filename and Git's
  // prerequisite check alone do not authenticate its refs or packed objects.
  const staged = join(dest, '.' + randomID() + '.bundle')
  const tmp = mkdtempSync(join(db.dir, 'mirror-check-'))
  try {
    createPublicationBundle(db, staged, name)
    git(tmp, 'clone', '--no-local', '--quiet', staged, '.')
    git(tmp, 'fsck', '--full', '--strict', '--no-dangling')
    ensure(git(tmp, 'rev-parse', 'HEAD') === name && git(tmp, 'rev-parse', 'main') === name, '鏡像內容不符')
    const packed = inspect(tmp, new Set([db.get('public')!]))
    ensure(
      readerDigest(join(tmp, 'reader')) === readFileSync('dist/reader.sha256', 'utf8'),
      '鏡像閱讀器檔案不符',
    )
    ensure(canonical(packed.catalog) === canonical(catalog), '鏡像目錄不符')
    verifyHistory(db, tmp, name)
    db.tx(() => {
      ensure(mainTip(db) === name, '鏡像版本已變更')
      reconcile(db, packed.catalog)
      ensure(canonical(packed.glossary) === canonical(approvedGlossary(db)), '鏡像詞典與核准紀錄不符')
      renameSync(staged, join(dest, name + '.bundle'))
      write(dest, 'LATEST', name)
    })
  } finally {
    rmSync(staged, { force: true })
    rmSync(tmp, { recursive: true, force: true })
  }
  return name
}
export function buildSite(db: Store) {
  return exclusive(db, () => buildSiteLocked(db))
}
export function unquarantine(db: Store) {
  return exclusive(db, () => {
    const hold = { id: db.get('quarantine-id') }
    ensure(!db.one("SELECT 1 FROM settings WHERE k LIKE 'pending-retraction/%'"), '撤稿尚未同步')
    verifyLibrary(db)
    return buildSiteLocked(db, hold)
  })
}
function readerOrigin() {
  const origin = process.env.TEM_READER_ORIGIN ?? 'http://127.0.0.1:' + (Number(process.env.PORT ?? 4173) + 2)
  ensure(/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(origin), '閱讀站來源網址無效')
  return new URL(origin).origin
}
// The trusted checksum is in SQLite, outside the replaceable static files.
function validOutput(db: Store, generation: string | undefined, digest: string | undefined) {
  if (!generation || !/^[a-f0-9]{32}$/.test(generation) || !digest) return false
  const site = resolve(db.dir, 'sites', generation)
  try {
    return existsSync(join(site, 'index.html')) && readerDigest(site) === digest
  } catch {
    return false
  }
}
function buildSnapshot(db: Store, hash: string, tmp: string, origin: string) {
  // The shared checkout can include ignored files, even with clean Git status.
  // Give the builder access only to a fresh checkout of the approved commit.
  const input = mkdtempSync(resolve(db.dir, 'publication-'))
  try {
    checkout(db, input, hash)
    ensure(
      readerDigest(join(input, 'reader')) === readFileSync('dist/reader.sha256', 'utf8'),
      '建站閱讀器檔案不符',
    )
    const builder = join(input, 'reader/rebuild.mjs')
    execFileSync(
      process.execPath,
      [
        '--permission',
        '--allow-fs-read=' + input,
        '--allow-fs-read=' + tmp + '*',
        '--allow-fs-write=' + tmp + '*',
        builder,
        db.get('public')!,
        tmp,
        origin,
      ],
      { cwd: input, timeout: 120000, env: { PATH: process.env.PATH } },
    )
    return readerDigest(tmp)
  } finally {
    rmSync(input, { recursive: true, force: true })
  }
}
function buildSiteLocked(db: Store, reopen?: { id: string | undefined }) {
  const base = baseline(db)
  const hash = commit(db, base, 'update catalog')
  const { catalog } = base
  const origin = readerOrigin()
  // Never reuse a digest recorded by the old working-tree builder.
  const cacheKey = 'reader/' + sha(canonical({ hash, origin, snapshot: 1 }))
  const sites = resolve(db.dir, 'sites')
  mkdirSync(sites, { recursive: true })
  ensure(lstatSync(sites).isDirectory(), '站台目錄無效')
  const active = join(db.dir, 'site')
  const previous = existsSync(active) ? /^sites\/([a-f0-9]{32})$/.exec(readlinkSync(active))?.[1] : undefined
  const [generation, digest] = db.get(cacheKey)?.split('/') ?? []
  const rebuild = !!reopen || !validOutput(db, generation, digest)
  const folder = rebuild ? randomID() : generation
  const tmp = join(sites, folder)
  const link = join(db.dir, '.next')
  const retain = previous === folder ? (db.get('previous-site') ?? '') : (previous ?? '')
  let promoted = false
  try {
    const checksum = rebuild ? buildSnapshot(db, hash, tmp, origin) : digest
    const glossary = readFileSync(join(tmp, 'glossary.json'), 'utf8')
    db.tx(() => {
      ensure(mainTip(db) === hash, '建置期間出版庫已更新')
      reconcile(db, catalog)
      ensure(glossary === canonical(approvedGlossary(db)), '建置期間核准詞典已更新')
      if (reopen) {
        ensure(db.get('quarantine-id') === reopen.id, '建置期間已再次暫停，請重新核對', 409)
        ensure(!db.one("SELECT 1 FROM settings WHERE k LIKE 'pending-retraction/%'"), '撤稿尚未同步')
        db.set('quarantine', 'checked')
      }
      db.set(cacheKey, folder + '/' + checksum)
      db.set('previous-site', retain)
      db.run("DELETE FROM settings WHERE k LIKE 'reader/%' AND substr(v,1,32) NOT IN (?,?)", folder, retain)
      rmSync(link, { force: true })
      symlinkSync(join('sites', folder), link, 'dir')
      renameSync(link, active)
      promoted = true
    })
  } finally {
    if (!promoted) {
      rmSync(link, { force: true })
      if (rebuild) rmSync(tmp, { recursive: true, force: true })
    }
  }
  // Retain the preceding generation for in-flight reads. Also sweep builds
  // interrupted by process exit, but never follow links or prune unknown paths.
  for (const entry of readdirSync(sites, { withFileTypes: true })) {
    if (
      entry.isDirectory() &&
      /^[a-f0-9]{32}$/.test(entry.name) &&
      entry.name !== folder &&
      entry.name !== retain
    )
      rmSync(join(sites, entry.name), { recursive: true, force: true })
  }
  return hash
}

type Job = { k: string; id: string; dest: string; message: string; tries: number }
const publicationKey = (r: Row) => 'pub/' + r.article + '/' + r.revision.root
const followKey = (r: Row) => 'follow/' + r.id + '/' + r.followUp + '/' + r.editor
const needsFollowUp = (r: Row, now: number) =>
  now >= r.followUp && ((r.status === 'Submitted' && !r.responded) || r.status === 'Delayed')
export function due(db: Store) {
  const now = db.clock()
  db.tx(() => {
    for (const r of db.papers()) {
      if (r.status === 'Scheduled' && r.scheduled <= now && !r.locked) {
        r.status = 'Publishing'
        r.version++
        r.updated = now
        db.save(r)
        db.record('system', r.id, 'publishing', r.status)
        db.enqueue(publicationKey(r), r.id, 'publish', '出版')
      }
      if (needsFollowUp(r, now)) {
        db.enqueue(followKey(r), r.id, r.editor, '請跟進審稿進度')
      }
      if (
        ['InReview', 'ChangesRequested', 'Revised'].includes(r.status) &&
        r.threads.some(
          (t) =>
            t.required &&
            !t.internal &&
            t.state === 'open' &&
            now - (t.unansweredSince ?? t.messages.at(-1)!.at) >= 24 * hour,
        )
      ) {
        const k = 'author/' + r.id + '/' + Math.floor(now / (24 * hour))
        if (!db.get(k)) {
          db.set(k, 'sent')
          r.inbox.unshift({ at: now, message: '尚有必要意見待回覆' })
          queueMail(db, r, '尚有必要意見待回覆')
          db.save(r)
        }
      }
    }
    ratingReminders(db)
    db.run('DELETE FROM login_codes WHERE expires<=?', now)
    db.run('DELETE FROM author_sessions WHERE expires<=?', now)
    db.run('DELETE FROM sessions WHERE expires<=?', now)
    db.run('DELETE FROM challenges WHERE expires<=?', now)
  })
}
function eligibleForRegistration(r: Row, draft: Row['revision']) {
  const status = eligibility(draft)
  return status === '可模擬評級' || (r.workflow === 'email' && (status === '捐給 TEM' || status === '待決'))
}
function deliver(db: Store, job: Job) {
  const { k, id, dest } = job
  const r = db.getPaper(id)?.row
  if (dest === 'publish') {
    if (!r || r.status !== 'Publishing' || k !== publicationKey(r)) return 'cancelled'
    const result = publishLocked(db, r)
    db.tx(() => {
      const latest = db.getPaper(id)?.row
      ensure(
        latest?.status === 'Publishing' && latest.version === r.version && publicationKey(latest) === k,
        '發行狀態已變更',
      )
      r.releases.push({
        consent: structuredClone(r.consent),
        number: r.revision.number,
        seq: r.revision.seq,
        root: r.revision.root,
        commit: result.hash,
        at: result.at,
        summary: r.correction,
      })
      if (r.releases.length === 1 && eligibleForRegistration(r, r.revision))
        db.enqueue(k + '/royalty', id, 'system/royalty', '核對稿費標題')
      r.status = 'Published'
      delete r.correctionThreads
      r.version++
      r.updated = db.clock()
      notify(db, r, r.workflow === 'email' ? '文章已出刊' : '文章已出刊，正式領款暫緩', false, 'publish')
      db.record('system', r.id, 'published', r.status)
      db.save(r)
      db.enqueue(k + '/site', id, 'site', '更新閱讀站')
      db.enqueue(k + '/mirror', id, 'mirror', '同步鏡像')
    })
  } else if (dest === 'system/royalty') {
    if (!r || r.status === 'Retracted' || r.royaltyTitle) return 'cancelled'
    const original = [...r.history, r.revision].find((v) => v.seq === r.releases[0]?.seq)
    ensure(original && original.root === r.releases[0].root, '首版稿件不符')
    if (!eligibleForRegistration(r, original)) return 'cancelled'
    let title
    try {
      title = royaltyTitle(original.title + ' by ' + original.byline + '-' + r.article.slice(0, 8)).title
    } catch {
      title = null
    }
    if (!title || db.royaltyTitleTaken(id, title)) {
      db.record('system', id, 'royaltyPending', r.status)
      notify(db, r, '稿費標題待核對，暫停模擬領款')
      db.save(r)
      return 'failed'
    }
    r.royaltyTitle = title
    db.save(r)
    if (r.workflow === 'email') startPayout(db, r, original.reward === '捐給 TEM')
  } else if (dest === 'retract') {
    if (!r || r.status !== 'Retracted') return 'cancelled'
    retract(db, r)
    db.enqueue(k + '/site', id, 'site', '移除已撤稿文章')
    db.enqueue(k + '/mirror', id, 'mirror', '同步撤稿')
  } else if (dest === 'site') {
    buildSiteLocked(db)
    if (k.startsWith('dictionary/')) db.enqueue(k + '/mirror', id, 'mirror', '同步詞典')
    if (k.startsWith('remove/')) db.run('DELETE FROM settings WHERE k=?', 'pending-retraction/' + id)
  } else if (dest === 'mirror') mirrorLocked(db)
  else if (
    !r ||
    !access(db.user(dest), r) ||
    (k.startsWith('rating/') &&
      (r.status !== 'Published' ||
        r.locked ||
        !db.one("SELECT 1 FROM payouts WHERE paper=? AND state='rating'", id))) ||
    (k.startsWith('review/') && !k.startsWith(reviewPrefix(r))) ||
    (k.startsWith('decision/') && !k.startsWith(['decision', r.status, r.id, ''].join('/'))) ||
    (k.startsWith(r.id + '/') && job.message === '已排入出版' && r.status !== 'Scheduled') ||
    (k.startsWith('follow/') && (!needsFollowUp(r, db.clock()) || k !== followKey(r) || dest !== r.editor))
  )
    return 'cancelled'
  return 'done'
}
export function work(db: Store, limit = 50) {
  ensure(db.get('restored') !== 'hold', '復原尚未核對')
  exclusive(
    db,
    () => {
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
          const complete = () => {
            const state = deliver(db, job)
            // Withdrawal may have cancelled a claimed reminder before this transaction.
            db.run("UPDATE outbox SET state=? WHERE k=? AND state='running'", state, job.k)
          }
          if (['publish', 'retract', 'site', 'mirror'].includes(job.dest)) complete()
          else db.tx(complete)
        } catch (e) {
          db.run(
            "UPDATE outbox SET state=?,tries=tries+1,due=? WHERE k=? AND state='running'",
            job.tries >= 4 ? 'failed' : 'pending',
            db.clock() + 1000 * 2 ** job.tries,
            job.k,
          )
          if (process.env.NODE_ENV === 'test') console.error(e)
        }
      }
    },
    () => {},
  )
}
