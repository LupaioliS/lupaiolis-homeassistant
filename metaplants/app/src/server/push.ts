import fs from 'fs';
import path from 'path';
import webpush, { WebPushError, type PushSubscription } from 'web-push';
import type { Plant, PushPrefs } from '../shared/types';
import { describeDue, getCurrentSeason, getIntervalForSeason } from '../shared/schedule';
import { assessWater, needsFingerTest } from '../shared/waterStatus';
import { config } from './config';
import { mt } from './i18n';
import { store } from './store';
import { getReadings } from './sensors';
import { getAssistantState, isAssistantEnabled } from './assistant';

/**
 * Notifiche sul telefono (Web Push) per l'app installata.
 *
 * Due sole occasioni: il riepilogo del mattino, e "hai innaffiato?" quando il
 * terreno risale. Niente avvisi pianta per pianta: con tante piante si smette di
 * leggerli. Passano dai server push di Google/Apple, cifrate, quindi arrivano anche
 * quando il telefono non raggiunge l'add-on (VPN spenta).
 */
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '../../data'));
const STATE_FILE = path.join(DATA_DIR, 'push.json');
// Contatto richiesto dal protocollo (Apple lo pretende). Il progetto, non chi lo usa.
const VAPID_SUBJECT = 'https://github.com/LupaioliS/lupaiolis-homeassistant';

const TTL_SECONDS = 12 * 60 * 60;
const SEND_TIMEOUT_MS = 15_000;
const CHECK_EVERY_MS = 60_000;
// Dopo l'avvio le letture dei sensori devono essere arrivate, come per l'assistente.
const FIRST_CHECK_DELAY_MS = 3 * 60 * 1000;
/** Oltre queste ore dall'orario previsto il riepilogo "del mattino" non ha più senso. */
const DIGEST_WINDOW_HOURS = 4;
/** Quanto aspettare il giro dell'assistente prima di mandare il riepilogo senza. */
const ASSISTANT_WAIT_MINUTES = 30;
/** Di notte (pioggia in terrazza) niente "hai innaffiato?": finisce nel riepilogo. */
const QUIET_FROM_HOUR = 22;
const QUIET_TO_HOUR = 7;
const PLAN_MAX_CHARS = 400;
/** Il messaggio cifrato può essere al massimo di 4 KB. */
const BODY_MAX_CHARS = 1000;

interface PushDevice {
	subscription: PushSubscription;
	prefs: PushPrefs;
	createdAt: string;
}

interface PushState {
	vapid: { publicKey: string; privateKey: string };
	devices: PushDevice[];
	/** Giorno locale dell'ultimo riepilogo deciso, anche se non c'era niente da dire. */
	lastDigestDay: string;
}

interface PushMessage {
	title: string;
	body: string;
	/** Una notifica nuova con lo stesso tag sostituisce la precedente. */
	tag: string;
	/** Pianta da aprire al tocco. */
	plantId?: string;
}

let state: PushState | null = null;

function load(): PushState {
	if (state) return state;
	if (fs.existsSync(STATE_FILE)) {
		// Se il file è illeggibile si lascia l'errore: riscriverlo con chiavi nuove
		// spegnerebbe in silenzio le notifiche di tutti i telefoni.
		state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) as PushState;
	} else {
		state = { vapid: webpush.generateVAPIDKeys(), devices: [], lastDigestDay: '' };
		save();
	}
	return state;
}

