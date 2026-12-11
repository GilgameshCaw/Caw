import React, { useEffect, useState } from 'react'
import { HiClipboardCopy, HiCheck, HiExclamationCircle } from 'react-icons/hi'
import Tooltip from '~/components/Tooltip'
import { useTheme } from '~/hooks/useTheme'
import { formatAddress } from '~/utils'

interface CopyAddressButtonProps {
  address: string
  /** Render just the icon (no shortened-address text). Default false. */
  iconOnly?: boolean
  /** Override the default short-form sizing. Defaults match the Profile page (5/4). */
  shortFirst?: number
  shortLast?: number
  /** Extra classes applied to the button. */
  className?: string
}

const CopyAddressButton: React.FC<CopyAddressButtonProps> = ({
  address,
  iconOnly = false,
  shortFirst = 5,
  shortLast = 4,
  className = '',
}) => {
  const { isDark } = useTheme()
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle')

  useEffect(() => {
    if (status !== 'copied') return
    const timer = setTimeout(() => setStatus('idle'), 2000)
    return () => clearTimeout(timer)
  }, [status])

  const handleClick = async (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (status === 'copying') return
    setStatus('copying')
    try {
      await navigator.clipboard.writeText(address)
      setStatus('copied')
    } catch {
      setStatus('failed')
    }
  }

  const message = status === 'copied' ? 'Copied!' : status === 'failed' ? 'Could not copy address' : ''

  // p-1.5 + larger icons give roughly a 32px square on the icon-only
  // variant — well above the 24px tap-target floor and matched to other
  // small inline action buttons on the address page. The visual icon
  // stays w-3.5 (14px) so dense pages don't feel cluttered, but the
  // padding expands the hit area for touch.
  const baseClasses = `flex items-center gap-1 text-xs font-mono cursor-pointer transition-all duration-200 p-1.5 -m-1.5 rounded ${
    isDark ? 'text-gray-500 hover:text-gray-300 hover:bg-white/5' : 'text-gray-400 hover:text-gray-600 hover:bg-black/5'
  }`

  return (
    <Tooltip text={message || 'Click to copy full address'}>
      <button onClick={handleClick} className={`${baseClasses} ${className}`} aria-label="Copy address" aria-busy={status === 'copying'}>
        {!iconOnly && formatAddress(address, shortFirst, shortLast)}
        {status === 'copied'
          ? <HiCheck className="w-3.5 h-3.5 text-green-500" />
          : status === 'failed'
            ? <HiExclamationCircle className="w-3.5 h-3.5 text-red-500" />
            : <HiClipboardCopy className="w-3.5 h-3.5" />
        }
      </button>
      <span role="status" className="sr-only">{message}</span>
    </Tooltip>
  )
}

export default CopyAddressButton
