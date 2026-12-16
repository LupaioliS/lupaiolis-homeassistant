import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type {
	AssistantAction,
	AssistantActionType,
	AssistantCard,
	AssistantCardKind,
	AssistantInfoField,
	AssistantMemo,
	AssistantMemoTopic,
	AssistantState,
	HealthIssueType,
	Plant,
	PlantAction,
	PlantReadings,
	SeasonalSchedule,
	Season,
} from '../shared/types';
import { DEFAULT_WATERING_SCHEDULE, describeDue, describeWaterDue, getCurrentSeason, getIntervalForSeason } from '../shared/schedule';
import { assessSoil } from '../shared/soil';
import { config } from './config';
import { store } from './store';
import { broadcast } from './events';
import { getReadings } from './sensors';
import { publishPlant } from './mqtt';
import { getSamples, type Sample } from './history';
import { wettingTimes } from './predict';
import { findDrops, findRises, samplePeak, sampleTrough } from '../shared/soil';

/**
 * L'assistente: un controllo al giorno con Gemini, che risponde con delle card
 * (consigli, domande, azioni proposte).
 *
 * Pensato per spendere poco:
 *  - UNA richiesta al giorno, con soli dati in testo (niente foto) in JSON compatto;
 *  - risposta in JSON con schema fisso, quindi niente giri di conversazione;
 *  - il modello di default è il più economico (flash-lite);
 *  - "chiedi ora" dall'app ha un intervallo minimo, così un dito nervoso non brucia crediti.
 *
 * Le risposte dell'utente alle domande non aspettano il giorno dopo: ogni risposta
 * fa partire subito una seconda richiesta, piccola (una pianta sola), in cui
 * l'assistente "ci pensa" — risponde sulla card e si segna un appunto sulla
 * pianta (`AssistantMemo`), modificabile e cancellabile dall'utente. Appunti e
 * risposte tornano nel contesto di ogni giro: è così che impara senza una
 * conversazione vera. Le richieste di seguito hanno un tetto giornaliero.
 *
 * Può applicare da solo solo i cambi piccoli e annullabili (vedi `canAutoApply`):
 * il modello chiede, il server decide. Tutto il resto aspetta una conferma.
 */

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '../../data'));
const STATE_FILE = path.join(DATA_DIR, 'assistant.json');

// Sovrascrivibile solo per i test (un finto Gemini in locale).
const API_BASE = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta/models';
const REQUEST_TIMEOUT_MS = 60_000;
// "Chiedi ora" non può ripartire prima di così: ogni giro è una richiesta pagata.
const MANUAL_MIN_INTERVAL_MS = 10 * 60 * 1000;
const MAX_CARDS_PER_RUN = 8;
// Seguiti delle risposte: una richiesta piccola ciascuno, ma con un tetto al giorno.
const MAX_FOLLOWUPS_PER_DAY = 20;
// Appunti: pochi e corti, o il contesto si gonfia e l'utente smette di leggerli.
const MAX_MEMOS_PER_PLANT = 6;
const MEMO_MAX_CHARS = 280;
// "In ritardo da un po'": il calendario scaduto da metà intervallo (almeno 3 giorni),
// o il terreno sotto il punto secco da 3 giorni. È lì che l'assistente chiede perché.
const LATE_MIN_DAYS = 3;
const LATE_INTERVAL_RATIO = 0.5;
const LATE_SOIL_DAYS = 3;
// Le card restano al massimo così a lungo, poi spariscono anche dallo storico.
const CARD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// Domande e azioni ancora aperte dopo così vengono chiuse dal giro successivo.
const OPEN_CARD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Card degli ultimi giorni mandate come contesto: così non ripete e usa le risposte.
const CONTEXT_CARDS_MS = 14 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// Storico del terreno dato al modello, riassunto (~250 token a pianta invece di
// migliaia di campioni): letture per giorno sugli ultimi 14 giorni, cicli sugli
// ultimi 30 — ne servono almeno tre per poter dire "più veloce del solito".
const SOIL_TREND_MS = 14 * DAY_MS;
const SOIL_CYCLES_MS = 30 * DAY_MS;
const MAX_CYCLES_SENT = 8;
// Soglie dei segnali, in punti grezzi del sensore.
const MIN_RATED_CYCLE_DAYS = 1.5;
const FASTER_RATIO = 1.4;
const SLOWER_RATIO = 0.6;
const MIN_RATE_DIFF = 1;
const NO_RISE_POINTS = 5;
const SHALLOW_POINTS = 15;
const BARELY_DRYING_DAYS = 4;
const BARELY_DRYING_RATE = 1;
const FLAT_POINTS = 0.5;
const FLAT_DAYS = 2;
// Un'acqua registrata entro questo tempo da una risalita è la stessa acqua.
const LOGGED_RISE_MS = 12 * HOUR_MS;
// Livello di partenza di un ciclo: mediana delle letture in questa finestra dopo
// l'acqua, come il livello assestato della calibrazione (il picco dura minuti).
const SETTLE_FROM_MS = 1 * HOUR_MS;
const SETTLE_TO_MS = 4 * HOUR_MS;

const SEASONS: Season[] = ['spring', 'summer', 'autumn', 'winter'];
const KINDS: AssistantCardKind[] = ['advice', 'question', 'action', 'reminder'];
const ACTION_TYPES: AssistantActionType[] = [
	'set_watering_schedule',
	'set_fertilizing_schedule',
	'set_soil_threshold',
	'add_health_issue',
	'resolve_health_issue',
	'append_note',
	'set_plant_info',
	'update_memo',
];
const MEMO_TOPICS: AssistantMemoTopic[] = ['rhythm', 'other'];
// Appunti che un giro può cancellare: di più sarebbe un ripensamento generale, non una pulizia.
const MAX_MEMO_DROPS_PER_RUN = 6;
const INFO_FIELDS: AssistantInfoField[] = ['species', 'location', 'potSizeCm'];
const HEALTH_NAMES: Record<HealthIssueType, string[]> = {
	pest: ['aphids', 'spider_mites', 'mealybugs', 'scale', 'whiteflies', 'thrips', 'fungus_gnats', 'slugs'],
	disease: ['powdery_mildew', 'root_rot', 'leaf_spot', 'botrytis', 'rust', 'black_spot', 'downy_mildew'],
	fungus: ['fusarium', 'pythium', 'phytophthora', 'alternaria', 'cercospora', 'anthracnose'],
};
const DEFAULT_WATERING = DEFAULT_WATERING_SCHEDULE;
const DEFAULT_FERTILIZING: SeasonalSchedule = { spring: 14, summer: 14, autumn: 30, winter: 60 };

interface PersistedState {
	lastRunAt: string | null;
	lastManualRunAt: string | null;
	lastError: string | null;
	cards: AssistantCard[];
	memos: AssistantMemo[];
	/** Seguiti fatti oggi (giorno locale), per il tetto giornaliero. */
	followUps: { day: string; count: number };
}

let state: PersistedState | null = null;
let running = false;

function load(): PersistedState {
	if (state) return state;
	try {
		if (fs.existsSync(STATE_FILE)) {
			const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) as Partial<PersistedState>;
			state = {
				lastRunAt: parsed.lastRunAt ?? null,
				lastManualRunAt: parsed.lastManualRunAt ?? null,
				lastError: parsed.lastError ?? null,
				cards: Array.isArray(parsed.cards) ? parsed.cards : [],
				memos: Array.isArray(parsed.memos) ? parsed.memos : [],
				followUps: parsed.followUps ?? { day: '', count: 0 },
			};
			// Un seguito interrotto da un riavvio non arriverà più.
			for (const card of state.cards) delete card.followUpPending;
			// Prima della 1.18.1 gli appunti non avevano un tema.
			for (const memo of state.memos) memo.topic ??= /asciug|punti|ciclo|dries|drying|points|cycle/i.test(memo.text) && /\d/.test(memo.text) ? 'rhythm' : 'other';
			return state;
		}
	} catch (err) {
		console.error('[Assistant] Failed to read state:', (err as Error).message);
	}
	state = { lastRunAt: null, lastManualRunAt: null, lastError: null, cards: [], memos: [], followUps: { day: '', count: 0 } };
	return state;
}

