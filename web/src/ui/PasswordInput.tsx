import { useState, type InputHTMLAttributes } from 'react';
import { passwordToggle } from '../lib/passwordField.ts';
import { Icon } from './Icon.tsx';

export function PasswordInput({ className = 'input', ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const [visible, setVisible] = useState(false);
  const t = passwordToggle(visible);
  return (
    <span className="pw-field">
      <input {...rest} className={className} type={t.type} />
      <button type="button" className="icon-btn pw-toggle" aria-label={t.label} aria-pressed={visible} onClick={() => setVisible((v) => !v)}>
        <Icon name={visible ? 'eyeOff' : 'eye'} />
      </button>
    </span>
  );
}
