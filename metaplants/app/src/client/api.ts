import type { ActionType, Plant, PlantAction, PlantActionOptions, PlantActionPatch, HealthIssue, ProductUsage, PlantReadings, HaEntityList, SensorSample, AssistantState } from '../shared/types';
import { BASE_PATH } from './basePath';
import { prepareImageForUpload } from './imageResize';

const BASE = `${BASE_PATH}/api`;

async function request<T>(url: string, options?: RequestInit): Promise<T> {
	const headers: Record<string, string> = { ...(options?.headers as Record<string, string>) };
	// Only declare a JSON content-type when we actually send a body,
	// otherwise Fastify rejects empty-body requests (e.g. DELETE).
	if (options?.body != null) headers['Content-Type'] = 'application/json';
	const res = await fetch(`${BASE}${url}`, {
		...options,
		headers,
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return res.json();
}

export const api = {
	getPlants: () => request<Plant[]>('/plants'),
	getPlant: (id: string) => request<Plant>(`/plants/${encodeURIComponent(id)}`),
	createPlant: (data: Omit<Plant, 'id' | 'createdAt'>) =>
		request<Plant>('/plants', { method: 'POST', body: JSON.stringify(data) }),
	updatePlant: (id: string, data: Partial<Plant>) =>
		request<Plant>(`/plants/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
	deletePlant: (id: string) =>
		request<{ success: boolean }>(`/plants/${encodeURIComponent(id)}`, { method: 'DELETE' }),
	logAction: (plantId: string, type: ActionType, options?: PlantActionOptions) =>
		request<PlantAction>(`/plants/${encodeURIComponent(plantId)}/actions`, {
			method: 'POST',
			body: JSON.stringify({ type, ...options }),
		}),
	getActions: (plantId: string) =>
		request<PlantAction[]>(`/plants/${encodeURIComponent(plantId)}/actions`),
	getAllActions: () => request<PlantAction[]>('/actions'),
	updateAction: (actionId: string, patch: PlantActionPatch) =>
		request<PlantAction>(`/actions/${encodeURIComponent(actionId)}`, { method: 'PUT', body: JSON.stringify(patch) }),
	deleteAction: (actionId: string) =>
		request<{ success: boolean }>(`/actions/${encodeURIComponent(actionId)}`, { method: 'DELETE' }),
	addHealthIssue: (plantId: string, data: { type: string; name: string; detectedDate: string; notes?: string; imageUrl?: string }) =>
		request<HealthIssue>(`/plants/${encodeURIComponent(plantId)}/health`, {
			method: 'POST',
			body: JSON.stringify(data),
		}),
	resolveHealthIssue: (plantId: string, issueId: string, treatment?: string) =>
		request<HealthIssue>(`/plants/${encodeURIComponent(plantId)}/health/${encodeURIComponent(issueId)}/resolve`, {
			method: 'PUT',
			body: JSON.stringify({ treatment }),
		}),
	addProductUsage: (plantId: string, data: { productName: string; date: string; reason?: string; notes?: string }) =>
		request<ProductUsage>(`/plants/${encodeURIComponent(plantId)}/products`, {
			method: 'POST',
			body: JSON.stringify(data),
		}),
	uploadImage: async (file: File): Promise<string> => {
		// Ridimensiona nel telefono: l'upload parte già leggero e la foto servita
		// alle schede non è più l'originale da diversi megabyte.
		const prepared = await prepareImageForUpload(file);
		const form = new FormData();
		form.append('file', prepared);
		const res = await fetch(`${BASE}/upload`, { method: 'POST', body: form });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const data = (await res.json()) as { url: string };
		return data.url;
	},
	syncMqtt: () => request<{ success: boolean }>('/mqtt/sync', { method: 'POST' }),
	
	getReadings: () => request<Record<string, PlantReadings>>('/readings'),
	getHaEntities: (refresh = false) =>
		request<HaEntityList>(`/ha/entities${refresh ? '?refresh=1' : ''}`),
	// Storico letture per il grafico: richiesto solo quando il grafico viene aperto,
	// altrimenti sarebbe una richiesta per scheda ad ogni caricamento.
	getHistory: (plantId: string, days = 14, series: 'soil' | 'temp' | 'hum' = 'soil') =>
		request<{ series: string; from: number; samples: SensorSample[] }>(
			`/plants/${encodeURIComponent(plantId)}/history?days=${days}&series=${series}`,
		),
	getAssistant: () => request<AssistantState>('/assistant'),
	runAssistant: () => request<AssistantState>('/assistant/run', { method: 'POST' }),
	answerAssistantCard: (id: string, answer: string) =>
		request<AssistantState>(`/assistant/cards/${encodeURIComponent(id)}/answer`, { method: 'POST', body: JSON.stringify({ answer }) }),
	assistantCardAction: (id: string, verb: 'apply' | 'undo' | 'dismiss') =>
		request<AssistantState>(`/assistant/cards/${encodeURIComponent(id)}/${verb}`, { method: 'POST' }),
	updateAssistantMemo: (id: string, text: string) =>
		request<AssistantState>(`/assistant/memos/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ text }) }),
	deleteAssistantMemo: (id: string) =>
		request<AssistantState>(`/assistant/memos/${encodeURIComponent(id)}`, { method: 'DELETE' }),
	acknowledgeSoilJump: (plantId: string) =>
		request<{ success: boolean }>(`/plants/${encodeURIComponent(plantId)}/ack-soil-jump`, { method: 'POST' }),
};
