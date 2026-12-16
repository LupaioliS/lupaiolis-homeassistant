import type { PlantSensors, SensorSample, WateringPrediction } from './types';

/**
 * Chi decide che il terreno è secco, in un posto solo.
 *
 * La lettura grezza del sensore non è confrontabile nel tempo: i capacitivi
 * derivano, e la soglia scritta a mano ("innaffia sotto il 30%") invecchia con
 * loro — fra qualche settimana lo stesso terreno secco legge 38% e l'allerta non
 * arriva più, o arriva sempre. La scala imparata dalle irrigazioni vere invece si
 * ritara ad ogni innaffiatura confermata, quindi è quella a comandare: 0% sulla
 * scala IA significa "sei al livello a cui innaffi di solito", qualunque numero
 * grezzo ci corrisponda oggi.
 *
 * La soglia manuale resta come innesco finché la scala non è stata imparata.
 */

// Livello della scala calibrata sotto il quale la pianta va innaffiata. È 0 per
// definizione: lo zero della scala È il punto in cui di solito innaffi.
export const AI_DRY_LEVEL = 0;

/**
 * Una lettura del terreno che può essere vera.
 *
 * Sopra 100 o sotto 0 è impossibile per definizione. Esattamente 0 è il segno di
 * un sensore che si è staccato, non di un vaso secco: dai dati reali, una singola
 * lettura a 0 fra due al 52-53% (e un 448% al rientro dopo 33 ore offline). Presi
 * per buoni, lo 0 diventava il punto secco imparato e la ripresa 0 → 53 una
 * risalita da "hai innaffiato?"; il 448 il picco su cui si regola tutto il resto.
 * Un terreno davvero asciutto legge comunque qualche punto sopra lo zero.
 */
export function isValidSoilReading(value: number | null | undefined): value is number {
	return value != null && Number.isFinite(value) && value > 0 && value <= 100;
}

/** Massimo osservato per il campione: il picco se registrato, altrimenti il valore. */
export function samplePeak(sample: SensorSample): number {
	return sample.peak ?? sample.v;
}

/** Minimo osservato per il campione: la conca se registrata, altrimenti il valore. */
export function sampleTrough(sample: SensorSample): number {
	return sample.trough ?? sample.v;
}

// Finestra su cui si cerca il minimo con cui confrontare una lettura per decidere
// se è una risalita.
export const RISE_WINDOW_MS = 45 * 60 * 1000;
// Risalita, in punti percentuali, che fa sospettare un'irrigazione.
export const DEFAULT_RISE_DELTA = 10;
// Due risalite più vicine di così sono lo stesso evento (il terreno resta bagnato).
const RISE_MERGE_MS = 12 * 60 * 60 * 1000;
// Un'irrigazione lascia il terreno bagnato; un disturbo del sensore no. Dai dati
// reali: un salto 44 → 58.5 alle 3 di notte, tornato a 44.7 un'ora dopo. Dopo
// questo tempo la lettura deve stare ancora sopra almeno metà del salto richiesto.
export const RISE_CONFIRM_MS = 30 * 60 * 1000;
// Oltre questo tempo senza letture (sensore offline) il salto non si può confermare.
const RISE_CONFIRM_MAX_MS = 3 * 60 * 60 * 1000;

/**
 * Gli istanti in cui il terreno è risalito di colpo, cioè quando è arrivata acqua.
 *
 * È la stessa forma di curva che `sensors.ts` usa per chiedere "hai innaffiato?",
 * ma qui applicata a posteriori su una serie: serve alla calibrazione per sapere
 * DOVE è arrivata l'acqua invece di fidarsi dell'orario in cui hai premuto il
 * pulsante, e al grafico per marcare le risalite che nessuno ha confermato.
 *
 * Conta solo un salto che DURA: mezz'ora dopo la lettura deve stare ancora sopra
 * metà del salto richiesto. I disturbi del sensore salgono e tornano giù nel giro
 * di un quarto d'ora; l'acqua resta. Il prezzo è che una risalita appena iniziata
 * diventa tale solo dopo RISE_CONFIRM_MS — per la domanda "hai innaffiato?"
 * significa arrivare mezz'ora più tardi, e intanto il pulsante premuto la evita.
 *
 * Restituisce gli indici nella serie ricevuta, in ordine cronologico.
 */
export function findRises(samples: SensorSample[], delta = DEFAULT_RISE_DELTA): number[] {
	const rises: number[] = [];
	for (let i = 1; i < samples.length; i++) {
		let baseline = Infinity;
		for (let j = i - 1; j >= 0 && samples[i].t - samples[j].t <= RISE_WINDOW_MS; j--) {
			baseline = Math.min(baseline, sampleTrough(samples[j]));
		}
		if (!Number.isFinite(baseline)) continue;
		if (samplePeak(samples[i]) - baseline < delta) continue;
		if (rises.length > 0 && samples[i].t - samples[rises[rises.length - 1]].t < RISE_MERGE_MS) continue;
		if (!riseHolds(samples, i, baseline + delta / 2)) continue;
		rises.push(i);
	}
	return rises;
}

