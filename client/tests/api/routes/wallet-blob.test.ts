import { expect } from 'chai'
import express from 'express'
import request from 'supertest'
import {
  createPutWalletBlobHandler,
  formatWalletBlobRetrieveResponse,
  type PutWalletBlobDeps,
  type PutWalletBlobTx,
} from '../../../src/api/routes/wallet-blob'

const OWNER_ADDR = '0x1111111111111111111111111111111111111111'
const OLD_PUBKEY_ADDR = '0x9999999999999999999999999999999999999999'
const NEW_PUBKEY_ADDR = '0x2222222222222222222222222222222222222222'
const VALID_CHALLENGE = '0x' + 'aa'.repeat(32)
const VALID_SIGNATURE = '0x' + 'bb'.repeat(65)
const OLD_BLOB = JSON.stringify({
  version: 1,
  ciphertext: '0x' + '11'.repeat(32),
  pubkeyAddress: OLD_PUBKEY_ADDR,
})
const OLD_PRF_BLOB = JSON.stringify({
  version: 2,
  kdf: 'prf',
  ciphertext: '0x' + '22'.repeat(32),
  pubkeyAddress: OLD_PUBKEY_ADDR,
})
const EXISTING_DM_BLOB = JSON.stringify({
  version: 1,
  ciphertext: '0x' + '33'.repeat(32),
  pubkeyAddress: OLD_PUBKEY_ADDR,
})
const EXISTING_DM_PRF_BLOB = JSON.stringify({
  version: 2,
  kdf: 'prf',
  ciphertext: '0x' + '44'.repeat(32),
  pubkeyAddress: OLD_PUBKEY_ADDR,
})
const VALID_BLOB = JSON.stringify({
  version: 1,
  ciphertext: '0x' + 'cc'.repeat(32),
  pubkeyAddress: NEW_PUBKEY_ADDR,
})

interface StoredRow {
  address: string
  blob: string
  prfBlob: string | null
  dmBlob: string | null
  dmPrfBlob: string | null
  version: number
  email: null
}

function buildApp(
  overrides: Partial<PutWalletBlobDeps> = {},
  initialRow: StoredRow | null = null,
) {
  let row: StoredRow | null = initialRow ? { ...initialRow } : null

  const calls: {
    findUser: string[]
    consumeChallenge: Array<[number, string]>
    verifyPasskey: Array<[string, string, string]>
    create: Array<unknown>
    updateMany: Array<unknown>
  } = {
    findUser: [],
    consumeChallenge: [],
    verifyPasskey: [],
    create: [],
    updateMany: [],
  }

  const defaultRunTransaction: PutWalletBlobDeps['runTransaction'] = async (fn) => {
    // Snapshot for atomic rollback simulation on error.
    const snapshot = row ? { ...row } : null
    const tx: PutWalletBlobTx = {
      walletBlob: {
        findUnique: async ({ where }) => {
          if (!row || row.address !== where.address) return null
          return {
            blob: row.blob,
            prfBlob: row.prfBlob,
            dmBlob: row.dmBlob,
            dmPrfBlob: row.dmPrfBlob,
            version: row.version,
          }
        },
        create: async ({ data }) => {
          calls.create.push(data)
          row = {
            address: data.address,
            blob: data.blob,
            prfBlob: null,
            dmBlob: data.dmBlob ?? null,
            dmPrfBlob: null,
            version: data.version,
            email: null,
          }
          return row
        },
        updateMany: async ({ where, data }) => {
          calls.updateMany.push({ where, data })
          if (
            !row ||
            row.address !== where.address ||
            row.blob !== where.blob ||
            row.dmBlob !== where.dmBlob ||
            row.dmPrfBlob !== where.dmPrfBlob ||
            row.version !== where.version
          ) {
            return { count: 0 }
          }
          row = {
            ...row,
            blob: data.blob,
            version: data.version,
            email: data.email,
            dmBlob: data.dmBlob !== undefined ? data.dmBlob : row.dmBlob,
            dmPrfBlob: data.dmPrfBlob !== undefined ? data.dmPrfBlob : row.dmPrfBlob,
          }
          return { count: 1 }
        },
      },
    }
    try {
      return await fn(tx)
    } catch (err) {
      row = snapshot
      throw err
    }
  }

  const deps: PutWalletBlobDeps = {
    findUser: async (address) => {
      calls.findUser.push(address)
      return { tokenId: 42, address: OWNER_ADDR }
    },
    consumeChallenge: async (tokenId, challenge) => {
      calls.consumeChallenge.push([tokenId, challenge])
      return true
    },
    verifyPasskey: async (ownerAddress, challenge, signature) => {
      calls.verifyPasskey.push([ownerAddress, challenge, signature])
      return true
    },
    runTransaction: defaultRunTransaction,
    ...overrides,
  }

  const app = express()
  app.use(express.json())
  app.put('/api/wallet/blob', createPutWalletBlobHandler(deps))
  return { app, calls, getRow: () => row }
}

