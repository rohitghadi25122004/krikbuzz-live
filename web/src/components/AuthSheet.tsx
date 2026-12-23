import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { AuthState } from '../contracts.ts';
import { Sheet } from './States.tsx';

type Field = 'name' | 'email' | 'password';
interface Props extends Pick<AuthState, 'login' | 'signup'> { onClose: () => void }

export function AuthSheet({ login, signup, onClose }: Props) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const [mode, setMode] = useState<'in' | 'up'>('in');
  const [values, setValues] = useState({ name: '', email: '', password: '' });
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const creating = mode === 'up';

  function check(): Partial<Record<Field, string>> {
    const found: Partial<Record<Field, string>> = {};
    if (creating && !values.name.trim()) found.name = 'Enter the name other fans will see.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email.trim())) found.email = 'Enter an email address like name@example.com.';
    if (!values.password) found.password = 'Enter your password.';
    else if (creating && values.password.length < 8) found.password = 'Use at least 8 characters.';
    return found;
  }

  async function submit(e: FormEvent, close: () => void) {
    e.preventDefault();
    if (busy) return;
    const found = check();
    setErrors(found);
    setFailure(null);
    const first = (['name', 'email', 'password'] as const).find((f) => found[f]);
    if (first) { form.current?.querySelector<HTMLInputElement>(`[name=${first}]`)?.focus(); return; }
    setBusy(true);
    try {
      if (creating) await signup(values.name.trim(), values.email.trim(), values.password);
      else await login(values.email.trim(), values.password);
      close();
    } catch (err) {
      setFailure(err instanceof Error ? err.message : 'Something went wrong. Try again.');
      setBusy(false);
    }
  }

  const field = (name: Field, label: string, props: { type: string; autoComplete: string; maxLength: number; hint?: string }) => {
    const { hint, ...input } = props;
    const note = errors[name] ?? hint;
    return (
      <div className="field">
        <label htmlFor={`${id}-${name}`}>{label}</label>
        <input id={`${id}-${name}`} name={name} {...input} value={values[name]} required
          aria-invalid={errors[name] ? true : undefined} aria-describedby={note ? `${id}-${name}-note` : undefined}
          onChange={(e) => { setValues((v) => ({ ...v, [name]: e.target.value })); setErrors((x) => ({ ...x, [name]: undefined })); }} />
        {note && <p id={`${id}-${name}-note`} className={errors[name] ? 'field-error' : 'field-hint'}>{note}</p>}
      </div>
    );
  };

  return (
    <Sheet title={creating ? 'Create account' : 'Sign in'} onClose={onClose}>
      {(close) => (
        <>
          <form ref={form} noValidate onSubmit={(e) => void submit(e, close)}>
            {creating && field('name', 'Name', { type: 'text', autoComplete: 'nickname', maxLength: 40 })}
            {field('email', 'Email', { type: 'email', autoComplete: 'username', maxLength: 254 })}
            {field('password', 'Password', creating
              ? { type: 'password', autoComplete: 'new-password', maxLength: 128, hint: 'At least 8 characters.' }
              : { type: 'password', autoComplete: 'current-password', maxLength: 128 })}
            <p className="form-error" role="alert">{failure}</p>
            <button type="submit" className="button button-wide" aria-disabled={busy}>
              {busy ? 'One moment…' : creating ? 'Create account' : 'Sign in'}
            </button>
          </form>
          <p className="switch">
            {creating ? 'Already have an account?' : 'New here?'}{' '}
            <button type="button" className="link" onClick={() => { setMode(creating ? 'in' : 'up'); setErrors({}); setFailure(null); }}>
              {creating ? 'Sign in' : 'Create an account'}
            </button>
          </p>
        </>
      )}
    </Sheet>
  );
}
