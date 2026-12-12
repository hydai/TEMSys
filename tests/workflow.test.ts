import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { PNG } from 'pngjs'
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
import { buildSite, work, publish, due, here, git } from '../packages/publisher.ts'
import { recover, snapshot, resume, purge } from '../packages/recovery.ts'
import { inspect, list } from '../packages/archive.ts'
import { simulate, royaltyTitle, replay, type Event } from '../packages/royalty.ts'

delete process.env.TEM_MIRROR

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
  run('keeper', 'staff', { name: 'newbie', active: false, role: 'reviewer' })
  assert.throws(() => db.session(users.newbie))
  assert.throws(() => run('editor', 'accept'))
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
  work(db)
  assert.equal(row().status, 'Published')
  assert.equal(row().releases[0].commit, first.hash)
  assert.equal(db.all('SELECT * FROM outbox WHERE tries>0').length, 0)
  const trusted = new Set([db.get('public')!])
  const { editions, batch } = inspect(here(db), trusted)
  assert.equal(batch!.root.length, 64)
  assert.equal(editions.length, 1)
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
  assert.ok(existsSync(join(out, 'offline.zip')))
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
  work(db)
  assert.equal(row().releases.length, 2)
  assert.equal(row().royaltyTitle, title)
  assert.equal(row().revision.previous, row().releases[0].root)
  run('editor', 'retract', { reason: '測試撤稿' })
  work(db)
  db.enqueue('stale', row().id, 'site', 'old')
  work(db)
  assert.match(readFileSync(join(dir, 'site', page), 'utf8'), /已撤稿.*2026-12-13/)
  assert.equal(inspect(here(db), trusted).editions.length, 0)
  assert.equal(readFileSync(join(dir, 'site', 'search.json'), 'utf8').includes('更正標題'), false)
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
  assert.throws(() => replay([register, review, { ...review, index: 2 }], map))
  assert.throws(() => replay([register, { ...register, index: 1 }], map))
  assert.throws(() => replay([review], map))
  assert.throws(() => replay([register], new Map()))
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
  run(author, 'recipient', { address: 'wallet:' + randomID(), previous: address })
  assert.equal((run('editor', 'simulation', simulation) as { units: string }).units, '40000000')
  assert.equal(
    (run('editor', 'simulation', { ...simulation, route: 'mail', claim: false }) as { status: string })
      .status,
    '模擬可領',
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
test('author ending a correction cannot replace the published text or restore cancelled media', async (t) => {
  const { db, ready, row, run, draft, author } = await fixture(t)
  ready()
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
  run(author, 'revokeMedia', { kind: '動畫' })
  assert.throws(() => run('editor', 'exportMedia', job))
  run('editor', 'correct', { summary: '請更正' })
  run(author, 'reply', { thread: row().threads.at(-1)!.id, body: '新稿' })
  run(author, 'revise', { seq: 1, draft: { ...draft, title: '尚未同意' } })
  run(author, 'withdraw')
  assert.equal(row().status, 'Published')
  assert.deepEqual(row().revision, original)
  assert.equal(row().discarded?.length, 1)
  assert.throws(() => run('editor', 'adapt', { kind: '動畫' }))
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
  run('keeper', 'staff', { name: 'referee', active: false, role: 'reviewer' })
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
