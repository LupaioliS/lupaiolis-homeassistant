import type { Plant, PlantAction, WaterSource, WaterAmount, CalibrationObservation, SoilCalibration, WateringPrediction, PredictionConfidence } from '../shared/types';
import { DAY_MS, HOUR_MS, getSeasonForDate, getCurrentSeason } from '../shared/schedule';
import { getSamples, getArchivedObservations, setArchivedObservations, type Sample, type ArchivedObservation } from './history';
import { findDrops, findRises, samplePeak, sampleTrough, type SoilDrop } from '../shared/soil';

/**
 * Stima "fatta in casa" di quando la pianta andrà innaffiata.
 *
 * Nessuna libreria, nessun modello addestrato: due regressioni lineari e qualche
 * mediana su dati che l'add-on già raccoglie. Gira su ogni poll e costa qualche
 * centinaio di operazioni per pianta.
 *
 * Impara due cose:
 *  1. la CALIBRAZIONE della scala del sensore — se innaffi sistematicamente al 30%,
 *     allora per questa pianta il 30% grezzo è terra asciutta, cioè lo 0% utile.
 *     È questa scala, non la lettura grezza, a far scattare l'allerta (shared/soil.ts),
 *     e si muove SOLO sulle irrigazioni registrate: pulsante "acqua" o conferma del
 *     prompt "hai innaffiato?". Niente azione, niente ritaratura;
 *  2. la VELOCITÀ di asciugatura in punti percentuali al giorno, da cui ricava
 *     quanto manca al livello a cui di solito innaffi.
 * Il ritmo storico fra un'irrigazione e l'altra fa da rete di sicurezza quando il
 * sensore non ha ancora abbastanza dati.
 */

