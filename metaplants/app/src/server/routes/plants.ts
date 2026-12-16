import type { FastifyPluginAsync } from 'fastify';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import type { SeasonalSchedule, PlantSensors, WaterSource, WaterAmount, SoilFeel, PlantAction, PlantActionPatch, PlantActionOptions } from '../../shared/types';
import { DAY_MS, getCurrentSeason, getIntervalForSeason } from '../../shared/schedule';
import { store, UPLOADS_DIR, ensureUploadsDir, normalizeDate } from '../store';
import { seasonChosen } from '../seasonStart';
import { publishPlant, publishAllPlants, removePlant, republishPlant } from '../mqtt';
import { broadcast } from '../events';
import { getAllReadings, getReadings, refreshPlantReadings, refreshPrediction } from '../sensors';
import { listSensorEntities } from '../homeassistant';
import { dropPlantHistory, getSamples, type SeriesKey } from '../history';

const SERIES_KEYS: SeriesKey[] = ['soil', 'temp', 'hum'];
const WATER_SOURCES: WaterSource[] = ['manual', 'rain', 'irrigation'];
const ACTION_TYPES: PlantAction['type'][] = ['water', 'fertilize', 'repot', 'prune', 'check'];
const WATER_AMOUNTS: WaterAmount[] = ['little', 'normal', 'lots'];
const SOIL_FEELS: SoilFeel[] = ['moist', 'wet'];

/**
 * Ciò che va rifatto quando lo storico azioni cambia, da qualunque strada arrivi:
 * pulsante sulla scheda, MQTT o riga corretta a mano dalla tabella.
 */
// Campi dei sensori che scrive solo il server. Il form li rimandava indietro dalla
// copia che aveva aperto: salvare la pianta mentre arrivava una domanda "hai
// innaffiato?" la cancellava, salvarla dopo una risposta data altrove la riapriva.
const SERVER_OWNED_SENSOR_FIELDS = ['lastSoilHumidity', 'soilJumpPendingAck', 'lastSoilJumpAt', 'soilJumpRiseAt'] as const;

function mergeServerOwnedSensors(incoming: PlantSensors, current: PlantSensors | undefined): PlantSensors {
	const merged: PlantSensors = { ...incoming };
	for (const key of SERVER_OWNED_SENSOR_FIELDS) delete merged[key];
	// Con un altro sensore del terreno (o nessuno) lo stato del vecchio non vale più.
	if (!current || !incoming.soilHumidity || incoming.soilHumidity !== current.soilHumidity) return merged;
	for (const key of SERVER_OWNED_SENSOR_FIELDS) {
		if (current[key] !== undefined) (merged as Record<string, unknown>)[key] = current[key];
	}
	return merged;
}

function publishActionChange(plantId: string, type: PlantAction['type']) {
	const plant = store.getPlant(plantId);
	if (!plant) return;
	publishPlant(plant);
	broadcast({ type: 'plant-updated', plant });
	broadcast({ type: 'actions-changed', plantId });
	// Un'irrigazione sposta sia il ciclo medio che il punto di partenza della curva:
	// la stima va rifatta subito, non al prossimo poll.
	if (type === 'water') refreshPrediction(plant);
}

const ALLOWED_IMAGE_EXT: Record<string, string> = {
	'image/jpeg': '.jpg',
	'image/png': '.png',
	'image/webp': '.webp',
	'image/gif': '.gif',
};

