import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  copyFileSync,
  renameSync,
  readlinkSync,
  readdirSync,
  mkdirSync,
  rmSync,
  readFileSync,
  existsSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { staffReceipt } from '../apps/receipts.ts'
import { advanceRecipient, checkReceipt, recipientHead } from '../packages/recipients.ts'
import { PNG } from 'pngjs'
import { unzipSync } from 'fflate'
import { redeem } from '../packages/quota.ts'
import { publicIssuer, issue } from '../packages/issuer.ts'
import { Store, hour } from '../packages/store.ts'
import { staffAction, writerAction, overview, revision } from '../packages/editorial.ts'
import { keypair, sha, signed, checkRelease, pack, tree, included, zkCount } from '../packages/proofs.ts'
import {
  randomID,
  blank,
  canonical,
  policy,
  locate,
  releaseMessage,
  authorization,
  type Draft,
} from '../packages/shared.ts'
import { render, lint, checkLinks } from '../packages/render.ts'
import {
  verifyRestoredLibrary,
  buildSite,
  unquarantine,
  work,
  publish,
  mirror,
  due,
  here,
  git,
} from '../packages/publisher.ts'
import { recover, snapshot, resume, purge } from '../packages/recovery.ts'
import {
  inspect,
  list,
  trustMessage,
  authorHash,
  readerDigest,
  verifyPublication,
} from '../packages/archive.ts'
import {
  reconcileRegistration,
  simulate,
  simulationEvents,
  royaltyTitle,
  replay,
  type Event,
} from '../packages/royalty.ts'

delete process.env.TEM_MIRROR
delete process.env.TEM_REVIEWED_LEGACY_TIP

type Pair = ReturnType<typeof keypair>
async function fixture(t: test.TestContext) {
  mkdirSync('.local', { recursive: true })
  const tmp = mkdtempSync(resolve('.local', 'case-'))
  const dir = join(tmp, 'source')
  let now = Date.UTC(2026, 11, 12)
  const db = new Store(dir, () => now)
  t.after(() => {
    db.close()
    rmSync(tmp, { recursive: true, force: true })
  })
  for (const [name, role] of [
    ['editor', 'editor'],
    ['other', 'editor'],
    ['referee', 'reviewer'],
    ['newbie', 'reviewer'],
    ['keeper', 'admin'],
  ] as const)
    db.manage(name, role, 'local-test-only')
  const users = Object.fromEntries(db.staff().map((s) => [s.name, db.login(s.name, 'local-test-only')]))
  const author = keypair(),
    id = randomID()
  const row = () => db.getPaper(id)!.row
  const draft = {
    ...blank(),
    title: '測試稿',
    markdown: '# Test\n\nA statement.\n\n```rust\nfn test(){}\n```\n\n$$\nx^2\n$$',
    ai: '文法校正',
    explanation: 'PRIVATE_MARKER',
    reward: '領取',
  } as Draft
  function action(
    action: string,
    data: Record<string, unknown> = {},
    version = db.getPaper(id)?.row.version ?? 0,
  ) {
    return { id, action, data, version, op: randomID() }
  }
  function envelope(k: Pair, r: ReturnType<typeof action>) {
    const { nonce, expires } = db.challenge('author')
    return { request: r, nonce, ...signed(authorization(k.key, nonce, expires, r), k.privateKey) }
  }
  function run(who: string | Pair, op: string, data: Record<string, unknown> = {}) {
    const req = action(op, data)
    return typeof who === 'string' ? staffAction(db, users[who], req) : writerAction(db, envelope(who, req))
  }
  const grant = db.invite()
  const credit = await redeem(grant, publicIssuer(db), (request) => issue(db, request))
  const submit = (d = draft) => run(author, 'submit', { draft: d, invite: credit })
  const assign = () => run('editor', 'assign', { reviewers: ['referee'] })
  const approve = () => {
    run('referee', 'vote')
    run('editor', 'accept')
  }
  const consent = () =>
    run(author, 'consent', {
      policy,
      root: row().revision.root,
      rights: '本人擁有權利',
      permissions: ['動畫'],
    })
  const schedule = () => run('editor', 'schedule', { when: 0 })
  const ready = () => {
    submit()
    assign()
    approve()
    consent()
    schedule()
  }
  function tick(ms: number) {
    now += ms
    for (const u of Object.keys(users)) users[u] = db.token(u)
  }
  return {
    db,
    row,
    id,
    run,
    grant,
    credit,
    tmp,
    dir,
    draft,
    users,
    author,
    action,
    envelope,
    submit,
    assign,
    approve,
    consent,
    schedule,
    ready,
    tick,
  }
}

test('scope, challenge expiry, tamper, replays, quota, recovery, lock and staff revocation', async (t) => {
  const {
    db,
    row,
    users,
    author,
    run,
    action,
    envelope,
    draft,
    tick,
    assign,
    grant,
    credit: invite,
  } = await fixture(t)
  await assert.rejects(redeem(grant, publicIssuer(db), (request) => issue(db, request)))
  const body = action('submit', { draft, invite })
  const env = envelope(author, body)
  writerAction(db, env)
  assert.throws(() => writerAction(db, env), /失效/)
  assert.deepEqual(writerAction(db, envelope(author, body)), { ok: true, duplicate: true, id: body.id })
  assert.equal((run(author, 'read') as { submissionOp?: string }).submissionOp, body.op)
  assert.ok(!('submissionOp' in run('editor', 'read')))
  const b = keypair()
  assert.throws(() => writerAction(db, envelope(b, { ...body, id: randomID() })), /額度/)
  const prior = { ...draft, prior: true, source: 'synthetic' }
  const other = {
    ...body,
    id: randomID(),
    data: {
      invite: await redeem(db.invite(), publicIssuer(db), (request) => issue(db, request)),
      draft: prior,
    },
  }
  writerAction(db, envelope(b, other))
  assert.throws(() => writerAction(db, envelope(author, { ...other, action: 'read' })), /找不到/)
  assert.throws(() => run(b, 'read'), /找不到/)
  assert.throws(() => run('keeper', 'read'), /找不到/)
  const forged = envelope(author, action('read'))
  forged.request.action = 'withdraw'
  assert.throws(() => writerAction(db, forged), /證明/)
  const expired = envelope(author, action('read'))
  tick(90001)
  assert.throws(() => writerAction(db, expired), /失效/)
  run('keeper', 'lock', { locked: true })
  assert.throws(() => run(author, 'read'))
  run('keeper', 'lock', { locked: false })
  const replacement = keypair()
  run(
    author,
    'rotate',
    signed('tem-rotate-v1/' + body.id + '/' + row().version + '/' + author.key, replacement.privateKey),
  )
  assert.throws(() => run(author, 'read'))
  assert.ok(run(replacement, 'read'))
  assign()
  assert.ok(run('referee', 'read'))
  assert.throws(() => run('newbie', 'read'))
  run('editor', 'assign', { reviewers: ['newbie'] })
  assert.throws(() => run('referee', 'read'))
  run('keeper', 'staff', { ...db.staff().find((s) => s.name === 'newbie')!, active: false })
  assert.throws(() => db.session(users.newbie))
  assert.throws(() => run('editor', 'accept'))
})
test('editorial reminders require current access at delivery and on every dashboard read', async (t) => {
  const { db, id, submit, assign, run, users } = await fixture(t)
  submit()
  assign()
  run('editor', 'delay', { reason: '私有延遲說明', followUp: db.clock() + hour })
  work(db)
  const desk = (name: string) => overview(db, db.session(users[name]))
  assert.ok(desk('editor').notifications.some((n) => n.message.includes('私有延遲說明')))
  assign()
  run('editor', 'reject', { reason: '私有退稿說明' })
  run('keeper', 'staff', { ...db.staff().find((s) => s.name === 'editor')!, role: 'admin' })
  users.editor = db.login('editor', 'local-test-only')
  assert.throws(() => run('editor', 'read'), /找不到稿件/)
  assert.equal(desk('editor').rows[0].id, id)
  assert.deepEqual(desk('editor').notifications, [])
  work(db)
  assert.deepEqual(desk('editor').notifications, [])
  assert.ok(db.one("SELECT 1 FROM outbox WHERE dest='editor' AND state='cancelled' AND message LIKE '退稿%'"))
  assert.ok(desk('referee').notifications.some((n) => n.message.includes('私有退稿說明')))
})

test('an editor can remove the last reviewer without disabling the account or retaining votes', async (t) => {
  const { db, row, run, users, ready, id } = await fixture(t)
  ready()
  const remove = { reviewers: ['referee'] }
  assert.throws(() => run('other', 'unassign', remove))
  assert.throws(() => run('referee', 'unassign', remove))
  run('editor', 'unassign', remove)
  assert.equal(row().status, 'InReview')
  assert.equal(row().scheduled, 0)
  assert.equal(row().consent, undefined)
  assert.deepEqual(row().reviewers, [])
  assert.deepEqual(row().votes, [])
  assert.throws(() => run('referee', 'read'), /找不到稿件/)
  assert.throws(() => run('referee', 'vote'), /找不到稿件/)
  assert.throws(() => run('editor', 'accept'), /獨立審查/)
  assert.throws(() => run('editor', 'unassign', remove))
  assert.equal(overview(db, db.session(users.referee)).rows.length, 0)
  assert.ok(db.one("SELECT 1 FROM audit WHERE id=? AND actor='editor' AND action='unassign'", id))
  assert.match(row().inbox[0].message, /取消核准/)
  run('editor', 'assign', { reviewers: ['referee', 'newbie'] })
  run('referee', 'vote')
  run('newbie', 'vote')
  run('editor', 'unassign', remove)
  assert.deepEqual(row().votes, ['newbie'])
  run('editor', 'unassign', { reviewers: ['newbie'] })
  assert.throws(() => run('editor', 'accept'), /獨立審查/)
  run('editor', 'assign', remove)
  assert.throws(() => run('editor', 'accept'), /獨立審查/)
  run('referee', 'vote')
  run('editor', 'accept')
})

test('required feedback needs a new author answer before each resolution', async (t) => {
  const { row, run, submit, assign, author, draft } = await fixture(t)
  submit()
  assign()
  const comment = { body: '請說明', required: true, internal: false, anchor: null }
  run('referee', 'comment', comment)
  const thread = row().threads[0].id
  run('editor', 'return')
  assert.throws(() => run('referee', 'resolve', { thread }), /作者回覆/)
  assert.throws(() => run(author, 'revise', { seq: 1, draft }), /逐項回覆/)
  run(author, 'reply', { thread, body: '第一次回答' })
  run('referee', 'resolve', { thread })
  run('referee', 'reopen', { thread })
  assert.throws(() => run('referee', 'resolve', { thread }), /作者回覆/)
  run(author, 'reply', { thread, body: '第二次回答' })
  run('referee', 'resolve', { thread })
  for (const internal of [true, false]) {
    run('referee', 'comment', { ...comment, internal, required: false })
    run('referee', 'resolve', { thread: row().threads.at(-1)!.id })
  }
  run(author, 'revise', { seq: 1, draft })
  assert.deepEqual(
    row().threads[0].messages.map((m) => m.who),
    ['referee', 'author', 'author'],
  )
})

