import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { SessionState } from '../../shared/types';
import { api, AUTH_REQUIRED_EVENT, HttpError } from '../api';
import { initLocale, t } from '../i18n';

type Status = SessionState['status'] | 'loading' | 'offline';

/**
 * Davanti a tutta l'app. Da Home Assistant (ingress) la sessione è sempre valida e
 * non si vede; nell'app installata sul telefono chiede la password la prima volta.
 */
export function AuthGate({ children }: { children: ReactNode }) {
	const [status, setStatus] = useState<Status>('loading');
	const [password, setPassword] = useState('');
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);

	const check = useCallback(async () => {
		const [, next] = await Promise.all([
			initLocale(),
			api.getSession().then((s): Status => s.status, (): Status => 'offline'),
		]);
		setStatus(next);
	}, []);

	useEffect(() => {
		check();
		// La password è cambiata mentre l'app era aperta: si torna al login.
		window.addEventListener(AUTH_REQUIRED_EVENT, check);
		return () => window.removeEventListener(AUTH_REQUIRED_EVENT, check);
	}, [check]);

	// Fuori casa o col Wi-Fi che va e viene: appena torna la rete ci si riprova da soli.
	useEffect(() => {
		if (status !== 'offline') return;
		window.addEventListener('online', check);
		return () => window.removeEventListener('online', check);
	}, [status, check]);

	const handleSubmit = async (event: FormEvent) => {
		event.preventDefault();
		setBusy(true);
		setError('');
		try {
			await api.login(password);
			setPassword('');
			setStatus('ok');
		} catch (err) {
			const code = err instanceof HttpError ? err.status : 0;
			setError(t(code === 401 ? 'login.wrong' : code === 429 ? 'login.tooMany' : 'login.offline'));
		} finally {
			setBusy(false);
		}
	};

	if (status === 'ok') return children;
	if (status === 'loading') return null;

	return (
		<div className="app login">
			<header>
				<h1>🌱 {t('app.title')}</h1>
			</header>
			{status === 'login' && (
				<form onSubmit={handleSubmit}>
					<div className="form-group">
						<label htmlFor="login-password">{t('login.password')}</label>
						<input
							id="login-password"
							type="password"
							autoComplete="current-password"
							autoFocus
							required
							value={password}
							onChange={(e) => setPassword(e.target.value)}
						/>
					</div>
					{error && <p className="login-error" role="alert">{error}</p>}
					<button type="submit" className="btn btn-primary" disabled={busy}>{t('login.submit')}</button>
				</form>
			)}
			{status === 'disabled' && <p>{t('login.disabled')}</p>}
			{status === 'offline' && (
				<>
					<p>{t('login.offline')}</p>
					<button type="button" className="btn btn-primary" onClick={check}>{t('login.retry')}</button>
				</>
			)}
		</div>
	);
}
