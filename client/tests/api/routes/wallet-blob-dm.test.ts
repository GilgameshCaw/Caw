import { expect } from 'chai'
import express, { type Request } from 'express'
import request from 'supertest'
import {
  createPostDmBlobHandler,
  formatWalletBlobRetrieveResponse,
  type PostDmBlobDeps,
} from '../../../src/api/routes/wallet-blob'

const OWNER_ADDR = '0x1111111111111111111111111111111111111111'
const DM_PUBKEY_ADDR = '0x2222222222222222222222222222222222222222'
const VALID_CHALLENGE = '0x' + 'aa'.repeat(32)
const VALID_SIGNATURE = '0x' + 'bb'.repeat(65)
const VALID_DM_BLOB = JSON.stringify({
  version: 1,
  ciphertext: '0x' + 'cc'.repeat(32),
  pubkeyAddress: DM_PUBKEY_ADDR,
})
const VALID_DM_PRF_BLOB = JSON.stringify({
  version: 2,
  kdf: 'prf',
  ciphertext: '0x' + 'dd'.repeat(32),
  pubkeyAddress: DM_PUBKEY_ADDR,
})

function buildApp(
  overrides: Partial<PostDmBlobDeps> = {},
  sessionData?: { authorizedAddresses?: string[]; authorizedTokenIds?: number[] },
) {
  const calls: {
    updateMany: Array<[unknown, unknown]>
    update: Array<[string, unknown]>
    consumeChallenge: Array<[number, string]>
    verifyPasskey: Array<[string, string, string]>
  } = {
    updateMany: [],
    update: [],
    consumeChallenge: [],
    verifyPasskey: [],
  }

  const deps: PostDmBlobDeps = {
    findUser: async () => ({ tokenId: 42, address: OWNER_ADDR }),
    extractSession: async (req: Request) => {
      if (sessionData) {
        req.sessionData = sessionData as Request['sessionData']
      }
    },
    findWalletBlob: async (addr) => ({ address: addr }),
    updateManyWalletBlob: async (where, data) => {
      calls.updateMany.push([where, data])
      return { count: 1 }
    },
    consumeChallenge: async (tokenId, challenge) => {
      calls.consumeChallenge.push([tokenId, challenge])
      return true
    },
    verifyPasskey: async (ownerAddress, challenge, signature) => {
      calls.verifyPasskey.push([ownerAddress, challenge, signature])
      return true
    },
    updateWalletBlob: async (addr, data) => {
      calls.update.push([addr, data])
      return { address: addr, ...data }
    },
    ...overrides,
  }

  const app = express()
  app.use(express.json())
  app.post('/api/wallet/blob/dm', createPostDmBlobHandler(deps))
  return { app, calls }
}

describe('POST /api/wallet/blob/dm & retrieve dmBlob/dmPrfBlob', () => {
  it('returns 400 on invalid address, missing blobs, or invalid envelope shapes', async () => {
    const { app } = buildApp()
    await request(app)
      .post('/api/wallet/blob/dm')
      .send({ address: 'bad', dmBlob: VALID_DM_BLOB })
      .expect(400)

    await request(app)
      .post('/api/wallet/blob/dm')
      .send({ address: OWNER_ADDR })
      .expect(400)

    await request(app)
      .post('/api/wallet/blob/dm')
      .send({ address: OWNER_ADDR, dmBlob: JSON.stringify({ ciphertext: '0x12' }) })
      .expect(400)

    await request(app)
      .post('/api/wallet/blob/dm')
      .send({ address: OWNER_ADDR, dmPrfBlob: JSON.stringify({ version: 1, kdf: 'argon2id', ciphertext: '0x12' }) })
      .expect(400)
  })

  it('returns 404 when user does not exist', async () => {
    const { app } = buildApp({ findUser: async () => null })
    await request(app)
      .post('/api/wallet/blob/dm')
      .send({ address: OWNER_ADDR, dmBlob: VALID_DM_BLOB })
      .expect(404)
  })

  it('returns 401 for unauthenticated write without passkey proof', async () => {
    const { app } = buildApp()
    await request(app)
      .post('/api/wallet/blob/dm')
      .send({ address: OWNER_ADDR, dmBlob: VALID_DM_BLOB })
      .expect(401)
  })

  it('allows session-authed first-write with atomic null guard (200)', async () => {
    const { app, calls } = buildApp({}, { authorizedAddresses: [OWNER_ADDR] })
    const res = await request(app)
      .post('/api/wallet/blob/dm')
      .send({ address: OWNER_ADDR, dmBlob: VALID_DM_BLOB, dmPrfBlob: VALID_DM_PRF_BLOB })
      .expect(200)

    expect(res.body).to.deep.equal({ ok: true })
    expect(calls.updateMany).to.deep.equal([
      [
        { address: OWNER_ADDR.toLowerCase(), dmBlob: null, dmPrfBlob: null },
        { dmBlob: VALID_DM_BLOB, dmPrfBlob: VALID_DM_PRF_BLOB },
      ],
    ])
  })

  it('rejects session-authed overwrite with 409 when field already exists', async () => {
    const { app } = buildApp(
      { updateManyWalletBlob: async () => ({ count: 0 }) },
      { authorizedTokenIds: [42] },
    )
    await request(app)
      .post('/api/wallet/blob/dm')
      .send({ address: OWNER_ADDR, dmBlob: VALID_DM_BLOB })
      .expect(409)
  })

  it('allows passkey-gated overwrite (200) and only updates provided DM fields', async () => {
    const { app, calls } = buildApp()
    const res = await request(app)
      .post('/api/wallet/blob/dm')
      .send({
        address: OWNER_ADDR,
        dmPrfBlob: VALID_DM_PRF_BLOB,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(200)

    expect(res.body).to.deep.equal({ ok: true })
    expect(calls.consumeChallenge).to.deep.equal([[42, VALID_CHALLENGE]])
    expect(calls.verifyPasskey).to.deep.equal([[OWNER_ADDR, VALID_CHALLENGE, VALID_SIGNATURE]])
    expect(calls.update).to.deep.equal([
      [OWNER_ADDR.toLowerCase(), { dmPrfBlob: VALID_DM_PRF_BLOB }],
    ])
  })

  it('rejects invalid passkey signature with 401', async () => {
    const { app, calls } = buildApp({ verifyPasskey: async () => false })
    await request(app)
      .post('/api/wallet/blob/dm')
      .send({
        address: OWNER_ADDR,
        dmBlob: VALID_DM_BLOB,
        challenge: VALID_CHALLENGE,
        signature: VALID_SIGNATURE,
      })
      .expect(401)

    expect(calls.update).to.have.lengthOf(0)
  })

  it('formatWalletBlobRetrieveResponse includes dmBlob and dmPrfBlob', () => {
    const res = formatWalletBlobRetrieveResponse({
      blob: '{"ciphertext":"0x1"}',
      prfBlob: null,
      sessionPrfBlob: null,
      dmBlob: VALID_DM_BLOB,
      dmPrfBlob: VALID_DM_PRF_BLOB,
    })
    expect(res).to.deep.equal({
      blob: '{"ciphertext":"0x1"}',
      prfBlob: null,
      sessionPrfBlob: null,
      dmBlob: VALID_DM_BLOB,
      dmPrfBlob: VALID_DM_PRF_BLOB,
      version: 1,
    })
  })
})