export const plantRoutes: FastifyPluginAsync = async (fastify) => {
	// Upload an image, returns its public URL
	fastify.post('/upload', async (request, reply) => {
		const file = await request.file();
		if (!file) return reply.status(400).send({ error: 'No file uploaded' });
		const ext = ALLOWED_IMAGE_EXT[file.mimetype];
		if (!ext) return reply.status(415).send({ error: 'Unsupported image type' });
		ensureUploadsDir();
		const filename = `${randomUUID()}${ext}`;
		const dest = path.join(UPLOADS_DIR, filename);
		await pipeline(file.file, fs.createWriteStream(dest));
		if (file.file.truncated) {
			fs.unlinkSync(dest);
			return reply.status(413).send({ error: 'File too large' });
		}
		return { url: `uploads/${filename}` };
	});

	// Get all plants
	fastify.get('/plants', async () => {
		return store.getPlants();
	});

	// Get single plant
	fastify.get<{ Params: { id: string } }>('/plants/:id', async (request, reply) => {
		const plant = store.getPlant(request.params.id);
		if (!plant) return reply.status(404).send({ error: 'Plant not found' });
		return plant;
	});

	// Create plant
	fastify.post<{ 
		Body: {
			name: string;
			nickname?: string;
			species: string;
			location: string; 
			wateringSchedule?: SeasonalSchedule; 
			fertilizingSchedule?: SeasonalSchedule; 
			wateringIntervalDays?: number; 
			fertilizingIntervalDays?: number; 
			imageUrl?: string; 
			purchaseDate?: string; 
			lastRepotted?: string; 
			lastPruned?: string; 
			recommendedFertilizer?: string; 
			notes?: string;
			sensors?: PlantSensors;
		} 
	}>('/plants', async (request) => {
		const {
			name,
			nickname,
			species,
			location,
			wateringSchedule,
			fertilizingSchedule,
			wateringIntervalDays,
			fertilizingIntervalDays,
			imageUrl,
			purchaseDate,
			lastRepotted,
			lastPruned,
			recommendedFertilizer,
			notes,
			sensors
		} = request.body;

		const season = getCurrentSeason();
		const computedWateringInterval = getIntervalForSeason(wateringSchedule, season, wateringIntervalDays ?? 3);
		const computedFertilizingInterval = getIntervalForSeason(fertilizingSchedule, season, fertilizingIntervalDays ?? 14);

		const plant = store.createPlant({
			name,
			nickname,
			species,
			location,
			wateringSchedule,
			fertilizingSchedule,
			wateringIntervalDays: computedWateringInterval,
			fertilizingIntervalDays: computedFertilizingInterval,
			imageUrl,
			purchaseDate,
			lastRepotted,
			lastPruned,
			recommendedFertilizer,
			notes,
			sensors,
			// I numeri scritti nel form li ha scelti qualcuno, anche se sono quelli proposti.
			seasonStart: seasonChosen(),
		});
		publishPlant(plant);
		broadcast({ type: 'plant-created', plant });
		void refreshPlantReadings(plant);
		return plant;
	});

	// Update plant
	fastify.put<{ 
		Params: { 
			id: string 
		}; 
		Body: Partial<{
			name: string;
			nickname: string;
			species: string;
			location: string; 
			wateringSchedule: SeasonalSchedule; 
			fertilizingSchedule: SeasonalSchedule; 
			wateringIntervalDays: number; 
			fertilizingIntervalDays: number; 
			imageUrl: string; 
			purchaseDate: string; 
			lastRepotted: string; 
			lastPruned: string; 
			recommendedFertilizer: string; 
			notes: string;
			sensors: PlantSensors;
		}> 
	}>('/plants/:id', async (request, reply) => {
		const season = getCurrentSeason();
		const body = { ...request.body };
		if (body.wateringSchedule) {
			body.wateringIntervalDays = getIntervalForSeason(body.wateringSchedule, season, body.wateringIntervalDays ?? 3);
		}
		if (body.fertilizingSchedule) {
			body.fertilizingIntervalDays = getIntervalForSeason(body.fertilizingSchedule, season, body.fertilizingIntervalDays ?? 14);
		}

		// Intervallo di questa stagione cambiato a mano: il controllo di inizio stagione non lo tocca più.
		const before = store.getPlant(request.params.id)?.wateringSchedule?.[season];
		const chosen = body.wateringSchedule && body.wateringSchedule[season] !== before ? { seasonStart: seasonChosen() } : {};

		if (body.sensors) {
			body.sensors = mergeServerOwnedSensors(body.sensors, store.getPlant(request.params.id)?.sensors);
		}

		const plant = store.updatePlant(request.params.id, { ...body, ...chosen });
		if (!plant) return reply.status(404).send({ error: 'Plant not found' });
		republishPlant(plant);
		broadcast({ type: 'plant-updated', plant });
		void refreshPlantReadings(plant);
		return plant;
	});

	// Delete plant
	fastify.delete<{ Params: { id: string } }>('/plants/:id', async (request, reply) => {
		const deleted = store.deletePlant(request.params.id);
		if (!deleted) return reply.status(404).send({ error: 'Plant not found' });
		removePlant(deleted);
		dropPlantHistory(deleted.id);
		broadcast({ type: 'plant-deleted', plantId: deleted.id });
		return { success: true };
	});

	// Log action (water/fertilize/repot/prune/check)
	fastify.post<{ Params: { id: string }; Body: PlantActionOptions & { type: PlantAction['type'] } }>('/plants/:id/actions', async (request, reply) => {
		const { type, notes, amount, amountMl, amountGrams, potSizeCm, source, soil, date } = request.body;
		if (!ACTION_TYPES.includes(type)) return reply.status(400).send({ error: 'Unknown action type' });
		// Una prova del dito senza esito non dice niente, e rimanderebbe il controllo a caso.
		if (type === 'check' && (!soil || !SOIL_FEELS.includes(soil))) return reply.status(400).send({ error: 'Unknown soil feel' });
		const safeAmount = amount && WATER_AMOUNTS.includes(amount) ? amount : undefined;
		// Una provenienza sconosciuta viene ignorata invece di finire nello storico:
		// vale come 'manual', che è il valore implicito di tutto ciò che è già salvato.
		const safeSource = source && WATER_SOURCES.includes(source) ? source : undefined;
		// Registrare a posteriori è consentito, inventare una data no: la calibrazione
		// cerca la risalita del terreno attorno a questo istante.
		if (date != null && normalizeDate(date) == null) return reply.status(400).send({ error: 'Invalid date' });
		const action = store.addAction(request.params.id, type, { notes, amount: safeAmount, amountMl, amountGrams, potSizeCm, source: safeSource, soil, date });
		if (!action) return reply.status(404).send({ error: 'Plant not found' });
		publishActionChange(action.plantId, action.type);
		return action;
	});

	// Correzione di una riga dello storico. Serve perché quello che il modello impara
	// dipende dall'ora esatta dell'irrigazione, e dentro il container i JSON non si toccano.
	fastify.put<{ Params: { actionId: string }; Body: PlantActionPatch }>('/actions/:actionId', async (request, reply) => {
		const { date, notes, amount, amountMl, amountGrams, potSizeCm, source, soil } = request.body ?? {};
		if (date != null && normalizeDate(date) == null) return reply.status(400).send({ error: 'Invalid date' });
		if (source != null && !WATER_SOURCES.includes(source)) return reply.status(400).send({ error: 'Unknown water source' });
		if (amount != null && !WATER_AMOUNTS.includes(amount)) return reply.status(400).send({ error: 'Unknown water amount' });
		if (soil != null && !SOIL_FEELS.includes(soil)) return reply.status(400).send({ error: 'Unknown soil feel' });
		const action = store.updateAction(request.params.actionId, { date, notes, amount, amountMl, amountGrams, potSizeCm, source, soil });
		if (!action) return reply.status(404).send({ error: 'Action not found' });
		publishActionChange(action.plantId, action.type);
		return action;
	});

	fastify.delete<{ Params: { actionId: string } }>('/actions/:actionId', async (request, reply) => {
		const removed = store.deleteAction(request.params.actionId);
		if (!removed) return reply.status(404).send({ error: 'Action not found' });
		publishActionChange(removed.plantId, removed.type);
		return { success: true };
	});

	// Get actions for a plant
	fastify.get<{ Params: { id: string } }>('/plants/:id/actions', async (request) => {
		return store.getActions(request.params.id);
	});

	// Tutte le azioni in una richiesta sola: il client ne ha bisogno per ogni scheda
	// e su rete mobile N richieste separate si sentono tutte.
	fastify.get('/actions', async () => store.getAllActions());

	// Add health issue
	fastify.post<{ Params: { id: string }; Body: { type: 'pest' | 'disease' | 'fungus'; name: string; detectedDate: string; notes?: string; imageUrl?: string } }>('/plants/:id/health', async (request, reply) => {
		const { type, name, detectedDate, notes, imageUrl } = request.body;
		const issue = store.addHealthIssue(request.params.id, { type, name: name as any, detectedDate, notes, imageUrl });
		if (!issue) return reply.status(404).send({ error: 'Plant not found' });
		const plant = store.getPlant(request.params.id);
		if (plant) {
			publishPlant(plant);
			broadcast({ type: 'plant-updated', plant });
		}
		return issue;
	});

	// Resolve health issue
	fastify.put<{ Params: { id: string; issueId: string }; Body: { treatment?: string } }>('/plants/:id/health/:issueId/resolve', async (request, reply) => {
		const issue = store.resolveHealthIssue(request.params.id, request.params.issueId, request.body.treatment);
		if (!issue) return reply.status(404).send({ error: 'Issue not found' });
		const plant = store.getPlant(request.params.id);
		if (plant) {
			publishPlant(plant);
			broadcast({ type: 'plant-updated', plant });
		}
		return issue;
	});

	// Add product usage
	fastify.post<{ Params: { id: string }; Body: { productName: string; date: string; reason?: string; notes?: string } }>('/plants/:id/products', async (request, reply) => {
		const { productName, date, reason, notes } = request.body;
		const usage = store.addProductUsage(request.params.id, { productName, date, reason, notes });
		if (!usage) return reply.status(404).send({ error: 'Plant not found' });
		const plant = store.getPlant(request.params.id);
		if (plant) broadcast({ type: 'plant-updated', plant });
		return usage;
	});

	// Force republish all plants to MQTT
	fastify.post('/mqtt/sync', async () => {
		publishAllPlants(store.getPlants());
		return { success: true };
	});

	fastify.get('/readings', async () => getAllReadings());

	// Storico letture di una pianta, per il grafico sulla scheda. Finora la curva
	// esisteva solo lato server (history.ts): il client vedeva un numero e doveva
	// fidarsi. Si carica solo quando il grafico viene aperto, non ad ogni scheda.
	fastify.get<{ Params: { id: string }; Querystring: { days?: string; series?: string } }>(
		'/plants/:id/history',
		async (request, reply) => {
			const plant = store.getPlant(request.params.id);
			if (!plant) return reply.status(404).send({ error: 'Plant not found' });

			const series = (request.query.series ?? 'soil') as SeriesKey;
			if (!SERIES_KEYS.includes(series)) return reply.status(400).send({ error: 'Unknown series' });

			const requested = Number(request.query.days);
			const days = Math.min(30, Math.max(1, Number.isFinite(requested) ? requested : 14));
			const from = Date.now() - days * DAY_MS;
			return { series, from, samples: getSamples(plant.id, series, from) };
		},
	);

	// Entità di Home Assistant proponibili come sensori (etichetta "metaplants",
	// con fallback su tutti i sensori compatibili se l'etichetta non esiste).
	fastify.get<{ Querystring: { refresh?: string } }>('/ha/entities', async (request) => {
		return listSensorEntities(request.query.refresh === '1');
	});

	// Acknowledge a pending soil-jump prompt (user confirmed or skipped)
	fastify.post<{ Params: { id: string } }>('/plants/:id/ack-soil-jump', async (request, reply) => {
		const plant = store.getPlant(request.params.id);
		if (!plant) return reply.status(404).send({ error: 'Plant not found' });
		if (!plant.sensors) return reply.status(400).send({ error: 'No sensors configured' });
		// Re-baseline lastSoilHumidity to the current reading e fa ripartire da adesso
		// il periodo di calma: il terreno resta bagnato per ore anche quando l'utente
		// risponde "no", e senza questo verrebbe segnalato lo stesso salto ad ogni poll.
		const currentSoil = getReadings(plant.id)?.soilHumidity;
		const updated = store.updatePlant(plant.id, {
			sensors: {
				...plant.sensors,
				soilJumpPendingAck: false,
				lastSoilJumpAt: new Date().toISOString(),
				...(currentSoil != null ? { lastSoilHumidity: currentSoil } : {}),
			},
		});
		if (!updated) return reply.status(404).send({ error: 'Plant not found' });
		broadcast({ type: 'plant-updated', plant: updated });
		return { success: true };
	});
};