/** La prima lettura dopo RISE_CONFIRM_MS è ancora sopra `level`? */
function riseHolds(samples: SensorSample[], index: number, level: number): boolean {
	const from = samples[index].t + RISE_CONFIRM_MS;
	for (let k = index + 1; k < samples.length; k++) {
		if (samples[k].t < from) continue;
		if (samples[k].t - samples[index].t > RISE_CONFIRM_MAX_MS) return false;
		return samples[k].v >= level;
	}
	return false; // non ancora confermabile
}

// Un vaso perde al massimo mezzo punto l'ora (Rosmarino in estate: 11 al giorno).
// Quattro punti o più in un'ora non sono asciugatura: il sensore si è mosso.
const DROP_WINDOW_MS = 62 * 60 * 1000;
const DROP_DELTA = 4;
// Appena bagnato (o appena piantato il sensore) il terreno scende in fretta da sé:
// Monica 77 → 70 mezz'ora dopo l'acqua. Qui un calo veloce è normale.
const DROP_SETTLE_MS = 24 * 60 * 60 * 1000;
// Cali più vicini di così sono lo stesso evento.
const DROP_MERGE_MS = 6 * 60 * 60 * 1000;

export interface SoilDrop {
	/** Primo campione al livello nuovo. */
	t: number;
	from: number;
	to: number;
}

/**
 * I momenti in cui la lettura è crollata senza che il terreno possa essersi
 * asciugato così in fretta: sensore urtato, sfilato, spostato nel vaso.
 *
 * Da lì in poi i numeri stanno su un altro livello, quindi non si possono
 * confrontare con quelli di prima fino alla prossima acqua. Dai dati reali:
 * Katrina 13 → 0.3 dieci minuti prima di essere innaffiata, e lo 0.3 era
 * diventato il suo "secco"; Romina 45 → 36 mentre si bagnavano le vicine, e per
 * quattro giorni è risultata a 0%.
 *
 * Come per le risalite conta solo un calo che dura, salvo quando a riportare su
 * la lettura è una risalita (l'acqua data subito dopo aver toccato il sensore).
 */
export function findDrops(samples: SensorSample[], rises: number[]): SoilDrop[] {
	const drops: SoilDrop[] = [];
	let nextRise = 0; // prima risalita dopo il campione corrente
	let settledFrom = samples.length > 0 ? samples[0].t + DROP_SETTLE_MS : 0;
	for (let i = 1; i < samples.length; i++) {
		// Sensore tornato dopo un'assenza: può essere stato tolto e rimesso.
		if (samples[i].t - samples[i - 1].t > RISE_CONFIRM_MAX_MS) settledFrom = samples[i].t + DROP_SETTLE_MS;
		while (nextRise < rises.length && rises[nextRise] <= i) {
			settledFrom = samples[rises[nextRise]].t + DROP_SETTLE_MS;
			nextRise++;
		}
		if (samples[i].t < settledFrom) continue;
		if (drops.length > 0 && samples[i].t - drops[drops.length - 1].t < DROP_MERGE_MS) continue;

		let from = -Infinity;
		for (let j = i - 1; j >= 0 && samples[i].t - samples[j].t <= DROP_WINDOW_MS; j--) from = Math.max(from, samples[j].v);
		if (from - samples[i].v < DROP_DELTA) continue;

		const riseSoon = nextRise < rises.length && samples[rises[nextRise]].t - samples[i].t <= RISE_CONFIRM_MS;
		const later = samples.find((s, k) => k > i && s.t >= samples[i].t + RISE_CONFIRM_MS);
		if (!riseSoon && (!later || later.v > from - DROP_DELTA / 2)) continue;
		drops.push({ t: samples[i].t, from, to: samples[i].v });
	}
	return drops;
}

export type SoilSignalSource = 'ai' | 'raw' | 'none';

export interface SoilSignal {
	/** Il terreno chiede acqua adesso. */
	needsWater: boolean;
	/** 'ai' = scala calibrata, 'raw' = soglia manuale sulla lettura grezza, 'none' = nessun sensore. */
	source: SoilSignalSource;
	/** Lettura riportata sulla scala della pianta (0-100), se c'è una calibrazione. */
	normalized: number | null;
	/** Lettura grezza del sensore. */
	raw: number | null;
	/** Soglia manuale configurata, se c'è. */
	threshold: number | null;
	/** true = la scala viene da irrigazioni vere, non dalla soglia scritta a mano. */
	learned: boolean;
}

export function assessSoil(
	sensors: PlantSensors | undefined,
	soilHumidity: number | null | undefined,
	prediction: WateringPrediction | null | undefined,
): SoilSignal {
	const raw = soilHumidity ?? null;
	const threshold = sensors?.soilHumidityThreshold ?? null;
	const calibration = prediction?.calibration ?? null;
	const normalized = calibration ? prediction?.normalizedSoilHumidity ?? null : null;
	const learned = (calibration?.samples ?? 0) > 0;

	if (normalized != null) {
		return { needsWater: normalized <= AI_DRY_LEVEL, source: 'ai', normalized, raw, threshold, learned };
	}
	if (threshold != null && raw != null) {
		return { needsWater: raw <= threshold, source: 'raw', normalized: null, raw, threshold, learned: false };
	}
	return { needsWater: false, source: 'none', normalized: null, raw, threshold, learned: false };
}
