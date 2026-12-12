import { useState, type FormEvent } from 'react';
import { Icon } from '../../shared/Icon';

interface LoginPageProps {
  pending: boolean;
  error: string;
  onLogin: (username: string, password: string) => Promise<void>;
}

export function LoginPage({ pending, error, onLogin }: LoginPageProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [usernameError, setUsernameError] = useState(false);
  const [passwordError, setPasswordError] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const normalizedUsername = username.trim();
    setUsernameError(!normalizedUsername);
    setPasswordError(!password);
    if (!normalizedUsername || !password) return;
    await onLogin(normalizedUsername, password);
  }

  return (
    <div id="login-screen">
      <div className="login-brand">
        <div className="wordmark">Feast Uluwatu</div>
        <div className="headline">Every shift,<br /><em>on record.</em><br />Every hour, accounted for.</div>
        <div className="foot-note">Feast Attendance System &middot; v1.0</div>
      </div>
      <div className="login-form-wrap">
        <form className="login-form" id="login-form" noValidate onSubmit={submit}>
          <div className="eyebrow">Sign in</div>
          <h2>Feast Attendance</h2>
          <div className={`field${usernameError ? ' err' : ''}`}>
            <label htmlFor="f-username">Username <span className="req">*</span></label>
            <div className="input-icon-wrap">
              <Icon name="user" />
              <input
                className="input"
                id="f-username"
                name="username"
                placeholder="e.g. dewi.manager"
                autoComplete="username"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                aria-invalid={usernameError}
                aria-describedby={usernameError ? 'err-username' : undefined}
              />
            </div>
            <div className={`field-err${usernameError ? ' show' : ''}`} id="err-username">Username wajib diisi.</div>
          </div>
          <div className={`field${passwordError ? ' err' : ''}`}>
            <label htmlFor="f-password">Password <span className="req">*</span></label>
            <div className="input-icon-wrap pw">
              <Icon name="lock" />
              <input
                className="input"
                type={showPassword ? 'text' : 'password'}
                id="f-password"
                name="password"
                placeholder="••••••••"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                aria-invalid={passwordError}
                aria-describedby={passwordError ? 'err-password' : undefined}
              />
              <button
                type="button"
                className={`pw-toggle${showPassword ? ' showing' : ''}`}
                aria-label={showPassword ? 'Sembunyikan password' : 'Lihat password'}
                title={showPassword ? 'Sembunyikan password' : 'Lihat password'}
                tabIndex={-1}
                onClick={() => setShowPassword((visible) => !visible)}
              >
                <Icon name="eye" className="eye-open" />
                <Icon name="eyeClosed" className="eye-closed" />
              </button>
            </div>
            <div className={`field-err${passwordError ? ' show' : ''}`} id="err-password">Password wajib diisi.</div>
          </div>
          <div
            className={`field-err${error ? ' show' : ''}`}
            id="err-auth"
            role="alert"
            aria-live="polite"
            style={{ display: error ? 'block' : 'none', marginTop: -8, marginBottom: 16 }}
          >
            {error}
          </div>
          <button type="submit" className="btn btn-primary btn-block" id="btn-login" disabled={pending}>
            {pending
              ? <><div className="spinner" /><span className="btn-label">Memverifikasi...</span></>
              : <span className="btn-label">Masuk</span>}
          </button>
        </form>
      </div>
    </div>
  );
}
