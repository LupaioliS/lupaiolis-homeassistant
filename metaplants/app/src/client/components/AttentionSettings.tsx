import { t } from '../i18n';
import { PushSettings } from './PushSettings';
import { ATTENTION_KINDS, type AttentionPrefs } from '../attentionPrefs';

interface AttentionSettingsProps {
	prefs: AttentionPrefs;
	onChange: (prefs: AttentionPrefs) => void;
	onClose: () => void;
}

interface AttentionSettingsFieldsProps {
	title: string;
	prefs: AttentionPrefs;
	onChange: (prefs: AttentionPrefs) => void;
}

/** Le impostazioni di questo dispositivo: nel dialog al computer, in "Altro" sul telefono. */
export function AttentionSettingsFields({ title, prefs, onChange }: AttentionSettingsFieldsProps) {
	return (
		<>
			<div className="settings-section-title">{title}</div>
			<div className="settings-toggles">
				{ATTENTION_KINDS.map((kind) => (
					<label key={kind} className="settings-toggle">
						<span>{t(`settings.${kind}`)}</span>
						<input
							type="checkbox"
							role="switch"
							checked={prefs[kind]}
							onChange={(e) => onChange({ ...prefs, [kind]: e.target.checked })}
						/>
					</label>
				))}
			</div>
			<p className="settings-hint">{t('settings.attentionHint')}</p>
			<PushSettings />
		</>
	);
}

/**
 * Sta in un dialog e non dentro il banner: spegnendo l'ultima voce attiva il
 * banner sparirebbe, e con lui l'unico modo per riaccenderla.
 */
export function AttentionSettings({ prefs, onChange, onClose }: AttentionSettingsProps) {
	return (
		<div className="modal-overlay" onClick={onClose}>
			<div className="modal" onClick={(e) => e.stopPropagation()}>
				<h2>{t('settings.title')}</h2>
				<AttentionSettingsFields title={t('settings.attentionTitle')} prefs={prefs} onChange={onChange} />
				<div className="form-actions">
					<button type="button" className="btn btn-primary" onClick={onClose}>{t('settings.close')}</button>
				</div>
			</div>
		</div>
	);
}
