import type { ButtonHTMLAttributes } from 'react'

type SwitchProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'type' | 'role'> & {
  checked: boolean
  onChange: (checked: boolean) => void
}

/** An on/off setting. Name it with `aria-label`, `aria-labelledby` or a wrapping `<label>`. */
export default function Switch({ checked, onChange, className = '', ...rest }: SwitchProps) {
  return (
    <button {...rest} type="button" role="switch" aria-checked={checked} className={`fw-switch ${className}`} onClick={() => onChange(!checked)} />
  )
}
