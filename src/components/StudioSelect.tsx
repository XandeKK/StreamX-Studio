import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'

export type SelectOption = {
  value: string
  label: string
}

type Props = {
  value: string
  options: (string | SelectOption)[]
  onChange: (value: string) => void
  className?: string
  size?: 'sm' | 'md'
  ariaLabel?: string
}

export function StudioSelect({
  value,
  options,
  onChange,
  className = '',
  size = 'sm',
  ariaLabel,
}: Props) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const normalized: SelectOption[] = options.map((opt) =>
    typeof opt === 'string' ? { value: opt, label: opt } : opt
  )
  const current = normalized.find((o) => o.value === value) || normalized[0]

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKey)
    }
  }, [open])

  const pad =
    size === 'md'
      ? 'min-h-[44px] sm:min-h-0 px-3 py-2 text-sm rounded-lg sm:rounded'
      : 'min-h-[44px] sm:min-h-0 px-3 sm:px-2.5 py-2 sm:py-1.5 text-sm sm:text-xs rounded-lg sm:rounded'

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        type="button"
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex w-full items-center justify-between gap-2 border border-[#263242] bg-[#0b0f15] text-left text-[#e6edf5] transition-colors hover:border-[#36465c] focus:border-[#00d4b8] focus:outline-none ${pad}`}
      >
        <span className="truncate">{current?.label ?? value}</span>
        <ChevronDown
          className={`h-4 w-4 sm:h-3.5 sm:w-3.5 shrink-0 text-[#7c8da3] transition-transform ${
            open ? 'rotate-180 text-[#00d4b8]' : ''
          }`}
        />
      </button>

      {open && (
        <div
          role="listbox"
          className="absolute left-0 right-0 z-50 mt-1 max-h-64 min-w-[140px] overflow-y-auto rounded-lg border border-[#2a3647] bg-[#0d1219] py-1 shadow-2xl sm:rounded-md"
        >
          {normalized.map((opt) => {
            const selected = opt.value === value
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => {
                  onChange(opt.value)
                  setOpen(false)
                }}
                className={`flex min-h-[42px] w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm transition-colors sm:min-h-0 sm:py-1.5 sm:text-xs ${
                  selected
                    ? 'bg-[#162230] font-medium text-[#00d4b8]'
                    : 'text-[#cbd5e1] hover:bg-[#161e2b] hover:text-white'
                }`}
              >
                <span className="truncate">{opt.label}</span>
                {selected && <Check className="h-4 w-4 shrink-0 text-[#00d4b8] sm:h-3.5 sm:w-3.5" />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
