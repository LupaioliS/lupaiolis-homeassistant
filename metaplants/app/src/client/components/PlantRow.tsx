import type { Plant, PlantReadings, Season } from '../../shared/types';
import { describeFertilizing, describeWater, isDoneToday, issueLabel } from '../careStatus';
import { withBase } from '../basePath';
import { t } from '../i18n';
import { ringBackground, type PlantNeeds } from './PlantNavigator';

export type RowAction = 'water' | 'check' | 'fertilize';

interface PlantRowProps {
	plant: Plant;
	readings?: PlantReadings;
	needs: PlantNeeds;
	season: Season;
	/** In "Oggi" il pulsante è quello del bisogno che ha messo lì la pianta. */
	today?: boolean;
	onOpen: () => void;
	onAction: (action: RowAction) => void;
}

const ACTION_EMOJI: Record<RowAction, string> = { water: '💧', check: '👆', fertilize: '🧪' };

/** Una pianta in una riga: chi è, come sta, e il pulsante giusto. Il resto è nel pannello. */
export function PlantRow({ plant, readings, needs, season, today, onOpen, onAction }: PlantRowProps) {
	const view = describeWater(plant, readings, season);
	const fertilizing = describeFertilizing(plant, season);
	const issues = (plant.healthIssues ?? []).filter((i) => !i.resolvedDate);
	const wateredToday = isDoneToday(plant.lastWatered);
	const name = plant.nickname || plant.name;

	const overdueDays = view.water.due.overdueDays;
	const waterLabel = wateredToday
		// Il sensore ci mette un po' a sentire l'acqua: se è ancora secco va detto, non nascosto.
		? t(view.water.soilNeedsWater ? 'phone.wateredStillDry' : 'phone.wateredToday')
		: view.fingerTest && overdueDays > 0
			? `${view.status.label} · ${t('phone.since').replace('{days}', String(overdueDays))}`
			: view.status.label;

	// Solo concime o salute: in "Oggi" l'acqua non c'entra con il motivo per cui è qui.
	const action: RowAction | null = today && !needs.needsWater
		? (needs.needsFertilize ? 'fertilize' : null)
		: view.fingerTest ? 'check' : 'water';
	const done = action === 'water' && wateredToday;
	const urgent = action === 'fertilize' || view.status.overdue;

	return (
		<li className="plant-row">
			<button type="button" className="plant-row-main" onClick={onOpen}>
				<span className="plant-nav-ring plant-row-ring" style={{ background: ringBackground(needs) }}>
					<span className="plant-nav-avatar">
						{plant.imageUrl
							? <img src={withBase(plant.imageUrl)} alt="" loading="lazy" decoding="async" width={44} height={44} />
							: '🪴'}
					</span>
				</span>
				<span className="plant-row-text">
					<span className="plant-row-name">
						<strong>{name}</strong>
						<small>{plant.nickname ? plant.name : plant.species}</small>
					</span>
					<span className="plant-row-status">
						<span className={view.status.overdue && !wateredToday ? 'is-overdue' : undefined}>
							{wateredToday ? '💧' : view.icon} {waterLabel}
						</span>
						{view.water.soil.normalized != null && !view.water.soilNeedsWater && <span>🧠 {view.water.soil.normalized}%</span>}
						{needs.needsFertilize && <span className="is-overdue">🧪 {fertilizing.label}</span>}
						{issues.length > 0 && <span className="is-overdue">🏥 {issues.map(issueLabel).join(', ')}</span>}
					</span>
				</span>
			</button>
			{action && (done ? (
				<span className="plant-row-done" role="img" aria-label={t('phone.wateredToday')}>✓</span>
			) : (
				<button
					type="button"
					className={`plant-row-action plant-row-action-${action}${urgent ? ' is-urgent' : ''}`}
					onClick={() => onAction(action)}
					aria-label={`${t(`actions.${action}`)}: ${name}`}
				>
					{ACTION_EMOJI[action]}
				</button>
			))}
		</li>
	);
}