describe('PUT /api/wallet/blob (passkey-gated update with atomic DM key preservation)', () => {
  it('rejects invalid address with 400', async () => {
    const { app } = buildApp()
    const res = await request(app)
      .put('/api/wallet/blob')
      .send({
        address: 'not-an-address',
        blob: VALID_BLOB,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(400)

    expect(res.body.error).to.equal('Invalid address')
  })

  it('rejects blob missing pubkeyAddress or ciphertext with 400', async () => {
    const { app } = buildApp()
    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: JSON.stringify({ ciphertext: '0x1234' }),
        expectedVersion: 0,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(400)

    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: JSON.stringify({ ciphertext: '0x1234', pubkeyAddress: '0xbad' }),
        expectedVersion: 0,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(400)
  })

  it('rejects invalid challenge or signature format with 400', async () => {
    const { app } = buildApp()
    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 0,
        challenge: '0x1234',
        signature: VALID_SIGNATURE,
      })
      .expect(400)

    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 0,
        challenge: VALID_CHALLENGE,
        signature: 'not-hex',
      })
      .expect(400)
  })

  it('returns 404 when no user exists for address', async () => {
    const { app } = buildApp({ findUser: async () => null })
    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 0,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(404)
  })

  it('returns 400 when challenge is expired or missing', async () => {
    const { app } = buildApp({ consumeChallenge: async () => false })
    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 0,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(400)
  })

  it('returns 503 when on-chain passkey verification throws an infra error', async () => {
    const { app } = buildApp({
      verifyPasskey: async () => {
        throw new Error('RPC timeout')
      },
    })
    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 0,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(503)
  })

  it('returns 401 when passkey signature is invalid', async () => {
    const { app, calls } = buildApp({ verifyPasskey: async () => false })
    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 0,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(401)

    expect(calls.create).to.have.lengthOf(0)
    expect(calls.updateMany).to.have.lengthOf(0)
  })

  it('creates WalletBlob when no existing row is present', async () => {
    const mixedCaseAddr = '0xAbCdEf1234567890AbCdEf1234567890AbCdEf12'
    const { app, calls, getRow } = buildApp({
      findUser: async () => ({ tokenId: 99, address: mixedCaseAddr }),
    })

    const res = await request(app)
      .put('/api/wallet/blob')
      .send({
        address: mixedCaseAddr,
        blob: VALID_BLOB,
        expectedVersion: 0,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(200)

    expect(res.body).to.deep.equal({ ok: true, version: 1 })
    expect(calls.consumeChallenge).to.deep.equal([[99, VALID_CHALLENGE]])
    expect(calls.verifyPasskey).to.deep.equal([
      [mixedCaseAddr, VALID_CHALLENGE, VALID_SIGNATURE],
    ])
    expect(getRow()).to.deep.equal({
      address: mixedCaseAddr.toLowerCase(),
      blob: VALID_BLOB,
      prfBlob: null,
      dmBlob: null,
      dmPrfBlob: null,
      version: 1,
      email: null,
    })
  })

  it('atomically preserves old blob and prfBlob into dmBlob and dmPrfBlob for unmigrated users', async () => {
    const { app, getRow } = buildApp(
      {},
      {
        address: OWNER_ADDR.toLowerCase(),
        blob: OLD_BLOB,
        prfBlob: OLD_PRF_BLOB,
        dmBlob: null,
        dmPrfBlob: null,
        version: 1,
        email: null,
      },
    )

    const res = await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(200)

    expect(res.body).to.deep.equal({ ok: true, version: 2 })
    expect(getRow()).to.deep.equal({
      address: OWNER_ADDR.toLowerCase(),
      blob: VALID_BLOB,
      prfBlob: OLD_PRF_BLOB,
      dmBlob: OLD_BLOB,
      dmPrfBlob: OLD_PRF_BLOB,
      version: 2,
      email: null,
    })
  })

  it('updates only blob and never overwrites existing dmBlob or dmPrfBlob for migrated users', async () => {
    const { app, getRow } = buildApp(
      {},
      {
        address: OWNER_ADDR.toLowerCase(),
        blob: OLD_BLOB,
        prfBlob: OLD_PRF_BLOB,
        dmBlob: EXISTING_DM_BLOB,
        dmPrfBlob: EXISTING_DM_PRF_BLOB,
        version: 1,
        email: null,
      },
    )

    const res = await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(200)

    expect(res.body).to.deep.equal({ ok: true, version: 2 })
    expect(getRow()).to.deep.equal({
      address: OWNER_ADDR.toLowerCase(),
      blob: VALID_BLOB,
      prfBlob: OLD_PRF_BLOB,
      dmBlob: EXISTING_DM_BLOB,
      dmPrfBlob: EXISTING_DM_PRF_BLOB,
      version: 2,
      email: null,
    })
  })

  it('returns 409 Conflict and leaves existing record intact when concurrent update causes CAS count === 0', async () => {
    const initial: StoredRow = {
      address: OWNER_ADDR.toLowerCase(),
      blob: OLD_BLOB,
      prfBlob: OLD_PRF_BLOB,
      dmBlob: null,
      dmPrfBlob: null,
      version: 1,
      email: null,
    }
    const { app, getRow } = buildApp(
      {
        runTransaction: async (fn) => {
          const tx: PutWalletBlobTx = {
            walletBlob: {
              findUnique: async () => ({
                blob: initial.blob,
                prfBlob: initial.prfBlob,
                dmBlob: initial.dmBlob,
                dmPrfBlob: initial.dmPrfBlob,
                version: initial.version,
              }),
              create: async () => {
                throw new Error('should not create')
              },
              updateMany: async () => ({ count: 0 }),
            },
          }
          return fn(tx)
        },
      },
      initial,
    )

    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(409)

    expect(getRow()).to.deep.equal(initial)
  })

  it('rolls back and preserves old blob when an error occurs inside the transaction', async () => {
    const initial: StoredRow = {
      address: OWNER_ADDR.toLowerCase(),
      blob: OLD_BLOB,
      prfBlob: OLD_PRF_BLOB,
      dmBlob: null,
      dmPrfBlob: null,
      version: 1,
      email: null,
    }
    const { app, getRow } = buildApp(
      {
        runTransaction: async (fn) => {
          const tx: PutWalletBlobTx = {
            walletBlob: {
              findUnique: async () => ({
                blob: initial.blob,
                prfBlob: initial.prfBlob,
                dmBlob: initial.dmBlob,
                dmPrfBlob: initial.dmPrfBlob,
                version: initial.version,
              }),
              create: async () => {
                throw new Error('should not create')
              },
              updateMany: async () => {
                throw new Error('Simulated DB write failure')
              },
            },
          }
          return fn(tx)
        },
      },
      initial,
    )

    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(500)

    expect(getRow()).to.deep.equal(initial)
  })

  it('atomically updates both blob and re-encrypted dmBlob while preserving dmPrfBlob', async () => {
    const reencryptedDmBlob = JSON.stringify({
      version: 1,
      ciphertext: '0x' + 'ee'.repeat(32),
      pubkeyAddress: OLD_PUBKEY_ADDR,
    })
    const { app, getRow } = buildApp(
      {},
      {
        address: OWNER_ADDR.toLowerCase(),
        blob: OLD_BLOB,
        prfBlob: OLD_PRF_BLOB,
        dmBlob: EXISTING_DM_BLOB,
        dmPrfBlob: null,
        version: 1,
        email: null,
      },
    )

    const res = await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        dmBlob: reencryptedDmBlob,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(200)

    expect(res.body).to.deep.equal({ ok: true, version: 2 })
    expect(getRow()).to.deep.equal({
      address: OWNER_ADDR.toLowerCase(),
      blob: VALID_BLOB,
      prfBlob: OLD_PRF_BLOB,
      dmBlob: reencryptedDmBlob,
      dmPrfBlob: OLD_PRF_BLOB,
      version: 2,
      email: null,
    })
  })

  it('rejects malformed dmBlob with 400', async () => {
    const { app } = buildApp()
    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        dmBlob: JSON.stringify({ ciphertext: '0x1234' }),
        expectedVersion: 0,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(400)
  })

  it('returns 409 Conflict when PUT with re-encrypted dmBlob hits CAS conflict and preserves existing row', async () => {
    const reencryptedDmBlob = JSON.stringify({
      version: 1,
      ciphertext: '0x' + 'ee'.repeat(32),
      pubkeyAddress: OLD_PUBKEY_ADDR,
    })
    const initial: StoredRow = {
      address: OWNER_ADDR.toLowerCase(),
      blob: OLD_BLOB,
      prfBlob: OLD_PRF_BLOB,
      dmBlob: EXISTING_DM_BLOB,
      dmPrfBlob: EXISTING_DM_PRF_BLOB,
      version: 1,
      email: null,
    }
    const { app, getRow } = buildApp(
      {
        runTransaction: async (fn) => {
          const tx: PutWalletBlobTx = {
            walletBlob: {
              findUnique: async () => ({
                blob: initial.blob,
                prfBlob: initial.prfBlob,
                dmBlob: initial.dmBlob,
                dmPrfBlob: initial.dmPrfBlob,
                version: initial.version,
              }),
              create: async () => {
                throw new Error('should not create')
              },
              updateMany: async () => ({ count: 0 }),
            },
          }
          return fn(tx)
        },
      },
      initial,
    )

    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        dmBlob: reencryptedDmBlob,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(409)

    expect(getRow()).to.deep.equal(initial)
  })

  it('returns 200 alreadySynced on same-payload retry after lost response (expectedVersion: 1 -> 2)', async () => {
    const reencryptedDmBlob = JSON.stringify({
      version: 1,
      ciphertext: '0x' + 'ee'.repeat(32),
      pubkeyAddress: OLD_PUBKEY_ADDR,
    })
    const { app, getRow } = buildApp(
      {},
      {
        address: OWNER_ADDR.toLowerCase(),
        blob: OLD_BLOB,
        prfBlob: OLD_PRF_BLOB,
        dmBlob: null,
        dmPrfBlob: null,
        version: 1,
        email: null,
      },
    )

    const first = await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        dmBlob: reencryptedDmBlob,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(200)
    expect(first.body).to.deep.equal({ ok: true, version: 2 })

    // Retry same payload with original expectedVersion: 1
    const retry = await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        dmBlob: reencryptedDmBlob,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(200)
    expect(retry.body).to.deep.equal({ ok: true, version: 2, alreadySynced: true })
    expect(getRow()?.version).to.equal(2)
    expect(getRow()?.dmBlob).to.equal(reencryptedDmBlob)
  })

  it('rejects delayed stale retry from device A with 409 after device B updated version 1 -> 2', async () => {
    const blobB = JSON.stringify({
      version: 1,
      ciphertext: '0x' + 'dd'.repeat(32),
      pubkeyAddress: NEW_PUBKEY_ADDR,
    })
    const { app, getRow } = buildApp(
      {},
      {
        address: OWNER_ADDR.toLowerCase(),
        blob: OLD_BLOB,
        prfBlob: OLD_PRF_BLOB,
        dmBlob: EXISTING_DM_BLOB,
        dmPrfBlob: EXISTING_DM_PRF_BLOB,
        version: 1,
        email: null,
      },
    )

    // Device B updates 1 -> 2
    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: blobB,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(200)

    // Device A delayed retry with stale expectedVersion: 1 and different blobA
    const staleRes = await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(409)

    expect(staleRes.body.code).to.equal('STALE_BACKUP_VERSION')
    expect(staleRes.body.currentVersion).to.equal(2)
    expect(getRow()?.blob).to.equal(blobB)
    expect(getRow()?.dmBlob).to.equal(EXISTING_DM_BLOB)
  })

  it('supports sequential multi-device rotations (1 -> 2 -> 3) and rejects old expectedVersion: 1', async () => {
    const blob2 = JSON.stringify({
      version: 1,
      ciphertext: '0x' + '2a'.repeat(32),
      pubkeyAddress: NEW_PUBKEY_ADDR,
    })
    const blob3 = JSON.stringify({
      version: 1,
      ciphertext: '0x' + '3a'.repeat(32),
      pubkeyAddress: '0x3333333333333333333333333333333333333333',
    })
    const { app, getRow } = buildApp(
      {},
      {
        address: OWNER_ADDR.toLowerCase(),
        blob: OLD_BLOB,
        prfBlob: OLD_PRF_BLOB,
        dmBlob: null,
        dmPrfBlob: null,
        version: 1,
        email: null,
      },
    )

    // Device A: 1 -> 2
    const r1 = await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: blob2,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(200)
    expect(r1.body).to.deep.equal({ ok: true, version: 2 })

    // Device B: 2 -> 3
    const r2 = await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: blob3,
        expectedVersion: 2,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(200)
    expect(r2.body).to.deep.equal({ ok: true, version: 3 })
    expect(getRow()?.dmBlob).to.equal(OLD_BLOB)
    expect(getRow()?.dmPrfBlob).to.equal(OLD_PRF_BLOB)

    // Device A stale retry with expectedVersion: 1 -> 409
    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: blob2,
        expectedVersion: 1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(409)
    expect(getRow()?.blob).to.equal(blob3)
    expect(getRow()?.version).to.equal(3)
  })

  it('rejects missing or invalid expectedVersion (undefined, negative, float) with 400 and includes version in retrieve response', async () => {
    const { app } = buildApp()
    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(400)

    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: -1,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(400)

    await request(app)
      .put('/api/wallet/blob')
      .send({
        address: OWNER_ADDR,
        blob: VALID_BLOB,
        expectedVersion: 1.5,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(400)

    const retrievePayload = formatWalletBlobRetrieveResponse({
      blob: VALID_BLOB,
      prfBlob: null,
      sessionPrfBlob: null,
      dmBlob: OLD_BLOB,
      dmPrfBlob: OLD_PRF_BLOB,
      version: 3,
    })
    expect(retrievePayload.version).to.equal(3)
  })
})
