import { useEffect, useState } from 'react';
import { DEFAULT_PUSH_PREFS, PUSH_KINDS, type PushInfo, type PushPrefs } from '../../shared/types';
import { api } from '../api';
import { t } from '../i18n';
import { disablePush, enablePush, getPushPrefs, pushSupport, testPush, updatePushPrefs } from '../push';

/** Le notifiche di questo telefono. Da Home Assistant mostra solo dove trovare l'app. */
export function PushSettings() {
	const support = pushSupport();
	const [info, setInfo] = useState<PushInfo | null>(null);
	const [prefs, setPrefs] = useState<PushPrefs | null>(null);
	const [busy, setBusy] = useState(true);
	const [message, setMessage] = useState('');

	const run = async (task: () => Promise<void>) => {
		setBusy(true);
		setMessage('');
		try {
			await task();
		} catch (err) {
			console.error('[Push]', err);
			setMessage(t('push.error'));
		} finally {
			setBusy(false);
		}
	};

	useEffect(() => {
		run(async () => {
			setInfo(await api.getPushInfo());
			if (support === 'ok') setPrefs(await getPushPrefs());
		});
	}, [support]);

	const toggleAll = (on: boolean) => run(async () => {
		if (!on) {
			await disablePush();
			setPrefs(null);
		} else if (info) {
			// L'iscrizione ai server di Google/Apple può prendere diversi secondi.
			setMessage(t('push.enabling'));
			const saved = await enablePush(info, DEFAULT_PUSH_PREFS);
			setPrefs(saved);
			setMessage(saved ? '' : t('push.denied'));
		}
	});

	const savePrefs = (next: PushPrefs) => run(async () => setPrefs(await updatePushPrefs(next)));

	const sendTest = () => run(async () => {
		await testPush();
		setMessage(t('push.testSent'));
	});

	return (
		<>
			<div className="settings-section-title settings-section-next">{t('push.title')}</div>
			{support === 'wrong-address' && info && (
				<p className="settings-hint">
					{t(info.externalUrl ? 'push.openApp' : 'push.noUrl')}{' '}
					{info.externalUrl && <a href={info.externalUrl} target="_blank" rel="noreferrer">{info.externalUrl}</a>}
				</p>
			)}
			{support === 'unsupported' && <p className="settings-hint">{t('push.unsupported')}</p>}
			{support === 'ok' && (
				<>
					<div className="settings-toggles">
						<label className="settings-toggle">
							<strong>{t('push.enable')}</strong>
							<input
								type="checkbox"
								role="switch"
								checked={prefs != null}
								disabled={busy || !info}
								onChange={(e) => toggleAll(e.target.checked)}
							/>
						</label>
						{prefs && PUSH_KINDS.map((kind) => (
							<label key={kind} className="settings-toggle">
								<span>{t(`push.${kind}`)}</span>
								<input
									type="checkbox"
									role="switch"
									checked={prefs[kind]}
									disabled={busy}
									onChange={(e) => savePrefs({ ...prefs, [kind]: e.target.checked })}
								/>
							</label>
						))}
					</div>
					{prefs && (
						<>
							<p className="settings-hint">{t('push.hint')}</p>
							<button type="button" className="btn btn-secondary settings-test" disabled={busy} onClick={sendTest}>
								{t('push.test')}
							</button>
						</>
					)}
				</>
			)}
			{message && <p className="settings-hint" role="status">{message}</p>}
		</>
	);
}