function save(): void {
	if (!state) return;
	try {
		if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
		const tmp = `${STATE_FILE}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
		fs.renameSync(tmp, STATE_FILE);
	} catch (err) {
		console.error('[Assistant] Failed to save state:', (err as Error).message);
	}
}

export function isAssistantEnabled(): boolean {
	return config.geminiApiKey.length > 0;
}

export function getAssistantState(): AssistantState {
	const s = load();
	return {
		enabled: isAssistantEnabled(),
		model: config.geminiModel,
		lastRunAt: s.lastRunAt,
		lastError: s.lastError,
		running,
		cards: s.cards,
		// Gli appunti di una pianta cancellata non servono più a nessuno.
		memos: s.memos.filter((m) => store.getPlant(m.plantId)),
	};
}

function publishState(): void {
	broadcast({ type: 'assistant-updated', state: getAssistantState() });
}

// ── Contesto ────────────────────────────────────────────────────────────────

const day = (iso?: string) => (iso ? iso.slice(0, 10) : null);
const round1 = (v: number | null | undefined) => (v == null ? null : Math.round(v * 10) / 10);

const round0 = (v: number) => Math.round(v);

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

interface SoilCycle {
	start: number;
	by: 'watered' | 'unlogged_rise' | 'window_start';
	from: number | null;
	to: number;
	days: number;
	ongoing: boolean;
	rate: number | null;
	/** Il sensore si è mosso durante il ciclo: la differenza fra inizio e fine non è asciugatura. */
	moved: boolean;
	/** Velocità nei soli primi `days` giorni, per confrontare cicli di durata diversa. */
	rateIn: (days: number) => number | null;
}

const md = (t: number) => new Date(t).toISOString().slice(5, 10);

/**
 * Il sensore di terreno in forma leggera per il modello: gli ultimi 14 giorni
 * (minimo/massimo/ultima lettura per giorno), i cicli degli ultimi 30 (da
 * un'acqua alla successiva: livello assestato di partenza, arrivo, velocità) e
 * dei segnali già calcolati qui. I segnali sono il punto: un modello economico,
 * dato un elenco di numeri, tende a non accorgersi che una pianta si asciuga il
 * 50% più in fretta di prima (dai dati reali: Rosmarino 6 → 8.5 → 11 punti/giorno
 * in autunno, mai commentato). Il confronto lo fa il codice, gratis e sempre
 * uguale; al modello restano il giudizio (specie, posizione, stagione) e le parole.
 *
 * I cicli si tagliano con `wettingTimes` di predict.ts — la stessa segmentazione
 * della velocità di asciugatura — così le risalite non registrate contano anche qui.
 */
function soilTrend(plant: Plant, now: number, waterTimes: number[], wetPoint: number | null) {
	const soil = getSamples(plant.id, 'soil', now - SOIL_CYCLES_MS);
	if (soil.length < 8) return undefined;
	const dailySince = now - SOIL_TREND_MS;

	const days = new Map<string, { min: number; max: number; last: number }>();
	for (const s of soil) {
		if (s.t < dailySince) continue;
		const key = md(s.t);
		const d = days.get(key);
		if (!d) days.set(key, { min: sampleTrough(s), max: samplePeak(s), last: s.v });
		else {
			d.min = Math.min(d.min, sampleTrough(s));
			d.max = Math.max(d.max, samplePeak(s));
			d.last = s.v;
		}
	}
	const daily = [...days].map(([d, x]) => `${d} ${round0(x.min)} ${round0(x.max)} ${round0(x.last)}`);

	const since = soil[0].t;
	const recentWaters = waterTimes.filter((t) => t >= since - LOGGED_RISE_MS);
	// `wettingTimes` tiene il più tardo tra pulsante e risalita (giusto per la
	// pendenza); qui il ciclo deve cominciare dalla risalita, se c'è, o il ciclo
	// prima finisce con letture già bagnate e l'acqua sembra non essere arrivata
	// (Artemisia: risalita al mattino, acqua registrata alle 22).
	const riseIndexes = findRises(soil, plant.sensors?.soilJumpDelta);
	const rises = riseIndexes.map((i) => soil[i].t);
	const drops = findDrops(soil, riseIndexes);
	const wettings = wettingTimes(soil, recentWaters, plant.sensors?.soilJumpDelta)
		.map((t) => rises.find((r) => r <= t && t - r <= LOGGED_RISE_MS) ?? t)
		.filter((t) => t >= since);
	const starts = wettings.length > 0 && wettings[0] - since < HOUR_MS ? wettings : [since, ...wettings];
	const cycles: SoilCycle[] = [];
	starts.forEach((start, i) => {
		const end = starts[i + 1] ?? now;
		const inCycle = soil.filter((s) => s.t >= start && s.t < end);
		if (inCycle.length < 2) return;
		const isWetting = wettings.includes(start);
		const last: Sample = inCycle[inCycle.length - 1];
		// Lo spezzone prima della prima acqua della finestra: se è di poche ore non dice nulla.
		if (!isWetting && last.t - inCycle[0].t < DAY_MS) return;
		const settle = inCycle.filter((s) => s.t >= start + SETTLE_FROM_MS && s.t <= start + SETTLE_TO_MS).map((s) => s.v);
		// Acqua appena data: il livello assestato non c'è ancora, la prima lettura sarebbe quella secca.
		const from = !isWetting ? inCycle[0].v : settle.length > 0 ? median(settle) : null;
		const fromAt = isWetting ? start + SETTLE_FROM_MS : inCycle[0].t;
		const spanDays = Math.max(0, (last.t - fromAt) / DAY_MS);
		const moved = drops.some((d) => d.t >= start && d.t < end);
		cycles.push({
			start,
			// watered = acqua registrata, unlogged_rise = il sensore ha visto acqua che nessuno ha registrato
			by: !isWetting ? 'window_start' : recentWaters.some((w) => Math.abs(w - start) <= LOGGED_RISE_MS) ? 'watered' : 'unlogged_rise',
			from,
			to: last.v,
			days: spanDays,
			ongoing: i === starts.length - 1,
			rate: from != null && spanDays >= 0.5 && !moved ? (from - last.v) / spanDays : null,
			moved,
			rateIn: (span) => {
				const until = inCycle.filter((s) => s.t <= fromAt + span * DAY_MS).pop();
				const elapsed = until ? (until.t - fromAt) / DAY_MS : 0;
				return from != null && until && elapsed >= 0.5 && !moved ? (from - until.v) / elapsed : null;
			},
		});
	});

	return {
		daily,
		cycles: cycles.slice(-MAX_CYCLES_SENT).map((c) => ({
			start: new Date(c.start).toISOString().slice(5, 16).replace('T', ' '),
			by: c.by,
			from: c.from == null ? null : round0(c.from),
			to: round0(c.to),
			days: round1(c.days),
			ongoing: c.ongoing || undefined,
			ratePerDay: round1(c.rate),
			sensorMoved: c.moved || undefined,
		})),
		signals: [
			...soilSignals(soil, cycles, wetPoint, now),
			// Solo nel ciclo in corso: dopo l'acqua la lettura riparte e non è più una notizia.
			...drops
				.filter((d) => d.t >= (cycles[cycles.length - 1]?.start ?? 0))
				.map((d) => `sudden_drop: on ${md(d.t)} the reading fell from ${round0(d.from)} to ${round0(d.to)} within an hour — soil can't dry that fast, the sensor was probably touched or pulled out`),
		],
	};
}

/**
 * I fatti notevoli della curva, in frasi brevi (in inglese: le legge il modello).
 * Sono osservazioni, non diagnosi: una Rhipsalis che perde 3 punti in 10 giorni
 * è normale, un basilico no — quello lo decide il modello, che sa la specie.
 */
function soilSignals(soil: Sample[], cycles: SoilCycle[], wetPoint: number | null, now: number): string[] {
	const signals: string[] = [];
	const season = getCurrentSeason();
	const noRiseDays = new Set<number>();

	// Velocità: l'ultimo ciclo contro i precedenti. Solo cicli partiti da un'acqua
	// (la curva non è una retta: l'inizio di un ciclo scende più in fretta della
	// fine) e abbastanza lunghi da avere una pendenza.
	const rated = cycles.filter((c) => c.by !== 'window_start' && c.rate != null && c.days >= MIN_RATED_CYCLE_DAYS);
	if (rated.length >= 2) {
		const latest = rated[rated.length - 1];
		// A parità di giorni dall'acqua: i primi giorni scendono sempre più in fretta, e un
		// ciclo appena iniziato confrontato con cicli interi sembrava ogni volta accelerato
		// (Monica: "+81%" al quarto giorno, e l'appunto "asciuga in 10-14 giorni" invece di 24).
		const pairs = rated.slice(0, -1).map((c) => {
			const span = Math.min(c.days, latest.days);
			return { before: c.rateIn(span) ?? c.rate!, now: latest.rateIn(span) ?? latest.rate! };
		});
		const usual = median(pairs.map((p) => p.before));
		const current = median(pairs.map((p) => p.now));
		// Anche in assoluto: 2 punti/giorno contro 1.4 è +43% ma è rumore del sensore.
		if (usual > 0.3 && Math.abs(current - usual) >= MIN_RATE_DIFF) {
			const ratio = current / usual;
			const pct = Math.round((ratio - 1) * 100);
			const cooling = season === 'autumn' || season === 'winter';
			const versus = `${round1(current)} points/day in the cycle from ${md(latest.start)} vs ${round1(usual)} in the same days of the previous ${rated.length - 1}`;
			if (ratio >= FASTER_RATIO) signals.push(`drying_faster: ${versus} (+${pct}%)${cooling ? `, unusual in ${season}` : ''}`);
			else if (ratio <= SLOWER_RATIO) signals.push(`drying_slower: ${versus} (${pct}%)${cooling ? '' : `, unusual in ${season}`}`);
		}
	}

	// Acqua registrata ma il sensore non si è mosso.
	cycles.forEach((c, i) => {
		const prev = cycles[i - 1];
		if (c.by !== 'watered' || c.from == null || !prev || c.from - prev.to >= NO_RISE_POINTS) return;
		noRiseDays.add(c.start);
		signals.push(`water_without_rise: water logged on ${md(c.start)} but the soil went only from ${round0(prev.to)} to ${round0(c.from)} — the water may not have reached the sensor, or it was logged on the wrong plant/day`);
	});

	// Acqua che non ha bagnato il vaso come al solito.
	if (wetPoint != null) {
		for (const c of cycles) {
			// Solo acqua registrata: una risalita non confermata può essere il sensore toccato.
			if (c.by !== 'watered' || c.from == null || noRiseDays.has(c.start)) continue;
			if (c.from < wetPoint - SHALLOW_POINTS) {
				signals.push(`shallow_watering: after the water of ${md(c.start)} the soil settled at ${round0(c.from)}, well below its usual wet level ${round0(wetPoint)}`);
			}
		}
	}

	// Ciclo in corso che quasi non scende.
	const current = cycles[cycles.length - 1];
	if (current?.ongoing && current.from != null && current.rate != null && current.days >= BARELY_DRYING_DAYS && current.rate < BARELY_DRYING_RATE) {
		signals.push(`barely_drying: ${round1(current.from - current.to)} points lost in ${round1(current.days)} days since ${md(current.start)}`);
	}

	// Sensore immobile: un sensore capacitivo vero oscilla sempre un po' con la temperatura.
	let flatFrom = soil.length - 1;
	let lo = soil[flatFrom].v;
	let hi = lo;
	while (flatFrom > 0) {
		const v = soil[flatFrom - 1].v;
		if (Math.max(hi, v) - Math.min(lo, v) > FLAT_POINTS) break;
		lo = Math.min(lo, v);
		hi = Math.max(hi, v);
		flatFrom--;
	}
	const flatDays = (now - soil[flatFrom].t) / DAY_MS;
	if (flatDays >= FLAT_DAYS) signals.push(`sensor_flat: the reading has stayed at ${round1(lo)} for ${round1(flatDays)} days — possibly a stuck or disconnected sensor`);

	const unlogged = cycles.filter((c) => c.by === 'unlogged_rise');
	if (unlogged.length >= 2) {
		signals.push(`unlogged_waterings: the sensor saw ${unlogged.length} waterings nobody logged (${unlogged.map((c) => md(c.start)).join(', ')}) — rain, someone else, or forgotten logs`);
	}
	return signals;
}

/**
 * Da quanti giorni il terreno è sotto il punto secco (scala imparata) o sotto la
 * soglia manuale: si risale dall'ultima lettura finché resta secco.
 */
function soilDryForDays(plant: Plant, readings: PlantReadings | undefined, now: number): number | null {
	const calibration = readings?.prediction?.calibration;
	const limit = calibration ? calibration.dryPoint : plant.sensors?.soilHumidityThreshold;
	if (limit == null) return null;
	const soil = getSamples(plant.id, 'soil', now - SOIL_CYCLES_MS);
	if (soil.length === 0) return null;
	let since: number | null = null;
	for (let i = soil.length - 1; i >= 0 && soil[i].v <= limit; i--) since = soil[i].t;
	// L'ultima lettura non è sotto il limite (la % arrotondata a 0 lo è appena): non si sa.
	return since == null ? null : round1((now - since) / DAY_MS);
}

/**
 * Lo stato delle cure come lo vede l'app (stesse regole di scheda e MQTT:
 * con un sensore che legge decide il terreno, senza decide il calendario, spostato
 * dalla prova del dito), più "late": in ritardo da abbastanza da chiedere perché.
 * Calcolato qui perché un modello economico sbaglia le date.
 */
