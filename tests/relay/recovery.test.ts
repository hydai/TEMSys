import test from 'node:test'
import { scratch } from './fixture.ts'
import { capture } from './replacement.ts'
import { rehearse } from './standby.ts'

delete process.env.TEM_MIRROR
delete process.env.TEM_REVIEWED_LEGACY_TIP
delete process.env.TEM_READER_ORIGIN

test('a replacement issuer and editorial service resume from independent recovery points', async (t) => {
  const archives = scratch(t)
  await rehearse(t, archives, await capture(archives))
})
