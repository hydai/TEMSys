import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { Store } from '../packages/store.ts'

test('a worker survives SQLite contention at startup and during a scheduled poll', async (t) => {
  mkdirSync('.local', { recursive: true })
  const dir = mkdtempSync(resolve('.local', 'worker-'))
  const db = new Store(dir)
  db.db.exec('BEGIN IMMEDIATE')
  const worker = spawn(process.execPath, ['apps/server.ts'], {
    env: { ...process.env, TEM_DATA: dir, TEM_JOB_MODE: 'worker' },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let log = ''
  worker.stderr.setEncoding('utf8').on('data', (chunk) => {
    log += chunk
  })
  t.after(async () => {
    if (worker.exitCode === null && worker.signalCode === null) {
      const exited = once(worker, 'exit')
      worker.kill('SIGTERM')
      await exited
    }
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function until(test: () => boolean) {
    for (let i = 0; i < 300; i++) {
      assert.equal(worker.exitCode, null, log)
      if (test()) return
      await wait(100)
    }
    assert.fail('Worker did not recover. ' + log)
  }
  for (const phase of ['startup', 'poll']) {
    if (phase === 'poll') db.db.exec('BEGIN IMMEDIATE')
    // A missing paper has a deterministic terminal outcome, without building a site.
    db.enqueue(phase, 'missing', 'publish', 'fixture')
    await until(() => log.includes('資料庫忙碌'))
    log = ''
    db.db.exec('COMMIT')
    await until(() => !!db.one("SELECT 1 FROM outbox WHERE k=? AND state='cancelled'", phase))
  }
})
