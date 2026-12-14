import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { loadBackupBlobFromFile } from './cloudBackup'
import type { BackupBlob } from './backupBlob'

const VALID_BLOB: BackupBlob = {
  version: 1,
  argon2: { memorySize: 65536, iterations: 3, parallelism: 1 },
  salt: ('0x' + '11'.repeat(16)) as `0x${string}`,
  iv: ('0x' + '22'.repeat(12)) as `0x${string}`,
  ciphertext: ('0x' + '33'.repeat(48)) as `0x${string}`,
  pubkeyAddress: '0x1234567890123456789012345678901234567890',
}

function attachMockFile(input: HTMLInputElement, file: File) {
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [file],
  })
}

function mockInputElement() {
  const origCreate = document.createElement.bind(document)
  let capturedInput: HTMLInputElement | null = null

  vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
    const el = origCreate(tag)
    if (tag === 'input') {
      const input = el as HTMLInputElement
      vi.spyOn(input, 'click').mockImplementation(() => {})
      capturedInput = input
    }
    return el
  })

  return () => capturedInput!
}

describe('cloudBackup.loadBackupBlobFromFile', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = ''
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('1. slow FileReader (>1500ms, e.g. 2000ms after focus+change) resolves BackupBlob without cancelling', async () => {
    const getInput = mockInputElement()

    class SlowFileReader {
      result: string | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsText(_file: File) {
        setTimeout(() => {
          this.result = JSON.stringify(VALID_BLOB)
          this.onload?.()
        }, 2000)
      }
    }
    vi.stubGlobal('FileReader', SlowFileReader)

    const promise = loadBackupBlobFromFile()
    const inputEl = getInput()

    window.dispatchEvent(new Event('focus'))
    vi.advanceTimersByTime(50)
    attachMockFile(inputEl, new File([JSON.stringify(VALID_BLOB)], 'caw-backup.json'))
    inputEl.dispatchEvent(new Event('change'))

    await vi.advanceTimersByTimeAsync(2100)
    await expect(promise).resolves.toEqual(VALID_BLOB)
    expect(vi.getTimerCount()).toBe(0)
    expect(document.body.querySelectorAll('input')).toHaveLength(0)
  })

  it('2. delayed change (>300ms, e.g. 1000ms after focus) is not cancelled', async () => {
    const getInput = mockInputElement()

    class ImmediateFileReader {
      result: string | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsText() {
        this.result = JSON.stringify(VALID_BLOB)
        this.onload?.()
      }
    }
    vi.stubGlobal('FileReader', ImmediateFileReader)

    const promise = loadBackupBlobFromFile()
    const inputEl = getInput()

    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(1000)

    attachMockFile(inputEl, new File([JSON.stringify(VALID_BLOB)], 'icloud-backup.json'))
    inputEl.dispatchEvent(new Event('change'))

    await expect(promise).resolves.toEqual(VALID_BLOB)
    expect(vi.getTimerCount()).toBe(0)
    expect(document.body.querySelectorAll('input')).toHaveLength(0)
  })

  it('3. cancel event resolves null immediately without waiting 1500ms', async () => {
    const getInput = mockInputElement()
    const promise = loadBackupBlobFromFile()
    const inputEl = getInput()

    window.dispatchEvent(new Event('focus'))
    inputEl.dispatchEvent(new Event('cancel'))

    await expect(promise).resolves.toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(document.body.querySelectorAll('input')).toHaveLength(0)
  })

  it('4. focus-only cancellation (no cancel event) resolves null after 1500ms and never hangs', async () => {
    const getInput = mockInputElement()
    const promise = loadBackupBlobFromFile()
    getInput()

    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(1500)

    await expect(promise).resolves.toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(document.body.querySelectorAll('input')).toHaveLength(0)
  })

  it('5. focus firing after change does not cancel the read', async () => {
    const getInput = mockInputElement()

    class DelayedFileReader {
      result: string | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsText() {
        setTimeout(() => {
          this.result = JSON.stringify(VALID_BLOB)
          this.onload?.()
        }, 2000)
      }
    }
    vi.stubGlobal('FileReader', DelayedFileReader)

    const promise = loadBackupBlobFromFile()
    const inputEl = getInput()
    attachMockFile(inputEl, new File([JSON.stringify(VALID_BLOB)], 'backup.json'))
    inputEl.dispatchEvent(new Event('change'))

    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(2100)

    await expect(promise).resolves.toEqual(VALID_BLOB)
    expect(vi.getTimerCount()).toBe(0)
    expect(document.body.querySelectorAll('input')).toHaveLength(0)
  })

  it('6. rejects with Error on FileReader.onerror, invalid JSON, and invalid shape, cleaning up timers/listeners/DOM', async () => {
    const removeWindowSpy = vi.spyOn(window, 'removeEventListener')

    // 6a: FileReader.onerror
    const getInput1 = mockInputElement()
    class ErrorFileReader {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsText() {
        this.onerror?.()
      }
    }
    vi.stubGlobal('FileReader', ErrorFileReader)
    const p1 = loadBackupBlobFromFile()
    const input1 = getInput1()
    const removeInputSpy = vi.spyOn(input1, 'removeEventListener')
    attachMockFile(input1, new File(['x'], 'broken.json'))
    input1.dispatchEvent(new Event('change'))
    await expect(p1).rejects.toThrow('Failed to read file: broken.json')
    expect(vi.getTimerCount()).toBe(0)
    expect(document.body.querySelectorAll('input')).toHaveLength(0)
    expect(removeWindowSpy).toHaveBeenCalledWith('focus', expect.any(Function))
    expect(removeInputSpy).toHaveBeenCalledWith('change', expect.any(Function))
    expect(removeInputSpy).toHaveBeenCalledWith('cancel', expect.any(Function))

    vi.restoreAllMocks()

    // 6b: invalid JSON
    const getInput2 = mockInputElement()
    class BadJsonReader {
      result = '{not-json'
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsText() {
        this.onload?.()
      }
    }
    vi.stubGlobal('FileReader', BadJsonReader)
    const p2 = loadBackupBlobFromFile()
    attachMockFile(getInput2(), new File(['{not-json'], 'bad.json'))
    getInput2().dispatchEvent(new Event('change'))
    await expect(p2).rejects.toThrow('The selected file is not valid JSON: bad.json')
    expect(document.body.querySelectorAll('input')).toHaveLength(0)

    vi.restoreAllMocks()

    // 6c: invalid BackupBlob shape
    const getInput3 = mockInputElement()
    class BadShapeReader {
      result = JSON.stringify({ hello: 'world' })
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsText() {
        this.onload?.()
      }
    }
    vi.stubGlobal('FileReader', BadShapeReader)
    const p3 = loadBackupBlobFromFile()
    attachMockFile(getInput3(), new File(['{}'], 'wrong.json'))
    getInput3().dispatchEvent(new Event('change'))
    await expect(p3).rejects.toThrow('does not look like a CAW backup blob')
    expect(document.body.querySelectorAll('input')).toHaveLength(0)
  })
})
