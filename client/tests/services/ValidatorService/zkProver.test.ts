import { expect } from 'chai'
import { spawn as realSpawn } from 'child_process'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  DEFAULT_ZK_PROVER_TIMEOUT_MS,
  MAX_ZK_PROVER_TIMEOUT_MS,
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
        killGraceMs: 30,
      })
    } catch (err: any) {
      caught = err
    }

    expect(caught).to.not.equal(null)
    expect(caught!.message).to.include('timed out')
    expect(killedSignal).to.equal('SIGKILL')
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

  it('(a) real child + grandchild process group is terminated on timeout and temp dir is cleaned up', async () => {
    const pidFile = path.join(tmpBaseDir, 'grandchild.pid')
    let parentPid = 0

    const parentScript = `
      const { spawn } = require('child_process');
      const fs = require('fs');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));
      setInterval(() => {}, 1000);
    `

    const spawnWrapper = ((_cmd: string, _args: readonly string[], options: any) => {
      const child = realSpawn(process.execPath, ['-e', parentScript], {
        detached: options?.detached,
        stdio: 'ignore',
      })
      parentPid = child.pid ?? 0
      return child
    }) as any

    let caught: Error | null = null
    try {
      await proveBatch(SAMPLE_INPUT, {
        spawnImpl: spawnWrapper,
        tmpBaseDir,
        timeoutMs: 300,
        killGraceMs: 200,
      })
    } catch (err: any) {
      caught = err
    }

    expect(caught).to.not.equal(null)
    expect(caught!.message).to.include('timed out')
    expect(parentPid).to.be.greaterThan(0)

    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
    expect(grandchildPid).to.be.greaterThan(0)

    // Brief poll to allow OS to reap killed processes
    const waitDead = async (pid: number) => {
      for (let i = 0; i < 20; i++) {
        try {
          process.kill(pid, 0)
          await new Promise(r => setTimeout(r, 25))
        } catch (err: any) {
          if (err?.code === 'ESRCH') return true
        }
      }
      return false
    }

    expect(await waitDead(parentPid)).to.equal(true)
    expect(await waitDead(grandchildPid)).to.equal(true)
    expect(await listRemainingTempDirs(tmpBaseDir)).to.deep.equal([])
  })

  it('(b) real child ignoring SIGTERM is escalated to SIGKILL after killGraceMs and temp dir is cleaned up', async () => {
    let childPid = 0
    const readyFile = path.join(tmpBaseDir, 'sigterm-ready')
    const script = `
      const fs = require('fs');
      process.on('SIGTERM', () => {});
      fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');
      setInterval(() => {}, 1000);
    `

    const spawnWrapper = ((_cmd: string, _args: readonly string[], options: any) => {
      const child = realSpawn(process.execPath, ['-e', script], {
        detached: options?.detached,
        stdio: 'ignore',
      })
      childPid = child.pid ?? 0
      return child
    }) as any

    let caught: Error | null = null
    try {
      await proveBatch(SAMPLE_INPUT, {
        spawnImpl: spawnWrapper,
        tmpBaseDir,
        timeoutMs: 250,
        killGraceMs: 150,
      })
    } catch (err: any) {
      caught = err
    }

    expect(caught).to.not.equal(null)
    expect(caught!.message).to.include('timed out')
    expect(childPid).to.be.greaterThan(0)

    let dead = false
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(childPid, 0)
        await new Promise(r => setTimeout(r, 25))
      } catch (err: any) {
        if (err?.code === 'ESRCH') {
          dead = true
          break
        }
      }
    }
    expect(dead).to.equal(true)
    expect(await listRemainingTempDirs(tmpBaseDir)).to.deep.equal([])
  })

  it('(c) spawn error (ENOENT) rejects and cleans up caw-zk-* temp dir', async () => {
    const mockSpawn = (() => {
      const child = new EventEmitter() as any
      child.kill = () => true
      setImmediate(() => {
        const err = Object.assign(new Error('spawn cargo ENOENT'), { code: 'ENOENT' })
        child.emit('error', err)
      })
      return child
    }) as any

    let caught: any = null
    try {
      await proveBatch(SAMPLE_INPUT, {
        spawnImpl: mockSpawn,
        tmpBaseDir,
        timeoutMs: 5000,
      })
    } catch (err) {
      caught = err
    }

    expect(caught).to.not.equal(null)
    expect(caught.code).to.equal('ENOENT')
    expect(await listRemainingTempDirs(tmpBaseDir)).to.deep.equal([])
  })

  it('(d) race between timeout and normal exit (code 0) settles cleanly without double-settle', async () => {
    const mockSpawn = ((_cmd: string, args: readonly string[]) => {
      const child = new EventEmitter() as any
      const outPath = extractOutputPath(args)
      child.kill = () => {
        // Simulate child finishing right as SIGTERM arrives
        fs.writeFileSync(outPath, JSON.stringify(SAMPLE_OUTPUT))
        child.emit('exit', 0, null)
        return true
      }
      return child
    }) as any

    let caught: Error | null = null
    try {
      await proveBatch(SAMPLE_INPUT, {
        spawnImpl: mockSpawn,
        tmpBaseDir,
        timeoutMs: 25,
        killGraceMs: 50,
      })
    } catch (err: any) {
      caught = err
    }

    expect(caught).to.not.equal(null)
    expect(caught!.message).to.include('timed out')
    expect(await listRemainingTempDirs(tmpBaseDir)).to.deep.equal([])
  })

  it('(g) parseZkProverTimeoutMs clamps values above MAX_ZK_PROVER_TIMEOUT_MS to 2_147_483_647', () => {
    expect(parseZkProverTimeoutMs(String(MAX_ZK_PROVER_TIMEOUT_MS))).to.equal(MAX_ZK_PROVER_TIMEOUT_MS)
    expect(parseZkProverTimeoutMs(String(MAX_ZK_PROVER_TIMEOUT_MS + 1))).to.equal(MAX_ZK_PROVER_TIMEOUT_MS)
    expect(parseZkProverTimeoutMs('999999999999')).to.equal(MAX_ZK_PROVER_TIMEOUT_MS)
  })

  it('(h) surviving grandchild ignoring SIGTERM is escalated to SIGKILL even after parent exits immediately on SIGTERM', async () => {
    const pidFile = path.join(tmpBaseDir, 'surviving-grandchild.pid')

    const parentScript = `
      const { spawn } = require('child_process');
      const fs = require('fs');
      const grand = spawn(
        process.execPath,
        ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
        { stdio: 'ignore' }
      );
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));
      process.on('SIGTERM', () => process.exit(0));
      setInterval(() => {}, 1000);
    `

    const spawnWrapper = ((_cmd: string, _args: readonly string[], options: any) => {
      return realSpawn(process.execPath, ['-e', parentScript], {
        detached: options?.detached,
        stdio: 'ignore',
      })
    }) as any

    let caught: Error | null = null
    try {
      await proveBatch(SAMPLE_INPUT, {
        spawnImpl: spawnWrapper,
        tmpBaseDir,
        timeoutMs: 300,
        killGraceMs: 150,
      })
    } catch (err: any) {
      caught = err
    }

    expect(caught).to.not.equal(null)
    expect(caught!.message).to.include('timed out')

    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
    expect(grandchildPid).to.be.greaterThan(0)

    let dead = false
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(grandchildPid, 0)
        await new Promise(r => setTimeout(r, 25))
      } catch (err: any) {
        if (err?.code === 'ESRCH') {
          dead = true
          break
        }
      }
    }
    expect(dead).to.equal(true)
    expect(await listRemainingTempDirs(tmpBaseDir)).to.deep.equal([])
  })

  it('(i) does not leak process exit, SIGTERM, or SIGINT listeners across normal, error, and timeout runs', async () => {
    const beforeExit = process.listenerCount('exit')
    const beforeTerm = process.listenerCount('SIGTERM')
    const beforeInt = process.listenerCount('SIGINT')

    const assertCountsUnchanged = () => {
      expect(process.listenerCount('exit')).to.equal(beforeExit)
      expect(process.listenerCount('SIGTERM')).to.equal(beforeTerm)
      expect(process.listenerCount('SIGINT')).to.equal(beforeInt)
    }

    // 1. Normal
    const okSpawn = ((_cmd: string, args: readonly string[]) => {
      const child = new EventEmitter() as any
      child.kill = () => true
      const outPath = extractOutputPath(args)
      setImmediate(() => {
        fs.writeFileSync(outPath, JSON.stringify(SAMPLE_OUTPUT))
        child.emit('exit', 0, null)
      })
      return child
    }) as any
    await proveBatch(SAMPLE_INPUT, { spawnImpl: okSpawn, tmpBaseDir, timeoutMs: 5000 })
    assertCountsUnchanged()

    // 2. Error
    const errSpawn = (() => {
      const child = new EventEmitter() as any
      child.kill = () => true
      setImmediate(() => child.emit('exit', 1, null))
      return child
    }) as any
    try {
      await proveBatch(SAMPLE_INPUT, { spawnImpl: errSpawn, tmpBaseDir, timeoutMs: 5000 })
    } catch {
      // expected
    }
    assertCountsUnchanged()

    // 3. Timeout
    const hangSpawn = (() => {
      const child = new EventEmitter() as any
      child.kill = () => true
      return child
    }) as any
    try {
      await proveBatch(SAMPLE_INPUT, { spawnImpl: hangSpawn, tmpBaseDir, timeoutMs: 20, killGraceMs: 20 })
    } catch {
      // expected
    }
    assertCountsUnchanged()
  })

  async function waitForFile(filePath: string, maxAttempts = 60, intervalMs = 50): Promise<string> {
    for (let i = 0; i < maxAttempts; i++) {
      if (fs.existsSync(filePath)) {
        const content = fs.readFileSync(filePath, 'utf8').trim()
        if (content.length > 0) return content
      }
      await new Promise(r => setTimeout(r, intervalMs))
    }
    throw new Error(`Timed out waiting for ${filePath}`)
  }

  async function waitProcessDead(pid: number, maxAttempts = 40, intervalMs = 50): Promise<boolean> {
    for (let i = 0; i < maxAttempts; i++) {
      try {
        process.kill(pid, 0)
        await new Promise(r => setTimeout(r, intervalMs))
      } catch (err: any) {
        if (err?.code === 'ESRCH') return true
      }
    }
    return false
  }

  it('(j) external SIGTERM to parent process terminates detached prover group (including SIGTERM-ignoring grandchild) and removes temp dir', async function () {
    this.timeout(15_000)
    const proverModulePath = path.resolve(__dirname, '../../../src/services/ValidatorService/zkProver.ts')
    const pidsFile = path.join(tmpBaseDir, 'sigterm-parent-pids.json')
    const driverScript = `
      import { spawn } from 'child_process';
      import * as fs from 'fs';
      import { proveBatch } from ${JSON.stringify(proverModulePath)};

      const grandScript = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
      const childScript = \`
        const { spawn } = require('child_process');
        const fs = require('fs');
        const grand = spawn(process.execPath, ['-e', \${JSON.stringify(grandScript)}], { stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ childPid: process.pid, grandPid: grand.pid }));
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 1000);
      \`;

      proveBatch(
        ${JSON.stringify(SAMPLE_INPUT)},
        {
          tmpBaseDir: ${JSON.stringify(tmpBaseDir)},
          timeoutMs: 30_000,
          spawnImpl: ((_cmd: string, _args: readonly string[], options: any) => {
            return spawn(process.execPath, ['-e', childScript], {
              detached: options?.detached,
              stdio: 'ignore',
            });
          }) as any,
        }
      ).catch(() => {});
    `

    const driverPath = path.join(tmpBaseDir, 'driver-sigterm.ts')
    fs.writeFileSync(driverPath, driverScript)

    const parent = realSpawn(process.execPath, ['--import=tsx', driverPath], {
      cwd: path.resolve(__dirname, '../../..'),
      stdio: 'ignore',
    })

    const rawPids = await waitForFile(pidsFile)
    const { childPid, grandPid } = JSON.parse(rawPids) as { childPid: number; grandPid: number }
    expect(childPid).to.be.greaterThan(0)
    expect(grandPid).to.be.greaterThan(0)

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      parent.once('exit', (code, signal) => resolve({ code, signal }))
    })

    parent.kill('SIGTERM')
    const parentResult = await exitPromise
    expect(parentResult.signal).to.equal('SIGTERM')

    expect(await waitProcessDead(childPid)).to.equal(true)
    expect(await waitProcessDead(grandPid)).to.equal(true)
    expect(await listRemainingTempDirs(tmpBaseDir)).to.deep.equal([])
  })

  it('(k) explicit process.exit(0) in parent process terminates detached prover group (including SIGTERM-ignoring grandchild) and removes temp dir', async function () {
    this.timeout(15_000)
    const proverModulePath = path.resolve(__dirname, '../../../src/services/ValidatorService/zkProver.ts')
    const pidsFile = path.join(tmpBaseDir, 'exit-parent-pids.json')
    const driverScript = `
      import { spawn } from 'child_process';
      import * as fs from 'fs';
      import { proveBatch } from ${JSON.stringify(proverModulePath)};

      const grandScript = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
      const childScript = \`
        const { spawn } = require('child_process');
        const fs = require('fs');
        const grand = spawn(process.execPath, ['-e', \${JSON.stringify(grandScript)}], { stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ childPid: process.pid, grandPid: grand.pid }));
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 1000);
      \`;

      proveBatch(
        ${JSON.stringify(SAMPLE_INPUT)},
        {
          tmpBaseDir: ${JSON.stringify(tmpBaseDir)},
          timeoutMs: 30_000,
          spawnImpl: ((_cmd: string, _args: readonly string[], options: any) => {
            return spawn(process.execPath, ['-e', childScript], {
              detached: options?.detached,
              stdio: 'ignore',
            });
          }) as any,
        }
      ).catch(() => {});

      const poll = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(pidsFile)})) {
          clearInterval(poll);
          process.exit(0);
        }
      }, 25);
    `

    const driverPath = path.join(tmpBaseDir, 'driver-exit.ts')
    fs.writeFileSync(driverPath, driverScript)

    const parent = realSpawn(process.execPath, ['--import=tsx', driverPath], {
      cwd: path.resolve(__dirname, '../../..'),
      stdio: 'ignore',
    })

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      parent.once('exit', (code, signal) => resolve({ code, signal }))
    })

    const parentResult = await exitPromise
    expect(parentResult.code).to.equal(0)

    const rawPids = await waitForFile(pidsFile)
    const { childPid, grandPid } = JSON.parse(rawPids) as { childPid: number; grandPid: number }
    expect(childPid).to.be.greaterThan(0)
    expect(grandPid).to.be.greaterThan(0)

    expect(await waitProcessDead(childPid)).to.equal(true)
    expect(await waitProcessDead(grandPid)).to.equal(true)
    expect(await listRemainingTempDirs(tmpBaseDir)).to.deep.equal([])
  })
})
