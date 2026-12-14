import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import EncryptedImage from './EncryptedImage'

const { mockDecryptBinary } = vi.hoisted(() => ({
  mockDecryptBinary: vi.fn(),
}))

vi.mock('~/services/DmCryptoService', () => ({
  decryptBinary: (...args: unknown[]) => mockDecryptBinary(...args),
  unsealAttachmentKey: vi.fn(),
  computeSharedSecretForPeer: vi.fn(),
  getCachedPrivateKey: vi.fn(),
}))

vi.mock('./ImageLightbox', () => ({
  default: () => null,
}))

const CANONICAL_URL = '/uploads/encrypted/0123456789abcdef.bin'
const MOCK_KEY = {} as CryptoKey

describe('EncryptedImage MIME sanitization', () => {
  const fetchMock = vi.fn()
  const createObjectURLMock = vi.fn(() => 'blob:mock-safe-url')
  const revokeObjectURLMock = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('fetch', fetchMock)
    URL.createObjectURL = createObjectURLMock
    URL.revokeObjectURL = revokeObjectURLMock
  })

  it('rejects image/svg+xml before calling fetch, decrypt, or URL.createObjectURL', async () => {
    const onError = vi.fn()
    render(
      <EncryptedImage
        url={CANONICAL_URL}
        legacySharedSecret={MOCK_KEY}
        mimeType="image/svg+xml"
        onError={onError}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('Unsupported media type')).toBeInTheDocument()
      expect(onError).toHaveBeenCalledTimes(1)
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mockDecryptBinary).not.toHaveBeenCalled()
    expect(createObjectURLMock).not.toHaveBeenCalled()
  })

  it('rejects text/html before calling fetch, decrypt, or URL.createObjectURL', async () => {
    const onError = vi.fn()
    render(
      <EncryptedImage
        url={CANONICAL_URL}
        legacySharedSecret={MOCK_KEY}
        mimeType="text/html"
        onError={onError}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('Unsupported media type')).toBeInTheDocument()
      expect(onError).toHaveBeenCalledTimes(1)
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mockDecryptBinary).not.toHaveBeenCalled()
    expect(createObjectURLMock).not.toHaveBeenCalled()
  })

  it('fetches with credentials: omit and renders <img> with normalized image/png Blob for allowed MIME type', async () => {
    const decryptedBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    fetchMock.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    })
    mockDecryptBinary.mockResolvedValueOnce(decryptedBytes)

    render(
      <EncryptedImage
        url={CANONICAL_URL}
        legacySharedSecret={MOCK_KEY}
        mimeType="image/png"
        alt="Safe PNG"
      />,
    )

    await waitFor(() => {
      const img = screen.getByRole('img', { name: 'Safe PNG' })
      expect(img).toBeInTheDocument()
      expect(img).toHaveAttribute('src', 'blob:mock-safe-url')
    })

    expect(fetchMock).toHaveBeenCalledWith(CANONICAL_URL, { credentials: 'omit' })
    expect(createObjectURLMock).toHaveBeenCalledTimes(1)
    const createdBlob = createObjectURLMock.mock.calls[0][0] as Blob
    expect(createdBlob).toBeInstanceOf(Blob)
    expect(createdBlob.type).toBe('image/png')
  })

  it('normalizes uppercase VIDEO/MP4 and renders a <video> element with video/mp4 Blob', async () => {
    const decryptedBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18])
    fetchMock.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    })
    mockDecryptBinary.mockResolvedValueOnce(decryptedBytes)

    const { container } = render(
      <EncryptedImage
        url={CANONICAL_URL}
        legacySharedSecret={MOCK_KEY}
        mimeType="VIDEO/MP4"
      />,
    )

    await waitFor(() => {
      const video = container.querySelector('video')
      expect(video).not.toBeNull()
      expect(video).toHaveAttribute('src', 'blob:mock-safe-url')
    })

    const createdBlob = createObjectURLMock.mock.calls[0][0] as Blob
    expect(createdBlob.type).toBe('video/mp4')
  })
})
