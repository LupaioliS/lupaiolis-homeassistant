import { useCallback, useEffect, useRef, useState } from 'react';

export type PhoneTab = 'today' | 'plants' | 'assistant' | 'more';

export interface PhoneNav {
	tab: PhoneTab;
	/** Lo storico, aperto da "Altro". */
	history?: boolean;
	/** La pianta aperta nel pannello. */
	plantId?: string;
}

const STATE_KEY = 'metaplantsNav';
const HOME: PhoneNav = { tab: 'today' };
// Se il browser non risponde a history.go, dopo tanto si torna ad accettare tocchi.
const BACK_TIMEOUT_MS = 1000;

const depth = (nav: PhoneNav) => Number(nav.tab !== 'today') + Number(nav.history === true) + Number(nav.plantId != null);
const read = (): PhoneNav => (window.history.state?.[STATE_KEY] as PhoneNav | undefined) ?? HOME;
const wrap = (nav: PhoneNav) => ({ ...window.history.state, [STATE_KEY]: nav });

/**
 * Dove si è nell'app, tenuto nella cronologia del browser: il gesto "indietro" del
 * telefono chiude il pannello, poi torna a "Oggi", e solo da lì esce dall'app.
 *
 * Ogni livello è una voce della cronologia. Salendo se ne aggiunge una, a parità si
 * sostituisce, scendendo si torna indietro davvero: così non restano voci vecchie da
 * attraversare prima di uscire.
 */
export function usePhoneNav(): [PhoneNav, (next: PhoneNav) => void] {
	const [nav, setNav] = useState<PhoneNav>(read);
	const current = useRef(nav);
	// La destinazione mentre si aspetta che history.go arrivi (è asincrono).
	const pending = useRef<PhoneNav | null>(null);

	const show = useCallback((next: PhoneNav) => {
		current.current = next;
		setNav(next);
	}, []);

	const settle = useCallback(() => {
		const target = pending.current;
		pending.current = null;
		if (target) window.history.replaceState(wrap(target), '');
	}, []);

	useEffect(() => {
		const onPopState = () => {
			if (pending.current) settle();
			else show(read());
		};
		// Lo scorrimento lo gestisce PhoneApp: quello del browser arriverebbe dopo.
		const previous = window.history.scrollRestoration;
		window.history.scrollRestoration = 'manual';
		window.addEventListener('popstate', onPopState);
		return () => {
			window.history.scrollRestoration = previous;
			window.removeEventListener('popstate', onPopState);
		};
	}, [settle, show]);

	const go = useCallback((next: PhoneNav) => {
		if (pending.current) {
			// Si sta già tornando indietro: conta l'ultima destinazione, se è allo stesso livello.
			if (depth(pending.current) !== depth(next)) return;
			pending.current = next;
			show(next);
			return;
		}
		const steps = depth(next) - depth(current.current);
		if (steps > 0) window.history.pushState(wrap(next), '');
		else if (steps === 0) window.history.replaceState(wrap(next), '');
		else {
			pending.current = next;
			window.history.go(steps);
			window.setTimeout(() => {
				if (pending.current === next) settle();
			}, BACK_TIMEOUT_MS);
		}
		show(next);
	}, [settle, show]);

	return [nav, go];
}