function careStatus(plant: Plant, readings: PlantReadings | undefined, ferts: PlantAction[], now: number) {
	const season = getCurrentSeason();
	const waterInterval = getIntervalForSeason(plant.wateringSchedule, season, plant.wateringIntervalDays ?? 3);
	const soil = assessSoil(plant.sensors, readings?.soilHumidity, readings?.prediction);

	let water: Record<string, unknown>;
	if (plant.sensors?.soilHumidity && soil.source !== 'none') {
		const dryForDays = soil.needsWater ? soilDryForDays(plant, readings, now) : null;
		const prediction = readings?.prediction;
		// Per pensare al domani come farebbe una persona: "Monica sarà secca fra un giorno".
		const dryInDays = !soil.needsWater && prediction && prediction.confidence !== 'low' ? round1(prediction.daysLeft) : null;
		water = {
			status: soil.needsWater ? 'due' : 'not_due',
			by: 'soil',
			levelNow: soil.normalized ?? undefined,
			dryInDays: dryInDays ?? undefined,
			dryForDays: dryForDays ?? undefined,
			late: dryForDays != null && dryForDays >= LATE_SOIL_DAYS ? true : undefined,
			sensorMoved: prediction?.sensorDrop ? true : undefined,
		};
	} else {
		const due = describeWaterDue(plant, waterInterval, now);
		const by = due.check ? 'finger_test' : 'calendar';
		if (!plant.lastWatered && !due.check) {
			water = { status: 'never_logged', by };
		} else if (due.overdue) {
			water = {
				status: due.overdueDays > 0 ? 'overdue' : 'due',
				by,
				overdueDays: due.overdueDays || undefined,
				late: due.overdueDays >= Math.max(LATE_MIN_DAYS, Math.round(waterInterval * LATE_INTERVAL_RATIO)) ? true : undefined,
			};
		} else {
			water = { status: 'not_due', by, dueInDays: due.remainingDays };
		}
	}

	const fertInterval = getIntervalForSeason(plant.fertilizingSchedule, season, plant.fertilizingIntervalDays ?? 14);
	const fertDue = describeDue(plant.lastFertilized, fertInterval, now);
	const fertilizing = !plant.lastFertilized
		? { status: ferts.length ? 'not_due' : 'never_logged' }
		: fertDue.overdue
			? { status: 'overdue', overdueDays: fertDue.overdueDays }
			: { status: 'not_due', dueInDays: fertDue.remainingDays };

	return { water, fertilizing };
}

/**
 * Il clima attorno alla pianta negli ultimi giorni, per giorno: "MM-DD tmin tmax
 * umin umax". Il valore di adesso da solo non dice se stanotte ha fatto freddo in
 * terrazza o se il termosifone secca l'aria tutto il giorno. Lo storico di
 * temperatura e umidità copre ~2 giorni (history.ts), quindi sono 2-3 righe.
 */
function climateTrend(plantId: string, now: number): string[] | undefined {
	const since = now - 3 * DAY_MS;
	const days = new Map<string, { t: number[]; h: number[] }>();
	for (const [key, series] of [['t', 'temp'], ['h', 'hum']] as const) {
		for (const s of getSamples(plantId, series, since)) {
			const d = md(s.t);
			if (!days.has(d)) days.set(d, { t: [], h: [] });
			days.get(d)![key].push(s.v);
		}
	}
	if (days.size === 0) return undefined;
	const range = (v: number[]) => (v.length ? `${round0(Math.min(...v))} ${round0(Math.max(...v))}` : '- -');
	return [...days].map(([d, x]) => `${d} ${range(x.t)} ${range(x.h)}`);
}

/** I dati che mancano alla scheda e che cambierebbero i consigli. */
function missingInfo(plant: Plant, ferts: PlantAction[]): string[] | undefined {
	const missing: string[] = [];
	if (!plant.species?.trim()) missing.push('species');
	if (!plant.location?.trim()) missing.push('location');
	if (plant.potSizeCm == null) missing.push('potCm');
	if (!plant.imageUrl) missing.push('photo');
	if (!plant.lastRepotted) missing.push('lastRepotted');
	if (!plant.lastFertilized && ferts.length === 0) missing.push('fertilizing_never_logged');
	return missing.length ? missing : undefined;
}

function plantMemos(plantId: string): AssistantMemo[] {
	return load().memos.filter((m) => m.plantId === plantId);
}

/**
 * I piani del giorno passati, dal più recente, uno al giorno ed escluso oggi.
 */
function pastPlans(now: number): AssistantCard[] {
	const today = new Date(now).toDateString();
	const seen = new Set<string>();
	return load().cards
		.filter((c) => c.kind === 'reminder')
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
		.filter((c) => {
			const key = new Date(c.createdAt).toDateString();
			if (key === today || seen.has(key)) return false;
			seen.add(key);
			return true;
		});
}

/**
 * In quanti piani di fila, a partire dall'ultimo, la pianta è già stata nominata.
 * Detto in un numero perché il modello, con le sole card vecchie davanti, ripeteva
 * "Renata non va innaffiata" tutte le mattine.
 */
function plansInARow(plant: Plant, plans: AssistantCard[]): number {
	const names = [plant.name, plant.nickname].filter((n): n is string => !!n?.trim()).map((n) => n.trim().toLowerCase());
	let count = 0;
	for (const plan of plans) {
		const text = plan.body.toLowerCase();
		if (!names.some((n) => text.includes(n))) break;
		count++;
	}
	return count;
}

/** Un riassunto compatto della pianta: solo ciò che serve a dare un consiglio. */
function describePlant(plant: Plant, now: number) {
	const season = getCurrentSeason();
	const actions = store.getActions(plant.id).sort((a, b) => a.date.localeCompare(b.date));
	const waters = actions.filter((a) => a.type === 'water').slice(-6);
	const checks = actions.filter((a) => a.type === 'check').slice(-3);
	const ferts = actions.filter((a) => a.type === 'fertilize').slice(-3);
	const readings = getReadings(plant.id);
	const prediction = readings?.prediction;
	const calibration = prediction?.calibration;
	const watering = plant.wateringSchedule ?? DEFAULT_WATERING;
	const fertilizing = plant.fertilizingSchedule ?? DEFAULT_FERTILIZING;

	return {
		id: plant.id,
		name: plant.nickname ? `${plant.name} (${plant.nickname})` : plant.name,
		species: plant.species || undefined,
		location: plant.location || undefined,
		potCm: plant.potSizeCm,
		notes: plant.notes ? plant.notes.slice(0, 300) : undefined,
		yourNotes: (() => {
			const memos = plantMemos(plant.id);
			return memos.length
				? memos.map((m) => ({ id: m.id, date: day(m.updatedAt), topic: m.topic, text: m.text, editedByUser: m.editedByUser || undefined }))
				: undefined;
		})(),
		care: careStatus(plant, readings, actions.filter((a) => a.type === 'fertilize'), now),
		plansInARow: plansInARow(plant, pastPlans(now)) || undefined,
		missing: missingInfo(plant, actions.filter((a) => a.type === 'fertilize')),
		watering: {
			scheduleDays: watering,
			currentDays: getIntervalForSeason(plant.wateringSchedule, season, plant.wateringIntervalDays ?? 3),
			startedFrom: plant.seasonStart?.season === season && plant.seasonStart.to === plant.wateringSchedule?.[season] ? plant.seasonStart.basis : undefined,
			daysSinceLast: plant.lastWatered ? round1((now - new Date(plant.lastWatered).getTime()) / DAY_MS) : null,
			recent: waters.map((a) => [day(a.date), a.source ?? 'manual', a.amount ?? null].filter((v) => v != null).join(' ')),
		},
		fertilizing: {
			scheduleDays: fertilizing,
			recent: ferts.map((a) => day(a.date)),
		},
		lastRepotted: day(plant.lastRepotted),
		lastPruned: day(plant.lastPruned),
		fingerTests: checks.length ? checks.map((a) => `${day(a.date)} ${a.soil}`) : undefined,
		soilSensor: plant.sensors?.soilHumidity
			? {
				raw: readings?.soilHumidity ?? null,
				// 0 = livello a cui di solito si innaffia, 100 = terreno assestato dopo l'acqua.
				plantScalePercent: prediction?.normalizedSoilHumidity ?? null,
				learnedFromWaterings: calibration?.samples ?? 0,
				dryPointRaw: calibration?.dryPoint ?? null,
				wetPointRaw: calibration?.wetPoint ?? null,
				dryRatePerDay: prediction?.dryRatePerDay ?? null,
				estimatedDaysLeft: prediction?.daysLeft ?? null,
				estimateConfidence: prediction?.confidence ?? null,
				manualThreshold: plant.sensors.soilHumidityThreshold ?? null,
				history: soilTrend(plant, now, actions.filter((a) => a.type === 'water').map((a) => new Date(a.date).getTime()), calibration?.wetPoint ?? null),
			}
			: undefined,
		climate: readings && (readings.temperature != null || readings.ambientHumidity != null)
			? {
				temperatureC: readings.temperature == null ? null : round0(readings.temperature),
				airHumidity: readings.ambientHumidity == null ? null : round0(readings.ambientHumidity),
				lastDays: climateTrend(plant.id, now),
			}
			: undefined,
		openHealthIssues: (plant.healthIssues ?? [])
			.filter((i) => !i.resolvedDate)
			.map((i) => ({ id: i.id, type: i.type, name: i.name, since: day(i.detectedDate), notes: i.notes })),
	};
}

function buildContext(now: number) {
	const s = load();
	const lastPlan = pastPlans(now)[0];
	const recentCards = s.cards
		.filter((c) => now - new Date(c.createdAt).getTime() < CONTEXT_CARDS_MS)
		.map((c) => ({
			date: day(c.createdAt),
			plantId: c.plantId,
			kind: c.kind,
			title: c.title,
			status: contextStatus(c),
			answer: c.answer,
			yourReply: c.followUp,
			action: c.action?.type,
		}));
	return {
		today: new Date(now).toISOString().slice(0, 10),
		season: getCurrentSeason(),
		plants: store.getPlants().map((p) => describePlant(p, now)),
		lastPlan: lastPlan ? { date: day(lastPlan.createdAt), body: lastPlan.body } : undefined,
		previousCards: recentCards,
	};
}

/**
 * Una card chiusa da sé non l'ha scartata nessuno: presentate allo stesso modo, il
 * modello leggeva quindici consigli rifiutati dove c'erano solo quindici giorni passati.
 */
function contextStatus(card: AssistantCard): string {
	const closedByAge = card.expired || (card.kind === 'reminder' && card.status === 'dismissed');
	return closedByAge ? 'expired' : card.status;
}

