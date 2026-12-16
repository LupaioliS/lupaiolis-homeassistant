import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '../i18n';

interface BottomSheetProps {
	label: string;
	onClose: () => void;
	children: (controls: { expand: () => void }) => ReactNode;
}

type Snap = 'half' | 'full';

const CLOSE_MS = 220;
/** Oltre questa velocità (px/ms) conta la direzione del gesto, non dove si lascia. */
const FLICK_SPEED = 0.5;
// Le stesse altezze di .sheet-half e .sheet-full in phone.css.
const HALF_RATIO = 0.56;
const FULL_RATIO = 0.92;

/**
 * Pannello che sale dal basso, a metà o a tutta altezza, e si trascina.
 *
 * Si muove cambiando l'altezza e non con `transform`: un antenato trasformato
 * farebbe da riferimento ai `position: fixed` aperti da dentro. I gesti sono
 * ascoltatori nativi perché quelli di React sono passivi e non possono fermare lo
 * scorrimento della pagina.
 */
export function BottomSheet({ label, onClose, children }: BottomSheetProps) {
	const sheetRef = useRef<HTMLDivElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const [snap, setSnap] = useState<Snap>('half');
	const [open, setOpen] = useState(false);
	const closing = useRef(false);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	const close = useCallback(() => {
		if (closing.current) return;
		closing.current = true;
		setOpen(false);
		window.setTimeout(() => {
			// Nel frattempo può averlo già chiuso il tasto indietro.
			if (sheetRef.current) onCloseRef.current();
		}, CLOSE_MS);
	}, []);
	const expand = useCallback(() => setSnap('full'), []);

	useEffect(() => {
		const frame = requestAnimationFrame(() => setOpen(true));
		const previousFocus = document.activeElement as HTMLElement | null;
		sheetRef.current?.focus({ preventScroll: true });
		const overflow = document.body.style.overflow;
		document.body.style.overflow = 'hidden';
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === 'Escape' && !document.querySelector('.modal-overlay')) close();
		};
		document.addEventListener('keydown', onKeyDown);
		return () => {
			cancelAnimationFrame(frame);
			document.body.style.overflow = overflow;
			document.removeEventListener('keydown', onKeyDown);
			previousFocus?.focus?.({ preventScroll: true });
		};
	}, [close]);

	useEffect(() => {
		if (snap === 'half') bodyRef.current?.scrollTo({ top: 0 });
	}, [snap]);

	useEffect(() => {
		const sheet = sheetRef.current;
		const body = bodyRef.current;
		if (!sheet || !body) return;

		let start: { x: number; y: number; height: number } | null = null;
		let mode: 'undecided' | 'drag' | 'scroll' = 'undecided';
		let last = { y: 0, at: 0 };
		let speed = 0;

		const onStart = (e: TouchEvent) => {
			start = null;
			if (e.touches.length !== 1 || (e.target as HTMLElement).closest('input, select, textarea')) return;
			const touch = e.touches[0];
			start = { x: touch.clientX, y: touch.clientY, height: sheet.offsetHeight };
			mode = 'undecided';
			last = { y: touch.clientY, at: e.timeStamp };
			speed = 0;
		};

		const onMove = (e: TouchEvent) => {
			if (!start || mode === 'scroll') return;
			const touch = e.touches[0];
			const dx = touch.clientX - start.x;
			const dy = touch.clientY - start.y;
			if (mode === 'undecided') {
				if (dx === 0 && dy === 0) return;
				// A tutta altezza il contenuto scorre; il pannello si muove solo dalla
				// maniglia, o tirando giù quando il contenuto è già in cima.
				const inBody = body.contains(e.target as Node);
				const canDrag = snap === 'half' || !inBody || (dy > 0 && body.scrollTop <= 0);
				if (Math.abs(dx) > Math.abs(dy) || !canDrag) {
					mode = 'scroll';
					return;
				}
				mode = 'drag';
				sheet.classList.add('is-dragging');
			}
			e.preventDefault();
			const elapsed = e.timeStamp - last.at;
			if (elapsed > 0) speed = (touch.clientY - last.y) / elapsed;
			last = { y: touch.clientY, at: e.timeStamp };
			const height = Math.min(window.innerHeight * FULL_RATIO, Math.max(0, start.height - dy));
			sheet.style.height = `${height}px`;
		};

		const onEnd = (e: TouchEvent) => {
			const dragged = start != null && mode === 'drag';
			const from = start?.height ?? 0;
			start = null;
			if (!dragged) return;
			const height = sheet.offsetHeight;
			const half = window.innerHeight * HALF_RATIO;
			const full = window.innerHeight * FULL_RATIO;
			// Un dito fermo prima di staccarsi non è un lancio.
			const flick = e.type === 'touchcancel' || e.timeStamp - last.at > 100 ? 0 : speed;
			let target: Snap | 'closed';
			if (flick > FLICK_SPEED) target = from > half * 1.2 && height > half * 0.8 ? 'half' : 'closed';
			else if (flick < -FLICK_SPEED) target = 'full';
			else if (height < half * 0.6) target = 'closed';
			else target = height > (half + full) / 2 ? 'full' : 'half';

			sheet.classList.remove('is-dragging');
			// Fissa l'altezza di partenza prima di toglierla, o la transizione non parte.
			void sheet.offsetHeight;
			sheet.style.height = '';
			if (target === 'closed') close();
			else setSnap(target);
		};

		// Con mouse e trackpad (finestra stretta al computer) il pannello a metà non scorre.
		const onWheel = (e: WheelEvent) => {
			if (snap === 'half' && e.deltaY > 0) setSnap('full');
		};
		// Scrivere in un campo ha bisogno di tutto lo spazio che la tastiera lascia.
		const onFocusIn = (e: FocusEvent) => {
			if ((e.target as HTMLElement).matches('input, select, textarea')) setSnap('full');
		};

		sheet.addEventListener('touchstart', onStart, { passive: true });
		sheet.addEventListener('touchmove', onMove, { passive: false });
		sheet.addEventListener('touchend', onEnd);
		sheet.addEventListener('touchcancel', onEnd);
		sheet.addEventListener('wheel', onWheel, { passive: true });
		sheet.addEventListener('focusin', onFocusIn);
		return () => {
			sheet.removeEventListener('touchstart', onStart);
			sheet.removeEventListener('touchmove', onMove);
			sheet.removeEventListener('touchend', onEnd);
			sheet.removeEventListener('touchcancel', onEnd);
			sheet.removeEventListener('wheel', onWheel);
			sheet.removeEventListener('focusin', onFocusIn);
		};
	}, [snap, close]);

	return (
		<>
			<div className={`sheet-backdrop${open ? ' is-open' : ''}`} onClick={close} />
			<div
				ref={sheetRef}
				className={`sheet sheet-${snap}${open ? ' is-open' : ''}`}
				role="dialog"
				aria-modal="true"
				aria-label={label}
				tabIndex={-1}
			>
				<div className="sheet-bar">
					<button
						type="button"
						className="sheet-handle"
						aria-label={t(snap === 'half' ? 'phone.expand' : 'phone.shrink')}
						onClick={() => setSnap((s) => (s === 'half' ? 'full' : 'half'))}
					/>
					<button type="button" className="sheet-close" aria-label={t('settings.close')} onClick={close}>✕</button>
				</div>
				<div className="sheet-body" ref={bodyRef}>{children({ expand })}</div>
			</div>
		</>
	);
}
