import { createPublicClient, createWalletClient, getAddress, http, parseAbi, isAddressEqual } from 'viem'
import { ensure, type Store } from './store.ts'
import { network, observe, registrations, type Registration } from './payouts.ts'

// RoyaltyAutoClaim v2, f43e779. The signer endpoint must enforce its own
// chain, destination, allowed method and spending policy. TEMSys never takes a key.
const abi = parseAbi([
  'function submissions(string title) view returns (address recipient,uint16 total,uint8 status,uint8 votes)',
  'function isAdmin(address caller) view returns (bool)',
  'function adminRegisterSubmission(string title,address royaltyRecipient)',
])
type Snapshot = { recipient: string; status: number; votes: number }
export type Gateway = {
  network: string
  read: (title: string, block: 'latest' | 'finalized') => Promise<Snapshot>
  register?: (title: string, recipient: string) => Promise<string>
}
export async function gateway(register: boolean): Promise<Gateway> {
  const net = network()
  const [chain, address] = net.split('/')
  const url = process.env.TEM_ROYALTY_RPC
  ensure(net !== 'local' && url && new URL(url).protocol === 'https:', '請先設定稿費網路、合約及 HTTPS RPC')
  const client = createPublicClient({ transport: http(url, { retryCount: 0 }) })
  ensure((await client.getChainId()) === Number(chain), '稿費網路不符')
  const contract = { abi, address: getAddress(address) }
  const result: Gateway = {
    network: net,
    async read(title, blockTag) {
      const [recipient, , status, votes] = await client.readContract({
        ...contract,
        functionName: 'submissions',
        args: [title],
        blockTag,
      })
      return { recipient, status, votes }
    },
  }
  if (register) {
    const endpoint = process.env.TEM_ROYALTY_SIGNER
    const account = getAddress(process.env.TEM_ROYALTY_ADMIN ?? '')
    ensure(endpoint && new URL(endpoint).protocol === 'https:', '請另行指定管理員簽署服務')
    const wallet = createWalletClient({ account, transport: http(endpoint, { retryCount: 0 }) })
    ensure(
      (await wallet.getChainId()) === Number(chain) &&
        (await client.readContract({ ...contract, functionName: 'isAdmin', args: [account] })),
      '管理員權限或網路不符',
    )
    result.register = async (title, to) =>
      wallet.writeContract({
        ...contract,
        chain: null,
        functionName: 'adminRegisterSubmission',
        args: [title, getAddress(to)],
      })
  }
  return result
}

function current(db: Store, p: Registration) {
  const row = db.getPaper(p.paper)?.row
  return (
    row?.status === 'Published' &&
    !row.locked &&
    row.royaltyTitle === p.title &&
    !db.royaltyTitleTaken(p.paper, p.title) &&
    db.one(
      'SELECT 1 FROM payouts WHERE paper=? AND network=? AND recipient=? AND title=?',
      p.paper,
      p.network,
      p.recipient,
      p.title,
    )
  )
}
async function reconcile(db: Store, service: Gateway, p: Registration) {
  const final = await service.read(p.title, 'finalized')
  if (final.status === 1 || final.status === 2) {
    db.tx(() => {
      ensure(current(db, p))
      observe(db, p.paper, p.network, {
        recipient: final.recipient,
        votes: final.votes,
        claimed: final.status === 2,
      })
    })
    return
  }
  ensure(final.status === 0, '未知稿費狀態')
  if (p.state !== 'pending' || p.tx || !service.register) return
  const latest = await service.read(p.title, 'latest')
  if (latest.status !== 0) return
  if (p.donation)
    ensure(isAddressEqual(getAddress(p.recipient), getAddress(process.env.TEM_TREASURY ?? '')), '金庫已變更')
  // Persist intent before the external call. An ambiguous response must be
  // reconciled with finalized state, never automatically sent a second time.
  const reserved = db.tx(
    () =>
      current(db, p) &&
      db.run(
        "UPDATE payouts SET state='check',updated=? WHERE paper=? AND state='pending' AND tx IS NULL",
        db.clock(),
        p.paper,
      ).changes,
  )
  if (!reserved) return
  const hash = await service.register(p.title, p.recipient)
  ensure(/^0x[\da-f]{64}$/i.test(hash), '缺少交易確認')
  db.run(
    "UPDATE payouts SET tx=?,state=CASE WHEN state='check' THEN 'pending' ELSE state END WHERE paper=?",
    hash,
    p.paper,
  )
}
export async function syncRoyalties(db: Store, service: Gateway) {
  ensure(
    !db.get('isolated-role') &&
      db.get('restored') !== 'hold' &&
      service.network !== 'local' &&
      service.network === network(),
  )
  const failures: string[] = []
  for (const p of registrations(db, service.network)) {
    try {
      await reconcile(db, service, p)
    } catch {
      failures.push(p.paper)
    }
  }
  return { failures }
}