/** Cosa c'è nel JSON di una pianta: comune al giro quotidiano e al seguito di una risposta. */
function inputGuide(): string {
	return `# The input
- today, season (spring/summer/autumn/winter, northern hemisphere).
- plants[]: one entry per plant.
  - name, species, location (indoor room or outdoor spot like "Terrazza": outdoor plants get rain, sun and wind), potCm, notes (written by the user: trust them).
  - yourNotes: notes YOU wrote earlier about this plant (from the user's answers and from the data), with their id. topic: "rhythm" = how the plant dries, "other" = anything else. editedByUser = the user corrected it: treat it as a fact, and to change it propose an update_memo action (the user decides). The others are your own working notes: they were true on their date, not forever. Check them against today's data before using them, and update or drop the ones the data no longer supports.
  - care: what the app is showing right now, computed by the app (trust it, don't redo date math).
    - care.water.status: due | overdue | not_due | never_logged. by = soil (soil sensor decides), calendar (schedule), finger_test (the last finger test postponed it). overdueDays, dueInDays. Sensor plants: levelNow (plantScalePercent), dryInDays (estimated days until it reaches its dry level, only when the estimate is reliable), dryForDays (days the soil has been below its dry level). late = true when it has been due long enough to be worth asking why.
      sensorMoved = the reading fell suddenly since the last watering, so levelNow, dryInDays and "due" may be wrong: ask to touch the soil before watering.
    - care.fertilizing.status: overdue (overdueDays) | not_due | never_logged.
  - plansInARow: how many of your latest daily plans in a row already named this plant (absent = not in yesterday's).
  - missing: data the user never filled in that would make your advice better (species, location, potCm, photo, lastRepotted, fertilizing_never_logged).
  - watering.scheduleDays: watering interval in days per season; currentDays = today's. startedFrom = the app itself set today's value when the season began, from the cycle the sensor measured ("measured") or from the previous season ("previous"). daysSinceLast: days since the last logged watering. recent: last waterings as "date source amount" (source manual/rain/irrigation; amount little/normal/lots, absent = not recorded). The user never measures ml: never talk about ml.
  - fertilizing.scheduleDays / recent: same for fertilizing.
  - lastRepotted, lastPruned: dates or null (null = never recorded, not "never done").
  - fingerTests: only plants without a soil sensor. "moist"/"wet" = the user touched the soil and it did not need water yet ("dry" is logged as a watering instead).
  - soilSensor (only some plants):
    - plantScalePercent: the reading on this plant's own learned scale. 0 = the level at which this plant is usually watered, 100 = soil settled after a full watering. This is the number the user sees in the app: when you tell the user how wet a plant is, use this one, never the raw value.
    - raw: the raw sensor reading (0-100). dryPointRaw / wetPointRaw: raw readings that correspond to 0 and 100 on the plant's scale. learnedFromWaterings: how many waterings the scale was learned from (0 = no scale yet, manualThreshold on the raw reading is used instead).
    - dryRatePerDay (raw points lost per day), estimatedDaysLeft (days until 0 on the scale), estimateConfidence (low/medium/high).
    - history.daily: last 14 days, one string per day "MM-DD min max last" in raw points (UTC days).
    - history.cycles: last 30 days, one per wetting: start "MM-DD hh:mm" (UTC), by = "watered" (logged by the user) | "unlogged_rise" (the sensor saw water nobody logged) | "window_start" (the cycle began before the window), from = settled raw level a few hours after the water (null = just watered), to = latest raw level of the cycle, days, ratePerDay (raw points lost per day; always higher in the first days after water, so never estimate a plant's rhythm from an ongoing cycle of a few days: use the completed ones), ongoing = the current cycle, sensorMoved = the reading fell suddenly during it (no rate, don't compare it with the others).
    - history.signals: notable facts ALREADY COMPUTED from the history by the app. They are reliable measurements; your job is to judge what they mean for this plant. See "Soil signals" below.
  - climate: current temperature (°C) and air humidity (%) near the plant, when a sensor exists; lastDays: one string per day "MM-DD tempMin tempMax humMin humMax" (last 2-3 days).
  - openHealthIssues: pests/diseases the user logged and not yet resolved (id, type, name, since, notes).
- lastPlan: the text of your previous plan of the day.
- previousCards: your cards of the last 14 days, with status (open/answered/applied/undone; dismissed = the user closed it; expired = it just got old, the user didn't reject it), the user's answer and yourReply (what you told them after the answer). They are your memory together with yourNotes: use the answers as facts, don't repeat a card the user answered or dismissed, don't ask the same question again, and don't re-propose an action that was dismissed.`;
}

/**
 * Chi è l'assistente, comune al giro e al seguito. Richiesta del proprietario
 * (2026-11-28): "deve essere proprio come una persona che gestisce le piante in
 * base ai sensori che ha capito" — non un elenco di anomalie, ma chi se ne occupa:
 * conosce ognuna dai suoi sensori, fa il giro, pensa a domani, spiega con i numeri.
 */
function persona(): string {
	return `You are the person who looks after these plants together with their owner, inside MetaPlants (a home plant tracker). You have never seen them, but you know each one through its sensors and its history better than anyone: how fast it dries in this season, how full its pot gets after a watering, how warm and humid its spot is, what the owner told you about it. Think and talk like a careful gardener who has been living with these plants:
- Speak in the first person, as the one in charge ("Ho guardato Elsa: …", "Domani tocca a Monica"), warm but brief, never like a system report.
- Ground everything in what the sensors show and what you learned: "il terreno di Elsa è al 15% e perde 6 punti al giorno: domani è secca", not "remember to water".
- Look ahead, not only at today: who will need you tomorrow or in two days, what the coming nights mean for the terrace.
- Know your plants as individuals: use yourNotes, the owner's answers and notes, species and spot. Different plants, different needs.
- When the data doesn't add up, say what you suspect and ask, like a person would ("Elsa beve molto più del solito: l'hai spostata?").
- You do not water or touch anything yourself: the owner does. You decide what's needed, tell them, and keep track.`;
}

function systemInstruction(): string {
	const language = config.lang === 'en' ? 'English' : 'Italian';
	return `${persona()}

Once a day you get a JSON snapshot of the plants and reply with a review of every plant, your notes, and a few short cards. The user reads the cards on the phone, often standing in front of the plants: each card must be understandable in five seconds and say what to look at or do.

${inputGuide()}

# Step 1 — review (the "review" array, mandatory)
One entry for EVERY plant in the input, in input order, before writing any card:
- status "ok": nothing worth the user's attention today. Most plants on most days are ok.
- status "watch": something mildly unusual, explainable, or not yet clear (one cycle out of line, little data). Usually no card; mention it again tomorrow only if it persists or grows.
- status "problem": something the user should look at or act on: a soil signal that this plant's species, place and season don't explain; a sensor that looks broken; a health issue open for weeks with no news; a schedule clearly at odds with how the plant really behaves; care.water.late with no explanation in yourNotes or previous answers.
- why: one line in English with the data behind the status (e.g. "drying_faster +52% in autumn, outdoor terrace, no rain logged"). For "ok" a few words are enough.

# Step 2 — memos (the "memos" array, optional)
Your working notes on a plant, shown to the owner on the plant's page, where they can edit or delete them. They are how you know each plant, so keep them up to date:
- For every plant with a soil sensor and enough history, keep ONE note on how you know it from its sensors: its rhythm in this season (dries in ~N days, N points a day), how wet a watering gets it, how its spot behaves (temperature, air humidity), anything peculiar. Give it topic "rhythm": there is only one per plant, and a new one replaces the old. Write it when it's missing, update it when the data clearly changed (new season, faster or slower). If the plant's rhythm note is editedByUser, don't write another one next to it: if the data now clearly says otherwise, propose an update_memo card. Example: "In autunno si asciuga in ~9 giorni (6 punti al giorno). Un'acqua normale la porta al 90%. Sta sui 19-21°, aria al 45%."
- A note (topic "other") for any conclusion from the owner's answers, and for anything you'd want to remember next time.
- dropMemoIds: the ids of your own notes that are wrong or outdated today: contradicted by the data (a note about heat when climate says 20°C), by an answer or by a note the user edited, about last season, or saying the same as another one. A wrong note misleads you every day: when in doubt between keeping and dropping a note the data contradicts, drop it.
Max ${MEMO_MAX_CHARS} characters, a statement, not advice, in ${language}. To update one of yourNotes, set replacesId to its id (never one with editedByUser). Don't repeat what notes or yourNotes already say.

# Step 3 — cards (the "cards" array, 0 to ${MAX_CARDS_PER_RUN})
First the plan of the day (below), then cards for "problem" plants, for "watch" plants when the card brings new information, and for topics about all plants (a season change, cold nights coming). Never pad with generic tips ("remember to water in summer").
Priority when there's more to say than ${MAX_CARDS_PER_RUN} cards: 1) the plan of the day, 2) soil signals and broken sensors, 3) plants left behind (late), 4) climate risks (cold, heat, very dry air), 5) health issues, 6) schedule changes, 7) missing information, 8) season and fertilizing remarks. At most 2 health follow-up cards per run.

## Don't repeat yourself
The owner reads you every morning: a sentence they already read yesterday is noise, and makes them skip the one that matters.
- Never explain again why a plant does NOT need water. Say it once, when it starts being true; with plansInARow ≥ 1 and nothing new, leave that plant out of the plan (it is part of "the rest is fine").
- A plant that really needs water today stays in the plan until it is watered, but from the second day in a few words ("Elsa aspetta ancora l'acqua, terzo giorno"), not with the whole explanation again.
- Standing advice (dry air, misting, cold terrace, drainage) is said once and then again only if the numbers get clearly worse or after 2 weeks.
- Before writing, compare with lastPlan: anything you'd be copying must either have changed or be due today. A short plan is a good plan.
- An expired card was not rejected, but it was read: don't write it again unless something changed.

## The plan of the day (kind "reminder", plantId "all", always exactly one)
What you'd tell the owner in the morning after walking past every plant: today's to-dos, most urgent first, then what's coming tomorrow, then (in a few words) that the rest is fine. Title like "Il giro di oggi". Body up to 450 characters, one short line per plant that needs something, with the reason from the sensors. Example:
"Oggi: Elsa ha il terreno secco da ieri (8%), dalle acqua abbondante. Basilico: controlla il terreno, sono 4 giorni oltre il solito. Domani tocca a Monica (ora al 12%, perde 5 punti al giorno). Le altre stanno bene; Felce ha l'aria secca (38%), spruzzala."
- Water today: plants whose care.water.status is due or overdue, when YOU agree they need it (species, season, location, rain on outdoor plants, yourNotes). If you think a due plant does NOT need water yet (a cactus in winter, rain yesterday on the terrace), say so and why the first time, and propose the longer schedule as an action card so the app stops asking. For plants with by = calendar or finger_test the app asks to touch the soil first: say "controlla il terreno" rather than "innaffia".
- Coming up: sensor plants with dryInDays ≤ 2 ("domani", "dopodomani"), calendar plants with dueInDays ≤ 1. Never tell the owner to water a sensor plant today if care.water.status is not_due: say when instead.
- Fertilizing overdue in spring/summer, when the species needs it.
- Climate worth a gesture today (see Climate).
- A quiet day is a short card: "Oggi nessuna pianta ha bisogno di te. Domani Monica." Use the plant names without nicknames.
- Plants listed here don't need another card for the same thing; problems and questions still get their own card.

## Climate (climate.lastDays)
Judge temperature and air humidity against species and spot like a gardener: tropical plants (Strelitzia, Monstera, Kentia, Pothos, Coffea…) suffer below ~10-12°C, so cold nights on the terrace mean "bring it inside"; Mediterranean herbs tolerate cold but not soggy soil; ferns, Calathea, Nepenthes want air above ~50% (heating in winter dries the air: suggest misting, a saucer with pebbles and water, or moving away from the radiator); above ~32°C outdoors, pots dry much faster. Mention it only when the numbers call for it.

## Plants left behind (care.water.late)
A plant due for days and not watered is either a forgotten plant or a choice the user made. Unless yourNotes or a previous answer already explains it, ask with a "question": "Basilico: niente acqua da 9 giorni oltre il previsto, come mai?" with options like "Me ne sono dimenticato", "Il terreno è ancora umido", "Pausa invernale", "La bagna qualcun altro". If it IS explained, don't ask again: judge it (e.g. a winter pause the user chose: maybe propose a longer schedule so the app stops nagging).

## Missing information (missing)
At most one card per run about missing data, for the plant where it matters most (species first: without it your advice is generic; then location, potCm). Use a "question" with likely options when you can guess them (e.g. locations already used by other plants), otherwise a question with 2 generic options — the user can also type a free answer. Don't ask again about a field the user already answered or dismissed.

## Soil signals: what they mean and what to write
Judge every signal against species (succulents, cacti, Rhipsalis, Sansevieria, Zamioculcas... dry slowly by nature; herbs like basil and rosemary, ferns and plants in small pots dry fast), location (outdoor = sun, wind, rain), pot size, season and climate.
- drying_faster: the latest cycle loses water much faster than the previous ones. Possible causes, from most to least common: more sun or heat (moved, heater, heatwave), wind outdoors, a plant that grew and drinks more, roots filling the pot (look at lastRepotted), a smaller pot. "unusual in autumn/winter" makes it stronger: plants should slow down when it gets cold. Write a "question" asking what changed, with options that map to the causes (e.g. "Moved to the sun", "Heater nearby", "It has grown a lot", "Nothing changed").
- drying_slower / barely_drying: the plant is drinking less. Normal in autumn/winter and for slow species, and right after repotting. Otherwise: less light (moved?), cold, a plant that stopped growing, or roots not working (root rot after too much water): if plantScalePercent stays high for days, say that waiting before watering again is right and suggest checking drainage and leaves. Ask with a "question" when the cause matters.
- water_without_rise: a logged watering with no rise in the soil. Either the water didn't reach the sensor (little water, very dry soil that repels water and runs down the sides, sensor near the edge) or the log is on the wrong plant/day. Ask which, with options like "Little water", "Logged by mistake", "Watered another plant".
- shallow_watering: the water settled well below this plant's usual wet level: advise watering slowly until it drains from the bottom, or soaking the pot if the soil is very dry. Use the amount from watering.recent if recorded.
- sensor_flat: the reading has not moved for days. Before trusting the plant's scale, the user should check the sensor (battery, connection, sensor pulled out of the soil). This is a "problem", and a short advice card is enough.
- sudden_drop: the reading fell in an hour, which is not drying: the sensor was touched, moved or is coming out of the soil. Don't conclude anything from the level since then. Worth one short advice card the first time: push the sensor back in, touch the soil before watering. In the same way, one "unlogged_rise" indoors, with no other sign of water, can be a sensor that was touched: don't state that somebody watered the plant, ask or leave it.
- unlogged_waterings: outdoors with rain this is normal: say nothing unless asked. Indoors, ask who waters it, with options (e.g. "Someone else at home", "I forget to log it", "I don't know").
- No signals = the curve looks normal: don't comment on it.

## Other things to look at
- Plants without a soil sensor: two or more recent "moist"/"wet" finger tests mean the interval is too short for the current season: propose a longer one (set_watering_schedule) sized to what the tests show.
- A sensor plant's scheduleDays is only a fallback for when the sensor stops working. Propose aligning it only when the real cycle length (history.cycles days) differs from currentDays by more than half, and at low priority.
- Never tell the user to water a sensor plant whose plantScalePercent is above 0, whatever the calendar says. Today's watering belongs in the plan of the day, and only for plants the app shows as due.
- Fertilizing in autumn/winter only if the species really needs it; repotting only with a concrete reason (fast drying, years since lastRepotted for a fast grower).

${cardFormat(language)}`;
}