// Il terreno "pieno" non è il picco ma il livello a cui si assesta: dai dati reali
// il sensore schizza per pochi minuti e poi scende molto (Strelitzia 90 → 55 in
// un'ora, Monstera 96 → 76). Col picco come 100% una pianta appena bagnata leggeva
// ~35%. Il livello assestato è la mediana delle letture in questa finestra dopo la
// risalita, con almeno SETTLED_MIN_SAMPLES letture.
const SETTLE_FROM_MS = 1 * HOUR_MS;
const SETTLE_TO_MS = 4 * HOUR_MS;
const SETTLED_MIN_SAMPLES = 3;
// Finestra dopo l'acqua in cui il terreno si sta ancora assestando: i campioni qui
// dentro raccontano l'assorbimento, non l'asciugatura, e falserebbero la pendenza.
const SATURATION_MS = SETTLE_TO_MS;
// Un'irrigazione data quando la pianta era ancora sopra questa % della propria
// scala è un rabbocco (prima di partire, "già che ci sono"), non il livello a cui
// la pianta va innaffiata: non insegna il punto secco. Dai dati reali: Rosmarino
// innaffiato una volta a terreno umido e lo 0% saltato da 34 a 43.
const EARLY_WATERING_LEVEL = 40;
// Risalite più vicine di così a un'irrigazione registrata sono la stessa acqua.
const SAME_WATER_MS = 12 * HOUR_MS;
// Entro questa finestra dopo l'irrigazione si cerca il picco = terreno "pieno".
const WET_PEAK_WINDOW_MS = 4 * HOUR_MS;
// L'azione può essere registrata parecchio dopo l'irrigazione vera: il prompt "hai
// innaffiato?" arriva al poll successivo e la conferma può arrivare a fine giornata.
// Dentro questa finestra prima di w si cerca la risalita, cioè il momento in cui
// l'acqua è arrivata davvero; l'orario del pulsante serve solo a trovare la finestra.
const ACTION_LAG_MS = 12 * HOUR_MS;
// Sotto questa escursione fra asciutto e bagnato la calibrazione non è credibile.
const MIN_CALIBRATION_SPAN = 5;
// Quanti campioni, e su che arco, servono PRIMA della risalita perché il punto secco
// di quel ciclo valga qualcosa. Con meno di così la finestra contiene solo letture
// già bagnate e il "secco" appreso sarebbe l'irrigazione stessa.
const MIN_DRY_SAMPLES = 2;
const MIN_DRY_SPAN_MS = 30 * 60 * 1000;
// Quante irrigazioni recenti descrivono la scala ATTUALE del sensore. Oltre questa
// finestra i picchi vecchi tengono in vita una taratura che il sensore non regge più:
// i capacitivi derivano, e un massimo di due settimane fa non dice più a quanto arriva
// il terreno bagnato oggi.
const CALIBRATION_CYCLES = 3;
// Osservazioni tenute nell'archivio per pianta: ne servono CALIBRATION_CYCLES, il
// margine copre le righe che si cancellano dalla tabella storico.
const ARCHIVED_CYCLES = 12;
// Quanti cicli consecutivi devono restare sotto il riferimento perché il tetto scenda.
const WET_DROP_CONFIRMATIONS = 2;
// Servono almeno questi campioni, su questo arco di tempo, per fidarsi della pendenza.
const MIN_RATE_SAMPLES = 6;
const MIN_RATE_SPAN_MS = 6 * HOUR_MS;
// Oltre questa durata il ciclo non è più un suggerimento sensato ma il sintomo di
// un sensore quasi piatto: meglio troncarlo che proporre "bagna ogni 8 mesi".
const MAX_CYCLE_DAYS = 90;
// Cicli di irrigazione oltre i quali il modello si considera "maturo".
const CONFIDENT_CYCLES = 3;
const MAX_CYCLES_CONSIDERED = 8;

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** Percentile con interpolazione lineare; con un solo valore restituisce quello. */
function percentile(values: number[], p: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	if (sorted.length === 1) return sorted[0];
	const position = (sorted.length - 1) * p;
	const lower = Math.floor(position);
	const upper = Math.ceil(position);
	if (lower === upper) return sorted[lower];
	return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function round(value: number, decimals = 1): number {
	const factor = 10 ** decimals;
	return Math.round(value * factor) / factor;
}

/** Media oraria dei campioni: smorza il rumore del sensore prima della regressione. */
function bucketHourly(samples: Sample[]): Sample[] {
	const buckets = new Map<number, { sum: number; count: number; t: number }>();
	for (const s of samples) {
		const key = Math.floor(s.t / HOUR_MS);
		const entry = buckets.get(key);
		if (entry) {
			entry.sum += s.v;
			entry.count++;
		} else {
			buckets.set(key, { sum: s.v, count: 1, t: s.t });
		}
	}
	return [...buckets.values()]
		.map((b) => ({ t: b.t, v: b.sum / b.count }))
		.sort((a, b) => a.t - b.t);
}

interface Fit {
	/** Punti percentuali al giorno; negativo = si sta asciugando. */
	slopePerDay: number;
	r2: number;
	samples: number;
	spanMs: number;
}

function linearFit(samples: Sample[]): Fit | null {
	if (samples.length < 2) return null;
	const t0 = samples[0].t;
	const xs = samples.map((s) => (s.t - t0) / DAY_MS);
	const ys = samples.map((s) => s.v);
	const n = xs.length;
	const meanX = xs.reduce((a, b) => a + b, 0) / n;
	const meanY = ys.reduce((a, b) => a + b, 0) / n;

	let sxy = 0;
	let sxx = 0;
	for (let i = 0; i < n; i++) {
		sxy += (xs[i] - meanX) * (ys[i] - meanY);
		sxx += (xs[i] - meanX) ** 2;
	}
	if (sxx === 0) return null;

	const slopePerDay = sxy / sxx;
	const intercept = meanY - slopePerDay * meanX;

	let ssRes = 0;
	let ssTot = 0;
	for (let i = 0; i < n; i++) {
		ssRes += (ys[i] - (intercept + slopePerDay * xs[i])) ** 2;
		ssTot += (ys[i] - meanY) ** 2;
	}
	const r2 = ssTot === 0 ? 0 : clamp(1 - ssRes / ssTot, 0, 1);

	return { slopePerDay, r2, samples: n, spanMs: samples[n - 1].t - t0 };
}

/** Un'irrigazione registrata: quando, e da chi è arrivata l'acqua se lo sappiamo. */
interface WateringEvent {
	/** Assente solo per l'irrigazione ipotetica dell'anteprima, che non si archivia. */
	id?: string;
	at: number;
	source?: WaterSource;
	amount?: WaterAmount;
}

function waterEvents(actions: PlantAction[]): WateringEvent[] {
	return actions
		.filter((a) => a.type === 'water')
		.map((a) => ({ id: a.id, at: new Date(a.date).getTime(), source: a.source, amount: a.amount }))
		.filter((e) => Number.isFinite(e.at))
		.sort((a, b) => a.at - b.at);
}

interface CycleObservation {
	/** Istante dell'irrigazione confermata da cui arriva l'osservazione. */
	at: number;
	source?: WaterSource;
	amount?: WaterAmount;
	/** Minimo prima dell'acqua: il livello a cui questa pianta viene innaffiata. */
	dry: number | null;
	/** Livello assestato dopo l'acqua: il terreno pieno. */
	wet: number | null;
	/** Picco grezzo subito dopo l'acqua, solo informativo. */
	peak: number;
	/** Il punto secco è stato scartato perché l'acqua è arrivata a terreno ancora umido. */
	early?: boolean;
}

/** Primo indice con `t >= time`; la serie è in ordine cronologico. */
function lowerBound(samples: Sample[], time: number): number {
	let lo = 0;
	let hi = samples.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (samples[mid].t < time) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/**
 * I campioni fra `from` e `to` inclusi. Con ~60 giorni di storico un `filter`
 * per ogni irrigazione registrata, ad ogni poll, era la parte costosa del modello.
 */
function sliceByTime(samples: Sample[], from: number, to: number): Sample[] {
	return samples.slice(lowerBound(samples, from), lowerBound(samples, to + 1));
}

/** Secco e bagnato visti attorno a un'irrigazione, prima di sapere chi ha dato l'acqua. */
interface RawObservation {
	dry: number | null;
	/** Picco dopo la risalita. */
	wet: number;
	/** Livello assestato; null finché la finestra non è completa o se il sensore era giù. */
	settled: number | null;
}

/**
 * Il livello a cui il terreno si ferma dopo la risalita delle `riseAt`.
 * null se le letture non bastano: finestra non ancora passata o sensore offline.
 */
function settledLevel(soil: Sample[], riseAt: number): number | null {
	const window = sliceByTime(soil, riseAt + SETTLE_FROM_MS, riseAt + SETTLE_TO_MS);
	if (window.length < SETTLED_MIN_SAMPLES) return null;
	return median(window.map((s) => s.v));
}

/** Acqua e crolli visti in tutto lo storico: si calcolano una volta e valgono per ogni ciclo. */
interface SoilEvents {
	rises: number[];
	drops: SoilDrop[];
}

function soilEvents(soil: Sample[], riseDelta?: number): SoilEvents {
	const rises = findRises(soil, riseDelta);
	return { rises: rises.map((i) => soil[i].t), drops: findDrops(soil, rises) };
}

/**
 * Il sensore è crollato fra l'acqua precedente e `until`? Allora le letture di
 * questo ciclo stanno su un livello diverso da quello della scala, e il loro
 * minimo non dice a che punto la pianta viene innaffiata.
 */
function droppedBefore(events: SoilEvents, until: number): boolean {
	const previousRise = events.rises.filter((t) => t < until).pop() ?? -Infinity;
	return events.drops.some((d) => d.t > previousRise && d.t <= until);
}

/**
 * Cosa ha visto il sensore attorno a un'irrigazione, o `null` se non ha visto niente.
 *
 * Non sa chi ha dato l'acqua, di proposito: la regola della pioggia la applica
 * `withSource`, così lo stesso numero si può archiviare e rileggere quando le
 * letture non ci sono più, anche se nel frattempo la provenienza è cambiata.
 */
function observeWatering(soil: Sample[], events: SoilEvents, w: number, riseDelta?: number): RawObservation | null {
	// L'istante registrato non coincide con l'irrigazione vera: col prompt "hai
	// innaffiato?" l'azione viene salvata quando il sensore è GIÀ salito, e la
	// conferma può arrivare ore dopo. Perciò si guarda dentro una finestra ampia
	// attorno a w invece di fidarsi dell'orario esatto.
	const around = sliceByTime(soil, w - ACTION_LAG_MS, w + WET_PEAK_WINDOW_MS);
	if (around.length === 0) return null;

	// Dentro la finestra si cerca DOVE è arrivata l'acqua, cioè la risalita nella
	// curva: è l'unico riferimento che non dipende da quando hai premuto il
	// pulsante. Il secco sta prima di quel punto, il bagnato da lì in poi.
	const rise = findRises(around, riseDelta)[0];
	// Finestra chiusa e nessuna risalita: il sensore non ha visto arrivare acqua.
	// Il ripiego qui sotto (secco = letture prima del pulsante) prendeva allora per
	// "secco" un terreno che era bagnato — dati reali: Kentia innaffiata al 52%,
	// nessuna risalita, scala spostata da 30 a 41, cioè una pianta che chiede acqua
	// da bagnata. Il ripiego resta per le irrigazioni appena registrate, la cui
	// risalita può non essere ancora confermata, e per l'anteprima.
	if (rise == null && soil[soil.length - 1].t >= w + WET_PEAK_WINDOW_MS) return null;
	const beforeRise = rise != null ? around.slice(0, rise) : around.filter((s) => s.t <= w);
	const fromRise = rise != null ? around.slice(rise) : around;

	// Senza abbastanza dati PRIMA della risalita non si sa a che percentuale fosse
	// il terreno: le letture rimaste sono già bagnate. Meglio nessuna osservazione
	// che insegnare un punto secco preso dallo schizzo dell'irrigazione stessa —
	// era esattamente così che una pianta innaffiata al 38% imparava "secco = 53%".
	const spanMs = beforeRise.length > 1 ? beforeRise[beforeRise.length - 1].t - beforeRise[0].t : 0;
	const dryUsable = beforeRise.length >= MIN_DRY_SAMPLES && spanMs >= MIN_DRY_SPAN_MS
		&& !droppedBefore(events, rise != null ? around[rise].t : w);

	return {
		dry: dryUsable ? Math.min(...beforeRise.map(sampleTrough)) : null,
		wet: Math.max(...fromRise.map(samplePeak)),
		settled: rise != null ? settledLevel(soil, around[rise].t) : null,
	};
}

function withSource({ at, source, amount }: WateringEvent, raw: RawObservation): CycleObservation {
	// La pioggia bagna davvero, quindi il punto BAGNATO vale come gli altri: il
	// terreno è arrivato lì per davvero. Il punto SECCO invece no — dice "a questo
	// livello questa pianta va innaffiata", ed è una decisione, non un evento
	// meteorologico. Se piove su un vaso ancora umido, prenderlo per buono
	// insegnerebbe che quel livello umido è il momento di dare acqua: due piogge
	// così di fila e la pianta comincia a chiedere acqua da bagnata.
	const decidedWatering = source !== 'rain';
	return { at, source, amount, dry: decidedWatering ? raw.dry : null, wet: raw.settled, peak: raw.wet };
}

/**
 * Cosa ha visto il sensore attorno ad ogni irrigazione, in ordine cronologico.
 *
 * `waterings` contiene solo azioni `water` registrate davvero: pulsante "acqua"
 * (app, MQTT o registrazione manuale) oppure conferma del prompt "hai innaffiato?".
 * Un salto rilevato e non confermato non arriva fin qui, ed è voluto: la taratura
 * si muove solo quando sai per certo che c'è stata acqua.
 */
function observeCycles(soil: Sample[], waterings: WateringEvent[], riseDelta?: number): CycleObservation[] {
	const observations: CycleObservation[] = [];
	const seen = soilEvents(soil, riseDelta);
	for (const event of waterings) {
		const raw = observeWatering(soil, seen, event.at, riseDelta);
		if (raw) observations.push(withSource(event, raw));
	}
	return observations;
}

/**
 * Come `observeCycles`, ma per le irrigazioni ormai uscite dallo storico usa
 * quello che il sensore aveva visto allora (history.ts, archivio calibrazione).
 *
 * Lo storico grezzo dura ~60 giorni: una pianta che si bagna più di rado
 * perdeva così tutte le osservazioni tranne l'ultima, la scala ripiegava sulla
 * soglia manuale (o spariva) e la % risaliva da sola. Una volta chiusa la
 * finestra dell'irrigazione l'osservazione non cambia più, quindi si può
 * congelare: due numeri per irrigazione invece di migliaia di campioni.
 *
 * Finché la finestra è ancora tutta nello storico si ricalcola dal vivo, così una
 * correzione al modo di osservare vale anche per le irrigazioni recenti; quando
 * comincia a uscirne, vince la copia archiviata. Le righe cancellate o spostate
 * dalla tabella storico escono dall'archivio nello stesso passaggio.
 */
function observeCyclesArchived(
	plantId: string,
	soil: Sample[],
	seen: SoilEvents,
	waterings: WateringEvent[],
	now: number,
	riseDelta?: number,
): CycleObservation[] {
	const archived = new Map(getArchivedObservations(plantId).map((o) => [o.actionId, o]));
	const oldest = soil.length > 0 ? soil[0].t : Infinity;
	const observations: CycleObservation[] = [];
	const keep: ArchivedObservation[] = [];

	for (const event of waterings) {
		const frozen = event.id != null ? archived.get(event.id) : undefined;
		const windowComplete = oldest <= event.at - ACTION_LAG_MS;
		// Le righe archiviate prima della 1.15.0 non hanno il livello assestato: il loro
		// picco non vale come 100%, quindi insegnano solo il punto secco.
		const raw: RawObservation | null = frozen && frozen.at === event.at && !windowComplete
			? { dry: frozen.dry, wet: frozen.wet, settled: frozen.settled ?? null }
			: observeWatering(soil, seen, event.at, riseDelta);
		if (!raw) continue;
		// Il crollo che aveva scartato questo punto secco può essere avvenuto settimane
		// prima dell'acqua, quindi esce dallo storico prima di lei: lo scarto resta.
		if (frozen && frozen.at === event.at && frozen.dry == null) raw.dry = null;

		observations.push(withSource(event, raw));
		// Si archivia solo a finestra chiusa: prima il picco può ancora salire e il
		// livello assestato non c'è ancora (la risalita può arrivare fino a
		// WET_PEAK_WINDOW_MS dopo l'azione, l'assestamento SETTLE_TO_MS dopo lei).
		if (event.id != null && now >= event.at + WET_PEAK_WINDOW_MS + SETTLE_TO_MS) {
			keep.push({ actionId: event.id, at: event.at, dry: raw.dry, wet: raw.wet, settled: raw.settled });
		}
	}

	setArchivedObservations(plantId, keep.slice(-ARCHIVED_CYCLES));
	return observations;
}

/**
 * Il livello del terreno "pieno", cioè il 100% della scala.
 *
 * "Pieno" è per natura un estremo, non una media: una bagnata abbondante conta più
 * di un rabbocco, quindi il riferimento è il 75° percentile dei cicli recenti. Il
 * tetto scende solo dopo WET_DROP_CONFIRMATIONS cicli consecutivi sotto il
 * riferimento: una singola innaffiata avara non deve schiacciare la scala, un
 * sensore che deriva verso il basso invece sì, e si distingue proprio perché insiste.
 *
 * Fino alla 1.10.2 il tetto si alzava anche da solo, appena il ciclo in corso
 * leggeva più in alto, per recuperare le irrigazioni mai confermate. Non lo fa più:
 * ora la scala IA è ciò che fa scattare l'allerta, quindi deve muoversi solo su
 * eventi certi — pulsante "acqua" o conferma del prompt. Un picco raccolto dal
 * ciclo aperto (o dalla deriva del sensore verso l'alto) altrimenti sposterebbe
 * l'allerta senza che nessuno abbia mai detto che c'è stata acqua.
 */
function resolveWetPoint(wetValues: number[]): number {
	const baseline = percentile(wetValues, 0.75);
	const tail = wetValues.slice(-WET_DROP_CONFIRMATIONS);
	const drifting = tail.length === WET_DROP_CONFIRMATIONS && tail.every((v) => v < baseline);
	return drifting ? Math.max(...tail) : baseline;
}

/**
 * Ricava la scala reale del sensore: a che % innaffi (0% utile) e a che %
 * arriva il terreno appena bagnato (100%).
 */
function calibrate(
	plantId: string,
	soil: Sample[],
	seen: SoilEvents,
	waterings: WateringEvent[],
	now: number,
	fallbackDry?: number,
	riseDelta?: number,
): SoilCalibration | null {
	const all = observeCyclesArchived(plantId, soil, seen, waterings, now, riseDelta);

	// In ordine cronologico, ogni irrigazione viene giudicata con la scala in vigore
	// QUANDO è stata data: se la pianta era ancora sopra il 40% della scala era un rabbocco,
	// e il suo minimo non dice a che livello questa pianta va innaffiata.
	const dryUsed: number[] = [];
	const wetUsed: number[] = [];
	for (let i = 0; i < all.length; i++) {
		const o = all[i];
		if (o.dry != null && dryUsed.length > 0 && wetUsed.length > 0) {
			const d = median(dryUsed.slice(-CALIBRATION_CYCLES).map((k) => all[k].dry!));
			const w = resolveWetPoint(wetUsed.slice(-CALIBRATION_CYCLES).map((k) => all[k].wet!));
			if (w - d >= MIN_CALIBRATION_SPAN && ((o.dry - d) / (w - d)) * 100 > EARLY_WATERING_LEVEL) {
				o.early = true;
			}
		}
		if (o.dry != null && !o.early) dryUsed.push(i);
		if (o.wet != null) wetUsed.push(i);
	}

	// Solo le ultime irrigazioni osservate: la scala deve descrivere il sensore com'è
	// adesso, non la media di com'era nelle ultime settimane.
	const dryIdx = dryUsed.slice(-CALIBRATION_CYCLES);
	const wetIdx = wetUsed.slice(-CALIBRATION_CYCLES);
	const dryValues = dryIdx.map((k) => all[k].dry!);
	const wetValues = wetIdx.map((k) => all[k].wet!);
	const used = [...new Set([...dryIdx, ...wetIdx])].sort((a, b) => a - b);
	// Mostrate quelle usate più le eventuali più recenti scartate: un rabbocco
	// ignorato deve vedersi, o la scala sembra non accorgersi dell'irrigazione.
	const shownFrom = Math.min(used[0] ?? all.length, Math.max(0, all.length - CALIBRATION_CYCLES));
	const recent = all.slice(shownFrom);
	// Esposte così com'è: il punto secco è la mediana dei minimi, quindi un ciclo
	// con una lettura sballata sposta la scala senza comparire da nessuna parte.
	const observations: CalibrationObservation[] = recent.map((o) => ({
		at: new Date(o.at).toISOString(),
		source: o.source,
		amount: o.amount,
		dry: o.dry == null ? null : round(o.dry),
		wet: o.wet == null ? null : round(o.wet),
		peak: round(o.peak),
		...(o.early ? { early: true } : {}),
	}));

	if (dryValues.length === 0 || wetValues.length === 0) {
		// Nessuna irrigazione confermata che il sensore abbia visto: si ripiega sulla
		// soglia impostata a mano, che diventa lo 0% della scala. Con samples: 0 chi
		// legge sa che è un innesco provvisorio, non qualcosa di imparato: la % IA qui
		// scatta esattamente dove scattava la soglia grezza, finché non arriva la prima
		// irrigazione registrata.
		if (fallbackDry == null || soil.length === 0) return null;
		// Senza irrigazioni osservate il "pieno" è il massimo visto: approssimato per
		// eccesso, ma vale solo finché non arriva la prima irrigazione registrata.
		const observedPeak = Math.max(...soil.map(samplePeak));
		if (observedPeak - fallbackDry < MIN_CALIBRATION_SPAN) return null;
		return { dryPoint: round(fallbackDry), wetPoint: round(observedPeak), samples: 0, lastCalibratedAt: null, observations };
	}

	const dryPoint = median(dryValues);
	const wetPoint = resolveWetPoint(wetValues);

	if (wetPoint - dryPoint < MIN_CALIBRATION_SPAN) return null;

	// Fin dove è arrivata ogni irrigazione sulla scala appena ricavata: è il riscontro
	// "bastava / ne serviva di più" che la scheda dà sulla quantità.
	for (const o of observations) {
		o.fill = o.wet == null ? null : Math.round(clamp(((o.wet - dryPoint) / (wetPoint - dryPoint)) * 100, 0, 100));
	}

	return {
		dryPoint: round(dryPoint),
		wetPoint: round(wetPoint),
		samples: used.length,
		lastCalibratedAt: new Date(all[used[used.length - 1]].at).toISOString(),
		observations,
	};
}

/**
 * Il punto secco che verrebbe imparato registrando un'irrigazione in questo istante.
 *
 * Passa dalla stessa `observeCycles` che osserva le irrigazioni vere, con `now` al
 * posto dell'orario dell'azione: l'anteprima non può divergere da ciò che poi
 * succede davvero perché è letteralmente lo stesso calcolo. `null` significa che
 * registrare adesso non insegnerebbe nessun punto secco.
 *
 * Vive fuori da `predictWatering` perché quella restituisce `null` finché non ha
 * abbastanza dati per una stima — cioè proprio quando sapere questo serve di più.
 */
export function previewDryPoint(plant: Plant, now: number = Date.now(), calibration?: SoilCalibration | null): number | null {
	const observation = observeCycles(getSamples(plant.id, 'soil'), [{ at: now }], plant.sensors?.soilJumpDelta)[0];
	if (observation?.dry == null) return null;
	// Stessa regola del rabbocco di `calibrate`: sopra il 40% della scala non insegnerebbe niente.
	if (calibration && calibration.samples > 0 && isEarly(observation.dry, calibration)) return null;
	return round(observation.dry);
}

function isEarly(dry: number, calibration: SoilCalibration): boolean {
	const span = calibration.wetPoint - calibration.dryPoint;
	return span >= MIN_CALIBRATION_SPAN && ((dry - calibration.dryPoint) / span) * 100 > EARLY_WATERING_LEVEL;
}

/**
 * Gli istanti da cui il terreno ricomincia ad asciugarsi: le irrigazioni registrate
 * e le risalite del sensore, anche quelle mai confermate. Un'irrigazione non
 * registrata a metà ciclo (o la pioggia) per la pendenza conta eccome: senza,
 * la retta passava sopra il salto e la velocità usciva dimezzata (Strelitzia
 * 0.83 punti/giorno invece di ~2). Non tocca la scala né l'allerta, che restano
 * legate alle sole irrigazioni registrate.
 */
export function wettingTimes(soil: Sample[], waterings: number[], riseDelta?: number): number[] {
	const times = [...waterings, ...findRises(soil, riseDelta).map((i) => soil[i].t)].sort((a, b) => a - b);
	// Risalita e pulsante della stessa acqua: vale il più tardo, da lì si asciuga.
	const merged: number[] = [];
	for (const t of times) {
		if (merged.length > 0 && t - merged[merged.length - 1] < SAME_WATER_MS) merged[merged.length - 1] = t;
		else merged.push(t);
	}
	return merged;
}

/**
 * Velocità di asciugatura del ciclo in corso; se non basta, media dei cicli passati.
 * `waterings` sono gli istanti da cui la curva riparte: acqua, ma anche crolli del
 * sensore, o lo scalino finirebbe nella pendenza come se fosse asciugatura.
 */
function estimateDryRate(soil: Sample[], waterings: number[]): { rate: number; r2: number } | null {
	const segments: Sample[][] = [];
	const lastWater = waterings[waterings.length - 1];

	if (lastWater != null) {
		segments.push(soil.filter((s) => s.t >= lastWater + SATURATION_MS));
		// Cicli chiusi, dal più recente: servono come ripiego quando quello in corso è appena iniziato.
		for (let i = waterings.length - 1; i >= 1 && segments.length <= MAX_CYCLES_CONSIDERED; i--) {
			const from = waterings[i - 1] + SATURATION_MS;
			const to = waterings[i];
			segments.push(soil.filter((s) => s.t >= from && s.t < to));
		}
	} else {
		segments.push(soil);
	}

	const fits: Fit[] = [];
	for (const segment of segments) {
		const fit = linearFit(bucketHourly(segment));
		if (!fit) continue;
		if (fit.slopePerDay >= 0) continue; // sta risalendo: non è asciugatura
		if (fit.samples < MIN_RATE_SAMPLES || fit.spanMs < MIN_RATE_SPAN_MS) continue;
		fits.push(fit);
	}
	if (fits.length === 0) return null;

	// Il ciclo in corso (primo segmento) è il più rappresentativo; gli altri lo stabilizzano.
	const current = fits[0];
	const rate = fits.length === 1 ? -current.slopePerDay : median(fits.map((f) => -f.slopePerDay));
	if (!(rate > 0)) return null;
	return { rate, r2: current.r2 };
}

/** Media dei giorni fra irrigazioni, preferendo quelle della stagione corrente. */
function averageCycle(waterings: number[]): { days: number; cycles: number } | null {
	if (waterings.length < 2) return null;
	const season = getCurrentSeason();
	const all: number[] = [];
	const seasonal: number[] = [];

	for (let i = 1; i < waterings.length; i++) {
		const deltaDays = (waterings[i] - waterings[i - 1]) / DAY_MS;
		if (deltaDays <= 0) continue;
		all.push(deltaDays);
		if (getSeasonForDate(new Date(waterings[i - 1])) === season) seasonal.push(deltaDays);
	}

	const source = seasonal.length >= 2 ? seasonal : all;
	if (source.length === 0) return null;
	const recent = source.slice(-MAX_CYCLES_CONSIDERED);
	const days = recent.reduce((a, b) => a + b, 0) / recent.length;
	return { days, cycles: all.length };
}

export function predictWatering(
	plant: Plant,
	actions: PlantAction[],
	currentSoil: number | null,
	now: number = Date.now(),
): WateringPrediction | null {
	// Senza un sensore configurato la storia del terreno non conta: è di un sensore
	// che ora sta in un altro vaso. Il Basilico, rimasto con i campioni di
	// sensorepianta3 passato alla Kentia, mostrava "🧠 ~2g" con confidenza alta, e la
	// stima al comando gli toglieva la prova del dito. Campioni e archivio della
	// calibrazione restano: se il sensore torna, la scala torna con lui.
	const hasSoilSensor = !!plant.sensors?.soilHumidity;
	const soil = hasSoilSensor ? getSamples(plant.id, 'soil') : [];
	const events = waterEvents(actions);
	const waterings = events.map((e) => e.at);
	const cycleInfo = averageCycle(waterings);

	const seen = soilEvents(soil, plant.sensors?.soilJumpDelta);
	const calibration = hasSoilSensor
		? calibrate(plant.id, soil, seen, events, now, plant.sensors?.soilHumidityThreshold, plant.sensors?.soilJumpDelta)
		: null;
	const wettings = wettingTimes(soil, waterings, plant.sensors?.soilJumpDelta);
	const dryRate = soil.length > 0
		? estimateDryRate(soil, [...wettings, ...seen.drops.map((d) => d.t)].sort((a, b) => a - b))
		: null;
	// Un crollo dopo l'ultima acqua: da allora la % non è più confrontabile con la scala.
	const lastDrop = seen.drops[seen.drops.length - 1];
	const sensorDrop = lastDrop && lastDrop.t > (wettings[wettings.length - 1] ?? -Infinity) ? lastDrop : null;

	// Stima dal sensore: quanto manca a scendere fino al livello a cui innaffi.
	let sensorDays: number | null = null;
	if (dryRate && calibration && currentSoil != null) {
		sensorDays = Math.max(0, (currentSoil - calibration.dryPoint) / dryRate.rate);
	}

	// Stima dal ritmo: quanto manca alla scadenza media fra irrigazioni.
	let historyDays: number | null = null;
	if (cycleInfo && plant.lastWatered) {
		const since = (now - new Date(plant.lastWatered).getTime()) / DAY_MS;
		if (Number.isFinite(since)) historyDays = Math.max(0, cycleInfo.days - since);
	}

	if (sensorDays == null && historyDays == null) return null;

	let daysLeft: number;
	let source: WateringPrediction['source'];
	if (sensorDays != null && historyDays != null) {
		// Più il fit è pulito, più pesa la lettura reale rispetto alla media storica.
		const weight = clamp(dryRate!.r2, 0.3, 0.9);
		daysLeft = weight * sensorDays + (1 - weight) * historyDays;
		source = 'blend';
	} else if (sensorDays != null) {
		daysLeft = sensorDays;
		source = 'sensor';
	} else {
		daysLeft = historyDays!;
		source = 'history';
	}

	const cycles = cycleInfo?.cycles ?? 0;
	let confidence: PredictionConfidence = 'low';
	if (cycles >= CONFIDENT_CYCLES && dryRate != null && dryRate.r2 >= 0.7 && calibration != null && calibration.samples >= 2) {
		confidence = 'high';
	} else if ((cycles >= 2 && dryRate != null) || cycles >= CONFIDENT_CYCLES) {
		confidence = 'medium';
	}
	if (sensorDrop && confidence === 'high') confidence = 'medium';

	// Durata del ciclo misurata sulla pianta: dal terreno pieno al livello a cui
	// innaffi, alla velocità con cui si sta asciugando. Serve al suggerimento del
	// programma stagionale, che altrimenti media i divari fra le tue irrigazioni —
	// e quella media contiene le ferie, i giorni saltati e la pioggia.
	// Richiede una scala imparata da irrigazioni vere (samples > 0): con la soglia
	// manuale come 0% il numero descriverebbe la soglia, non la pianta.
	const fullCycleDays = calibration && calibration.samples > 0 && dryRate
		? clamp(round((calibration.wetPoint - calibration.dryPoint) / dryRate.rate, 1), 1, MAX_CYCLE_DAYS)
		: null;

	const normalized = calibration && currentSoil != null
		? clamp(((currentSoil - calibration.dryPoint) / (calibration.wetPoint - calibration.dryPoint)) * 100, 0, 100)
		: null;

	return {
		nextWateringAt: new Date(now + daysLeft * DAY_MS).toISOString(),
		daysLeft: round(daysLeft, 2),
		dryRatePerDay: dryRate ? round(dryRate.rate, 2) : null,
		calibration,
		normalizedSoilHumidity: normalized == null ? null : Math.round(normalized),
		averageCycleDays: cycleInfo ? round(cycleInfo.days, 1) : null,
		fullCycleDays,
		cycles,
		confidence,
		source,
		...(sensorDrop
			? { sensorDrop: { at: new Date(sensorDrop.t).toISOString(), from: round(sensorDrop.from), to: round(sensorDrop.to) } }
			: {}),
	};
}
