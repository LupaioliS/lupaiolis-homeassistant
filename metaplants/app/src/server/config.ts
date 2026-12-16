import fs from 'fs';
import path from 'path';

/**
 * Home Assistant add-on options are written to /data/options.json (NOT env vars).
 * This loader reads that file and merges it with environment variables so the
 * app works both as a HA add-on and in local/dev mode.
 */
interface HaOptions {
	mqtt_url?: string;
	mqtt_user?: string;
	mqtt_pass?: string;
	ha_discovery_prefix?: string;
	lang?: string;
	sensor_poll_seconds?: number;
	gemini_api_key?: string;
	gemini_model?: string;
	assistant_hour?: number;
	app_password?: string;
	external_url?: string;
}

// Limiti di sicurezza: sotto i 5s si martella Home Assistant senza guadagno reale,
// sopra i 5 minuti il prompt "hai innaffiato?" arriverebbe troppo tardi.
const MIN_POLL_SECONDS = 5;
const MAX_POLL_SECONDS = 300;
const DEFAULT_POLL_SECONDS = 20;

function readPollSeconds(raw: unknown): number {
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) return DEFAULT_POLL_SECONDS;
	return Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, Math.round(value)));
}

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_ASSISTANT_HOUR = 8;

function readHour(raw: unknown): number {
	const value = Number(raw);
	if (raw === '' || raw == null || !Number.isFinite(value)) return DEFAULT_ASSISTANT_HOUR;
	return Math.min(23, Math.max(0, Math.round(value)));
}

/** Scritto senza schema ("piante.miarete.ts.net") si intende https. */
function readExternalUrl(raw: string): string {
	const value = raw.trim();
	if (!value) return '';
	try {
		const url = new URL(value.includes('://') ? value : `https://${value}`);
		if (url.protocol === 'https:') return url.href;
	} catch { /* avviso sotto */ }
	console.warn(`[Config] external_url ignored, it must be an https address: ${value}`);
	return '';
}

function readHaOptions(): HaOptions {
	const dataDir = process.env.DATA_DIR || '/data';
	const optionsPath = path.join(dataDir, 'options.json');
	try {
		if (fs.existsSync(optionsPath)) {
			const raw = fs.readFileSync(optionsPath, 'utf-8');
			const parsed = JSON.parse(raw) as HaOptions;
			console.log('[Config] Loaded Home Assistant options from', optionsPath);
			return parsed;
		}
		console.log('[Config] No HA options file at', optionsPath, '- using environment variables');
	} catch (err) {
		console.error('[Config] Failed to read HA options:', (err as Error).message);
	}
	return {};
}

const haOptions = readHaOptions();

export interface AppConfig {
	mqttUrl: string;
	mqttUser: string;
	mqttPass: string;
	discoveryPrefix: string;
	lang: string;
	/** Ogni quanto rileggere i sensori da Home Assistant. */
	sensorPollSeconds: number;
	/** Chiave API di Google AI Studio. Vuota = assistente spento. */
	geminiApiKey: string;
	geminiModel: string;
	/** Ora locale (0-23) del controllo giornaliero dell'assistente. */
	assistantHour: number;
	/** Password dell'accesso diretto (app sul telefono). Vuota = solo ingress. */
	appPassword: string;
	/** Indirizzo HTTPS dell'app fuori da Home Assistant. Vuoto = non impostato. */
	externalUrl: string;
}

export const config: AppConfig = {
	mqttUrl: haOptions.mqtt_url || process.env.MQTT_URL || 'mqtt://localhost:1883',
	mqttUser: haOptions.mqtt_user ?? process.env.MQTT_USER ?? '',
	mqttPass: haOptions.mqtt_pass ?? process.env.MQTT_PASS ?? '',
	discoveryPrefix: haOptions.ha_discovery_prefix || process.env.HA_DISCOVERY_PREFIX || 'homeassistant',
	lang: haOptions.lang || process.env.METAPLANTS_LANG || 'it',
	sensorPollSeconds: readPollSeconds(haOptions.sensor_poll_seconds ?? process.env.SENSOR_POLL_SECONDS),
	geminiApiKey: (haOptions.gemini_api_key || process.env.GEMINI_API_KEY || '').trim(),
	geminiModel: (haOptions.gemini_model || process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim(),
	assistantHour: readHour(haOptions.assistant_hour ?? process.env.ASSISTANT_HOUR),
	appPassword: haOptions.app_password || process.env.APP_PASSWORD || '',
	externalUrl: readExternalUrl(haOptions.external_url || process.env.EXTERNAL_URL || ''),
};