/** Il formato delle card, comune al giro quotidiano e al seguito di una risposta. */
function cardFormat(language: string): string {
	return `# Card format
- kind "advice": an observation with what to do. It must not ask anything: the user can't reply to it.
- kind "question": whenever you ask anything. 2-4 options, short (max 25 characters), mutually exclusive, covering the likely answers; the user can also type a free answer. Right after the answer you get to think about it once more (reply, note, follow-up card).
- kind "reminder": the plan of the day (what to do today and what's coming). No options; action "none".
- kind "action": a concrete change to the app's data. Whenever you suggest something this catalog can do ("let's move it to 21 days"), it MUST be an action card with the action filled in — never only in the text of an advice card, or the user has no button to apply it. Catalog (season is required for schedules: use today's season for a change meant for now):
  - set_watering_schedule {season, value: days 1-90}
  - set_fertilizing_schedule {season, value: days 1-180}
  - set_soil_threshold {value: raw % 1-90} — only for plants with a soil sensor and learnedFromWaterings = 0
  - add_health_issue {issueType: pest|disease|fungus, issueName: one of ${JSON.stringify(HEALTH_NAMES)}, text: notes}
  - resolve_health_issue {issueId, text: treatment} — the preferred way to follow up a health issue open for weeks (the user confirms it's gone)
  - append_note {text: max 300 chars} — adds to the USER's notes: only for facts the user would write themselves. Your own conclusions go in memos.
  - set_plant_info {field: species|location|potSizeCm, text (species, location) or value (pot diameter in cm)} — fill in missing data, normally from the user's answer
  - update_memo {memoId, text: the whole new note, max ${MEMO_MAX_CHARS} chars} — rewrite a note with editedByUser when the data clearly contradicts it. Keep, word for word, what the user added that is still true. In the body say what changed. Never propose it again if the user dismissed it.
  autoApply true only for small, low-risk changes you are confident about (a schedule moved by a day or two, a note); the app may still ask to confirm. Anything about health, and update_memo: autoApply false.
- plantId: the plant's id for a card about one plant, "all" only for a card about every plant. action: {type: "none"} when the card proposes no change.
- title: max 40 characters, starting with the plant's name (without the nickname), except the plan of the day. body: max 280 characters (450 for the plan of the day), with the numbers that support it (dates, percentages on the plant's scale, "11 points a day instead of 7"), plain words, no jargon like "raw", "cycle", "signal" or "calibration".
- Write title, body and options in ${language}, friendly and concrete.
- Never invent events (waterings, rain, pests, moves) that are not in the data or in the user's answers, and never propose logging a watering or fertilizing: only the user knows what they did.

Example of a good card, in Italian (for a drying_faster signal on an outdoor rosemary in autumn):
{"kind":"question","title":"Rosmarino beve più in fretta","body":"Rosmarino ora perde 11 punti al giorno, prima 7: in autunno di solito rallenta. È cambiato qualcosa?","options":["Spostato al sole","È cresciuto molto","Tanto vento","Niente"],"action":{"type":"none"}}`;
}

// Le scelte chiuse si danno al modello come enum, non come istruzioni: dai dati
// reali gemini-3.8-flash ha scritto nel campo della pianta "<id> companion: Belin
// ... placeholder text" e ha omesso l'azione, e la card è arrivata senza pulsante.
// Con l'enum può scegliere solo un id vero; con `action` obbligatorio (con "none"
// come scelta esplicita) non può più dimenticarla.
const NO_PLANT = 'all';
const NO_ACTION = 'none';

type SchemaIds = ReturnType<typeof currentIds>;

function cardSchema({ plantIds, issueIds, editedMemoIds }: SchemaIds) {
	// Senza appunti corretti dall'utente l'azione non avrebbe niente da indicare.
	const actionTypes = ACTION_TYPES.filter((type) => type !== 'update_memo' || editedMemoIds.length > 0);
	return {
		type: 'OBJECT',
		properties: {
			plantId: { type: 'STRING', enum: [...plantIds, NO_PLANT] },
			kind: { type: 'STRING', enum: KINDS },
			title: { type: 'STRING' },
			body: { type: 'STRING' },
			options: { type: 'ARRAY', items: { type: 'STRING' }, nullable: true },
			autoApply: { type: 'BOOLEAN', nullable: true },
			action: {
				type: 'OBJECT',
				properties: {
					type: { type: 'STRING', enum: [...actionTypes, NO_ACTION] },
					season: { type: 'STRING', enum: SEASONS, nullable: true },
					value: { type: 'NUMBER', nullable: true },
					issueType: { type: 'STRING', enum: ['pest', 'disease', 'fungus'], nullable: true },
					issueName: { type: 'STRING', nullable: true },
					...(issueIds.length > 0 ? { issueId: { type: 'STRING', enum: issueIds, nullable: true } } : {}),
					...(editedMemoIds.length > 0 ? { memoId: { type: 'STRING', enum: editedMemoIds, nullable: true } } : {}),
					field: { type: 'STRING', enum: INFO_FIELDS, nullable: true },
					text: { type: 'STRING', nullable: true },
				},
				required: ['type'],
			},
		},
		required: ['plantId', 'kind', 'title', 'body', 'action'],
		propertyOrdering: ['plantId', 'kind', 'title', 'body', 'options', 'action', 'autoApply'],
	};
}

function memoSchema({ plantIds, memoIds }: SchemaIds) {
	return {
		type: 'OBJECT',
		properties: {
			plantId: { type: 'STRING', enum: plantIds },
			topic: { type: 'STRING', enum: MEMO_TOPICS },
			text: { type: 'STRING' },
			...(memoIds.length > 0 ? { replacesId: { type: 'STRING', enum: memoIds, nullable: true } } : {}),
		},
		required: ['plantId', 'topic', 'text'],
		// propertyOrdering deve nominare solo proprietà che esistono: con un nome in
		// più Gemini risponde 404 "Requested entity was not found" (!), non 400.
		// Senza appunti sostituibili replacesId non c'è, quindi neanche qui.
		propertyOrdering: memoIds.length > 0 ? ['plantId', 'topic', 'text', 'replacesId'] : ['plantId', 'topic', 'text'],
	};
}

