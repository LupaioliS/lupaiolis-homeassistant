import { createPortal } from 'react-dom';
import type { Plant, SoilFeel } from '../../shared/types';
import { t } from '../i18n';

export function FingerTestOptions({ onSelect }: { onSelect: (feel: SoilFeel | 'dry') => void }) {
	return (
		<>
			<div className="finger-test-options">
				<button type="button" className="btn btn-water" onClick={() => onSelect('dry')}>
					🏜️ {t('check.dry')}
				</button>
				<button type="button" className="btn btn-secondary" onClick={() => onSelect('moist')}>
					🌱 {t('check.moist')}
				</button>
				<button type="button" className="btn btn-secondary" onClick={() => onSelect('wet')}>
					🌊 {t('check.wet')}
				</button>
			</div>
			<small className="finger-test-explain">{t('check.explain')}</small>
		</>
	);
}

interface FingerTestDialogProps {
	plant: Plant;
	onSelect: (feel: SoilFeel | 'dry') => void;
	onClose: () => void;
}

/** La prova del dito aperta dalla riga compatta, senza passare dalla scheda. */
export function FingerTestDialog({ plant, onSelect, onClose }: FingerTestDialogProps) {
	return createPortal(
		<div className="modal-overlay" onClick={onClose}>
			<div className="modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
				<h2>👆 {plant.nickname || plant.name}</h2>
				<p className="action-dialog-subtitle">{t('check.question')}</p>
				<FingerTestOptions onSelect={onSelect} />
				<div className="form-actions">
					<button type="button" className="btn btn-secondary" onClick={onClose}>{t('plant.cancel')}</button>
				</div>
			</div>
		</div>,
		document.body,
	);
}
