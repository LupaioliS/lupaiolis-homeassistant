import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import type { AssistantState, Plant, PlantAction, PlantReadings, Season, SoilFeel, WaterAmount, WaterSource } from '../../shared/types';
import { assessWater } from '../../shared/waterStatus';
import type { AttentionPrefs } from '../attentionPrefs';
import { amountHint, isDoneToday, lastActionValue } from '../careStatus';
import { t } from '../i18n';
import { usePhoneNav, type PhoneTab } from '../phoneNav';
import { seasonEmoji } from '../season';
import { adviseAmount } from '../waterAmount';
import { ActionDialog } from './ActionDialog';
import { ActionHistory } from './ActionHistory';
import { AssistantPanel } from './AssistantPanel';
import { AttentionSettingsFields } from './AttentionSettings';
import { BottomSheet } from './BottomSheet';
import { FingerTestDialog } from './FingerTest';
import type { PlantNeeds } from './PlantNavigator';
import { PlantRow, type RowAction } from './PlantRow';

interface PhoneAppProps {
	plants: Plant[];
	/** Le stesse piante, filtrate e ordinate come chiedono i controlli. */
	listedPlants: Plant[];
	/** Cerca e ordina, condivisi con la pagina da computer. */
	controls: { search: ReactNode; sort: ReactNode };
	needs: Record<string, PlantNeeds>;
	readings: Record<string, PlantReadings>;
	actionsByPlant: Record<string, PlantAction[]>;
	season: Season;
	assistant: AssistantState | null;
	onAssistantChange: (state: AssistantState) => void;
	attentionPrefs: AttentionPrefs;
	onAttentionPrefsChange: (prefs: AttentionPrefs) => void;
	/** Pianta chiesta toccando una notifica. */
	requested: { plantId: string } | null;
	renderCard: (plant: Plant, sheet: { expand: () => void }) => ReactNode;
	onWater: (plantId: string, amount: WaterAmount | undefined, source?: WaterSource) => void | Promise<void>;
	onFertilize: (plantId: string, amountGrams: number) => void | Promise<void>;
	onCheck: (plant: Plant, soil: SoilFeel) => void;
	onAdd: () => void;
	onHistoryChanged: () => void;
}

// In fondo a "Oggi": già innaffiate, ma il sensore non se n'è ancora accorto.
const DONE_GROUP = 9;