test('technical review, internal discussions, delayed reminders and stale writer', async (t) => {
  const { db, row, run, draft, author, action, envelope, submit, assign, tick, users } = await fixture(t)
  submit()
  tick(71 * hour)
  work(db)
  const reminders = () =>
    overview(db, db.session(users.editor)).notifications.filter((n) => n.message.includes('跟進'))
  assert.equal(reminders().length, 0)
  tick(hour)
  work(db)
  work(db)
  assert.equal(reminders().length, 1)
  run('editor', 'delay', { reason: '尚待確認', followUp: db.clock() + hour })
  assign()
  run('referee', 'comment', { body: 'hidden', required: false, internal: true, anchor: null })
  assert.doesNotMatch(JSON.stringify(run(author, 'read')), /hidden|referee/)
  assert.throws(() => run('editor', 'return'))
  const anchor = { exact: 'statement', prefix: 'A ', suffix: '.', start: 7, end: 16 }
  run('referee', 'comment', { body: '給出依據', required: true, internal: false, anchor })
  const thread = row().threads.at(-1)!.id
  run('editor', 'return')
  tick(24 * hour)
  work(db)
  work(db)
  assert.equal(row().inbox.filter((n) => n.message.includes('尚有')).length, 1)
  assert.throws(() => run(author, 'revise', { draft, seq: 1 }))
  run(author, 'reply', { thread, body: '已處理' })
  assert.equal(row().threads.at(-1)!.state, 'answered')
  const v = action('revise', { draft: { ...draft, markdown: 'A statement. A statement.' }, seq: 1 })
  writerAction(db, envelope(author, v))
  assert.throws(() => writerAction(db, envelope(author, { ...v, op: randomID() })), /更新/)
  assert.equal(row().threads.at(-1)!.needsAnchor, true)
  assert.equal(row().threads.at(-1)!.currentAnchor, null)
  assert.equal(row().history[0].markdown, draft.markdown + '\n')
  assign()
  assert.throws(() => run('referee', 'vote'))
  assert.throws(() => run(author, 'resolve', { thread }))
  run('referee', 'resolve', { thread })
  run('referee', 'vote')
  run('editor', 'accept')
  assert.throws(() => run('editor', 'schedule', { when: 0 }))
  run('editor', 'cancel')
  assert.equal(row().votes.length, 0)
  assert.equal(locate('abc A statement.', anchor)?.start, 6)
  assert.equal(locate('abc', anchor), null)
})
function checkOfflineArchive(out: string) {
  const offline = unzipSync(readFileSync(join(out, 'offline.zip')))
  assert.ok(offline['source.zip'] && !offline['offline.zip'])
  const checksums = Buffer.from(offline['checksums.txt']).toString('utf8')
  const names = Object.keys(offline)
    .filter((f) => f !== 'checksums.txt')
    .sort()
  assert.equal(checksums, names.map((f) => sha(Buffer.from(offline[f])) + '  ' + f + '\n').join(''))
  assert.ok(names.includes('index.html'))
  for (const file of names.filter((f) => f.endsWith('index.html'))) {
    const html = Buffer.from(offline[file]).toString('utf8')
    assert.doesNotMatch(html, /download href="[^"]*offline\.zip"/)
    assert.match(html, /download href="[^"]*source\.zip"/)
    assert.match(readFileSync(join(out, file), 'utf8'), /download href="[^"]*offline\.zip"/)
  }
}

test('publication retries verify the pinned edition even when the working copy masks damage', async (t) => {
  const { db, tmp, row, draft, submit, assign, approve, consent, schedule, tick } = await fixture(t)
  const data = PNG.sync.write(new PNG({ width: 1, height: 1 })).toString('base64')
  const image = { data, name: 'image-1.png', rights: 'CC0' as const, credit: '作者' }
  submit({ ...draft, markdown: '![圖](assets/image-1.png)', assets: [image] })
  assign()
  approve()
  consent()
  schedule()
  due(db)
  const first = publish(db, row())
  const library = here(db)
  const clean = join(tmp, 'verified')
  git(tmp, 'clone', '--quiet', library, clean)
  const edition = join(library, 'articles', row().article, 'v1')
  for (const file of ['article.md', 'assets/image-1.png', 'signatures.json']) {
    if (file === 'assets/image-1.png') rmSync(join(edition, file))
    else writeFileSync(join(edition, file), 'damaged')
    git(library, 'add', '--all', '--', 'articles')
    commitTestCatalog(db)
    git(library, 'restore', '--source', first.hash, '--', 'articles')
    assert.equal(inspect(library, new Set([db.get('public')!])).editions.length, 1)
    assert.throws(() => publish(db, row()))
  }
  work(db)
  assert.equal(row().status, 'Publishing')
  assert.deepEqual(row().releases, [])
  assert.equal(db.all("SELECT * FROM outbox WHERE dest IN ('system/royalty','site','mirror')").length, 0)
  renameSync(library, join(tmp, 'damaged'))
  renameSync(clean, library)
  tick(1100)
  work(db)
  assert.equal(row().status, 'Published')
  assert.deepEqual(
    row().releases.map((r) => r.commit),
    [first.hash],
  )
  assert.ok(row().royaltyTitle)
})

test('authorized release recovers Git write, independent build, consent, correction, retraction and old jobs', async (t) => {
  const { db, dir, tmp, row, run, author, draft, submit, assign, approve, schedule, consent, tick } =
    await fixture(t)
  buildSite(db)
  const data = PNG.sync.write(new PNG({ width: 1, height: 1 })).toString('base64')
  const image = { data, name: 'image-1.png', rights: 'CC0' as const, credit: '作者' }
  submit({ ...draft, markdown: draft.markdown + '\n![圖](assets/image-1.png)', assets: [image] })
  assign()
  run('editor', 'comment', { internal: true, required: false, body: 'NEVER_EXPORT', anchor: null })
  approve()
  const signer = keypair(),
    message = releaseMessage(row().article, row().revision, 'author')
  run(author, 'consent', {
    policy,
    root: row().revision.root,
    permissions: ['動畫'],
    rights: '本人擁有權利',
    signature: signed(message, signer.privateKey),
  })
  schedule()
  due(db)
  assert.throws(() => run(author, 'withdraw'))
  tick(23 * hour) // Dec 12 23:00 UTC is Dec 13 07:00 in Taipei.
  const first = publish(db, row())
  // A separate catalog change can land after Git commit but before the release is saved.
  db.run(
    'INSERT INTO terms(value,approved) VALUES(?,1)',
    canonical({ from: 'leaf', to: '葉節點', context: '樹', language: 'zh-TW', exceptions: [], aliases: [] }),
  )
  assert.notEqual(buildSite(db), first.hash)
  work(db)
  assert.equal(row().status, 'Published')
  assert.equal(row().releases[0].commit, first.hash)
  assert.equal(db.all('SELECT * FROM outbox WHERE tries>0').length, 0)
  const trusted = new Set([db.get('public')!])
  const { editions, batch } = inspect(here(db), trusted)
  assert.equal(batch!.root.length, 64)
  assert.equal(editions.length, 1)
  const proofPath = join(here(db), editions[0].path, 'signatures.json')
  const proofs = JSON.parse(readFileSync(proofPath, 'utf8'))
  writeFileSync(proofPath, canonical({ publisher: proofs.publisher }))
  assert.throws(() => inspect(here(db), trusted), /作者簽章/)
  const replacement = signed(message, keypair().privateKey)
  assert.ok(checkRelease(row().article, row().revision, replacement, 'author', new Set([replacement.key])))
  writeFileSync(proofPath, canonical({ ...proofs, author: replacement }))
  assert.throws(() => inspect(here(db), trusted), /作者簽章/)
  writeFileSync(proofPath, canonical(proofs))
  const original = join(here(db), editions[0].path, 'article.md')
  writeFileSync(original, 'changed')
  assert.throws(() => inspect(here(db), trusted))
  writeFileSync(original, editions[0].draft.markdown)
  assert.throws(() => inspect(here(db), new Set()))
  const clone = join(tmp, 'fork'),
    out = join(tmp, 'offline')
  const latest = readFileSync(join(dir, 'mirror', 'LATEST'), 'utf8')
  git(tmp, 'clone', '--quiet', join(dir, 'mirror', latest + '.bundle'), clone)
  execFileSync(process.execPath, ['reader/rebuild.mjs', ...trusted, out], { cwd: clone })
  const page = join('read', row().article, 'index.html')
  const html = readFileSync(join(out, page), 'utf8')
  assert.match(html, /2026-12-13/)
  assert.match(readFileSync(join(out, 'feed.xml'), 'utf8'), /12 Dec 2026 23:00:00 GMT/)
  assert.match(html, /katex/)
  assert.match(html, /shiki/)
  assert.match(html, /image-1.png/)
  const key = db.get('public')!
  const article = row().article
  const proof = JSON.parse(
    execFileSync(
      process.execPath,
      ['--permission', '--allow-fs-read=' + out, resolve('dist/reader/verify.mjs'), out, key, article, '1'],
      {
        cwd: tmp,
        encoding: 'utf8',
      },
    ),
  )
  assert.equal(proof.root, row().releases[0].root)
  assert.equal(proof.author, signer.key)
  assert.equal(proof.batch.root, batch!.root)
  assert.ok(html.includes(proof.archive.snapshot))
  assert.match(html, /附有作者簽章/)
  const reference = () => ({ dir: here(db), snapshot: inspect(here(db), trusted).snapshot })
  const compare = () => verifyPublication(out, key, article, 1, reference()).comparison
  checkOfflineArchive(out)
  const imagePath = join(out, editions[0].path, 'assets/image-1.png')
  writeFileSync(imagePath, 'changed')
  assert.throws(() => verifyPublication(out, key, article, 1))
  writeFileSync(imagePath, Buffer.from(data, 'base64'))
  const privates = [row().id, author.key, draft.explanation, 'NEVER_EXPORT']
  for (const file of list(out).filter((f) => /\.(json|html|md|txt)$/.test(f))) {
    const s = readFileSync(join(out, file), 'utf8')
    for (const p of privates) assert.ok(!s.includes(p), file)
  }
  assert.throws(() => run('editor', 'adapt', { kind: '音訊' }))
  run('editor', 'adapt', { kind: '動畫' })
  run(author, 'revokeMedia', { kind: '動畫' })
  assert.throws(() =>
    run('editor', 'approveMedia', { kind: '動畫', job: row().adaptations[0].id, rights: true }),
  )
  const title = row().royaltyTitle
  run('editor', 'correct', { summary: '附上更正' })
  const thread = row().threads.at(-1)!.id
  run(author, 'reply', { thread, body: '已改' })
  run(author, 'revise', { seq: 1, draft: { ...draft, title: '更正標題' } })
  assign()
  run('referee', 'resolve', { thread })
  approve()
  consent()
  schedule()
  // The first worker committed its release but crashed before acknowledging the job.
  const expired = 'pub/' + row().article + '/' + row().releases[0].root
  db.run("UPDATE outbox SET state='running',until_at=0 WHERE k=?", expired)
  work(db)
  assert.equal(db.one<{ state: string }>('SELECT state FROM outbox WHERE k=?', expired)?.state, 'cancelled')
  assert.equal(row().releases.length, 2)
  assert.equal(row().correctionThreads, undefined)
  assert.match(readFileSync(join(dir, 'site', 'search.json'), 'utf8'), /更正標題/)
  assert.equal(readFileSync(join(dir, 'mirror', 'LATEST'), 'utf8'), row().releases[1].commit)
  assert.equal(row().royaltyTitle, title)
  assert.equal(row().revision.previous, row().releases[0].root)
  assert.equal(compare()?.status, 'superseded')
  const corrected = verifyPublication(resolve(dir, readlinkSync(join(dir, 'site'))), key, article, 2)
  assert.equal(corrected.previous, proof.root)
  assert.equal(corrected.author, null)
  const safe = join(tmp, 'newer')
  renameSync(here(db), safe)
  renameSync(clone, here(db))
  assert.throws(() => buildSite(db), /發行紀錄/)
  renameSync(here(db), clone)
  renameSync(safe, here(db))
  run('editor', 'retract', { reason: '測試撤稿' })
  assert.throws(() => mirror(db), /撤稿/)
  work(db)
  db.enqueue('stale', row().id, 'site', 'old')
  work(db)
  assert.match(readFileSync(join(dir, 'site', page), 'utf8'), /已撤稿.*2026-12-13/)
  checkOfflineArchive(join(dir, 'site'))
  assert.equal(inspect(here(db), trusted).editions.length, 0)
  assert.equal(compare()?.status, 'retracted')
  assert.ok(readFileSync(join(dir, 'site', page), 'utf8').includes(reference().snapshot))
  assert.throws(() =>
    verifyPublication(out, key, article, 1, { dir: here(db), snapshot: corrected.archive.snapshot }),
  )
  assert.equal(readFileSync(join(dir, 'site', 'search.json'), 'utf8').includes('更正標題'), false)
})
test('backups require the checked out main branch even with a valid signed catalog', async (t) => {
  const { db, tmp } = await fixture(t)
  const tip = buildSite(db)
  const dir = here(db)
  const path = join(tmp, 'wrong-branch')
  const reject = async () => {
    assert.equal(git(dir, 'status', '--porcelain'), '')
    await assert.rejects(snapshot(db, path, 'test only recovery secret'), /分支/)
    assert.ok(!existsSync(path) && !existsSync(path + '.checkpoint'))
  }
  git(dir, 'switch', '-q', '-c', 'alternate')
  commitTestCatalog(db)
  assert.notEqual(git(dir, 'rev-parse', 'HEAD'), tip)
  await reject()
  git(dir, 'switch', '--detach', '-q', tip)
  await reject()
  // Change HEAD during the asynchronous SQLite copy. The bundle's actual
  // advertised refs must still agree with the checkpoint captured above.
  git(dir, 'switch', '-q', 'main')
  const pending = snapshot(db, path, 'test only recovery secret')
  git(dir, 'switch', '-q', 'alternate')
  await assert.rejects(pending, /套件版本不符/)
  assert.ok(!existsSync(path) && !existsSync(path + '.checkpoint'))
})

