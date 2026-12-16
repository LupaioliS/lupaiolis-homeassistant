import type { Plant, Season, SeasonStart } from '../shared/types';
import { DEFAULT_WATERING_SCHEDULE, getSeasonForDate } from '../shared/schedule';
import { store } from './store';
import { broadcast } from './events';
import { publishPlant } from './mqtt';
import { getReadings } from './sensors';
import { isHaAvailable } from './homeassistant';

/**
 * Al cambio di stagione il programma passa a un numero che spesso nessuno ha mai
 * toccato: il valore di fabbrica. Dai dati reali, il 1° dicembre sette piante che
 * in autunno andavano ogni 17-38 giorni sono tornate a "ogni 7", e quelle senza
 * sensore hanno cominciato a chiedere acqua in pieno inverno.
 *
 * Qui, una volta per stagione, quel valore di fabbrica viene sostituito con il
 * ritmo vero della pianta. Si scrive nel programma invece di correggerlo al volo:
 * così scheda, MQTT, notifiche e assistente leggono tutti lo stesso numero, e chi
 * non è d'accordo lo cambia dal form. Un numero scelto a mano non si tocca mai.
 */

const FIRST_CHECK_DELAY_MS = 60 * 1000;
const CHECK_EVERY_MS = 60 * 60 * 1000;
// Sotto questa distanza il valore di fabbrica va già bene.
const MIN_DIFF_RATIO = 0.3;
const MIN_DIFF_DAYS = 2;
// Verso il caldo si beve di più: senza una misura si parte più stretti della
// stagione prima. Verso il freddo si riparte dallo stesso numero.
const WARMING_RATIO = 0.6;
const PREVIOUS: Record<Season, Season> = { spring: 'winter', summer: 'spring', autumn: 'summer', winter: 'autumn' };

/** La stagione con l'anno in cui è cominciata: gennaio 2027 è ancora "2026-winter". */
export function seasonKey(date: Date): string {
	const year = date.getMonth() < 2 ? date.getFullYear() - 1 : date.getFullYear();
	return `${year}-${getSeasonForDate(date)}`;
}

/** Il programma di questa stagione l'ha scelto qualcuno: non va più toccato fino alla prossima. */
export function seasonChosen(now = new Date()): SeasonStart {
	return { key: seasonKey(now), season: getSeasonForDate(now), at: now.toISOString() };
}

/** Da dove far partire la stagione, o null se il programma va bene così. */
function startingInterval(plant: Plant, season: Season): { days: number; basis: 'measured' | 'previous' } | null {
	const schedule = plant.wateringSchedule;
	if (!schedule || schedule[season] !== DEFAULT_WATERING_SCHEDULE[season]) return null;

	let days: number;
	let basis: 'measured' | 'previous';
	const prediction = getReadings(plant.id)?.prediction;
	if (plant.sensors?.soilHumidity && prediction?.fullCycleDays != null && prediction.confidence !== 'low') {
		days = Math.round(prediction.fullCycleDays);
		basis = 'measured';
	} else {
		const previous = PREVIOUS[season];
		// Anche la stagione prima era al valore di fabbrica: non dice niente della pianta.
		if (schedule[previous] === DEFAULT_WATERING_SCHEDULE[previous]) return null;
		const warming = season === 'spring' || season === 'summer';
		days = Math.max(1, Math.round(schedule[previous] * (warming ? WARMING_RATIO : 1)));
		basis = 'previous';
	}
	const diff = Math.abs(days - schedule[season]);
	return diff >= MIN_DIFF_DAYS && diff > schedule[season] * MIN_DIFF_RATIO ? { days, basis } : null;
}

export function applySeasonStart(now = new Date()): void {
	const key = seasonKey(now);
	const season = getSeasonForDate(now);
	for (const plant of store.getPlants()) {
		if (plant.seasonStart?.key === key) continue;
		// Sensore configurato ma prima lettura non ancora arrivata: si riprova al giro dopo.
		if (plant.sensors?.soilHumidity && isHaAvailable() && !getReadings(plant.id)) continue;

		const start = startingInterval(plant, season);
		if (!start) {
			store.updatePlant(plant.id, { seasonStart: seasonChosen(now) });
			continue;
		}
		const from = plant.wateringSchedule![season];
		const updated = store.updatePlant(plant.id, {
			wateringSchedule: { ...plant.wateringSchedule!, [season]: start.days },
			wateringIntervalDays: start.days,
			seasonStart: { ...seasonChosen(now), from, to: start.days, basis: start.basis },
		});
		if (!updated) continue;
		console.log(`[Season] ${plant.name}: ${season} watering starts from ${start.days} days instead of ${from} (${start.basis})`);
		publishPlant(updated);
		broadcast({ type: 'plant-updated', plant: updated });
	}
}

let timer: NodeJS.Timeout | null = null;

export function startSeasonCheck(): void {
	if (timer) return;
	const tick = () => {
		try {
			applySeasonStart();
		} catch (err) {
			console.error('[Season] Check failed:', (err as Error).message);
		}
		timer = setTimeout(tick, CHECK_EVERY_MS);
		timer.unref();
	};
	// Dopo l'avvio i sensori devono aver già risposto (la misura viene da lì), ma prima
	// del giro dell'assistente, che deve vedere i numeri già corretti.
	timer = setTimeout(tick, FIRST_CHECK_DELAY_MS);
	timer.unref();
}

export function stopSeasonCheck(): void {
	if (timer) clearTimeout(timer);
	timer = null;
}
