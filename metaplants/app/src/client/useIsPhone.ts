import { useSyncExternalStore } from 'react';

// Schermo stretto, oppure un telefono girato in orizzontale (largo ma bassissimo).
const query = window.matchMedia('(max-width: 700px), (max-height: 500px) and (pointer: coarse)');

function subscribe(onChange: () => void): () => void {
	query.addEventListener('change', onChange);
	return () => query.removeEventListener('change', onChange);
}

export function useIsPhone(): boolean {
	return useSyncExternalStore(subscribe, () => query.matches);
}