test('a new or repeated emergency hold invalidates an in-flight backup', async (t) => {
  const { db, tmp, dir } = await fixture(t)
  buildSite(db)
  const operator = new Store(dir, db.clock)
  t.after(() => operator.close())
  const path = join(tmp, 'held.tem')
  const pass = 'test only recovery secret'
  const all = db.all.bind(db)
  for (const initial of [undefined, 'hold']) {
    assert.equal(db.get('quarantine'), initial)
    const id = randomID()
    // Stop the site from a second connection during the final checkpoint,
    // after the SQLite copy and its Git bundle have been created.
    db.all = (sql, ...args) => {
      if (
        sql.includes('FROM staff ORDER BY name') &&
        readdirSync(dir).some((name) => name.startsWith('backup-') && existsSync(join(dir, name, 'history')))
      ) {
        db.all = all
        operator.tx(() => {
          operator.set('quarantine', 'hold')
          operator.set('quarantine-id', id)
        })
      }
      return all(sql, ...args)
    }
    await assert.rejects(snapshot(db, path, pass), /資料異動/)
    assert.equal(db.get('quarantine-id'), id)
    assert.ok(!existsSync(path) && !existsSync(path + '.checkpoint'))
  }
  const tx = db.tx.bind(db)
  db.tx = <T>(fn: () => T) => {
    db.tx = tx
    assert.ok(existsSync(path))
    operator.set('quarantine-id', randomID())
    return tx(fn)
  }
  await assert.rejects(snapshot(db, path, pass), /資料異動/)
  assert.ok(!existsSync(path) && !existsSync(path + '.checkpoint'))
  await snapshot(db, path, pass)
  const target = join(tmp, 'restored')
  recover(target, path, path + '.checkpoint', pass)
  const restored = new Store(target, db.clock)
  t.after(() => restored.close())
  resume(restored)
  assert.equal(restored.get('quarantine'), 'hold')
  assert.equal(restored.get('quarantine-id'), db.get('quarantine-id'))
})

test('each restored installation reconciles its mirror even when the same tip was delivered', async (t) => {
  const { db, tmp, ready } = await fixture(t)
  ready()
  work(db)
  const tip = git(here(db), 'rev-parse', 'HEAD')
  const pass = 'test only recovery secret'
  let source = db
  for (const n of [1, 2]) {
    const path = join(tmp, 'backup-' + n)
    const target = join(tmp, 'recovered-' + n)
    await snapshot(source, path, pass)
    recover(target, path, path + '.checkpoint', pass)
    const restored = new Store(target, db.clock)
    t.after(() => restored.close())
    assert.equal(git(here(restored), 'symbolic-ref', 'HEAD'), 'refs/heads/main')
    assert.ok(!existsSync(join(target, 'mirror/LATEST')))
    resume(restored)
    assert.throws(() => resume(restored))
    assert.equal(restored.all("SELECT * FROM outbox WHERE dest='mirror' AND state='pending'").length, 1)
    work(restored)
    assert.equal(readFileSync(join(target, 'mirror/LATEST'), 'utf8'), tip)
    const refs = git(here(restored), 'bundle', 'list-heads', join(target, 'mirror', tip + '.bundle'))
    assert.deepEqual(refs.split('\n').sort(), [tip + ' HEAD', tip + ' refs/heads/main'])
    source = restored
  }
})

test('encrypted independent recovery holds sessions and refuses tampering, rollback and overwrite', async (t) => {
  const { db, tmp, submit, users, row, assign } = await fixture(t)
  buildSite(db)
  submit()
  const path = join(tmp, 'snapshot'),
    target = join(tmp, 'restored')
  const pass = 'test only recovery secret'
  await snapshot(db, path, pass)
  assign()
  await snapshot(db, path + '2', pass)
  assert.throws(() => recover(target, path, path + '2.checkpoint', pass))
  assert.throws(() => recover(target, path, path + '.checkpoint', 'bad'))
  recover(target, path + '2', path + '2.checkpoint', pass)
  assert.throws(() => recover(target, path, path + '.checkpoint', pass))
  const d = new Store(target)
  assert.throws(() => work(d))
  assert.throws(() => d.session(users.editor))
  assert.equal(d.getPaper(row().id)!.row.status, 'InReview')
  resume(d)
  work(d)
  const restored = d.getPaper(row().id)!.row
  staffAction(d, d.login('referee', 'local-test-only'), {
    id: restored.id,
    action: 'vote',
    data: {},
    version: restored.version,
    op: randomID(),
  })
  assert.equal(d.getPaper(row().id)!.row.votes.length, 1)
  d.close()
  const bytes = readFileSync(path)
  bytes[60] ^= 1
  writeFileSync(path, bytes)
  assert.throws(() => recover(target + '2', path, path + '.checkpoint', pass))
})
test('purge checks the retention cutoff after acquiring the deletion lock', async (t) => {
  const { db, dir, submit, run, author, tick, users, action, id } = await fixture(t)
  submit()
  run(author, 'withdraw')
  tick(3 * 24 * hour)
  assert.equal(purge(db, 2).candidates, 1)
  const operator = new Store(dir, db.clock)
  t.after(() => operator.close())
  const tx = db.tx.bind(db)
  db.tx = <T>(fn: () => T) => {
    db.tx = tx
    staffAction(operator, users.keeper, action('lock', { locked: true }))
    return tx(fn)
  }
  assert.deepEqual(purge(db, 2, true), { candidates: 0, applied: true })
  assert.equal(db.getPaper(id)?.row.updated, db.clock())
  assert.ok(db.one("SELECT 1 FROM audit WHERE action='lock' AND id=?", id))
  assert.ok(!db.one('SELECT 1 FROM old_keys WHERE digest=?', sha(author.key)))
  tick(3 * 24 * hour)
  assert.equal(purge(db, 2, true).candidates, 1)
  assert.equal(db.getPaper(id), undefined)
})

test('publishing, review and wallet simulation have separate lifetimes', async (t) => {
  const { db, submit, assign, run, author, row, tick } = await fixture(t)
  submit()
  assign()
  run('editor', 'reject', { reason: '離題' })
  assert.throws(() => run(author, 'withdraw'))
  tick(3 * 24 * hour)
  assert.equal(purge(db, 2).candidates, 1)
  assert.equal(row().status, 'Rejected')
  purge(db, 2, true)
  assert.equal(db.papers().length, 0)
})
test('v2 projection normalizes title, includes two votes, truncates, handles reorg and gaps', () => {
  const title = 'Proof by Anonymous'
  assert.equal(royaltyTitle(' Proof   by\u200a Anonymous\u200b ').id, royaltyTitle(title).id)
  assert.equal(simulate(title, 'mail', [20], false).status, '評級中')
  assert.throws(() => simulate(title, 'mail', [20], true))
  assert.equal(simulate(title, 'admin', [20, 80], true).units, '50000000')
  assert.equal(simulate(title, 'mail', [20, 80, 40], true).units, '46666666')
  const base = {
    title,
    network: 'local',
    contract: 'fixture-v2',
    tx: 'x',
    hash: 'h',
    block: 1,
    order: 0,
  } as const
  const register: Event = { ...base, type: 'register', route: 'admin', index: 0, recipient: 'wallet:A' }
  const review: Event = { ...base, type: 'review', level: 40, index: 1, nullifier: 'foo' }
  const map = new Map([[1, 'h']])
  assert.equal(replay([register, review, review], map)[0].count, 1)
  const reordered = Object.fromEntries(Object.entries(review).reverse()) as Event
  assert.equal(replay([register, review, reordered], map)[0].count, 1)
  assert.throws(() => replay([register, review, { ...review, level: 60 }], map), /衝突/)
  assert.throws(() => replay([register, review, { ...review, index: 2 }], map))
  assert.throws(() => replay([register, { ...register, index: 1 }], map))
  assert.throws(() => replay([review], map))
  assert.throws(() => replay([register], new Map()))
  const claim: Event = {
    ...base,
    type: 'claim',
    block: 3,
    hash: 'last',
    index: 3,
    recipient: 'wallet:A',
    amount: '40000000',
  }
  const events: Event[] = [claim, register, review, { ...review, index: 2, nullifier: 'second' }]
  const blocks = new Map([
    [1, 'h'],
    [3, 'last'],
  ])
  assert.throws(() => replay(events, blocks), /區塊缺漏/)
  blocks.set(2, 'empty')
  assert.equal(replay(events, blocks)[0].status, '模擬已領')
  assert.throws(() => replay([{ ...register, block: 1.5 }], new Map([[1.5, 'h']])), /區塊缺漏/)
  assert.throws(() => replay([register, { ...claim, block: Number.MAX_SAFE_INTEGER }], blocks), /區塊缺漏/)
  assert.equal(replay([register, { ...review, hash: 'orphan' }], map)[0].count, 0)
  assert.throws(() =>
    replay(
      [register, { ...base, type: 'update', previous: 'wallet:B', recipient: 'wallet:C', index: 1 }],
      map,
    ),
  )
  assert.equal(
    replay(
      [
        register,
        { ...base, type: 'update', previous: 'wallet:A', recipient: 'wallet:C', index: 1 },
        { ...base, type: 'revoke', index: 2 },
      ],
      map,
    )[0].status,
    '已撤銷',
  )
})
test('hash fixture, role separation, key revocation, Merkle inclusion, counting', () => {
  const d = { ...blank(), title: 'TEM', markdown: '# TEM\r\n' }
  const { root } = pack('sample-01', d, 1, null)
  assert.equal(root, '32afa09acae7fe61b1f4eb8908204f3446e3391f0797c487deb3ba076be7a721')
  const r = revision(d, 1, 'sample-01', 1, null, 1)
  const k = keypair(),
    s = signed(releaseMessage('sample-01', r, 'author'), k.privateKey)
  assert.ok(checkRelease('sample-01', r, s, 'author', new Set([k.key])))
  assert.ok(!checkRelease('sample-01', r, s, 'publisher', new Set([k.key])))
  assert.ok(!checkRelease('sample-01', r, s, 'author', new Set()))
  for (const n of [1, 2, 3, 5, 7]) {
    const roots = Array.from({ length: n }, (_, i) => sha(String(i)))
    const batch = tree(roots)
    roots.forEach((v, i) => {
      assert.ok(included(v, i, batch, batch.paths[i]))
      assert.ok(!included(sha('wrong'), i, batch, batch.paths[i]))
    })
  }
  for (const n of [99, 100, 101]) assert.equal(zkCount('zk'.repeat(n) + 'ZK'), n)
})
test('safe rendering and editorial dictionary updates including rollback', async (t) => {
  const { db, run, submit, author, draft } = await fixture(t)
  assert.doesNotMatch(
    render({ ...draft, markdown: '<script>alert(1)</script> ![photo](https://example.org/x.png)' }).html,
    /<script|<img/,
  )
  assert.throws(() => submit({ ...draft, markdown: '![missing](assets/lost.png)' }))
  const output = render({
    ...draft,
    markdown:
      '[a](#passage-1) [b](#missing) [c](https://example.org/missing) [d](https://example.org/unknown)',
  })
  assert.deepEqual(
    checkLinks(output, { 'https://example.org/missing': 404 }).map((l) => l.state),
    ['有效', '失效', '失效', '未驗證'],
  )
  submit()
  const term = {
    from: 'smart contract',
    to: '智慧合約',
    context: '常用',
    language: 'zh-TW',
    aliases: [],
    exceptions: [],
  }
  run(author, 'term', term)
  assert.equal(db.terms().length, 0)
  run('editor', 'termApproval', { version: 1 })
  const v = {
    ...draft,
    markdown:
      'smart contract\n\n> smart contract\n\n`smart contract`\n\n[smart contract](https://example.org)',
  }
  assert.equal(lint(v, db.terms()).filter((w) => w.rule.startsWith('用詞')).length, 1)
  run('editor', 'termRevert', { version: 1 })
  assert.equal(db.terms().length, 0)
})