function save(): void {
	if (!state) return;
	if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
	const tmp = `${STATE_FILE}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
	fs.renameSync(tmp, STATE_FILE);
}

// ── Dispositivi ─────────────────────────────────────────────────────────────

export function getPublicKey(): string {
	return load().vapid.publicKey;
}

function findDevice(endpoint: string): PushDevice | undefined {
	return load().devices.find((d) => d.subscription.endpoint === endpoint);
}

export function getDevicePrefs(endpoint: string): PushPrefs | null {
	return findDevice(endpoint)?.prefs ?? null;
}

export function saveDevice(subscription: PushSubscription, prefs: PushPrefs): void {
	const existing = findDevice(subscription.endpoint);
	if (existing) {
		existing.subscription = subscription;
		existing.prefs = prefs;
	} else {
		load().devices.push({ subscription, prefs, createdAt: new Date().toISOString() });
	}
	save();
}

export function removeDevice(endpoint: string): void {
	const s = load();
	s.devices = s.devices.filter((d) => d.subscription.endpoint !== endpoint);
	save();
}

// ── Invio ───────────────────────────────────────────────────────────────────

async function send(device: PushDevice, message: PushMessage, urgency: 'normal' | 'high'): Promise<void> {
	try {
		await webpush.sendNotification(device.subscription, JSON.stringify(message), {
			vapidDetails: { subject: VAPID_SUBJECT, ...load().vapid },
			TTL: TTL_SECONDS,
			timeout: SEND_TIMEOUT_MS,
			urgency,
		});
	} catch (err) {
		// App disinstallata o permesso tolto: quell'indirizzo non tornerà più valido.
		if (err instanceof WebPushError && (err.statusCode === 404 || err.statusCode === 410)) {
			removeDevice(device.subscription.endpoint);
			console.log('[Push] Device no longer registered, removed');
		}
		throw err;
	}
}

async function sendAndLog(device: PushDevice, message: PushMessage, urgency: 'normal' | 'high'): Promise<void> {
	try {
		await send(device, message, urgency);
	} catch (err) {
		console.error('[Push] Send failed:', (err as Error).message);
	}
}

export async function sendTest(endpoint: string): Promise<void> {
	const device = findDevice(endpoint);
	if (!device) throw new Error('NOT_FOUND');
	await send(device, { title: mt('push.test_title'), body: mt('push.test_body'), tag: 'test' }, 'high');
}

// ── "Hai innaffiato?" ───────────────────────────────────────────────────────

const displayName = (plant: Plant) => plant.nickname || plant.name;

export function notifySoilJump(plant: Plant, now = new Date()): void {
	if (now.getHours() >= QUIET_FROM_HOUR || now.getHours() < QUIET_TO_HOUR) return;
	const riseAt = new Date(plant.sensors?.soilJumpRiseAt ?? now);
	const message: PushMessage = {
		title: mt('push.jump_title', { name: displayName(plant) }),
		body: mt('push.jump_body', { time: riseAt.toLocaleTimeString(config.lang, { hour: '2-digit', minute: '2-digit' }) }),
		tag: `jump-${plant.id}`,
		plantId: plant.id,
	};
	for (const device of load().devices.filter((d) => d.prefs.soilJump)) void sendAndLog(device, message, 'high');
}

// ── Riepilogo del mattino ───────────────────────────────────────────────────

/** Il riepilogo per un dispositivo, o null se oggi non c'è niente da fare. */
export function buildDigest(prefs: PushPrefs, now = new Date()): PushMessage | null {
	const season = getCurrentSeason();
	const water: Plant[] = [];
	const touch: Plant[] = [];
	const fertilize: Plant[] = [];
	const asked: Plant[] = [];
	let fertilizeDueToday = false;

	for (const plant of store.getPlants()) {
		if (prefs.soilJump && plant.sensors?.soilJumpPendingAck) asked.push(plant);
		if (prefs.water) {
			// La stessa decisione della scheda: notifica e app non possono contraddirsi.
			const assessment = assessWater(plant, getReadings(plant.id), season);
			if (needsFingerTest(plant, assessment)) touch.push(plant);
			else if (assessment.overdue) water.push(plant);
		}
		if (prefs.fertilize && plant.lastFertilized) {
			const interval = getIntervalForSeason(plant.fertilizingSchedule, season, plant.fertilizingIntervalDays ?? 14);
			const due = describeDue(plant.lastFertilized, interval, now.getTime());
			if (due.overdue) fertilize.push(plant);
			if (due.overdue && due.overdueDays === 0) fertilizeDueToday = true;
		}
	}

	const today = now.toDateString();
	const cards = prefs.assistant && isAssistantEnabled()
		? getAssistantState().cards.filter((c) => c.status === 'open' && new Date(c.createdAt).toDateString() === today)
		: [];
	const questions = cards.filter((c) => c.kind === 'question');
	const plan = cards.find((c) => c.kind === 'reminder');

	// Il concime in ritardo da giorni da solo non basta: arriverebbe ogni mattina. E il
	// piano dell'assistente c'è sempre, anche quando dice che va tutto bene.
	if (!water.length && !touch.length && !asked.length && !questions.length && !fertilizeDueToday) return null;

	const names = (plants: Plant[]) => plants.map(displayName).join(', ');
	const lines: string[] = [];
	if (water.length) lines.push(mt('push.water', { names: names(water) }));
	if (touch.length) lines.push(mt('push.touch', { names: names(touch) }));
	if (fertilize.length) lines.push(mt('push.fertilize', { names: names(fertilize) }));
	if (asked.length) lines.push(mt('push.asked', { names: names(asked) }));
	for (const question of questions) lines.push(`❓ ${question.title}`);
	if (plan) lines.push(plan.body.length > PLAN_MAX_CHARS ? `${plan.body.slice(0, PLAN_MAX_CHARS - 1).trimEnd()}…` : plan.body);

	const involved = new Set([...water, ...touch, ...fertilize, ...asked].map((p) => p.id));
	for (const question of questions) if (question.plantId) involved.add(question.plantId);
	const title = involved.size === 0
		? mt('push.digest_title')
		: involved.size === 1
			? mt('push.digest_title_one')
			: mt('push.digest_title_many', { count: involved.size });
	return {
		title,
		body: lines.join('\n').slice(0, BODY_MAX_CHARS),
		tag: 'digest',
		plantId: involved.size === 1 ? [...involved][0] : undefined,
	};
}

/** Un riepilogo al giorno, dall'ora dell'assistente, appena ha finito il suo giro. */
export function maybeSendDigest(now = new Date()): void {
	const s = load();
	const today = now.toDateString();
	const hoursLate = now.getHours() - config.assistantHour;
	if (s.lastDigestDay === today || hoursLate < 0 || hoursLate >= DIGEST_WINDOW_HOURS) return;

	if (isAssistantEnabled()) {
		const { lastRunAt, running } = getAssistantState();
		const done = !running && lastRunAt != null && new Date(lastRunAt).toDateString() === today;
		const waited = hoursLate > 0 || now.getMinutes() >= ASSISTANT_WAIT_MINUTES;
		if (!done && !waited) return;
	}

	s.lastDigestDay = today;
	save();
	for (const device of [...s.devices]) {
		const digest = buildDigest(device.prefs, now);
		if (digest) void sendAndLog(device, digest, 'normal');
	}
}

let timer: NodeJS.Timeout | null = null;

export function startPush(): void {
	const tick = () => {
		try {
			maybeSendDigest();
		} catch (err) {
			console.error('[Push] Digest failed:', (err as Error).message);
		}
		timer = setTimeout(tick, CHECK_EVERY_MS);
		timer.unref();
	};
	timer = setTimeout(tick, FIRST_CHECK_DELAY_MS);
	timer.unref();
}

export function stopPush(): void {
	if (timer) clearTimeout(timer);
	timer = null;
}