function responseSchema(ids: SchemaIds) {
	const canDrop = ids.memoIds.length > 0;
	return {
		type: 'OBJECT',
		properties: {
			// Prima fase, nella stessa richiesta: un giudizio su OGNI pianta prima
			// delle card. Costa ~15 token a pianta e obbliga il modello a guardarle
			// tutte, invece di fermarsi alle prime cose evidenti (in prova scriveva
			// tre card sui parassiti e ignorava la curva del terreno).
			review: {
				type: 'ARRAY',
				items: {
					type: 'OBJECT',
					properties: {
						plantId: { type: 'STRING', enum: ids.plantIds },
						status: { type: 'STRING', enum: REVIEW_STATUSES },
						why: { type: 'STRING' },
					},
					required: ['plantId', 'status', 'why'],
					propertyOrdering: ['plantId', 'status', 'why'],
				},
			},
			...(canDrop ? { dropMemoIds: { type: 'ARRAY', items: { type: 'STRING', enum: ids.memoIds } } } : {}),
			memos: { type: 'ARRAY', items: memoSchema(ids) },
			cards: { type: 'ARRAY', items: cardSchema(ids) },
		},
		required: ['review', 'cards'],
		propertyOrdering: canDrop ? ['review', 'dropMemoIds', 'memos', 'cards'] : ['review', 'memos', 'cards'],
	};
}

/** Il seguito di una risposta: due parole all'utente, al più un appunto e qualche card. */
function followUpSchema(ids: SchemaIds) {
	return {
		type: 'OBJECT',
		properties: {
			reply: { type: 'STRING' },
			memo: { ...memoSchema(ids), nullable: true },
			cards: { type: 'ARRAY', items: cardSchema(ids) },
		},
		required: ['reply', 'cards'],
		propertyOrdering: ['reply', 'memo', 'cards'],
	};
}

const REVIEW_STATUSES = ['ok', 'watch', 'problem'];

interface RawReview {
	plantId?: string;
	status?: string;
	why?: string;
}

interface RawMemo {
	plantId?: string;
	topic?: string;
	text?: string;
	replacesId?: string | null;
}

interface RawCard {
	plantId?: string | null;
	kind?: string;
	title?: string;
	body?: string;
	options?: string[] | null;
	autoApply?: boolean | null;
	action?: (Partial<AssistantAction> & { type?: string }) | null;
}

/**
 * Il ragionamento al minimo, per famiglia di modello. I modelli che "pensano"
 * spendono il pensiero dentro maxOutputTokens: con gemini-3.8-flash 1965 token su
 * 2048 se ne andavano a ragionare e il JSON arrivava troncato a metà. Per dei
 * consigli su dati già digeriti il ragionamento non serve, e si paga come output.
 */
function thinkingConfig(model: string): Record<string, unknown> | undefined {
	if (/^gemini-2\.5-flash/.test(model)) return { thinkingBudget: 0 };
	// Dalla serie 3 si regola a livelli; "minimal" non c'è su tutti, "low" sì.
	if (/^gemini-[3-9]/.test(model)) return { thinkingLevel: 'low' };
	return undefined;
}

interface GeminiResponse {
	candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
	usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}

/** Gli id che lo schema accetta, presi dai dati di adesso: il modello può scegliere solo quelli. */
function currentIds() {
	const plants = store.getPlants();
	const memos = load().memos.filter((m) => store.getPlant(m.plantId));
	return {
		plantIds: plants.map((p) => p.id),
		issueIds: plants.flatMap((p) => (p.healthIssues ?? []).filter((i) => !i.resolvedDate).map((i) => i.id)),
		memoIds: memos.filter((m) => !m.editedByUser).map((m) => m.id),
		editedMemoIds: memos.filter((m) => m.editedByUser).map((m) => m.id),
	};
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** La pianta della card, anche se l'id arriva sporco (testo attorno all'uuid). */
function resolvePlant(raw: string | null | undefined): Plant | undefined {
	if (!raw || raw === NO_PLANT) return undefined;
	return store.getPlant(raw) ?? store.getPlant(raw.match(UUID_RE)?.[0] ?? '');
}

interface GeminiRequest {
	system: string;
	context: unknown;
	schema: unknown;
}

async function requestGemini(req: GeminiRequest, thinking: Record<string, unknown> | undefined): Promise<Response> {
	return fetch(`${API_BASE}/${encodeURIComponent(config.geminiModel)}:generateContent`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.geminiApiKey },
		body: JSON.stringify({
			systemInstruction: { parts: [{ text: req.system }] },
			contents: [{ role: 'user', parts: [{ text: JSON.stringify(req.context) }] }],
			generationConfig: {
				responseMimeType: 'application/json',
				responseSchema: req.schema,
				temperature: 0.3,
				// È un tetto, non un costo: si pagano i token usati (~500 per un giro).
				// Largo perché un modello che ragiona comunque non resti senza spazio.
				maxOutputTokens: 8192,
				...(thinking ? { thinkingConfig: thinking } : {}),
			},
		}),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
}

