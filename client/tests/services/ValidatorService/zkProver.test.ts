import { expect } from 'chai'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  DEFAULT_ZK_PROVER_TIMEOUT_MS,
  parseZkProverTimeoutMs,
  proveBatch,
  type ProveBatchInput,
  type ProveBatchOutput,
} from '../../../src/services/ValidatorService/zkProver'

const SAMPLE_INPUT: ProveBatchInput = {
  packedActions: '0x0001aabb',
  packedSigs: '0x0001ccdd',
  domainSeparator: '0x' + 'ab'.repeat(32),
}

const SAMPLE_OUTPUT: ProveBatchOutput = {
  vkey: '0x' + '12'.repeat(32),
  publicValues: '0x' + '00'.repeat(128),
  proof: '0xdeadbeef',
  packedActionsHash: '0x' + 'aa'.repeat(32),
  packedSigsHash: '0x' + 'bb'.repeat(32),
  signersHash: '0x' + 'cc'.repeat(32),
  domainSeparator: '0x' + 'ab'.repeat(32),
}

function extractOutputPath(args: readonly string[]): string {
  const idx = args.indexOf('--output')
  if (idx === -1 || idx + 1 >= args.length) {
    throw new Error('missing --output arg')
  }
  return args[idx + 1]
}

async function listRemainingTempDirs(baseDir: string): Promise<string[]> {
  const entries = await fs.promises.readdir(baseDir)
  return entries.filter(e => e.startsWith('caw-zk-'))
}

describe('ValidatorService zkProver (ZK-4)', () => {
  let tmpBaseDir: string

  beforeEach(async () => {
    tmpBaseDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'caw-zk-prover-test-'))
  })

  afterEach(async () => {
    await fs.promises.rm(tmpBaseDir, { recursive: true, force: true })
  })

  it('parseZkProverTimeoutMs falls back to default on invalid inputs and accepts positive integers', () => {
    expect(parseZkProverTimeoutMs(undefined)).to.equal(DEFAULT_ZK_PROVER_TIMEOUT_MS)
    expect(parseZkProverTimeoutMs('')).to.equal(DEFAULT_ZK_PROVER_TIMEOUT_MS)
    expect(parseZkProverTimeoutMs('abc')).to.equal(DEFAULT_ZK_PROVER_TIMEOUT_MS)
    expect(parseZkProverTimeoutMs('0')).to.equal(DEFAULT_ZK_PROVER_TIMEOUT_MS)
    expect(parseZkProverTimeoutMs('-100')).to.equal(DEFAULT_ZK_PROVER_TIMEOUT_MS)
    expect(parseZkProverTimeoutMs('5000')).to.equal(5000)
  })

  it('(1) normal exit reads proof.json and cleans up caw-zk-* temp dir', async () => {
    const mockSpawn = ((_cmd: string, args: readonly string[]) => {
      const child = new EventEmitter() as any
      child.kill = () => true
      const outPath = extractOutputPath(args)
      setImmediate(() => {
        fs.writeFileSync(outPath, JSON.stringify(SAMPLE_OUTPUT))
        child.emit('exit', 0, null)
      })
      return child
    }) as any

    const res = await proveBatch(SAMPLE_INPUT, {
      spawnImpl: mockSpawn,
      tmpBaseDir,
      timeoutMs: 5000,
    })

    expect(res).to.deep.equal(SAMPLE_OUTPUT)
    expect(await listRemainingTempDirs(tmpBaseDir)).to.deep.equal([])
  })

  it('(2) non-zero child exit (e.g. high-s panic) rejects and cleans up caw-zk-* temp dir', async () => {
    const mockSpawn = (() => {
      const child = new EventEmitter() as any
      child.kill = () => true
      setImmediate(() => {
        child.emit('exit', 1, null)
      })
      return child
    }) as any

    let caught: Error | null = null
    try {
      await proveBatch(SAMPLE_INPUT, {
        spawnImpl: mockSpawn,
        tmpBaseDir,
        timeoutMs: 5000,
      })
    } catch (err: any) {
      caught = err
    }

    expect(caught).to.not.equal(null)
    expect(caught!.message).to.include('exited with code 1')
    expect(await listRemainingTempDirs(tmpBaseDir)).to.deep.equal([])
  })

  it('(3) timeout kills child process, rejects, and cleans up caw-zk-* temp dir', async () => {
    let killedSignal: string | null = null
    const mockSpawn = (() => {
      const child = new EventEmitter() as any
      child.kill = (sig?: string) => {
        killedSignal = sig ?? 'SIGTERM'
        return true
      }
      // Never emits exit on its own -> triggers timeout
      return child
    }) as any

    let caught: Error | null = null
    try {
      await proveBatch(SAMPLE_INPUT, {
        spawnImpl: mockSpawn,
        tmpBaseDir,
        timeoutMs: 30,
      })
    } catch (err: any) {
      caught = err
    }

    expect(caught).to.not.equal(null)
    expect(caught!.message).to.include('timed out')
    expect(killedSignal).to.equal('SIGTERM')
    expect(await listRemainingTempDirs(tmpBaseDir)).to.deep.equal([])
  })

  it('(4) corrupted proof.json rejects and cleans up caw-zk-* temp dir', async () => {
    const mockSpawn = ((_cmd: string, args: readonly string[]) => {
      const child = new EventEmitter() as any
      child.kill = () => true
      const outPath = extractOutputPath(args)
      setImmediate(() => {
        fs.writeFileSync(outPath, '{not valid json')
        child.emit('exit', 0, null)
      })
      return child
    }) as any

    let caught: Error | null = null
    try {
      await proveBatch(SAMPLE_INPUT, {
        spawnImpl: mockSpawn,
        tmpBaseDir,
        timeoutMs: 5000,
      })
    } catch (err: any) {
      caught = err
    }

    expect(caught).to.not.equal(null)
    expect(await listRemainingTempDirs(tmpBaseDir)).to.deep.equal([])
  })
})
