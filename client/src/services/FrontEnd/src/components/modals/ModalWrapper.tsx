import React, { useEffect, useCallback, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTheme } from '~/hooks/useTheme'
import { acquireScrollLock, releaseScrollLock } from '~/utils/scrollLock'

interface ModalWrapperProps {
  isOpen: boolean
  onClose: () => void
  children: React.ReactNode
  /** Width class for the modal container (default: 'max-w-md') */
  maxWidth?: string
  /** Whether clicking outside should close the modal (default: true) */
  closeOnClickOutside?: boolean
  /** Whether pressing Escape should close the modal (default: true) */
  closeOnEscape?: boolean
  /** Additional classes for the modal container */
  className?: string
  /** Z-index for backdrop (default: 50). Modal will use z+10 */
  zIndex?: number
  /** Whether to render using React portal (default: false) */
  usePortal?: boolean
  /** Custom background color for backdrop (default: 'bg-black/70') */
  backdropClass?: string
}

/**
 * Reusable modal wrapper that handles:
 * - Escape key to close
 * - Click outside to close
 * - Dark/light mode styling
 * - Focus trapping (prevents background scroll)
 */
const ModalWrapper: React.FC<ModalWrapperProps> = ({
  isOpen,
  onClose,
  children,
  maxWidth = 'max-w-md',
  closeOnClickOutside = true,
  closeOnEscape = true,
  className = '',
  zIndex = 50,
  usePortal = true,
  backdropClass
}) => {
  const { isDark } = useTheme()
  const backdropRef = useRef<HTMLDivElement>(null)

  // Handle Escape key
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (!closeOnEscape || e.key !== 'Escape' || e.defaultPrevented) return

    // Every open wrapper receives Escape. Only the frontmost backdrop owns it.
    let frontmost: HTMLDivElement | undefined
    let highestZIndex = -Infinity
    for (const backdrop of document.querySelectorAll<HTMLDivElement>('[data-caw-modal-backdrop]')) {
      const zIndex = Number(backdrop.style.zIndex)
      // For equal z-index values, the later backdrop in DOM order is on top.
      if (zIndex >= highestZIndex) {
        highestZIndex = zIndex
        frontmost = backdrop
      }
    }
    if (frontmost !== backdropRef.current) return

    e.preventDefault()
    e.stopPropagation()
    onClose()
  }, [closeOnEscape, onClose])

  // Handle click outside — use mousedown so a drag started inside the modal
  // and released on the backdrop does not close it
  const handleBackdropMouseDown = (e: React.MouseEvent) => {
    if (closeOnClickOutside && e.target === e.currentTarget) {
      onClose()
    }
  }

  // Add/remove event listener and prevent body scroll. iOS Safari
  // ignores body { overflow: hidden } — only position:fixed + a
  // negative top reliably stops the page scrolling under the modal.
  useEffect(() => {
    if (!isOpen) return

    document.addEventListener('keydown', handleKeyDown)
    acquireScrollLock()

    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      releaseScrollLock()
    }
  }, [isOpen, handleKeyDown])

  if (!isOpen) return null

  const effectiveBackdrop = backdropClass ?? (isDark ? 'bg-black/70' : 'bg-black/40')

  const modalContent = (
    <div
      ref={backdropRef}
      data-caw-modal-backdrop=""
      className={`fixed inset-0 ${effectiveBackdrop} flex items-center justify-center p-4`}
      style={{ zIndex }}
      onMouseDown={handleBackdropMouseDown}
    >
      <div
        className={`w-full ${maxWidth} max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-2xl transition-all duration-300 ${
          isDark ? 'bg-black border border-yellow-500/30' : 'bg-white border border-gray-200'
        } ${className}`}
        onMouseDown={e => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  )

  if (usePortal) {
    return createPortal(modalContent, document.body)
  }

  return modalContent
}

export default ModalWrapper