/** L'app sul telefono: una barra in basso, righe compatte e la scheda in un pannello. */
export function PhoneApp(props: PhoneAppProps) {
	const { plants, needs, readings, actionsByPlant, season, assistant, requested } = props;
	const [nav, go] = usePhoneNav();
	const [dialog, setDialog] = useState<{ action: RowAction; plantId: string } | null>(null);

	const openPlant = (plantId: string) => go({ ...nav, plantId });
	const closePlant = () => go({ ...nav, plantId: undefined });

	const hasPlants = plants.length > 0;
	// Solo quando arriva una richiesta nuova: `nav` cambia anche dopo.
	useEffect(() => {
		if (requested && hasPlants) openPlant(requested.plantId);
	}, [requested, hasPlants]);

	const openedPlant = nav.plantId ? plants.find((p) => p.id === nav.plantId) : undefined;
	// Eliminata, qui o da un altro dispositivo.
	const missing = nav.plantId != null && hasPlants && !openedPlant;
	useEffect(() => {
		if (missing) closePlant();
	}, [missing]);

	const hasAssistant = assistant?.enabled === true;
	// L'assistente può essere stato spento mentre la cronologia puntava ancora lì.
	const tab: PhoneTab = nav.tab === 'assistant' && !hasAssistant ? 'today' : nav.tab;
	useLayoutEffect(() => { window.scrollTo(0, 0); }, [tab, nav.history]);

	const rank = (plant: Plant): [group: number, order: number] => {
		const { needsWater, activeIssueCount } = needs[plant.id];
		if (!needsWater) return activeIssueCount > 0 ? [2, 0] : [3, 0];
		if (isDoneToday(plant.lastWatered)) return [DONE_GROUP, 0];
		const water = assessWater(plant, readings[plant.id], season);
		// Il secco misurato viene prima di quello dedotto dal calendario.
		return water.soilNeedsWater ? [0, water.soil.normalized ?? 0] : [1, water.due.dueAt ?? 0];
	};
	const todayPlants = plants
		.filter((p) => needs[p.id].needsWater || needs[p.id].needsFertilize || needs[p.id].activeIssueCount > 0)
		.map((plant) => ({ plant, rank: rank(plant) }))
		.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.plant.name.localeCompare(b.plant.name));
	const todoCount = todayPlants.filter(({ rank: [group] }) => group !== DONE_GROUP).length;

	const openCards = hasAssistant ? assistant.cards.filter((c) => c.status === 'open') : [];
	const plan = openCards.find((c) => c.kind === 'reminder' && !c.plantId);

	const row = (plant: Plant, today: boolean) => (
		<PlantRow
			key={plant.id}
			plant={plant}
			readings={readings[plant.id]}
			needs={needs[plant.id]}
			season={season}
			today={today}
			onOpen={() => openPlant(plant.id)}
			onAction={(action) => setDialog({ action, plantId: plant.id })}
		/>
	);

	const dialogPlant = dialog && plants.find((p) => p.id === dialog.plantId);
	const dialogActions = dialog ? actionsByPlant[dialog.plantId] ?? [] : [];
	const advice = adviseAmount(dialogActions, dialog ? readings[dialog.plantId]?.prediction : null, dialogPlant?.lastWatered);

	const tabs: { id: PhoneTab; emoji: string; badge?: number }[] = [
		{ id: 'today', emoji: '📅', badge: todoCount },
		{ id: 'plants', emoji: '🪴' },
		...(hasAssistant ? [{ id: 'assistant' as const, emoji: '🤖', badge: openCards.length }] : []),
		{ id: 'more', emoji: '☰' },
	];

	return (
		<div className="app phone-app">
			{tab === 'today' && (
				<>
					<div className="phone-head">
						<h1>{t('phone.today')}</h1>
						<span className="phone-season">{seasonEmoji[season]} {t(`seasons.${season}`)}</span>
					</div>
					{openCards.length > 0 && (
						<button type="button" className="phone-plan" onClick={() => go({ tab: 'assistant' })}>
							<span className="phone-plan-emoji">🤖</span>
							<span className="phone-plan-text">
								<strong>{plan ? plan.title : t('assistant.title')}</strong>
								<span>
									{plan
										? plan.body
										: t(openCards.length === 1 ? 'phone.openCard' : 'phone.openCards').replace('{count}', String(openCards.length))}
								</span>
							</span>
							<span aria-hidden="true">›</span>
						</button>
					)}
					{todayPlants.length > 0 ? (
						<ul className="plant-rows">{todayPlants.map(({ plant }) => row(plant, true))}</ul>
					) : hasPlants && (
						<div className="empty-state">
							<div style={{ fontSize: '3rem' }}>🌿</div>
							<p>{t('phone.allGood')}</p>
						</div>
					)}
				</>
			)}

			{tab === 'plants' && (
				<>
					<div className="phone-head">
						<h1>{t('phone.plants')}</h1>
						{hasPlants && props.controls.sort}
					</div>
					{hasPlants && <div className="phone-search">{props.controls.search}</div>}
					{props.listedPlants.length > 0 ? (
						<ul className="plant-rows">{props.listedPlants.map((plant) => row(plant, false))}</ul>
					) : (
						<div className="empty-state">
							<div style={{ fontSize: '3rem' }}>{hasPlants ? '🔍' : '🌿'}</div>
							<p>{t(hasPlants ? 'app.noResults' : 'app.empty')}</p>
						</div>
					)}
				</>
			)}

			{tab === 'assistant' && assistant && (
				<AssistantPanel state={assistant} plants={plants} onChange={props.onAssistantChange} onSelectPlant={openPlant} />
			)}

			{tab === 'more' && (nav.history ? (
				<>
					<div className="phone-head">
						<button type="button" className="phone-back" aria-label={t('phone.back')} onClick={() => go({ tab: 'more' })}>‹</button>
						<h1>{t('history.title')}</h1>
					</div>
					<ActionHistory plants={plants} phone onBack={() => go({ tab: 'more' })} onChanged={props.onHistoryChanged} />
				</>
			) : (
				<>
					<div className="phone-head"><h1>{t('phone.more')}</h1></div>
					<div className="phone-menu">
						<button type="button" onClick={() => go({ tab: 'more', history: true })}>
							<span>📋 {t('history.title')}</span><span aria-hidden="true">›</span>
						</button>
						<button type="button" onClick={props.onAdd}>
							<span>🌱 {t('phone.addPlant')}</span><span aria-hidden="true">›</span>
						</button>
					</div>
					<div className="phone-settings">
						<AttentionSettingsFields
							title={t('phone.attentionTitle')}
							prefs={props.attentionPrefs}
							onChange={props.onAttentionPrefsChange}
						/>
					</div>
				</>
			))}

			<nav className="tabbar" aria-label={t('phone.tabs')}>
				{tabs.map(({ id, emoji, badge }) => (
					<button
						key={id}
						type="button"
						className={tab === id ? 'active' : undefined}
						aria-current={tab === id ? 'page' : undefined}
						onClick={() => {
							// Ritoccare la voce in cui si è già riporta in cima, come nelle altre app.
							if (tab === id && !nav.history) window.scrollTo({ top: 0, behavior: 'smooth' });
							else go({ tab: id });
						}}
					>
						<span className="tabbar-icon">
							{emoji}
							{badge ? <span className="tabbar-badge">{badge}</span> : null}
						</span>
						{t(`phone.${id}`)}
					</button>
				))}
			</nav>

			{openedPlant && (
				<BottomSheet key={openedPlant.id} label={openedPlant.nickname || openedPlant.name} onClose={closePlant}>
					{(sheet) => props.renderCard(openedPlant, sheet)}
				</BottomSheet>
			)}

			{dialogPlant && dialog.action === 'check' && (
				<FingerTestDialog
					plant={dialogPlant}
					onClose={() => setDialog(null)}
					onSelect={(feel) => {
						setDialog(null);
						if (feel === 'dry') void props.onWater(dialogPlant.id, advice.suggested, 'manual');
						else props.onCheck(dialogPlant, feel);
					}}
				/>
			)}
			{dialogPlant && dialog.action !== 'check' && (
				<ActionDialog
					type={dialog.action}
					plant={dialogPlant}
					// Dalla riga si tocca in fretta: il nome dice quale si sta registrando.
					subtitle={dialogPlant.nickname || dialogPlant.name}
					defaultValue={lastActionValue(dialogActions, 'fertilize', 'amountGrams') ?? undefined}
					defaultAmount={advice.suggested}
					amountHint={amountHint(advice)}
					onConfirm={({ value, amount, source }) => {
						setDialog(null);
						if (dialog.action === 'water') void props.onWater(dialogPlant.id, amount, source);
						else void props.onFertilize(dialogPlant.id, value ?? 0);
					}}
					onClose={() => setDialog(null)}
				/>
			)}
		</div>
	);
}
