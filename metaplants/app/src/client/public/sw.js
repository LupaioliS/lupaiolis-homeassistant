// Solo notifiche. Nessun gestore "fetch" di proposito: niente cache, quindi mai un
// client vecchio contro un server aggiornato.

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('push', (event) => {
	const message = event.data.json();
	event.waitUntil(
		self.registration.showNotification(message.title, {
			body: message.body,
			tag: message.tag,
			renotify: true,
			icon: 'icon-192.png',
			badge: 'badge-96.png',
			data: { plantId: message.plantId },
		}),
	);
});

self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	event.waitUntil(openApp(event.notification.data?.plantId));
});

async function openApp(plantId) {
	const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
	const open = windows.find((client) => client.url.startsWith(self.registration.scope));
	if (!open) return self.clients.openWindow(plantId ? `./#plant=${encodeURIComponent(plantId)}` : './');
	if (plantId) open.postMessage({ type: 'open-plant', plantId });
	return open.focus();
}
