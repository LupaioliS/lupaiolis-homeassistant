import type { PushInfo, PushPrefs } from '../shared/types';
import { api } from './api';
import { BASE_PATH } from './basePath';

/**
 * Le notifiche funzionano solo dall'indirizzo diretto in HTTPS: sotto ingress la
 * pagina sta nell'iframe di Home Assistant, a un percorso che contiene un token. Su
 * iPhone esistono solo nell'app aggiunta alla schermata Home.
 */
export type PushSupport = 'ok' | 'wrong-address' | 'unsupported';

export function pushSupport(): PushSupport {
	if (BASE_PATH || !window.isSecureContext) return 'wrong-address';
	return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window ? 'ok' : 'unsupported';
}

async function currentSubscription(): Promise<PushSubscription | null> {
	const registration = await navigator.serviceWorker.getRegistration();
	return (await registration?.pushManager.getSubscription()) ?? null;
}

/** Le preferenze di questo dispositivo, o null se le notifiche sono spente. */
export async function getPushPrefs(): Promise<PushPrefs | null> {
	const subscription = await currentSubscription();
	if (!subscription || Notification.permission !== 'granted') return null;
	return (await api.pushStatus(subscription.endpoint)).prefs;
}

/** Da chiamare da un tocco: il browser chiede il permesso solo così. null = rifiutato. */
export async function enablePush(info: PushInfo, prefs: PushPrefs): Promise<PushPrefs | null> {
	if ((await Notification.requestPermission()) !== 'granted') return null;
	await navigator.serviceWorker.register('./sw.js');
	const registration = await navigator.serviceWorker.ready;
	// Una vecchia iscrizione può essere legata a chiavi del server che non esistono più.
	await (await registration.pushManager.getSubscription())?.unsubscribe();
	const subscription = await registration.pushManager.subscribe({
		userVisibleOnly: true,
		applicationServerKey: info.publicKey,
	});
	return (await api.savePushDevice(subscription.toJSON(), prefs)).prefs;
}

export async function updatePushPrefs(prefs: PushPrefs): Promise<PushPrefs | null> {
	const subscription = await currentSubscription();
	if (!subscription) return null;
	return (await api.savePushDevice(subscription.toJSON(), prefs)).prefs;
}

export async function disablePush(): Promise<void> {
	const subscription = await currentSubscription();
	if (!subscription) return;
	await api.removePushDevice(subscription.endpoint);
	await subscription.unsubscribe();
}

export async function testPush(): Promise<void> {
	const subscription = await currentSubscription();
	if (!subscription) throw new Error('No push subscription');
	await api.testPush(subscription.endpoint);
}

/** La pianta da aprire quando si arriva da una notifica, ad app chiusa o già aperta. */
export function onOpenPlant(callback: (plantId: string) => void): () => void {
	const match = window.location.hash.match(/^#plant=(.+)$/);
	if (match) {
		window.history.replaceState(null, '', window.location.pathname + window.location.search);
		callback(decodeURIComponent(match[1]));
	}
	if (!('serviceWorker' in navigator)) return () => {};
	const handler = (event: MessageEvent) => {
		if (event.data?.type === 'open-plant') callback(event.data.plantId);
	};
	navigator.serviceWorker.addEventListener('message', handler);
	navigator.serviceWorker.startMessages();
	return () => navigator.serviceWorker.removeEventListener('message', handler);
}
