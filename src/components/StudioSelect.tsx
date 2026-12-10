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

  const pad = size === 'md' ? 'px-3 py-2 text-sm' : 'px-2.5 py-1.5 text-xs'

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        type="button"
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex w-full items-center justify-between gap-2 rounded border border-[#263242] bg-[#0b0f15] text-left text-[#e6edf5] transition-colors hover:border-[#36465c] focus:border-[#00d4b8] focus:outline-none ${pad}`}
      >
        <span className="truncate">{current?.label ?? value}</span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-[#7c8da3] transition-transform ${
            open ? 'rotate-180 text-[#00d4b8]' : ''
          }`}
        />
      </button>

      {open && (
        <div
          role="listbox"
          className="absolute left-0 right-0 z-50 mt-1 max-h-60 min-w-[140px] overflow-y-auto rounded-md border border-[#2a3647] bg-[#0d1219] py-1 shadow-2xl"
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
                className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors ${
                  selected
                    ? 'bg-[#162230] font-medium text-[#00d4b8]'
                    : 'text-[#cbd5e1] hover:bg-[#161e2b] hover:text-white'
                }`}
              >
                <span className="truncate">{opt.label}</span>
                {selected && <Check className="h-3.5 w-3.5 shrink-0 text-[#00d4b8]" />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