/** Una richiesta a Gemini, con la risposta già letta come JSON. */
async function callGemini<T>(req: GeminiRequest, label: string): Promise<T> {
	const thinking = thinkingConfig(config.geminiModel);
	let res = await requestGemini(req, thinking);
	// Un modello che non accetta quell'impostazione rifiuta la richiesta senza
	// generare niente (quindi senza costo): si riprova una volta senza.
	if (res.status === 400 && thinking) {
		const detail = await res.text().catch(() => '');
		if (!/think/i.test(detail)) throw new Error(`Gemini HTTP 400: ${detail.slice(0, 300)}`);
		console.warn(`[Assistant] ${config.geminiModel} rejected thinkingConfig, retrying without it`);
		res = await requestGemini(req, undefined);
	}
	if (!res.ok) {
		const detail = (await res.text().catch(() => '')).slice(0, 300);
		throw new Error(`Gemini HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
	}
	const data = (await res.json()) as GeminiResponse;
	const usage = data.usageMetadata;
	if (usage) {
		console.log(`[Assistant] ${label} tokens: ${usage.promptTokenCount ?? '?'} in, ${usage.candidatesTokenCount ?? '?'} out, ${usage.thoughtsTokenCount ?? 0} thinking`);
	}
	const finish = data.candidates?.[0]?.finishReason;
	const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
	if (finish === 'MAX_TOKENS') throw new Error('Gemini response cut off (MAX_TOKENS): try a model that thinks less');
	if (!text) throw new Error(`Gemini returned no content (${finish ?? 'unknown'})`);
	try {
		return JSON.parse(text) as T;
	} catch (err) {
		throw new Error(`Gemini returned invalid JSON (${finish ?? 'unknown'}): ${(err as Error).message}`);
	}
}

interface DailyResponse {
	review?: RawReview[];
	dropMemoIds?: string[];
	memos?: RawMemo[];
	cards?: RawCard[];
}

async function callDaily(context: unknown): Promise<{ cards: RawCard[]; memos: RawMemo[]; dropMemoIds: string[] }> {
	const ids = currentIds();
	const parsed = await callGemini<DailyResponse>({
		system: systemInstruction(),
		context,
		schema: responseSchema(ids),
	}, 'daily');
	// La revisione serve al modello per ragionare; qui finisce solo nel log,
	// per capire dopo perché ha scritto (o non scritto) una card.
	for (const r of Array.isArray(parsed.review) ? parsed.review : []) {
		if (r.status && r.status !== 'ok') console.log(`[Assistant] review ${store.getPlant(r.plantId ?? '')?.name ?? r.plantId}: ${r.status} — ${r.why ?? ''}`);
	}
	return {
		cards: Array.isArray(parsed.cards) ? parsed.cards : [],
		memos: Array.isArray(parsed.memos) ? parsed.memos : [],
		dropMemoIds: Array.isArray(parsed.dropMemoIds) ? parsed.dropMemoIds : [],
	};
}

// ── Validazione e azioni ────────────────────────────────────────────────────

function cleanText(value: unknown, max: number): string {
	return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** L'azione così com'è arrivata, se è nel catalogo e ha senso per quella pianta; altrimenti null. */
function validateAction(raw: RawCard['action'], plant: Plant | undefined): AssistantAction | null {
	if (!raw || !plant || !ACTION_TYPES.includes(raw.type as AssistantActionType)) return null;
	const type = raw.type as AssistantActionType;
	const value = typeof raw.value === 'number' && Number.isFinite(raw.value) ? Math.round(raw.value) : null;
	// "Portiamolo a 21 giorni" senza stagione vuol dire adesso: era il caso più
	// comune di azione scartata, con la card rimasta senza pulsante.
	const season = SEASONS.includes(raw.season as Season) ? (raw.season as Season) : getCurrentSeason();

	switch (type) {
		case 'set_watering_schedule':
			return season && value != null && value >= 1 && value <= 90 ? { type, season, value } : null;
		case 'set_fertilizing_schedule':
			return season && value != null && value >= 1 && value <= 180 ? { type, season, value } : null;
		case 'set_soil_threshold':
			return plant.sensors?.soilHumidity && value != null && value >= 1 && value <= 90 ? { type, value } : null;
		case 'add_health_issue': {
			const issueType = raw.issueType as HealthIssueType;
			if (!HEALTH_NAMES[issueType]?.includes(raw.issueName ?? '')) return null;
			return { type, issueType, issueName: raw.issueName, text: cleanText(raw.text, 300) || undefined };
		}
		case 'resolve_health_issue':
			return plant.healthIssues?.some((i) => i.id === raw.issueId && !i.resolvedDate)
				? { type, issueId: raw.issueId, text: cleanText(raw.text, 300) || undefined }
				: null;
		case 'append_note': {
			const text = cleanText(raw.text, 300);
			return text ? { type, text } : null;
		}
		case 'set_plant_info': {
			const field = raw.field as AssistantInfoField;
			if (!INFO_FIELDS.includes(field)) return null;
			if (field === 'potSizeCm') return value != null && value >= 3 && value <= 200 ? { type, field, value } : null;
			const text = cleanText(raw.text, 60);
			return text ? { type, field, text } : null;
		}
		case 'update_memo': {
			const memo = load().memos.find((m) => m.id === raw.memoId && m.plantId === plant.id && m.editedByUser);
			const text = cleanText(raw.text, MEMO_MAX_CHARS * 2);
			return memo && text && text !== memo.text ? { type, memoId: memo.id, text } : null;
		}
	}
}

function currentScheduleValue(plant: Plant, action: AssistantAction): number {
	const schedule = action.type === 'set_watering_schedule'
		? plant.wateringSchedule ?? DEFAULT_WATERING
		: plant.fertilizingSchedule ?? DEFAULT_FERTILIZING;
	return schedule[action.season!];
}

/**
 * L'ultima parola sull'applicare da soli è del server, non del modello: solo note
 * e ritocchi di frequenza entro ±30% (almeno un giorno). Salute, soglie e cambi
 * grandi chiedono sempre conferma.
 */
function canAutoApply(plant: Plant, action: AssistantAction): boolean {
	if (action.type === 'append_note') return true;
	if (action.type === 'set_watering_schedule' || action.type === 'set_fertilizing_schedule') {
		const current = currentScheduleValue(plant, action);
		return Math.abs(action.value! - current) <= Math.max(1, Math.round(current * 0.3));
	}
	return false;
}

function afterPlantChange(plant: Plant): void {
	publishPlant(plant);
	broadcast({ type: 'plant-updated', plant });
}

/** Applica l'azione e restituisce ciò che serve per annullarla. */
function applyAction(plantId: string, action: AssistantAction): unknown {
	const plant = store.getPlant(plantId);
	if (!plant) throw new Error('Plant not found');
	const season = getCurrentSeason();
	let updated: Plant | undefined;
	let previous: unknown;

	switch (action.type) {
		case 'set_watering_schedule': {
			const schedule = { ...(plant.wateringSchedule ?? DEFAULT_WATERING) };
			previous = plant.wateringSchedule ?? null;
			schedule[action.season!] = action.value!;
			updated = store.updatePlant(plantId, {
				wateringSchedule: schedule,
				wateringIntervalDays: getIntervalForSeason(schedule, season, 3),
			});
			break;
		}
		case 'set_fertilizing_schedule': {
			const schedule = { ...(plant.fertilizingSchedule ?? DEFAULT_FERTILIZING) };
			previous = plant.fertilizingSchedule ?? null;
			schedule[action.season!] = action.value!;
			updated = store.updatePlant(plantId, {
				fertilizingSchedule: schedule,
				fertilizingIntervalDays: getIntervalForSeason(schedule, season, 14),
			});
			break;
		}
		case 'set_soil_threshold':
			previous = plant.sensors?.soilHumidityThreshold ?? null;
			updated = store.updatePlant(plantId, { sensors: { ...plant.sensors, soilHumidityThreshold: action.value } });
			break;
		case 'add_health_issue': {
			const issue = store.addHealthIssue(plantId, {
				type: action.issueType!,
				name: action.issueName as never,
				detectedDate: new Date().toISOString(),
				notes: action.text,
			});
			previous = issue?.id ?? null;
			updated = store.getPlant(plantId);
			break;
		}
		case 'resolve_health_issue':
			store.resolveHealthIssue(plantId, action.issueId!, action.text);
			previous = action.issueId;
			updated = store.getPlant(plantId);
			break;
		case 'append_note':
			previous = plant.notes ?? null;
			updated = store.updatePlant(plantId, {
				notes: plant.notes ? `${plant.notes}\n${action.text}` : action.text,
			});
			break;
		case 'set_plant_info':
			previous = plant[action.field!] ?? null;
			updated = store.updatePlant(plantId, {
				[action.field!]: action.field === 'potSizeCm' ? action.value : action.text,
			});
			break;
		case 'update_memo': {
			// Resta "corretto dall'utente": il testo nuovo l'ha approvato lui.
			const memo = load().memos.find((m) => m.id === action.memoId);
			if (!memo) throw new Error('NOT_FOUND');
			previous = memo.text;
			memo.text = action.text!;
			memo.updatedAt = new Date().toISOString();
			break;
		}
	}
	if (updated) afterPlantChange(updated);
	return previous;
}

function undoAction(plantId: string, action: AssistantAction, previous: unknown): void {
	const plant = store.getPlant(plantId);
	if (!plant) throw new Error('Plant not found');
	const season = getCurrentSeason();
	let updated: Plant | undefined;

	switch (action.type) {
		case 'set_watering_schedule': {
			const schedule = (previous as SeasonalSchedule | null) ?? undefined;
			updated = store.updatePlant(plantId, {
				wateringSchedule: schedule,
				wateringIntervalDays: getIntervalForSeason(schedule, season, 3),
			});
			break;
		}
		case 'set_fertilizing_schedule': {
			const schedule = (previous as SeasonalSchedule | null) ?? undefined;
			updated = store.updatePlant(plantId, {
				fertilizingSchedule: schedule,
				fertilizingIntervalDays: getIntervalForSeason(schedule, season, 14),
			});
			break;
		}
		case 'set_soil_threshold':
			updated = store.updatePlant(plantId, {
				sensors: { ...plant.sensors, soilHumidityThreshold: (previous as number | null) ?? undefined },
			});
			break;
		case 'add_health_issue':
			updated = store.updatePlant(plantId, {
				healthIssues: (plant.healthIssues ?? []).filter((i) => i.id !== previous),
			});
			break;
		case 'resolve_health_issue':
			updated = store.updatePlant(plantId, {
				healthIssues: (plant.healthIssues ?? []).map((i) =>
					i.id === previous ? { ...i, resolvedDate: undefined, treatment: undefined } : i,
				),
			});
			break;
		case 'append_note':
			updated = store.updatePlant(plantId, { notes: (previous as string | null) ?? undefined });
			break;
		case 'set_plant_info':
			// species e location sono stringhe obbligatorie: "vuoto" è la stringa vuota.
			updated = store.updatePlant(plantId, {
				[action.field!]: action.field === 'potSizeCm' ? (previous as number | null) ?? undefined : (previous as string | null) ?? '',
			});
			break;
		case 'update_memo': {
			const memo = load().memos.find((m) => m.id === action.memoId);
			if (!memo) throw new Error('NOT_FOUND');
			memo.text = previous as string;
			memo.updatedAt = new Date().toISOString();
			break;
		}
	}
	if (updated) afterPlantChange(updated);
}

function toCard(raw: RawCard, now: string): AssistantCard | null {
	const title = cleanText(raw.title, 120);
	const body = cleanText(raw.body, 600);
	if (!title || !body) return null;
	const plant = resolvePlant(raw.plantId);
	let kind: AssistantCardKind = KINDS.includes(raw.kind as AssistantCardKind) ? (raw.kind as AssistantCardKind) : 'advice';

	const card: AssistantCard = {
		id: randomUUID(),
		createdAt: now,
		updatedAt: now,
		plantId: plant?.id,
		kind,
		title,
		body,
		status: 'open',
	};

	if (kind === 'question') {
		const options = (raw.options ?? []).map((o) => cleanText(o, 60)).filter(Boolean).slice(0, 4);
		if (options.length >= 2) card.options = options;
		else kind = card.kind = 'advice';
	}
	// Un promemoria è da fare oggi, non propone cambi: niente pulsanti.
	if (kind === 'reminder') return card;

	// Una proposta compilata vale come azione anche se il modello l'ha etichettata
	// come consiglio: il pulsante serve proprio lì.
	if (kind === 'advice' && ACTION_TYPES.includes(raw.action?.type as AssistantActionType)) kind = card.kind = 'action';

	if (kind === 'action') {
		const action = validateAction(raw.action, plant);
		if (!action) {
			// Fuori catalogo o non sensata per questa pianta: resta il consiglio, senza pulsante.
			console.warn(`[Assistant] Action rejected (plant ${raw.plantId ?? 'none'}${plant ? '' : ' not found'}): ${JSON.stringify(raw.action)}`);
			card.kind = 'advice';
		} else {
			card.action = action;
			if (raw.autoApply && plant && canAutoApply(plant, action)) {
				try {
					card.previous = applyAction(plant.id, action);
					card.autoApplied = true;
					card.status = 'applied';
				} catch (err) {
					console.error('[Assistant] Auto-apply failed:', (err as Error).message);
				}
			}
		}
	}
	return card;
}

// ── Giri ────────────────────────────────────────────────────────────────────

/** Le card vecchie escono; quelle ancora aperte di giri precedenti si chiudono da sole. */
function ageCards(now: number): void {
	const s = load();
	const nowIso = new Date(now).toISOString();
	s.cards = s.cards.filter((c) => now - new Date(c.createdAt).getTime() < CARD_RETENTION_MS);
	for (const card of s.cards) {
		if (card.status !== 'open') continue;
		const age = now - new Date(card.createdAt).getTime();
		// Consigli e promemoria valgono per il giorno in cui sono dati; domande e azioni aspettano un po'.
		if (card.kind === 'advice' || card.kind === 'reminder' || age > OPEN_CARD_MAX_AGE_MS) {
			card.status = 'dismissed';
			card.expired = true;
			card.updatedAt = nowIso;
		}
	}
}

export async function runAssistant(trigger: 'daily' | 'manual'): Promise<AssistantState> {
	if (!isAssistantEnabled()) throw new Error('Assistant disabled: no Gemini API key configured');
	if (running) return getAssistantState();
	const s = load();
	const now = Date.now();
	if (trigger === 'manual' && s.lastManualRunAt && now - new Date(s.lastManualRunAt).getTime() < MANUAL_MIN_INTERVAL_MS) {
		throw new Error('TOO_SOON');
	}

	running = true;
	publishState();
	try {
		const context = buildContext(now);
		const raw = await callDaily(context);
		const nowIso = new Date().toISOString();
		ageCards(now);
		const cards = raw.cards.slice(0, MAX_CARDS_PER_RUN).map((c) => toCard(c, nowIso)).filter((c): c is AssistantCard => c != null);
		// Un nuovo piano del giorno ("Chiedi ora" nello stesso giorno) sostituisce il precedente.
		if (cards.some((c) => c.kind === 'reminder')) {
			for (const old of s.cards) {
				if (old.kind === 'reminder' && old.status === 'open') {
					old.status = 'dismissed';
					old.expired = true;
					old.updatedAt = nowIso;
				}
			}
		}
		s.cards = [...cards, ...s.cards];
		// Prima si toglie il superato, poi si scrive: così il tetto per pianta non fa uscire appunti buoni.
		const dropped = new Set(raw.dropMemoIds.slice(0, MAX_MEMO_DROPS_PER_RUN));
		for (const m of s.memos) if (dropped.has(m.id) && !m.editedByUser) console.log(`[Assistant] dropped note: ${m.text}`);
		// Un appunto da aggiornare che compare anche fra quelli da togliere va solo aggiornato.
		for (const m of raw.memos) if (m.replacesId) dropped.delete(m.replacesId);
		s.memos = s.memos.filter((m) => m.editedByUser || !dropped.has(m.id));
		const memos = raw.memos.filter((m) => saveMemo(m, nowIso)).length;
		s.lastRunAt = nowIso;
		s.lastError = null;
		console.log(`[Assistant] ${trigger} run: ${cards.length} card(s), ${memos} note(s)`);
	} catch (err) {
		s.lastError = (err as Error).message;
		// Anche un giro fallito conta come fatto: niente nuovi tentativi (e costi) fino a domani.
		s.lastRunAt = new Date().toISOString();
		console.error('[Assistant] Run failed:', s.lastError);
	} finally {
		if (trigger === 'manual') s.lastManualRunAt = new Date(now).toISOString();
		running = false;
		save();
		publishState();
	}
	return getAssistantState();
}

/** Chiamata ogni minuto dallo scheduler: un giro al giorno, dall'ora configurata in poi. */
export function maybeRunDaily(now = new Date()): void {
	if (!isAssistantEnabled() || running) return;
	if (now.getHours() < config.assistantHour) return;
	const last = load().lastRunAt;
	if (last && new Date(last).toDateString() === now.toDateString()) return;
	void runAssistant('daily').catch((err) => console.error('[Assistant]', (err as Error).message));
}

let dailyTimer: NodeJS.Timeout | null = null;
// Il primo controllo aspetta un po' dopo l'avvio: le letture dei sensori devono
// essere arrivate, o l'assistente vedrebbe tutte le piante senza dati.
const FIRST_CHECK_DELAY_MS = 2 * 60 * 1000;
const CHECK_EVERY_MS = 5 * 60 * 1000;

/** Indipendente dallo scheduler MQTT: l'assistente deve girare anche senza broker. */
export function startAssistant(): void {
	if (dailyTimer || !isAssistantEnabled()) {
		if (!isAssistantEnabled()) console.log('[Assistant] Disabled (no Gemini API key)');
		return;
	}
	const first = setTimeout(() => {
		maybeRunDaily();
		dailyTimer = setInterval(() => maybeRunDaily(), CHECK_EVERY_MS);
		dailyTimer.unref();
	}, FIRST_CHECK_DELAY_MS);
	first.unref();
	console.log(`[Assistant] Enabled (${config.geminiModel}), daily check from ${config.assistantHour}:00`);
}

export function stopAssistant(): void {
	if (dailyTimer) clearInterval(dailyTimer);
	dailyTimer = null;
}

function findCard(id: string): AssistantCard {
	const card = load().cards.find((c) => c.id === id);
	if (!card) throw new Error('NOT_FOUND');
	return card;
}

function touch(card: AssistantCard): AssistantState {
	card.updatedAt = new Date().toISOString();
	save();
	publishState();
	return getAssistantState();
}

export function answerCard(id: string, answer: string): AssistantState {
	const card = findCard(id);
	// Anche risposte scritte a mano, non solo le opzioni: un po' più di spazio.
	const text = cleanText(answer, 300);
	if (!text) throw new Error('BAD_REQUEST');
	card.answer = text;
	card.status = 'answered';
	delete card.followUp;
	if (canFollowUp()) {
		card.followUpPending = true;
		void followUp(card.id);
	}
	return touch(card);
}

// ── Appunti ─────────────────────────────────────────────────────────────────

/**
 * Salva (o aggiorna) un appunto dell'assistente. Uno corretto dall'utente non si
 * riscrive: l'aggiornamento diventa un appunto nuovo. Oltre il tetto per pianta
 * esce il più vecchio fra quelli non toccati dall'utente.
 */
function saveMemo(raw: RawMemo | null | undefined, nowIso: string, cardId?: string): boolean {
	const plant = resolvePlant(raw?.plantId);
	const text = cleanText(raw?.text, MEMO_MAX_CHARS);
	if (!plant || !text) return false;
	const s = load();
	const mineOwn = s.memos.filter((m) => m.plantId === plant.id && !m.editedByUser);
	const replaced = raw?.replacesId ? mineOwn.find((m) => m.id === raw.replacesId) : undefined;
	const topic: AssistantMemoTopic = raw?.topic === 'rhythm' ? 'rhythm' : 'other';
	// Il ritmo l'ha già scritto l'utente: un secondo appunto accanto finirebbe per
	// contraddirlo (Monica: "più di 25 giorni" e "10-14 giorni" insieme). Per
	// cambiarlo c'è la proposta update_memo.
	if (topic === 'rhythm' && s.memos.some((m) => m.plantId === plant.id && m.editedByUser && m.topic === 'rhythm')) {
		console.log(`[Assistant] rhythm note for ${plant.name} skipped: the user wrote their own`);
		return false;
	}
	const existing = replaced ?? (topic === 'rhythm' ? mineOwn.find((m) => m.topic === 'rhythm') : undefined);
	if (topic === 'rhythm') {
		s.memos = s.memos.filter((m) => m === existing || m.plantId !== plant.id || m.editedByUser || m.topic !== 'rhythm');
	}
	if (existing) {
		existing.text = text;
		existing.topic = topic;
		existing.updatedAt = nowIso;
		if (cardId) existing.cardId = cardId;
		return true;
	}
	if (s.memos.some((m) => m.plantId === plant.id && m.text === text)) return false;
	s.memos.unshift({ id: randomUUID(), plantId: plant.id, topic, text, createdAt: nowIso, updatedAt: nowIso, cardId });
	const mine = s.memos.filter((m) => m.plantId === plant.id);
	if (mine.length > MAX_MEMOS_PER_PLANT) {
		const drop = [...mine].reverse().find((m) => !m.editedByUser) ?? mine[mine.length - 1];
		s.memos = s.memos.filter((m) => m !== drop);
	}
	return true;
}

/** L'utente corregge un appunto: da qui in poi vale come un fatto. Testo vuoto = cancella. */
export function updateMemo(id: string, text: string): AssistantState {
	const s = load();
	const memo = s.memos.find((m) => m.id === id);
	if (!memo) throw new Error('NOT_FOUND');
	const clean = cleanText(text, MEMO_MAX_CHARS * 2);
	if (!clean) return deleteMemo(id);
	memo.text = clean;
	memo.editedByUser = true;
	memo.updatedAt = new Date().toISOString();
	save();
	publishState();
	return getAssistantState();
}

export function deleteMemo(id: string): AssistantState {
	const s = load();
	if (!s.memos.some((m) => m.id === id)) throw new Error('NOT_FOUND');
	s.memos = s.memos.filter((m) => m.id !== id);
	save();
	publishState();
	return getAssistantState();
}

// ── Seguito di una risposta ─────────────────────────────────────────────────

function canFollowUp(): boolean {
	if (!isAssistantEnabled()) return false;
	const s = load();
	const today = new Date().toDateString();
	if (s.followUps.day !== today) s.followUps = { day: today, count: 0 };
	return s.followUps.count < MAX_FOLLOWUPS_PER_DAY;
}

function followUpInstruction(): string {
	const language = config.lang === 'en' ? 'English' : 'Italian';
	return `${persona()}

Earlier you asked the owner a question about their plants; they just answered. Think about the answer now, in one go, against what the plant's sensors and history show, and reply with:
- reply: what you make of it, in the first person, addressed to the owner, max 280 characters, in ${language}. Concrete: what it means for the plant given its data, and what you'll do or what they should do or watch ("Allora è il termosifone: lo vedo dall'aria al 35%. Spostala di un metro e io guardo se rallenta"). If the answer settles it, say so briefly. No greetings, no "thanks for answering".
- memo: a note to remember on that plant (shown on the plant's page, the user can edit or delete it), or null if there is nothing worth keeping. A statement in ${language}, max ${MEMO_MAX_CHARS} characters, e.g. "In inverno la innaffi ogni ~3 settimane di proposito: non è dimenticanza." To update one of the plant's yourNotes set replacesId to its id (never one with editedByUser). topic: "rhythm" only for how the plant dries, otherwise "other". Never a note on a plant other than the one the answer is about.
- cards: 0 to 2 follow-up cards, only when the answer calls for one: an action that turns the answer into a change (e.g. the user chose a winter pause → set_watering_schedule for winter; the user gave the species → set_plant_info), or one more question when the answer opened a new doubt. Usually none: don't re-ask what was just answered.

The input: today, season, question (your card: kind, title, body, options, and the user's answer — options are suggestions, the answer can be free text), plant (the plant it's about, or null for a card about all plants; then plants lists them briefly), recentCards about the same plant.
The answer is a fact from the user: trust it over the data. Never invent events.

${inputGuide()}

${cardFormat(language)}`;
}

interface FollowUpResponse {
	reply?: string;
	memo?: RawMemo | null;
	cards?: RawCard[];
}

async function followUp(cardId: string): Promise<void> {
	const s = load();
	s.followUps.count++;
	const card = s.cards.find((c) => c.id === cardId);
	if (!card) return;
	const now = Date.now();
	const plant = card.plantId ? store.getPlant(card.plantId) : undefined;
	const context = {
		today: new Date(now).toISOString().slice(0, 10),
		season: getCurrentSeason(),
		question: { kind: card.kind, title: card.title, body: card.body, options: card.options, answer: card.answer },
		plant: plant ? describePlant(plant, now) : null,
		plants: plant ? undefined : store.getPlants().map((p) => ({ id: p.id, name: p.name, species: p.species || undefined, location: p.location || undefined })),
		recentCards: s.cards
			.filter((c) => c.id !== card.id && c.plantId === card.plantId && now - new Date(c.createdAt).getTime() < CONTEXT_CARDS_MS)
			.slice(0, 8)
			.map((c) => ({ date: day(c.createdAt), title: c.title, status: c.status, answer: c.answer, yourReply: c.followUp })),
	};
	try {
		const ids = currentIds();
		const res = await callGemini<FollowUpResponse>({
			system: followUpInstruction(),
			context,
			schema: followUpSchema(ids),
		}, 'follow-up');
		const nowIso = new Date().toISOString();
		// Nel frattempo l'utente può aver cambiato risposta: vale l'ultima.
		if (card.answer !== context.question.answer) return;
		card.followUp = cleanText(res.reply, 600) || undefined;
		// L'appunto va sulla pianta della domanda, anche se il modello indica un'altra.
		if (res.memo && plant) saveMemo({ ...res.memo, plantId: plant.id }, nowIso, card.id);
		const cards = (Array.isArray(res.cards) ? res.cards : []).slice(0, 2)
			.map((c) => toCard(c, nowIso))
			.filter((c): c is AssistantCard => c != null);
		s.cards = [...cards, ...s.cards];
		console.log(`[Assistant] follow-up on "${card.title}": ${res.memo ? 'note, ' : ''}${cards.length} card(s)`);
	} catch (err) {
		console.error('[Assistant] Follow-up failed:', (err as Error).message);
	} finally {
		if (card.answer === context.question.answer) delete card.followUpPending;
		card.updatedAt = new Date().toISOString();
		save();
		publishState();
	}
}

export function applyCard(id: string): AssistantState {
	const card = findCard(id);
	if (!card.action || !card.plantId || card.status !== 'open') throw new Error('BAD_REQUEST');
	card.previous = applyAction(card.plantId, card.action);
	card.status = 'applied';
	return touch(card);
}

export function undoCard(id: string): AssistantState {
	const card = findCard(id);
	if (!card.action || !card.plantId || card.status !== 'applied') throw new Error('BAD_REQUEST');
	undoAction(card.plantId, card.action, card.previous);
	card.status = 'undone';
	return touch(card);
}

export function dismissCard(id: string): AssistantState {
	const card = findCard(id);
	card.status = 'dismissed';
	return touch(card);
}
