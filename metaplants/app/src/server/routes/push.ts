import type { FastifyPluginAsync } from 'fastify';
import type { PushSubscription } from 'web-push';
import { PUSH_KINDS, type PushInfo, type PushPrefs } from '../../shared/types';
import { config } from '../config';
import { getDevicePrefs, getPublicKey, removeDevice, saveDevice, sendTest } from '../push';

function parseSubscription(raw: unknown): PushSubscription | null {
	const sub = raw as Partial<PushSubscription> | null | undefined;
	if (typeof sub?.endpoint !== 'string' || !sub.endpoint.startsWith('https://')) return null;
	if (typeof sub.keys?.p256dh !== 'string' || typeof sub.keys.auth !== 'string') return null;
	return { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
}

type EndpointBody = { Body: { endpoint?: string } | null };

// Il dispositivo è identificato dal suo endpoint, che viaggia nel body e non
// nell'URL: è un indirizzo segreto e gli URL finiscono nei log.
export const pushRoutes: FastifyPluginAsync = async (fastify) => {
	fastify.get('/push', async (): Promise<PushInfo> => ({
		publicKey: getPublicKey(),
		externalUrl: config.externalUrl || null,
	}));

	fastify.post<EndpointBody>('/push/status', async (request) => ({
		prefs: getDevicePrefs(request.body?.endpoint ?? ''),
	}));

	fastify.post<{ Body: { subscription?: unknown; prefs?: Partial<PushPrefs> } | null }>('/push/device', async (request, reply) => {
		const subscription = parseSubscription(request.body?.subscription);
		if (!subscription) return reply.status(400).send({ error: 'Invalid subscription' });
		const prefs = Object.fromEntries(PUSH_KINDS.map((kind) => [kind, request.body?.prefs?.[kind] !== false])) as PushPrefs;
		saveDevice(subscription, prefs);
		return { prefs };
	});

	fastify.post<EndpointBody>('/push/remove', async (request) => {
		removeDevice(request.body?.endpoint ?? '');
		return { success: true };
	});

	fastify.post<EndpointBody>('/push/test', async (request, reply) => {
		try {
			await sendTest(request.body?.endpoint ?? '');
			return { success: true };
		} catch (err) {
			const message = (err as Error).message;
			if (message === 'NOT_FOUND') return reply.status(404).send({ error: 'Device not registered' });
			console.error('[Push] Test failed:', message);
			return reply.status(502).send({ error: message });
		}
	});
};
