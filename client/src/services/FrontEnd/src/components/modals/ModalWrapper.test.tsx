import React, { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import ModalWrapper from './ModalWrapper'

vi.mock('~/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))

function pressEscape() {
  fireEvent.keyDown(document, { key: 'Escape' })
}

describe('ModalWrapper Escape handling', () => {
  it('closes only the insufficient-stake dialog above the tip form', () => {
    function TipDialogs() {
      const [tipOpen, setTipOpen] = useState(true)
      const [stakeOpen, setStakeOpen] = useState(false)
      return (
        <>
          <ModalWrapper isOpen={tipOpen} onClose={() => setTipOpen(false)}>
            <button onClick={() => setStakeOpen(true)}>Show insufficient stake</button>
          </ModalWrapper>
          <ModalWrapper isOpen={stakeOpen} onClose={() => setStakeOpen(false)} zIndex={110}>
            Insufficient stake
          </ModalWrapper>
        </>
      )
    }

    render(<TipDialogs />)
    fireEvent.click(screen.getByText('Show insufficient stake'))
    expect(screen.queryByText('Insufficient stake')).not.toBeNull()

    pressEscape()
    expect(screen.queryByText('Insufficient stake')).toBeNull()
    expect(screen.queryByText('Show insufficient stake')).not.toBeNull()

    pressEscape()
    expect(screen.queryByText('Show insufficient stake')).toBeNull()
  })

  it('uses z-index before DOM order and the last overlay when z-index ties', () => {
    const back = vi.fn()
    const front = vi.fn()
    const lower = vi.fn()
    render(
      <>
        <ModalWrapper isOpen onClose={back} zIndex={80}>Back</ModalWrapper>
        <ModalWrapper isOpen onClose={front} zIndex={80}>Front</ModalWrapper>
        <ModalWrapper isOpen onClose={lower} zIndex={50}>Lower</ModalWrapper>
      </>,
    )

    pressEscape()
    expect(front).toHaveBeenCalledOnce()
    expect(back).not.toHaveBeenCalled()
    expect(lower).not.toHaveBeenCalled()
  })

  it('leaves both dialogs open when the front dialog disables Escape', () => {
    const back = vi.fn()
    const front = vi.fn()
    render(
      <>
        <ModalWrapper isOpen onClose={back}>Back</ModalWrapper>
        <ModalWrapper isOpen onClose={front} closeOnEscape={false}>Front</ModalWrapper>
      </>,
    )

    pressEscape()
    expect(front).not.toHaveBeenCalled()
    expect(back).not.toHaveBeenCalled()
  })

  it('still closes a standalone dialog via Escape', () => {
    const close = vi.fn()
    render(<ModalWrapper isOpen onClose={close}>Single</ModalWrapper>)

    fireEvent.keyDown(document, { key: 'Enter' })
    expect(close).not.toHaveBeenCalled()
    pressEscape()
    expect(close).toHaveBeenCalledOnce()
  })
})