test('two blind credits, scheduled publication, independent prior work, and separate simulated payments', async (t) => {
  const { db, row, grant, credit, author, id, action, run, envelope, users, draft, ready, tick, dir } =
    await fixture(t)
  const b = keypair(),
    second = randomID()
  const secondCredit = await redeem(db.invite(), publicIssuer(db), (request) => issue(db, request))
  assert.notEqual(credit.message, secondCredit.message)
  const fake = { ...credit, proof: secondCredit.proof }
  assert.throws(() => run(author, 'submit', { draft, invite: fake }), /額度/)
  const prior = {
    ...draft,
    title: '另一篇文章',
    prior: true,
    source: 'SYNTHETIC_ORIGIN',
    markdown: '## 段落\n\n既刊文章測試',
  }
  function other(actor: string | Pair, op: string, data: Record<string, unknown> = {}) {
    const req = { ...action(op, data, db.getPaper(second)?.row.version ?? 0), id: second }
    return typeof actor === 'string'
      ? staffAction(db, users[actor], req)
      : writerAction(db, envelope(actor, req))
  }
  other(b, 'submit', { draft: prior, invite: secondCredit })
  assert.throws(() => other(author, 'read'))
  other('editor', 'assign', { reviewers: ['referee'] })
  other('referee', 'vote')
  other('editor', 'accept')
  other(b, 'consent', {
    root: db.getPaper(second)?.row.revision.root,
    policy,
    permissions: [],
    rights: '本人擁有權利',
  })
  other('editor', 'schedule', { when: db.clock() + hour })
  ready()
  work(db)
  assert.equal(row().status, 'Published')
  assert.equal(db.getPaper(second)?.row.status, 'Scheduled')
  tick(hour)
  work(db)
  assert.equal(db.getPaper(second)?.row.status, 'Published')
  const simulation = { route: 'admin', levels: [20, 40, 60], claim: true }
  assert.throws(() => other('editor', 'simulation', simulation), /資格/)
  assert.throws(() => run('editor', 'simulation', simulation), /地址/)
  const address = 'wallet:' + randomID()
  run(author, 'recipient', { address, previous: null })
  assert.throws(() => run('editor', 'recipient', { address: 'wallet:' + randomID(), previous: address }))
  const replacement = 'wallet:' + randomID()
  run(author, 'recipient', { address: replacement, previous: address })
  const published = row()
  assert.equal(published.fixtureRecipient, replacement)
  const title = published.royaltyTitle!
  const approval = { title, route: 'admin', recipients: [address, replacement] } as const
  const blocks = new Map([[1, 'x']])
  const history = (to: string) => simulationEvents(title, 'admin', simulation.levels, true, [address, to])
  const verified = reconcileRegistration(history(replacement), blocks, approval)
  assert.equal(verified.units, '40000000')
  const substituted = history('wallet:' + randomID())
  assert.equal(replay(substituted, blocks)[0].units, verified.units)
  assert.throws(() => reconcileRegistration(substituted, blocks, approval), /未經確認/)
  const request = action('simulation', simulation)
  const receipt = staffAction(db, users.editor, request)
  assert.ok(staffReceipt(request, receipt, published))
  assert.deepEqual(receipt, { ...verified, paperVersion: published.version, ok: true, id, op: request.op })
  assert.equal(
    (run('editor', 'simulation', { ...simulation, route: 'mail', claim: false }) as { status: string })
      .status,
    '模擬可領',
  )
  run('keeper', 'transfer', { to: 'other' })
  run('other', 'simulation', simulation)
  assert.equal(
    db.one<{ actor: string }>(
      "SELECT actor FROM audit WHERE action='simulate' AND id=? ORDER BY seq DESC LIMIT 1",
      id,
    )?.actor,
    'other',
  )
  const { editions, batch } = inspect(here(db), new Set([db.get('public')!]))
  assert.equal(editions.length, 2)
  for (const [i, leaf] of batch!.leaves.entries()) assert.ok(included(leaf, i, batch!, batch!.paths[i]))
  const index = readFileSync(join(dir, 'site', 'search.json'), 'utf8')
  for (const secret of [
    id,
    second,
    author.key,
    b.key,
    address,
    grant,
    credit.message,
    credit.proof,
    'SYNTHETIC_ORIGIN',
    'PRIVATE_MARKER',
  ])
    assert.ok(!index.includes(secret))
  const saved = JSON.stringify(db.all('SELECT * FROM papers'))
  assert.ok(!saved.includes(credit.message) && !saved.includes(grant))
  assert.equal(db.all('SELECT * FROM spent').length, 2)
})
test('signed recipient changes keep previous addresses reserved for their own article', async (t) => {
  const { db, author, ready, draft, run, row, action, users, envelope, tmp } = await fixture(t)
  ready()
  const second = randomID()
  const writer = keypair()
  const other = (who: string | Pair, op: string, data: Record<string, unknown> = {}) => {
    const req = { ...action(op, data, db.getPaper(second)?.row.version ?? 0), id: second }
    return typeof who === 'string' ? staffAction(db, users[who], req) : writerAction(db, envelope(who, req))
  }
  const invite = await redeem(db.invite(), publicIssuer(db), (request) => issue(db, request))
  other(writer, 'submit', { draft: { ...draft, title: '另一份新稿' }, invite })
  other('editor', 'assign', { reviewers: ['referee'] })
  other('referee', 'vote')
  other('editor', 'accept')
  other(writer, 'consent', {
    root: db.getPaper(second)!.row.revision.root,
    policy,
    permissions: [],
    rights: '本人擁有權利',
  })
  other('editor', 'schedule', { when: 0 })
  work(db)
  const first = 'wallet:' + randomID()
  const next = 'wallet:' + randomID()
  const claim = (address: string) => other(writer, 'recipient', { address, previous: null })
  const { article, royaltyTitle: title } = row()
  const registration = action('recipient', { address: first, previous: null })
  writerAction(db, envelope(author, registration))
  const initial = advanceRecipient(article, title!, first)
  assert.deepEqual(row().recipientHead, recipientHead(initial))
  assert.deepEqual(writerAction(db, envelope(author, registration)), {
    ok: true,
    duplicate: true,
    id: row().id,
  })
  assert.deepEqual(row().recipientHead, recipientHead(initial))
  assert.throws(() => claim(first), /更新/)
  run(author, 'recipient', { address: next, previous: first })
  const local = advanceRecipient(article, title!, next, initial)
  assert.deepEqual(checkReceipt(row(), local), local)
  assert.equal('recipientHead' in run('editor', 'read'), false)
  assert.equal('recipientHead' in run('referee', 'read'), false)
  assert.ok(!JSON.stringify(row()).includes(first))
  assert.ok(!JSON.stringify(overview(db, db.user('keeper')!)).includes(local.digest))
  assert.ok(!JSON.stringify(db.all('SELECT * FROM outbox')).includes(local.digest))
  assert.throws(() => run(author, 'recipient', { address: first, previous: first }), /更新/)
  assert.deepEqual(checkReceipt(row(), local), local)
  assert.throws(() => claim(first), /更新/)
  assert.throws(() => claim(next), /更新/)
  assert.equal(db.getPaper(second)!.row.fixtureRecipient, undefined)
  assert.ok(!JSON.stringify(db.all('SELECT * FROM settings')).includes(first))
  const pass = 'test only recovery secret'
  const path = join(tmp, 'reserved')
  await snapshot(db, path, pass)
  const target = join(tmp, 'restored')
  recover(target, path, path + '.checkpoint', pass)
  const restored = new Store(target, db.clock)
  try {
    resume(restored)
    const recovered = restored.getPaper(row().id)!.row
    assert.deepEqual(checkReceipt(recovered, local), local)
    assert.equal(checkReceipt(recovered, initial), undefined)
    const request = {
      ...action('recipient', { address: first, previous: null }, restored.getPaper(second)!.row.version),
      id: second,
    }
    const { nonce, expires } = restored.challenge('author')
    const proof = signed(authorization(writer.key, nonce, expires, request), writer.privateKey)
    assert.throws(() => writerAction(restored, { request, nonce, ...proof }), /更新/)
  } finally {
    restored.close()
  }
  // Simulate an existing installation whose active address predates the
  // reservation ledger. Replacing it must still reserve the old digest.
  db.save({ ...row(), recipientHead: undefined })
  db.run('DELETE FROM settings WHERE k=?', 'recipient/' + sha(next))
  run(author, 'recipient', { address: first, previous: next })
  assert.equal(row().fixtureRecipient, first)
  assert.equal(row().recipientHead, undefined)
  assert.equal(db.get('recipient/' + sha(next)), row().article)
  assert.throws(() => claim(next), /更新/)
  claim('wallet:' + randomID())
})

test('cancelling a correction restores prior discussions by thread across revisions and rounds', async (t) => {
  const { db, submit, assign, approve, consent, schedule, row, run, draft, author } = await fixture(t)
  submit()
  assign()
  const comment = { body: '第一版必要問題', required: true, internal: false, anchor: null }
  run('referee', 'comment', comment)
  const original = row().threads[0].id
  run('editor', 'return')
  run(author, 'reply', { thread: original, body: '已補充' })
  run('referee', 'resolve', { thread: original })
  run(author, 'revise', { seq: 1, draft })
  assign()
  run('referee', 'comment', { ...comment, required: false, internal: true, body: '私有討論' })
  run('referee', 'comment', { ...comment, required: false, body: '第二版建議' })
  const [, internal, suggestion] = row().threads
  run(author, 'reply', { thread: suggestion.id, body: '作者的原始回答' })
  approve()
  consent()
  schedule()
  work(db)
  const states = () => row().threads.map((thread) => thread.state)
  const published = ['resolved', 'open', 'answered']
  assert.deepEqual(states(), published)
  run('editor', 'correct', { summary: '第一輪' })
  assert.equal(row().correctionThreads?.[internal.id], 'open')
  assert.equal(row().threads.at(-1)?.unansweredSince, db.clock())
  assert.ok(!JSON.stringify(run(author, 'read')).includes(internal.id))
  run(author, 'withdraw')
  assert.equal(row().correctionThreads, undefined)
  assert.deepEqual(states(), [...published, 'resolved'])
  run('editor', 'correct', { summary: '第二輪' })
  run(author, 'reply', { thread: row().threads.at(-1)!.id, body: '已更正' })
  run(author, 'revise', { seq: 2, draft })
  assign()
  run('referee', 'reopen', { thread: original })
  run('referee', 'resolve', { thread: internal.id })
  run('referee', 'reply', { thread: suggestion.id, body: '保留更正時的留言' })
  run('referee', 'comment', comment)
  run('editor', 'reject', { reason: '不採用本次更正' })
  assert.equal(row().revision.seq, 2)
  assert.deepEqual(states(), [...published, 'resolved', 'resolved', 'resolved'])
  assert.ok(row().threads.every((thread) => thread.unansweredSince === undefined))
  assert.equal(row().threads[2].messages.at(-1)!.body, '保留更正時的留言')
  assert.ok(!JSON.stringify(run(author, 'read')).includes(internal.id))
  // A correction started before the upgrade has no saved thread states.
  run('editor', 'correct', { summary: '升級前的更正' })
  const legacy = row()
  delete legacy.correctionThreads
  db.save(legacy)
  run(author, 'withdraw')
  assert.deepEqual(states().slice(0, 3), published)
  assert.equal(states().at(-1), 'resolved')
})

