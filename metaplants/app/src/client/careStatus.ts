import type { HealthIssue, Plant, PlantAction, PlantReadings, Season, WateringPrediction } from '../shared/types';
import { assessWater, isPredictionDueNow, needsFingerTest, type WaterAssessment } from '../shared/waterStatus';
import { describeDue, getIntervalForSeason, DAY_MS, type DueInfo } from './plantStatus';
import type { AmountAdvice } from './waterAmount';
import { t } from './i18n';

/**
 * Lo stato di una pianta in parole. Sta fuori da PlantCard perché lo mostrano sia
 * la scheda sia la riga compatta del telefono: un calcolo solo, o prima o poi
 * direbbero due cose diverse sulla stessa pianta.
 */

export interface CareLabel {
	overdue: boolean;
	label: string;
	dueAt: number | null;
}

function statusFromDue(due: DueInfo): CareLabel {
	if (due.dueAt === null) return { overdue: true, label: t('status.neverDone'), dueAt: null };

	if (due.overdue) {
		const label = due.overdueMs < DAY_MS
			? `${t('status.hoursAgo').replace('{hours}', String(due.overdueHours))} (${t('status.overdue')})`
			: `${t('status.daysAgo').replace('{days}', String(due.overdueDays))} (${t('status.overdue')})`;
		return { overdue: true, label, dueAt: due.dueAt };
	}

	// Giorni di CALENDARIO, non frazioni arrotondate per eccesso: "tra 2g" significa
	// che scade dopodomani, non "fra un tempo che potrebbe finire domani mattina".
	if (due.remainingMs < DAY_MS) {
		return { overdue: false, label: t('status.inHours').replace('{hours}', String(due.remainingHours)), dueAt: due.dueAt };
	}
	if (due.remainingDays <= 1) return { overdue: false, label: t('status.tomorrow'), dueAt: due.dueAt };
	return { overdue: false, label: t('status.inDays').replace('{days}', String(due.remainingDays)), dueAt: due.dueAt };
}

/** "adesso" / "~5h" / "~3g": la stima è una durata, non una data di calendario. */
export function formatPredictionEta(prediction: WateringPrediction): string {
	if (isPredictionDueNow(prediction)) return t('prediction.now');
	if (prediction.daysLeft < 1) {
		const hours = Math.max(1, Math.round(prediction.daysLeft * 24));
		return t('prediction.inHours').replace('{hours}', String(hours));
	}
	return t('prediction.inDays').replace('{days}', String(Math.round(prediction.daysLeft)));
}

/** Fatto oggi, nel giorno LOCALE: confrontare le date ISO (UTC) sbagliava fra mezzanotte e le 2. */
export function isDoneToday(dateStr?: string): boolean {
	if (!dateStr) return false;
	const done = new Date(dateStr);
	if (Number.isNaN(done.getTime())) return false;
	return done.toDateString() === new Date().toDateString();
}

export function describeFertilizing(plant: Plant, season: Season): CareLabel {
	return statusFromDue(describeDue(
		plant.lastFertilized,
		getIntervalForSeason(plant.fertilizingSchedule, season, plant.fertilizingIntervalDays ?? 14),
	));
}

export interface WaterView {
	water: WaterAssessment;
	status: CareLabel;
	icon: '👆' | '💧';
	/** Il calendario da solo, per i dettagli. */
	scheduleStatus: CareLabel;
	/** Senza sensore del terreno il calendario non dice "innaffia" ma "tocca il terreno". */
	fingerTest: boolean;
	/** Fra quanto, quando il sensore dice "non ancora" e la stima è credibile. */
	moistEta: string | null;
}

export function describeWater(plant: Plant, readings: PlantReadings | undefined, season: Season): WaterView {
	const water = assessWater(plant, readings, season);
	const prediction = water.prediction;
	const scheduleStatus = statusFromDue(water.due);
	const fingerTest = needsFingerTest(plant, water);
	const lastCheck = water.due.check;

	// Col sensore che dice "non ancora", fra quanto secondo la stima. Non quando la
	// stima è già a zero (con il terreno umido si è solo sbagliata) né quando sta
	// ancora imparando: un "~2g" a bassa confidenza sembrerebbe una promessa.
	const moistEta = water.soil.source !== 'none' && prediction && !isPredictionDueNow(prediction) && prediction.confidence !== 'low'
		? formatPredictionEta(prediction)
		: null;

	// Finché la stima non ha imparato abbastanza resta a margine: qui comanda solo
	// quando assessWater la promuove (confidence alta).
	const status = water.soilNeedsWater
		? {
			overdue: true,
			label: water.soil.source === 'ai' ? t('status.aiSoilWater') : t('status.soilSensorWater'),
			dueAt: scheduleStatus.dueAt,
		}
		// Il sensore dice "non ancora": il calendario scaduto non conta, e una stima
		// arrivata a zero mentre il terreno è ancora umido si è solo sbagliata.
		: water.source === 'soil' || (water.source === 'prediction' && prediction && isPredictionDueNow(prediction))
			? {
				overdue: false,
				// Una sola risposta a "quando": la stima sta qui, non in una pillola a parte.
				label: moistEta ? `${t('status.soilStillMoist')} · ${moistEta}` : t('status.soilStillMoist'),
				dueAt: scheduleStatus.dueAt,
			}
			: water.source === 'prediction' && prediction
				? { overdue: water.overdue, label: `🧠 ${formatPredictionEta(prediction)}`, dueAt: scheduleStatus.dueAt }
				: fingerTest
					? { ...scheduleStatus, label: t('check.prompt') }
					: lastCheck
						? { ...scheduleStatus, label: `${t('check.recheck')} ${scheduleStatus.label}` }
						: scheduleStatus;
	const icon = water.source === 'schedule' && !water.soilNeedsWater && (fingerTest || lastCheck) ? '👆' : '💧';

	return { water, status, icon, scheduleStatus, fingerTest, moistEta };
}

export function issueLabel(issue: HealthIssue): string {
	const category = issue.type === 'pest' ? 'pests' : issue.type === 'disease' ? 'diseases' : 'fungi';
	return t(`${category}.${issue.name}`);
}

/** Perché nel dialog è proposta proprio quella quantità d'acqua, quando lo dice il sensore. */
export function amountHint(advice: AmountAdvice): string | null {
	return advice.feedback
		? t(advice.feedback.enough ? 'amount.hintEnough' : 'amount.hintMore').replace('{fill}', String(advice.feedback.fill))
		: null;
}

export function lastActionValue(actions: PlantAction[], type: PlantAction['type'], field: 'amountGrams' | 'potSizeCm'): number | null {
	const match = [...actions].reverse().find((a) => a.type === type && a[field] != null);
	return match ? (match[field] as number) : null;
}
