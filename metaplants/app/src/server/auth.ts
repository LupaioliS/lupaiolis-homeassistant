import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SessionState } from '../shared/types';
import { config } from './config';

/**
 * Accesso diretto (app installata sul telefono), fuori dall'ingress.
 *
 * L'ingress autentica già l'utente di Home Assistant e arriva sempre dallo stesso
 * indirizzo del Supervisor: quelle richieste passano. Tutto il resto deve avere il
 * cookie di sessione. Nell'add-on, senza password impostata, l'accesso diretto è
 * chiuso e non aperto: chi espone la porta senza leggere non deve pubblicare i dati.
 * Fuori dall'add-on (sviluppo, Docker) senza password resta tutto aperto, come prima.
 */
const INGRESS_ADDRESS = '172.30.32.2';
const COOKIE = 'metaplants_session';
const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_MS = 365 * DAY_MS;
const RENEW_AFTER_MS = 7 * DAY_MS;

// Il tetto è globale e non per indirizzo: dietro a un tunnel o a un reverse proxy
// gli indirizzi sono tutti uguali, e X-Forwarded-For se lo inventa chi chiama.
// Chi è già dentro non ne risente.
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
let failures: number[] = [];

const isAddon = !!process.env.SUPERVISOR_TOKEN;

let signingKey: Buffer | null = null;

/** Segreto casuale + password: cambiare la password chiude tutte le sessioni. */
function getSigningKey(): Buffer {
	if (signingKey) return signingKey;
	const file = path.join(process.env.DATA_DIR || '/data', 'session-secret');
	let secret = '';
	try {
		secret = fs.readFileSync(file, 'utf-8').trim();
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
	}
	if (!secret) {
		secret = crypto.randomBytes(32).toString('hex');
		fs.writeFileSync(file, secret, { mode: 0o600 });
	}
	signingKey = crypto.createHmac('sha256', secret).update(config.appPassword).digest();
	return signingKey;
}

function safeEqual(a: string, b: string): boolean {
	const hash = (s: string) => crypto.createHash('sha256').update(s).digest();
	return crypto.timingSafeEqual(hash(a), hash(b));
}

function sign(issuedAt: string): string {
	return crypto.createHmac('sha256', getSigningKey()).update(issuedAt).digest('hex');
}

/** Quando è stata emessa la sessione della richiesta, o null se manca o non è valida. */
function sessionIssuedAt(request: FastifyRequest): number | null {
	const cookies = (request.headers.cookie ?? '').split(';').map((c) => c.trim());
	const token = cookies.find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
	if (!token) return null;
	const [issuedAt, signature] = token.split('.');
	if (!issuedAt || !signature || !safeEqual(signature, sign(issuedAt))) return null;
	const time = Number(issuedAt);
	return Date.now() - time < SESSION_MS ? time : null;
}

function setSessionCookie(request: FastifyRequest, reply: FastifyReply) {
	const issuedAt = String(Date.now());
	// TLS lo termina il proxy davanti: in LAN senza HTTPS un cookie Secure verrebbe scartato.
	const secure = String(request.headers['x-forwarded-proto'] ?? '').startsWith('https') ? '; Secure' : '';
	reply.header(
		'Set-Cookie',
		`${COOKIE}=${issuedAt}.${sign(issuedAt)}; Path=/; Max-Age=${SESSION_MS / 1000}; HttpOnly; SameSite=Lax${secure}`,
	);
}

function isTrusted(request: FastifyRequest): boolean {
	// L'indirizzo del socket, non request.ip né header: quelli si possono falsificare.
	const address = (request.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
	if (isAddon && address === INGRESS_ADDRESS) return true;
	return !isAddon && !config.appPassword;
}

function sessionState(request: FastifyRequest): SessionState {
	if (isTrusted(request)) return { status: 'ok' };
	if (!config.appPassword) return { status: 'disabled' };
	return { status: sessionIssuedAt(request) != null ? 'ok' : 'login' };
}

const PUBLIC_ROUTES = new Set(['/api/session', '/api/login', '/api/locale']);

/** Da chiamare prima di registrare le altre rotte: l'hook vale solo per quelle dopo. */
export function registerAuth(fastify: FastifyInstance) {
	fastify.addHook('onRequest', async (request, reply) => {
		// Il modello della rotta, non l'URL grezzo: "/%61pi/plants" arriva alla stessa
		// rotta e un controllo sul testo dell'URL lo lascerebbe passare.
		const route = request.routeOptions.url ?? '';
		if (!route.startsWith('/api/') && !route.startsWith('/uploads/')) return;
		if (PUBLIC_ROUTES.has(route)) return;
		if (sessionState(request).status !== 'ok') {
			return reply.code(401).send({ error: 'Authentication required' });
		}
	});

	fastify.get('/api/session', async (request, reply) => {
		reply.header('Cache-Control', 'no-store');
		const state = sessionState(request);
		// Si rinnova ad ogni apertura dell'app: scade solo se non la si usa per un anno.
		if (state.status === 'ok' && !isTrusted(request)) {
			const issuedAt = sessionIssuedAt(request);
			if (issuedAt != null && Date.now() - issuedAt > RENEW_AFTER_MS) setSessionCookie(request, reply);
		}
		return state;
	});

	fastify.post<{ Body: { password?: unknown } | null }>('/api/login', async (request, reply) => {
		if (!config.appPassword) return reply.code(403).send({ error: 'Direct access is disabled' });
		const now = Date.now();
		failures = failures.filter((at) => now - at < FAILURE_WINDOW_MS);
		if (failures.length >= MAX_FAILURES) return reply.code(429).send({ error: 'Too many attempts' });
		const password = request.body?.password;
		if (typeof password !== 'string' || !safeEqual(password, config.appPassword)) {
			failures.push(now);
			return reply.code(401).send({ error: 'Wrong password' });
		}
		setSessionCookie(request, reply);
		return { status: 'ok' } satisfies SessionState;
	});
}