test('storyboard selections bind to the authorized editor, job version, edition and final grant', async (t) => {
  const { db, submit, assign, approve, consent, schedule, row, run, draft, author } = await fixture(t)
  submit({ ...draft, markdown: '一。二。三。四。五。六。\n\n後段。另段。' })
  assign()
  approve()
  consent()
  schedule()
  work(db)
  const version = row().version
  const kind = '動畫'
  assert.throws(() => run('editor', 'adapt', { kind: '音訊' }))
  assert.ok(!('mediaSources' in run('editor', 'read')))
  run('editor', 'adapt', { kind })
  for (const who of [author, 'referee']) assert.ok(!('mediaSources' in run(who, 'read')))
  const desk = run('editor', 'read') as { mediaSources: { id: string; text: string }[] }
  assert.deepEqual(desk.mediaSources.at(-1), { id: 'passage-2/2', text: '另段。' })
  const current = () => row().adaptations[0]
  const job = { kind, job: current().id, jobVersion: 1 }
  const select = { ...job, clips: ['passage-2/2', 'passage-1/3', 'passage-2/1'] }
  for (const who of [author, 'other', 'referee']) assert.throws(() => run(who, 'selectMedia', select))
  for (const bad of [
    { clips: [] },
    { clips: ['passage-9/1'] },
    { clips: ['passage-1/1', 'passage-1/1'] },
    { clips: desk.mediaSources.map((c) => c.id) },
    { indices: [0] },
    { job: 'wrong' },
    { kind: '音訊' },
  ])
    assert.throws(() => run('editor', 'selectMedia', { ...select, ...bad }))
  run('editor', 'selectMedia', { ...select, content: 'PRIVATE_OVERRIDE' })
  assert.equal(current().content, '測試稿\n另段。\n三。\n後段。')
  assert.throws(() => run('editor', 'selectMedia', select), /草案/)
  assert.throws(() => run('editor', 'approveMedia', { ...job, rights: true }), /草案/)
  run('editor', 'selectMedia', { ...job, jobVersion: 2, indices: [2, 0] })
  assert.deepEqual(current().clips, ['passage-2/1', 'passage-2/2'])
  const latest = { ...job, jobVersion: 3, rights: true }
  run('keeper', 'lock', { locked: true })
  assert.ok(!('mediaSources' in run('editor', 'read')))
  for (const action of ['adapt', 'approveMedia', 'selectMedia'])
    assert.throws(() => run('editor', action, { ...latest, indices: [0] }), /停權/)
  run('keeper', 'lock', { locked: false })
  assert.equal(row().version, version + 2)
  const saved = row()
  const changed = row()
  changed.adaptations[0].content += '\nPRIVATE_OVERRIDE'
  db.save(changed)
  assert.throws(() => run('editor', 'approveMedia', latest), /不符/)
  db.save(saved)
  run('editor', 'approveMedia', latest)
  assert.ok(!('mediaSources' in run('editor', 'read')))
  assert.throws(() => run('editor', 'selectMedia', { ...select, jobVersion: 3 }))
  const output = run('editor', 'exportMedia', latest) as { content: string }
  assert.match(output.content, /index.html#passage-2 · 片段 2/)
  assert.doesNotMatch(output.content, /PRIVATE_|三。/)
  const edited = row()
  edited.adaptations[0].clips!.reverse()
  db.save(edited)
  assert.throws(() => run('editor', 'exportMedia', latest), /不符/)
  run(author, 'revokeMedia', { kind })
  assert.throws(() => run('editor', 'exportMedia', latest), /未獲/)
})

test('legacy media drafts retain exact captions without inventing source anchors', async (t) => {
  const { db, ready, row, run } = await fixture(t)
  ready()
  work(db)
  const legacy = row()
  const job = { kind: '動畫', job: randomID(), jobVersion: 1 }
  legacy.adaptations.push({
    kind: '動畫',
    id: job.job,
    root: legacy.revision.root,
    state: 'pending',
    content: '測試稿\nTest\nA statement.',
  })
  db.save(legacy)
  assert.throws(() => run('editor', 'selectMedia', { ...job, clips: ['passage-1/1'] }))
  run('editor', 'selectMedia', { ...job, indices: [1] })
  run('editor', 'approveMedia', { ...job, jobVersion: 2, rights: true })
  const output = run('editor', 'exportMedia', { ...job, rights: true }) as { content: string }
  assert.match(output.content, /A statement\./)
  assert.match(output.content, /刊出版資訊/)
  assert.doesNotMatch(output.content, /#passage-|摘錄出處/)
})

test('author ending a correction cannot replace the published text or restore cancelled media', async (t) => {
  const { db, submit, assign, approve, schedule, row, run, draft, author, tick } = await fixture(t)
  submit()
  assign()
  approve()
  run(author, 'consent', {
    policy,
    root: row().revision.root,
    rights: '本人擁有權利',
    permissions: ['動畫', '音訊'],
  })
  schedule()
  work(db)
  const original = row().revision
  run('editor', 'adapt', { kind: '動畫' })
  const job = { job: row().adaptations[0].id, jobVersion: 1, kind: '動畫', rights: true }
  assert.throws(() => run('editor', 'exportMedia', job))
  run('editor', 'selectMedia', { ...job, indices: [0] })
  assert.throws(() => run('editor', 'approveMedia', job), /草案/)
  assert.throws(() => run('editor', 'selectMedia', { ...job, indices: [0] }), /草案/)
  run('editor', 'approveMedia', { ...job, jobVersion: 2 })
  const output = run('editor', 'exportMedia', job) as { content: string }
  assert.match(output.content, /@keyframes/)
  assert.match(output.content, /CC BY-SA 4.0/)
  assert.doesNotMatch(output.content, /PRIVATE_MARKER/)
  const grant = row().releases[0].consent
  tick(hour)
  const revoked = { kind: '動畫', at: db.clock() }
  run(author, 'revokeMedia', { kind: '動畫' })
  assert.deepEqual(row().releases[0].consent, grant)
  assert.deepEqual(row().releases[0].revocations, [revoked])
  assert.deepEqual(row().consent?.permissions, ['音訊'])
  assert.throws(() => run(author, 'revokeMedia', { kind: '動畫' }))
  assert.throws(() => run('editor', 'exportMedia', job))
  run('editor', 'correct', { summary: '請更正' })
  run(author, 'reply', { thread: row().threads.at(-1)!.id, body: '新稿' })
  run(author, 'revise', { seq: 1, draft: { ...draft, title: '尚未同意' } })
  run(author, 'withdraw')
  assert.equal(row().status, 'Published')
  assert.deepEqual(row().revision, original)
  assert.equal(row().discarded?.length, 1)
  work(db)
  assert.equal(
    db.one<{ state: string }>("SELECT state FROM outbox WHERE message='請提供更正版本'")?.state,
    'cancelled',
  )
  assert.throws(() => run('editor', 'adapt', { kind: '動畫' }))
  assert.deepEqual(row().releases[0].consent, grant)
  assert.deepEqual(row().releases[0].revocations, [revoked])
  assert.deepEqual(row().consent?.permissions, ['音訊'])
  run('editor', 'adapt', { kind: '音訊' })
  tick(hour)
  run(author, 'revokeMedia', { kind: '音訊' })
  assert.deepEqual(row().releases[0].revocations, [revoked, { kind: '音訊', at: db.clock() }])
  assert.deepEqual(row().releases[0].consent, grant)
})
test('unapproved files block publication, expired leases recover and retries cannot duplicate a release', async (t) => {
  const { db, ready, run, tick, row } = await fixture(t)
  buildSite(db)
  const dir = here(db)
  writeFileSync(join(dir, 'private.txt'), 'PRIVATE_CANARY')
  ready()
  for (let i = 0; i < 5; i++) {
    work(db)
    tick(hour)
  }
  const job = db.one<{ k: string }>("SELECT k FROM outbox WHERE state='failed'")
  assert.ok(job)
  assert.equal(row().status, 'Publishing')
  assert.doesNotMatch(git(dir, 'ls-tree', '-r', '--name-only', 'HEAD'), /private/)
  rmSync(join(dir, 'private.txt'))
  run('keeper', 'retry', { job: job.k })
  db.run("UPDATE outbox SET state='running',until_at=? WHERE k=?", db.clock() + 5000, job.k)
  work(db)
  assert.equal(row().status, 'Publishing')
  tick(5001)
  work(db)
  assert.equal(row().status, 'Published')
  assert.equal(row().releases.length, 1)
  assert.match(git(dir, 'log', '-1', '--pretty=%s'), /^docs\(publication\): publish/)
})
test('reject identifying content and unreviewed glossary entries, validate duplicate highlighted passages', async (t) => {
  const { db, run, draft, submit, assign, row, author } = await fixture(t)
  for (const body of ['contact@example.org', '0x' + 'a'.repeat(40), '/Users/example/doc'])
    assert.throws(() => submit({ ...draft, markdown: body }))
  submit({ ...draft, markdown: '**一次**\n\n一次' })
  assign()
  const anchor = { start: 3, end: 5, exact: '一次', prefix: '一次\n', suffix: '\n' }
  const data = { body: '另作說明', internal: false, required: true }
  assert.throws(() => run('referee', 'comment', { ...data, anchor: { ...anchor, start: 0, end: 2 } }))
  run('referee', 'comment', { ...data, anchor })
  assert.equal(row().threads[0].anchor?.start, 3)
  run(author, 'term', {
    from: 'fixture',
    to: '測試',
    context: '本機',
    language: 'zh-TW',
    aliases: [],
    exceptions: [],
  })
  assert.equal(db.terms().length, 0)
  assert.throws(() => run('referee', 'termApproval', { version: 1 }))
})

test('staff receipts bind operations and validate private, global and single-use results', async (t) => {
  const { db, users, action, submit, assign, row } = await fixture(t)
  submit()
  assign()
  const request = action('comment', { body: 'private', internal: true, required: false, anchor: null })
  const ack = staffAction(db, users.referee, request)
  const paper = row()
  assert.ok(staffReceipt(request, ack, paper))
  const replay = staffAction(db, users.referee, request)
  assert.ok(staffReceipt(request, replay, paper))
  for (const invalid of [
    {},
    { ...ack, ok: false },
    { ...ack, id: randomID() },
    { ...ack, op: randomID() },
    { ...ack, version: request.version + 1 },
    { ...ack, status: 'unknown' },
    { ...replay, duplicate: false },
    { ...replay, invite: 'a'.repeat(43) },
  ])
    assert.equal(staffReceipt(request, invalid, paper), undefined)
  const reply = action('reply', { thread: paper.threads[0].id, body: 'internal' })
  assert.ok(staffReceipt(reply, staffAction(db, users.editor, reply), paper))
  const grant = action('invite')
  const issued = staffAction(db, users.keeper, grant)
  assert.ok(staffReceipt(grant, issued, null))
  const duplicate = staffAction(db, users.keeper, grant)
  assert.ok(staffReceipt(grant, duplicate, null))
  assert.ok(!('invite' in duplicate))
  const binding = { ok: true, id: grant.id, op: grant.op }
  for (const op of ['invite', 'simulation', 'exportMedia', 'vote'])
    assert.equal(staffReceipt({ ...grant, action: op }, binding, paper), undefined)
  assert.ok(staffReceipt({ ...grant, action: 'termApproval' }, binding, null))
  assert.equal(staffReceipt({ ...grant, action: 'staff' }, issued, null), undefined)
  const file = { ...binding, filename: 'summary.txt', content: 'text' }
  assert.ok(staffReceipt({ ...grant, action: 'exportMedia', data: { kind: '摘要' } }, file, paper))
  assert.equal(
    staffReceipt({ ...grant, action: 'exportMedia', data: { kind: '音訊' } }, file, paper),
    undefined,
  )
})

test('staff password operations reject changed retries without storing a fast verifier', async (t) => {
  const { db, users, action, dir } = await fixture(t)
  const request = action('staff', {
    name: 'trainee',
    role: 'reviewer',
    active: true,
    password: 'sample-passphrase',
  })
  const send = (b = request) => staffAction(db, users.keeper, b)
  send()
  const stored = db.one<{ digest: string }>('SELECT digest FROM operations WHERE op=?', request.op)!
  assert.notEqual(stored.digest, sha(canonical(request)))
  assert.equal((send() as { duplicate: boolean }).duplicate, true)
  assert.throws(() => send({ ...request, data: { ...request.data, password: 'other-passphrase' } }), /已變更/)
  db.run('UPDATE operations SET digest=? WHERE op=?', sha(canonical(request)), request.op)
  db.db.exec('PRAGMA user_version=1')
  const reopened = new Store(dir, db.clock)
  try {
    assert.notEqual(
      reopened.one<{ digest: string }>('SELECT digest FROM operations WHERE op=?', request.op)!.digest,
      sha(canonical(request)),
    )
    assert.deepEqual(staffAction(reopened, users.keeper, request), {
      ok: true,
      duplicate: true,
      id: request.id,
      op: request.op,
    })
  } finally {
    reopened.close()
  }
})
test('revoking a reviewer cancels scheduled publication with audit, author and editor notifications', async (t) => {
  const { db, id, row, run, users, ready, tick } = await fixture(t)
  ready()
  const before = row()
  tick(1000)
  run('keeper', 'staff', { ...db.staff().find((s) => s.name === 'referee')!, active: false })
  const after = row()
  assert.equal(after.status, 'InReview')
  assert.equal(after.consent, undefined)
  assert.equal(after.scheduled, 0)
  assert.ok(after.updated > before.updated)
  assert.match(after.inbox[0].message, /取消/)
  assert.ok(db.one("SELECT 1 FROM audit WHERE id=? AND state='InReview' AND actor='keeper'", id))
  work(db)
  assert.ok(overview(db, db.session(users.editor)).notifications.some((n) => n.message.includes('取消')))
})
test('unique moved quotes keep both original and current Unicode positions', async (t) => {
  const { draft, submit, run, row, author, assign } = await fixture(t)
  submit({ ...draft, markdown: '甲乙丙' })
  assign()
  const anchor = { start: 1, end: 2, exact: '乙', prefix: '甲', suffix: '丙' }
  run('referee', 'comment', { anchor, required: true, internal: false, body: '請補上前言' })
  run('editor', 'return')
  run(author, 'reply', { thread: row().threads[0].id, body: '已加前言' })
  run(author, 'revise', { seq: 1, draft: { ...draft, markdown: '🌳序言\n\n甲乙丙' } })
  const thread = row().threads[0]
  assert.deepEqual(thread.anchor, anchor)
  assert.deepEqual(thread.currentAnchor, { ...anchor, start: 5, end: 6 })
  assert.equal(thread.needsAnchor, false)
})

test('queued follow-ups are cancelled on withdrawal or a new deadline', async (t) => {
  for (const withdraw of [true, false]) {
    const { db, run, author, submit, assign, tick } = await fixture(t)
    submit()
    const delay = () => run('editor', 'delay', { reason: '另約審查', followUp: db.clock() + hour })
    if (!withdraw) delay()
    tick(72 * hour)
    due(db)
    const reminders = () =>
      db
        .all<{ state: string }>("SELECT state FROM outbox WHERE k LIKE 'follow/%' ORDER BY rowid")
        .map((x) => x.state)
    assert.deepEqual(reminders(), ['pending'])
    if (withdraw) run(author, 'withdraw')
    else {
      assign()
      delay()
    }
    work(db)
    assert.deepEqual(reminders(), ['cancelled'])
    tick(hour)
    work(db)
    assert.deepEqual(reminders(), withdraw ? ['cancelled'] : ['cancelled', 'done'])
  }
})

test('cross-article normalized royalty collisions require reconciliation without blocking publication', async (t) => {
  const { db, ready, draft, row, run, author, dir, users, action } = await fixture(t)
  ready()
  const second = row()
  work(db)
  const first = row()
  assert.ok(first.royaltyTitle)
  // Different article and source title, identical eight-digit suffix and v2 key.
  second.id = randomID()
  second.article = first.article.slice(0, 8) + randomID().slice(8)
  second.revision = revision({ ...draft, title: '測\u200b試稿' }, 1, second.article, db.clock(), null, 1)
  second.consent!.root = second.revision.root
  db.run('INSERT INTO papers VALUES(?,?,?)', second.id, keypair().key, JSON.stringify(second))
  work(db)
  const other = db.getPaper(second.id)!.row
  assert.equal(other.status, 'Published')
  assert.ok(existsSync(join(dir, 'site', 'read', other.article, 'index.html')))
  assert.equal(other.royaltyTitle, undefined)
  assert.ok(db.one("SELECT 1 FROM audit WHERE id=? AND action='royaltyPending'", other.id))
  assert.ok(db.one("SELECT 1 FROM outbox WHERE id=? AND dest='system/royalty' AND state='failed'", other.id))
  assert.match(other.inbox[0].message, /待核對/)
  const simulation = { route: 'admin', levels: [20, 40], claim: true }
  const request = { ...action('simulation', simulation, other.version), id: other.id }
  assert.throws(() => staffAction(db, users.editor, request), /資格|待核對/)
  assert.equal(row().royaltyTitle, first.royaltyTitle)
  run(author, 'recipient', { address: 'wallet:' + randomID(), previous: null })
  assert.equal((run('editor', 'simulation', simulation) as { status: string }).status, '模擬已領')
  // Legacy installations may already contain two active registrations.
  db.save({ ...other, royaltyTitle: first.royaltyTitle, fixtureRecipient: 'wallet:' + randomID() })
  assert.throws(() => run('editor', 'simulation', simulation), /待核對/)
  assert.throws(() => staffAction(db, users.editor, request), /待核對/)
  assert.throws(
    () =>
      run(author, 'recipient', {
        previous: row().fixtureRecipient,
        address: 'wallet:' + randomID(),
      }),
    /待核對/,
  )
})

test('invalid royalty titles do not block publication or the reader', async (t) => {
  for (const reward of ['領取', '待決'] as const) {
    const { db, dir, draft, submit, assign, approve, consent, schedule, row, run, author } = await fixture(t)
    submit({ ...draft, title: '\u200b', reward })
    assign()
    approve()
    consent()
    schedule()
    work(db)
    assert.equal(row().status, 'Published')
    assert.equal(row().releases.length, 1)
    assert.equal(row().royaltyTitle, undefined)
    if (reward === '領取')
      assert.throws(
        () => run(author, 'recipient', { address: 'wallet:' + randomID(), previous: null }),
        /待核對/,
      )
    assert.equal(inspect(here(db), new Set([db.get('public')!])).editions.length, 1)
    assert.ok(existsSync(join(dir, 'site', 'read', row().article, 'index.html')))
    assert.equal(
      db.all("SELECT * FROM audit WHERE action='royaltyPending'").length,
      reward === '領取' ? 1 : 0,
    )
    assert.equal(db.all("SELECT * FROM outbox WHERE dest='publish' AND state<>'done'").length, 0)
  }
})

test('manual publication and mirror commands honor the worker lease', async (t) => {
  const { db, ready, row, tick } = await fixture(t)
  const hash = buildSite(db)
  ready()
  due(db)
  db.set('quarantine', 'hold')
  const blocked = () => {
    for (const run of [
      () => buildSite(db),
      () => mirror(db),
      () => publish(db, row()),
      () => unquarantine(db),
    ])
      assert.throws(run, /出版工作/)
    work(db)
    assert.equal(git(here(db), 'rev-parse', 'HEAD'), hash)
    assert.equal(db.get('quarantine'), 'hold')
  }
  db.set('worker', String(db.clock() + 5000))
  blocked()
  tick(5001)
  const lock = new DatabaseSync(join(db.dir, 'publisher.lock.db'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    tick(hour)
    blocked()
  } finally {
    lock.close()
  }
  work(db)
  assert.equal(row().status, 'Published')
})

test('standalone rebuilds distribute only the original reader assets', async (t) => {
  const { db, dir, tmp } = await fixture(t)
  buildSite(db)
  const source = join(tmp, 'source-copy')
  const out = join(tmp, 'rebuilt')
  const archive = unzipSync(readFileSync(join(dir, 'site', 'source.zip')))
  for (const [name, bytes] of Object.entries(archive)) {
    const file = resolve(source, name)
    assert.ok(file.startsWith(source + '/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes)
  }
  const extras = ['reader/private.txt', 'reader/fonts/unlisted.woff2']
  for (const file of extras) writeFileSync(join(source, file), 'LOCAL_ONLY')
  const rebuild = (target: string) =>
    execFileSync(process.execPath, ['reader/rebuild.mjs', db.get('public')!, target], {
      cwd: source,
      stdio: 'pipe',
    })
  rebuild(out)
  assert.equal(readerDigest(join(out, 'reader')), readerDigest('dist/reader'))
  for (const name of ['source.zip', 'offline.zip']) {
    const files = unzipSync(readFileSync(join(out, name)))
    for (const file of extras) assert.ok(!(file in files))
    assert.ok(files['reader/rebuild.mjs'] && files['reader/NOTICE.txt'])
    assert.deepEqual(Buffer.from(files['reader/verify.mjs']), readFileSync('dist/reader/verify.mjs'))
  }
  for (const file of extras) assert.equal(readFileSync(join(source, file), 'utf8'), 'LOCAL_ONLY')
  for (const name of ['search.js', 'verify.mjs']) {
    const asset = join(source, 'reader', name)
    const original = readFileSync(asset)
    writeFileSync(asset, 'changed')
    assert.throws(() => rebuild(join(tmp, 'changed')), /閱讀器檔案不符/)
    writeFileSync(asset, original)
  }
})

test('reader builds and both downloads exclude ignored files from the shared checkout', async (t) => {
  const { db, dir } = await fixture(t)
  const tip = buildSite(db)
  const file = 'reader/private-backup.txt'
  writeFileSync(join(here(db), '.git/info/exclude'), file + '\n')
  writeFileSync(join(here(db), file), 'PRIVATE_CANARY')
  assert.equal(git(here(db), 'status', '--porcelain'), '')
  // The old cache could contain a matching checksum for contaminated output.
  const site = join(dir, 'site')
  writeFileSync(join(site, file), 'PRIVATE_CANARY')
  const origin = process.env.TEM_READER_ORIGIN ?? 'http://127.0.0.1:' + (Number(process.env.PORT ?? 4173) + 2)
  db.run("DELETE FROM settings WHERE k LIKE 'reader/%'")
  db.set(
    'reader/' + sha(canonical({ hash: tip, origin })),
    readlinkSync(site).slice(6) + '/' + readerDigest(join(dir, readlinkSync(site))),
  )
  assert.equal(buildSite(db), tip)
  assert.ok(!existsSync(join(site, file)))
  assert.equal(unquarantine(db), tip)
  assert.ok(existsSync(join(here(db), file)))
  assert.ok(!existsSync(join(site, file)))
  for (const archive of ['source.zip', 'offline.zip'])
    assert.ok(!(file in unzipSync(readFileSync(join(site, archive)))))
  assert.equal(
    readdirSync(dir).some((name) => name.startsWith('publication-')),
    false,
  )
})

test('demo seeds the public glossary and mirror after the web service has initialized the reader', (t) => {
  mkdirSync('.local', { recursive: true })
  const dir = mkdtempSync(resolve('.local', 'compose-'))
  const db = new Store(dir)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const before = buildSite(db)
  const demo = () =>
    execFileSync(process.execPath, ['tools/manage.ts', 'demo'], {
      env: { ...process.env, TEM_DATA: dir },
      stdio: 'pipe',
    })
  demo()
  demo()
  work(db)
  const terms = JSON.parse(readFileSync(join(dir, 'site/glossary.json'), 'utf8'))
  assert.equal(terms.length, 1)
  assert.equal(terms[0].to, '智慧合約')
  assert.equal(terms[0].version, db.terms()[0].version)
  const tip = git(here(db), 'rev-parse', 'HEAD')
  assert.notEqual(tip, before)
  assert.equal(readFileSync(join(dir, 'mirror/LATEST'), 'utf8'), tip)
})

test('claiming a scheduled paper records one Publishing transition even if publication fails', async (t) => {
  const { db, ready, row, tick, id } = await fixture(t)
  ready()
  const scheduled = row()
  tick(hour)
  const at = db.clock()
  mkdirSync(here(db))
  writeFileSync(join(here(db), 'private.txt'), 'PRIVATE_CANARY')
  work(db)
  assert.equal(row().status, 'Publishing')
  assert.equal(row().version, scheduled.version + 1)
  assert.equal(row().updated, at)
  tick(hour)
  work(db)
  const events = db.all<{ actor: string; at: number; action: string }>(
    "SELECT * FROM audit WHERE id=? AND state='Publishing'",
    id,
  )
  assert.equal(events.length, 1)
  assert.equal(events[0].at, at)
  assert.equal(events[0].actor, 'system')
  assert.equal(events[0].action, 'publishing')
  assert.equal(db.all("SELECT * FROM outbox WHERE id=? AND dest='publish'", id).length, 1)
})

test('reader promotion rejects a glossary superseded during a build or cache hit', async (t) => {
  const { db, dir } = await fixture(t)
  const web = new Store(dir, db.clock)
  t.after(() => web.close())
  const tx = db.tx.bind(db)
  const site = join(dir, 'site')
  const approve = (to: string) =>
    web.run('INSERT INTO terms(value,approved) VALUES(?,1)', canonical({ ...termFixture, to }))
  buildSite(db)
  const initial = readlinkSync(site)
  for (const cached of [true, false]) {
    // Simulate a second process changing the glossary after staging and
    // immediately before the publisher takes the final SQLite write lock.
    db.tx = <T>(fn: () => T) => {
      approve(cached ? '第一版' : '第二版')
      return tx(fn)
    }
    assert.throws(() => buildSite(db), /詞典/)
    assert.equal(readlinkSync(site), initial)
    assert.deepEqual(readdirSync(join(dir, 'sites')), [initial.slice(6)])
    assert.equal(readFileSync(join(site, 'glossary.json'), 'utf8'), '[]')
  }
  db.tx = tx
  buildSite(db)
  for (const archive of ['source.zip', 'offline.zip']) {
    const files = unzipSync(readFileSync(join(site, archive)))
    assert.equal(JSON.parse(Buffer.from(files['glossary.json']).toString())[0].to, '第二版')
  }
})

test('site promotion refuses an intervening Git commit', async (t) => {
  const { db, dir } = await fixture(t)
  buildSite(db)
  const site = readlinkSync(join(dir, 'site'))
  db.run(
    'INSERT INTO terms(value,approved) VALUES(?,1)',
    canonical({ from: 'leaf', to: '葉節點', context: '樹', language: 'zh-TW', exceptions: [], aliases: [] }),
  )
  // Simulate an external Git change just before the final promotion transaction.
  const tx = db.tx.bind(db)
  db.tx = <T>(fn: () => T) => {
    commitTestCatalog(db)
    return tx(fn)
  }
  assert.throws(() => buildSite(db), /建置期間/)
  assert.deepEqual(readdirSync(join(dir, 'sites')), [site.split('/')[1]])
  assert.equal(readlinkSync(join(dir, 'site')), site)
})

test('a valid pre-retraction bundle cannot replace a withdrawn edition', async (t) => {
  const { db, dir, tmp, ready, row, run } = await fixture(t)
  ready()
  work(db)
  const latest = () => readFileSync(join(dir, 'mirror', 'LATEST'), 'utf8')
  const old = latest()
  const { editions } = inspect(here(db), new Set([db.get('public')!]))
  const proofPath = join(here(db), editions[0].path, 'signatures.json')
  const proofs = readFileSync(proofPath, 'utf8')
  const author = signed(releaseMessage(row().article, row().revision, 'author'), keypair().privateKey)
  writeFileSync(proofPath, canonical({ ...JSON.parse(proofs), author }))
  assert.throws(() => inspect(here(db), new Set([db.get('public')!])), /作者簽章/)
  writeFileSync(proofPath, proofs)
  run('editor', 'retract', { reason: '測試撤稿' })
  work(db)
  const head = latest(),
    site = readlinkSync(join(dir, 'site'))
  assert.notEqual(head, old)
  assert.ok(!db.get('pending-retraction/' + row().id))
  const currentBundle = join(dir, 'mirror', head + '.bundle')
  copyFileSync(join(dir, 'mirror', old + '.bundle'), currentBundle)
  mirror(db)
  const restored = join(tmp, 'bundle-check')
  git(tmp, 'clone', '--quiet', currentBundle, restored)
  assert.equal(git(restored, 'rev-parse', 'HEAD'), head)
  assert.equal(inspect(restored, new Set([db.get('public')!])).editions.length, 0)
  renameSync(here(db), join(tmp, 'newer'))
  git(tmp, 'clone', '--quiet', join(dir, 'mirror', old + '.bundle'), here(db))
  assert.equal(inspect(here(db), new Set([db.get('public')!])).editions.length, 1)
  assert.throws(() => buildSite(db), /撤稿/)
  assert.throws(() => mirror(db), /撤稿/)
  assert.equal(latest(), head)
  assert.equal(readlinkSync(join(dir, 'site')), site)
})

function commitTestCatalog(db: Store) {
  const subject = 'docs(publication): update catalog'
  assert.match(subject, /^docs\(publication\): [a-z ]+$/)
  git(here(db), 'commit', '-q', '--allow-empty', '-m', subject)
  assert.equal(git(here(db), 'log', '-1', '--pretty=%s'), subject)
}

test('legacy author proofs require the matching private approval to upgrade', async (t) => {
  const { db, submit, assign, approve, schedule, run, row, author } = await fixture(t)
  submit()
  assign()
  approve()
  const message = releaseMessage(row().article, row().revision, 'author')
  const signature = signed(message, keypair().privateKey)
  run(author, 'consent', {
    policy,
    root: row().revision.root,
    rights: '本人擁有權利',
    permissions: [],
    signature,
  })
  schedule()
  work(db)
  const dir = here(db),
    trusted = new Set([db.get('public')!])
  const { catalog, glossary, editions } = inspect(dir, trusted)
  delete catalog[0].entries[0].authorHash
  writeFileSync(join(dir, 'catalog.json'), canonical(catalog))
  writeFileSync(join(dir, 'catalog.sig'), canonical(signed(trustMessage(catalog, glossary), db.get('sign')!)))
  git(dir, 'add', '--', 'catalog.json', 'catalog.sig')
  commitTestCatalog(db)
  assert.throws(() => inspect(dir, trusted), /作者簽章/)
  assert.throws(() => mirror(db), /作者簽章/)
  const path = join(dir, editions[0].path, 'signatures.json')
  const proofs = readFileSync(path, 'utf8')
  writeFileSync(path, canonical({ ...JSON.parse(proofs), author: signed(message, keypair().privateKey) }))
  db.set('restored', 'hold')
  assert.throws(() => verifyRestoredLibrary(db), /作者簽章/)
  writeFileSync(path, proofs)
  verifyRestoredLibrary(db)
  assert.equal(inspect(dir, trusted).catalog[0].entries[0].authorHash, authorHash(signature))
  assert.equal(db.get('restored'), 'hold')
})

test('an emergency hold during reopening supersedes the hold being released', async (t) => {
  const { db, dir } = await fixture(t)
  buildSite(db)
  const site = readlinkSync(join(dir, 'site'))
  const hold = () =>
    execFileSync(process.execPath, ['tools/manage.ts', 'quarantine'], {
      env: { ...process.env, TEM_DATA: dir },
    })
  hold()
  const tx = db.tx.bind(db)
  // An independent operator interrupts the build just before promotion.
  db.tx = <T>(fn: () => T) => {
    hold()
    return tx(fn)
  }
  assert.throws(() => unquarantine(db), /暫停/)
  assert.equal(db.get('quarantine'), 'hold')
  assert.equal(readlinkSync(join(dir, 'site')), site)
  assert.deepEqual(readdirSync(join(dir, 'sites')), [site.slice(6)])
  db.tx = tx
  unquarantine(db)
  assert.equal(db.get('quarantine'), 'checked')
})

test('reopening quarantine repairs stale pages, indexes and both archives', async (t) => {
  const { db, dir, ready, row } = await fixture(t)
  ready()
  work(db)
  db.set('quarantine', 'hold')
  const site = join(dir, 'site')
  const files = ['search.json', 'offline.zip', 'source.zip', 'read/' + row().article + '/index.html']
  for (const file of files) writeFileSync(join(site, file), 'STALE')
  writeFileSync(join(site, 'withdrawn.html'), 'STALE')
  unquarantine(db)
  assert.equal(db.get('quarantine'), 'checked')
  for (const file of files) assert.notEqual(readFileSync(join(site, file)).toString('utf8', 0, 5), 'STALE')
  assert.equal(existsSync(join(site, 'withdrawn.html')), false)
})

test('managed RSS and sitemap follow the configured origin even at the same Git tip', async (t) => {
  const { db, dir, row, ready } = await fixture(t)
  const original = { ...process.env }
  t.after(() => {
    for (const k of ['PORT', 'TEM_READER_ORIGIN']) {
      if (original[k] === undefined) delete process.env[k]
      else process.env[k] = original[k]
    }
  })
  const check = (origin: string) => {
    for (const file of ['feed.xml', 'sitemap.xml']) {
      const xml = readFileSync(join(dir, 'site', file), 'utf8')
      assert.ok(xml.includes(origin + '/read/' + row().article + '/'), xml)
    }
  }
  delete process.env.TEM_READER_ORIGIN
  process.env.PORT = '23245'
  ready()
  work(db)
  check('http://127.0.0.1:23247')
  process.env.TEM_READER_ORIGIN = 'https://reader.example.org'
  assert.equal(buildSite(db), row().releases[0].commit)
  check('https://reader.example.org')
  const sites = join(dir, 'sites')
  const previous = readlinkSync(join(dir, 'site'))
  mkdirSync(join(sites, 'unmanaged'))
  process.env.TEM_READER_ORIGIN = 'https://another.example.org'
  buildSite(db)
  const current = readlinkSync(join(dir, 'site'))
  assert.notEqual(current, previous)
  buildSite(db)
  assert.equal(readlinkSync(join(dir, 'site')), current)
  assert.deepEqual(readdirSync(sites).sort(), [previous.slice(6), current.slice(6), 'unmanaged'].sort())
  assert.equal(db.all("SELECT k FROM settings WHERE k LIKE 'reader/%'").length, 2)
})

test('large signed glossary blobs survive subsequent builds', async (t) => {
  const { db } = await fixture(t)
  db.tx(() => {
    for (let i = 0; i < 1700; i++)
      db.run(
        'INSERT INTO terms(value,approved) VALUES(?,1)',
        canonical({
          from: 'term' + i,
          to: '譯名',
          language: 'zh-TW',
          context: '詞'.repeat(140),
          exceptions: ['例'.repeat(45)],
          aliases: [],
        }),
      )
  })
  const hash = buildSite(db)
  assert.ok(readFileSync(join(here(db), 'glossary.json')).length > 1024 * 1024)
  assert.equal(buildSite(db), hash)
})

test('internal events do not collide or change the author version', async (t) => {
  const { db, submit, run, row, action, users } = await fixture(t)
  submit()
  run('editor', 'assign', { reviewers: ['referee', 'newbie'] })
  const before = row().version
  const data = { body: '先核對', internal: true, required: false, anchor: null }
  const first = action('comment', data)
  staffAction(db, users.referee, first)
  staffAction(db, users.referee, first)
  run('referee', 'comment', { ...data, body: '再確認' })
  run('referee', 'vote')
  run('newbie', 'vote')
  work(db)
  assert.equal(row().version, before)
  assert.equal(row().threads.length, 2)
  const notices = overview(db, db.session(users.editor)).notifications
  assert.equal(notices.filter((n) => n.message.includes('內部')).length, 2)
  assert.equal(notices.filter((n) => n.message.includes('審查結論')).length, 2)
})

test('only the latest review round reaches staff after the worker misses two revisions', async (t) => {
  const { db, submit, assign, run, author, draft, users, row } = await fixture(t)
  submit()
  assign()
  for (const seq of [1, 2]) {
    run('referee', 'comment', { body: '請說明', internal: false, required: true, anchor: null })
    const thread = row().threads.at(-1)!.id
    run('editor', 'return')
    run(author, 'reply', { thread, body: '已說明' })
    run(author, 'revise', { seq, draft: { ...draft, title: '修訂稿' + seq } })
    assign()
    run('referee', 'resolve', { thread })
  }
  run(author, 'term', termFixture)
  // Simulate a retry already claimed by a worker before the next revision.
  const stale = db.run(
    "UPDATE outbox SET state='running',until_at=0 WHERE dest='referee' AND message='已送回新版' AND state='cancelled'",
  )
  assert.equal(stale.changes, 1)
  work(db)
  for (const name of ['editor', 'referee']) {
    const notices = overview(db, db.session(users[name])).notifications
    assert.equal(notices.filter((n) => n.message === '已送回新版').length, 1)
    assert.equal(notices.filter((n) => n.message === '請處理修訂建議').length, 0)
    assert.equal(notices.filter((n) => n.message === '討論已結案').length, 1)
    assert.ok(
      db.one("SELECT 1 FROM outbox WHERE dest=? AND state='cancelled' AND message='已送回新版'", name),
    )
  }
  assert.equal(row().inbox.filter((n) => n.message === '已送回新版').length, 2)
})

test('effective decisions survive unrelated writes without reviving superseded schedules', async (t) => {
  const { db, row, users, submit, assign, approve, consent, tick, run, author } = await fixture(t)
  submit()
  assign()
  approve()
  consent()
  const when = db.clock() + hour
  run('editor', 'schedule', { when })
  run('editor', 'cancel')
  approve()
  consent()
  run('editor', 'schedule', { when })
  run(author, 'term', termFixture)
  work(db)
  const notices = (name: string) => overview(db, db.session(users[name])).notifications.map((n) => n.message)
  assert.equal(notices('editor').filter((msg) => msg === '已排入出版').length, 1)
  assert.equal(
    db.all("SELECT * FROM outbox WHERE dest='editor' AND message='已排入出版' AND state='cancelled'").length,
    1,
  )
  assert.ok(!notices('editor').some((msg) => msg.includes('審稿通過')))
  tick(hour)
  work(db)
  assert.equal(row().status, 'Published')
  run('editor', 'retract', { reason: '測試撤稿' })
  run('keeper', 'lock', { locked: true })
  work(db)
  for (const name of ['editor', 'referee']) {
    assert.equal(notices(name).filter((msg) => msg === '已撤稿 · 測試撤稿').length, 1)
    assert.ok(notices(name).includes('暫停稿件權限'))
  }
})

test('reopened required feedback starts a fresh 24-hour unanswered period', async (t) => {
  const { db, row, submit, assign, author, run, tick } = await fixture(t)
  submit()
  assign()
  run('referee', 'comment', { body: '請補充', internal: false, required: true, anchor: null })
  const thread = row().threads[0].id
  run(author, 'reply', { thread, body: '已補充' })
  run('referee', 'resolve', { thread })
  tick(72 * hour)
  run('referee', 'reopen', { thread })
  const reminders = () => row().inbox.filter((n) => n.message.includes('尚有必要')).length
  due(db)
  assert.equal(reminders(), 0)
  tick(12 * hour)
  run('referee', 'reply', { thread, body: '補充問題背景' })
  tick(12 * hour - 1)
  due(db)
  assert.equal(reminders(), 0)
  tick(1)
  due(db)
  assert.equal(reminders(), 1)
  run(author, 'reply', { thread, body: '再次補充' })
  tick(48 * hour)
  due(db)
  assert.equal(reminders(), 1)
})

test('unanswered required feedback in Revised receives a reminder after 24 hours', async (t) => {
  const { db, row, submit, assign, author, run, draft, tick } = await fixture(t)
  submit()
  assign()
  const question = { body: '請補充', internal: false, required: true, anchor: null }
  run('referee', 'comment', question)
  run('editor', 'return')
  run(author, 'reply', { thread: row().threads[0].id, body: '已補充' })
  run(author, 'revise', { draft, seq: 1 })
  run('referee', 'comment', { ...question, body: '請核對新版' })
  assert.equal(row().status, 'Revised')
  const reminders = () => row().inbox.filter((n) => n.message.includes('尚有必要')).length
  tick(24 * hour - 1)
  due(db)
  assert.equal(reminders(), 0)
  tick(1)
  due(db)
  due(db)
  assert.equal(reminders(), 1)
  run(author, 'reply', { thread: row().threads[1].id, body: '已核對' })
  tick(24 * hour)
  due(db)
  assert.equal(reminders(), 1)
})

test('cancelled schedules do not deliver stale publication requests', async (t) => {
  for (const withdraw of [false, true]) {
    const { db, ready, run, author, users } = await fixture(t)
    ready()
    if (withdraw) run(author, 'withdraw')
    else run('editor', 'cancel')
    work(db)
    const notices = overview(db, db.session(users.editor)).notifications
    assert.ok(!notices.some((n) => n.message === '已排入出版'))
    assert.ok(notices.some((n) => /取消|撤回/.test(n.message)))
  }
})

const termFixture = {
  from: 'rollup',
  to: '彙總',
  language: 'zh-TW',
  context: '二層',
  aliases: [],
  exceptions: [],
}
test('older pending glossary proposals cannot shadow publication or rollback', async (t) => {
  const { db, run, submit, author } = await fixture(t)
  submit()
  run(author, 'term', termFixture)
  run(author, 'term', { ...termFixture, to: '彙整' })
  run('editor', 'termApproval', { version: 2 })
  assert.throws(() => run('editor', 'termApproval', { version: 1 }), /更新/)
  assert.deepEqual(
    db.terms(true).map((t) => t.version),
    [2],
  )
  run('editor', 'termRevert', { version: 2 })
  assert.equal(db.terms().length, 0)
  assert.throws(() => run('editor', 'termApproval', { version: 1 }), /更新/)
})

test('glossary-only releases and reversions update the advertised mirror', async (t) => {
  const { db, run, submit, author, dir, tmp } = await fixture(t)
  submit()
  run(author, 'term', termFixture)
  for (const op of ['termApproval', 'termRevert']) {
    run('editor', op, { version: 1 })
    work(db)
    const hash = readFileSync(join(dir, 'mirror', 'LATEST'), 'utf8')
    assert.equal(hash, git(here(db), 'rev-parse', 'HEAD'))
    const target = join(tmp, op)
    git(tmp, 'clone', '--quiet', join(dir, 'mirror', hash + '.bundle'), target)
    const snapshot = inspect(target, new Set([db.get('public')!]))
    assert.equal(snapshot.glossary.length, op === 'termApproval' ? 1 : 0)
  }
  const current = git(here(db), 'rev-parse', 'HEAD')
  renameSync(here(db), join(tmp, 'latest'))
  renameSync(join(tmp, 'termApproval'), here(db))
  assert.throws(() => mirror(db), /詞典/)
  assert.equal(readFileSync(join(dir, 'mirror', 'LATEST'), 'utf8'), current)
})

test('a failed publication cannot leave files in the next manuscript or block retries', async (t) => {
  const { db, ready, row, draft, tick, dir } = await fixture(t)
  buildSite(db)
  ready()
  const second = row()
  second.id = randomID()
  second.article = randomID()
  second.revision = revision({ ...draft, title: '第二篇' }, 1, second.article, db.clock(), null, 1)
  second.consent!.root = second.revision.root
  db.run('INSERT INTO papers VALUES(?,?,?)', second.id, keypair().key, JSON.stringify(second))
  const terms = db.terms.bind(db)
  db.terms = () => {
    db.terms = terms
    throw Error('interrupt after writing the first article')
  }
  work(db)
  const other = () => db.getPaper(second.id)!.row
  assert.equal(row().status, 'Publishing')
  assert.equal(other().status, 'Published')
  assert.equal(git(here(db), 'status', '--porcelain'), '')
  const trusted = new Set([db.get('public')!])
  assert.deepEqual(
    inspect(here(db), trusted).catalog.map((i) => i.article),
    [second.article],
  )
  tick(1100)
  work(db)
  assert.equal(row().status, 'Published')
  assert.equal(row().releases.length, 1)
  assert.equal(other().releases.length, 1)
  assert.equal(inspect(here(db), trusted).editions.length, 2)
  assert.ok(!readdirSync(dir).some((name) => name.startsWith('publication-')))
})

test('mirror and backup refuse untrusted reader history even with an intact signed catalog', async (t) => {
  const { db, dir, tmp } = await fixture(t)
  buildSite(db)
  const original = mirror(db)
  for (const file of ['rebuild.mjs', 'extra.txt']) {
    writeFileSync(join(here(db), 'reader', file), 'unexpected')
    git(here(db), 'add', '--', 'reader')
    commitTestCatalog(db)
    assert.throws(() => mirror(db), /閱讀器/)
    assert.deepEqual(readdirSync(join(dir, 'mirror')).sort(), [original + '.bundle', 'LATEST'].sort())
    assert.equal(readFileSync(join(dir, 'mirror', 'LATEST'), 'utf8'), original)
    const unexpected = git(here(db), 'rev-parse', 'HEAD')
    const repaired = buildSite(db)
    assert.throws(() => mirror(db), /歷史/)
    const path = join(tmp, 'unapproved.tem')
    const rejectBackup = async () => {
      await assert.rejects(snapshot(db, path, 'test only recovery secret'), /歷史/)
      assert.ok(!existsSync(path) && !existsSync(path + '.checkpoint'))
    }
    await rejectBackup()
    process.env.TEM_REVIEWED_LEGACY_TIP = unexpected
    try {
      assert.throws(() => mirror(db), /歷史/)
      await rejectBackup()
    } finally {
      delete process.env.TEM_REVIEWED_LEGACY_TIP
    }
    assert.ok(!existsSync(join(dir, 'mirror', repaired + '.bundle')))
    assert.equal(readFileSync(join(dir, 'mirror', 'LATEST'), 'utf8'), original)
  }
})

test('withdrawal cancels queued review tasks but still reaches all assigned staff', async (t) => {
  const { db, submit, assign, run, users, author } = await fixture(t)
  submit()
  assign()
  run('referee', 'comment', { internal: false, required: true, body: '請補充', anchor: null })
  run('editor', 'return')
  db.run("UPDATE outbox SET state='running',until_at=? WHERE message='已安排審稿'", db.clock() + 5000)
  run(author, 'withdraw')
  work(db)
  for (const name of ['editor', 'referee']) {
    const notices = overview(db, db.session(users[name])).notifications
    assert.deepEqual(
      notices.map((n) => n.message),
      ['已撤回'],
    )
  }
  assert.equal(db.all("SELECT * FROM outbox WHERE state<>'cancelled' AND message<>'已撤回'").length, 0)
})

test('only an independently pinned pre-ledger history can seed a legacy mirror or backup', async (t) => {
  const { db, ready, tmp } = await fixture(t)
  const trusted = buildSite(db)
  db.run("DELETE FROM settings WHERE k LIKE 'publication-parent/%'")
  ready()
  work(db)
  assert.throws(() => mirror(db), /歷史/)
  const path = join(tmp, 'legacy.tem')
  const pass = 'test only recovery secret'
  await assert.rejects(snapshot(db, path, pass), /歷史/)
  process.env.TEM_REVIEWED_LEGACY_TIP = trusted
  try {
    assert.equal(mirror(db), git(here(db), 'rev-parse', 'HEAD'))
    await snapshot(db, path, pass)
    const target = join(tmp, 'legacy-restored')
    recover(target, path, path + '.checkpoint', pass)
    const restored = new Store(target, db.clock)
    t.after(() => restored.close())
    resume(restored)
    work(restored)
    assert.equal(readFileSync(join(target, 'mirror/LATEST'), 'utf8'), git(here(db), 'rev-parse', 'HEAD'))
  } finally {
    delete process.env.TEM_REVIEWED_LEGACY_TIP
  }
})

test('an older admin form cannot undo suspension, overwrite a reset or change the role', async (t) => {
  const { db, run, action } = await fixture(t)
  db.manage('steward', 'admin', 'another-admin-password')
  const token = db.login('steward', 'another-admin-password')
  const account = () => db.staff().find((s) => s.name === 'newbie')!
  const original = account()
  run('keeper', 'staff', { ...original, active: false })
  const stale = (changes: Record<string, unknown>) =>
    assert.throws(() => staffAction(db, token, action('staff', { ...original, ...changes })), { status: 409 })
  stale({ password: 'new-password-test' })
  stale({ role: 'editor' })
  assert.equal(account().active, false)
  assert.equal(account().role, 'reviewer')
  assert.throws(() => db.login('newbie', 'new-password-test'))
  run('keeper', 'staff', { ...account(), active: true })
  stale({ password: 'new-password-test' })
  const beforeReset = account()
  run('keeper', 'staff', { ...beforeReset, password: 'confirmed-account-reset' })
  assert.throws(
    () => staffAction(db, token, action('staff', { ...beforeReset, password: 'another-password' })),
    { status: 409 },
  )
  assert.ok(db.login('newbie', 'confirmed-account-reset'))
  assert.throws(
    () =>
      run('keeper', 'staff', { name: 'newbie', role: 'editor', active: true, password: 'another-password' }),
    { status: 409 },
  )
})

test('rejection and retraction cancel queued review tasks but keep the final decision and release jobs', async (t) => {
  for (const correction of [false, true]) {
    const { db, run, ready, submit, assign, users, row, dir } = await fixture(t)
    if (correction) {
      ready()
      work(db)
      run('editor', 'correct', { summary: '請更新段落' })
      run('editor', 'retract', { reason: '已公開的撤稿理由' })
    } else {
      submit()
      assign()
      run('editor', 'reject', { reason: '不符徵稿範圍' })
    }
    work(db)
    const obsolete = correction ? '請提供更正版本' : '已安排審稿'
    const decision = correction ? '已撤稿' : '退稿'
    for (const name of ['editor', 'referee']) {
      const notices = overview(db, db.session(users[name])).notifications
      assert.ok(!notices.some((n) => n.message === obsolete))
      assert.ok(notices.some((n) => n.message.startsWith(decision)))
    }
    if (correction) {
      assert.equal(db.get('pending-retraction/' + row().id), undefined)
      assert.equal(readFileSync(join(dir, 'mirror', 'LATEST'), 'utf8'), git(here(db), 'rev-parse', 'HEAD'))
    }
  }
})

test('upgrading a v2 database preserves staff roles, initializes the account version and adds GitHub columns', (t) => {
  mkdirSync('.local', { recursive: true })
  const dir = mkdtempSync(resolve('.local', 'schema-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const old = new DatabaseSync(join(dir, 'journal.db'))
  old.exec(`CREATE TABLE staff(name TEXT PRIMARY KEY,role TEXT NOT NULL,active INTEGER NOT NULL,digest TEXT,salt TEXT,passkey TEXT);
    INSERT INTO staff VALUES('retired','editor',0,NULL,NULL,NULL);
    PRAGMA user_version=2;`)
  old.close()
  const db = new Store(dir)
  try {
    assert.deepEqual(db.staff(), [{ name: 'retired', role: 'editor', active: false, accountVersion: 1 }])
    assert.equal(db.one<{ user_version: number }>('PRAGMA user_version')?.user_version, 5)
  } finally {
    db.close()
  }
})
