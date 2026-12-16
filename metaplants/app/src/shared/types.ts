export type Season = 'spring' | 'summer' | 'autumn' | 'winter';

export type PestType = 'aphids' | 'spider_mites' | 'mealybugs' | 'scale' | 'whiteflies' | 'thrips' | 'fungus_gnats' | 'slugs';
export type DiseaseType = 'powdery_mildew' | 'root_rot' | 'leaf_spot' | 'botrytis' | 'rust' | 'black_spot' | 'downy_mildew';
export type FungusType = 'fusarium' | 'pythium' | 'phytophthora' | 'alternaria' | 'cercospora' | 'anthracnose';

export type HealthIssueType = 'pest' | 'disease' | 'fungus';

export interface HealthIssue {
	id: string;
	type: HealthIssueType;
	name: PestType | DiseaseType | FungusType;
	detectedDate: string;
	resolvedDate?: string;
	treatment?: string;
	notes?: string;
	imageUrl?: string;
}

export interface ProductUsage {
	id: string;
	productName: string;
	date: string;
	reason?: string;
	notes?: string;
}

export interface SeasonalSchedule {
	spring: number;
	summer: number;
	autumn: number;
	winter: number;

}

export interface PlantSensors {
	temperature?: string;       // es "sensor.salotto_temperatura"
	ambientHumidity?: string;   // es "sensor.salotto_umidita" (umidità dell'aria)
	soilHumidity?: string;      // es "sensor.vaso_monstera_umidita_terreno"
	// % sotto la quale il terreno è considerato troppo secco: vince sul programma a tempo.
	soilHumidityThreshold?: number;
	// Ultima lettura persistita del sensore terreno (aggiornata ad ogni poll).
	lastSoilHumidity?: number;
	// Il server ha rilevato un salto improvviso di umidità (probabile irrigazione):
	// il client mostra il prompt e poi chiama ack-soil-jump per azzerare questo flag.
	soilJumpPendingAck?: boolean;
	// Punti percentuali di risalita entro SOIL_JUMP_WINDOW_MS che fanno scattare il
	// rilevamento di un'irrigazione. Opzionale: senza valore vale DEFAULT_RISE_DELTA (shared/soil.ts).
	soilJumpDelta?: number;
	// Ultimo salto rilevato: evita di richiedere conferma due volte per la stessa
	// irrigazione mentre il terreno è ancora bagnato.
	lastSoilJumpAt?: string;
	// Quando il terreno è risalito davvero (l'istante della risalita, non del
	// rilevamento): "sì, ho innaffiato" registra l'acqua a quest'ora, così la
	// calibrazione la ritrova anche se rispondi giorni dopo.
	soilJumpRiseAt?: string;
	// Deprecati: lo storico letture vive in history.db (vedi server/history.ts), che
	// tiene giorni di dati invece di 10 campioni e non riscrive plants.json ad ogni poll.
	// Restano solo per migrare i dati salvati dalle versioni <= 1.9.3.
	temperatureHistory?: number[];
	ambientHumidityHistory?: number[];
	soilHumidityHistory?: number[];
}

/**
 * Un campione dello storico sensori (history.db, vedi server/history.ts).
 * Vive qui perché la scheda ne disegna la curva: il grafico è client, i dati server.
 */
export interface SensorSample {
	/** epoch ms */
	t: number;
	v: number;
	/**
	 * Valore massimo osservato dentro il bucket, presente solo se superiore a `v`.
	 *
	 * Serve perché il picco subito dopo un'irrigazione dura pochi minuti: tenendo
	 * solo l'ultimo valore del bucket (giusto per la curva di asciugatura) il picco
	 * andava perso, e la calibrazione finiva per credere che il terreno "pieno"
	 * fosse molto più asciutto di quanto sia davvero.
	 */
	peak?: number;
	/**
	 * Valore minimo osservato dentro il bucket, presente solo se inferiore a `v`.
	 *
	 * Speculare a `peak`, e per un motivo speculare: il punto SECCO della scala è
	 * l'ultima lettura prima che l'acqua arrivi, e quella lettura cade spesso nello
	 * stesso quarto d'ora della risalita che la segue. Tenendo solo l'ultimo valore
	 * del bucket veniva sovrascritta dallo schizzo post-irrigazione, e il modello
	 * imparava come "secco" un terreno già bagnato.
	 */
	trough?: number;
}

/** Cosa ha visto il sensore attorno a una singola irrigazione registrata. */
export interface CalibrationObservation {
	/** Quando è stata registrata l'irrigazione. */
	at: string;
	/** Minimo grezzo nelle 12h precedenti = "qui era secco". */
	dry: number | null;
	/**
	 * Livello grezzo a cui il terreno si è assestato dopo l'acqua = "qui era pieno"
	 * (dalla 1.15.0; prima era il picco). null finché non si è assestato.
	 */
	wet: number | null;
	/** Picco grezzo subito dopo l'acqua: dura pochi minuti, solo informativo. */
	peak?: number | null;
	/** Acqua data a terreno ancora umido (sopra il 40% della scala): non ha insegnato il punto secco. */
	early?: boolean;
	/** Chi ha dato l'acqua, se registrato: spiega un ciclo fuori scala. */
	source?: WaterSource;
	/** Quanta acqua, se registrato: con `fill` dice se la dose bastava. */
	amount?: WaterAmount;
	/**
	 * Fin dove è arrivato il terreno, sulla scala della pianta (0-100): 100 = al
	 * livello del "pieno" imparato. Assente finché la scala non c'è.
	 */
	fill?: number | null;
}

/**
 * Rimappatura della scala grezza del sensore su quella che conta per la pianta,
 * imparata da come innaffi davvero: se innaffi sempre al 30%, per questa pianta
 * il 30% grezzo è "terra asciutta", cioè lo 0% utile.
 */
export interface SoilCalibration {
	// % grezza a cui l'utente innaffia di solito = 0% di acqua disponibile.
	dryPoint: number;
	// % grezza raggiunta subito dopo l'irrigazione = 100%.
	wetPoint: number;
	// Numero di irrigazioni con dati sensore da cui è stata ricavata.
	// 0 = nessuna irrigazione ancora osservata, la scala parte dalla soglia manuale.
	samples: number;
	// Ultima irrigazione registrata che ha aggiornato la scala. null finché non ce n'è.
	lastCalibratedAt?: string | null;
	// Le singole irrigazioni da cui esce la scala, dalla più vecchia alla più recente.
	// Servono a capire da dove arrivano i due numeri: il punto secco è la MEDIANA di
	// questi minimi, quindi un ciclo con una lettura anomala si vede solo qui.
	observations?: CalibrationObservation[];
}

export type PredictionConfidence = 'low' | 'medium' | 'high';

export interface WateringPrediction {
	// Data stimata della prossima irrigazione.
	nextWateringAt: string;
	// Giorni residui stimati (frazionari).
	daysLeft: number;
	// Velocità di asciugatura stimata, punti percentuali al giorno (> 0).
	dryRatePerDay: number | null;
	calibration: SoilCalibration | null;
	// Lettura corrente riportata sulla scala calibrata (0-100), se disponibile.
	normalizedSoilHumidity: number | null;
	// Media dei giorni fra irrigazioni osservata nella stagione corrente.
	averageCycleDays: number | null;
	/**
	 * Quanti giorni impiega il terreno ad andare dal pieno al livello a cui innaffi,
	 * alla velocità di asciugatura attuale: (bagnato − secco) / velocità.
	 *
	 * È la stessa domanda a cui risponde il programma stagionale, ma misurata sulla
	 * pianta invece che sulle tue abitudini — la media dei divari fra irrigazioni
	 * registra anche le ferie, i giorni saltati e la pioggia. Attenzione: il punto
	 * secco resta imparato da quando innaffi tu, quindi è "quanto ci mette ad
	 * arrivare al livello a cui la porti di solito", non un fabbisogno assoluto.
	 */
	fullCycleDays: number | null;
	// Cicli completi di irrigazione usati per addestrare il modello.
	cycles: number;
	confidence: PredictionConfidence;
	// 'sensor' = curva di asciugatura, 'history' = solo ritmo storico, 'blend' = entrambi.
	source: 'sensor' | 'history' | 'blend';
	/**
	 * La lettura è crollata di colpo dopo l'ultima acqua (sensore urtato o sfilato,
	 * vedi `findDrops`): fino alla prossima acqua la % va presa con le pinze.
	 */
	sensorDrop?: { at: string; from: number; to: number };
}
export interface PlantReadings {
	temperature: number | null;
	ambientHumidity: number | null;
	soilHumidity: number | null;
	updatedAt: string;
	// Stima interna: quando servirà la prossima irrigazione e come leggere la % grezza.
	prediction?: WateringPrediction | null;
	/**
	 * Il punto secco che verrebbe imparato registrando un'irrigazione ADESSO.
	 *
	 * Serve a non dover indovinare: prima di premere "acqua" si vede che numero
	 * finirà nella scala, e soprattutto se ne finirà uno. `null` = quel momento non
	 * insegnerebbe niente (troppi pochi dati prima della risalita), che è una cosa
	 * da sapere prima, non dopo.
	 *
	 * Sta qui e non dentro `prediction` di proposito: la previsione non esiste
	 * finché il modello non ha abbastanza dati, cioè proprio quando questa
	 * informazione serve di più.
	 */
	nextDryPoint?: number | null;
}

/** Un'entità di Home Assistant proposta nella scelta dei sensori. */
export interface HaEntityOption {
	entityId: string;
	name: string;
	deviceClass?: string;
	unit?: string;
	state?: string;
}

export interface HaEntityList {
	// false = nessun token HA (dev senza credenziali): il client resta sull'input libero.
	available: boolean;
	// true = l'elenco arriva dall'etichetta, false = fallback su tutti i sensori compatibili.
	labeled: boolean;
	label: string;
	entities: HaEntityOption[];
}

/**
 * Con che intervallo è partita la stagione (vedi server/seasonStart.ts). `from`,
 * `to` e `basis` ci sono solo se il valore di fabbrica è stato sostituito.
 */
export interface SeasonStart {
	/** Anno d'inizio e stagione, es. "2026-winter": il controllo si fa una volta per stagione. */
	key: string;
	season: Season;
	at: string;
	from?: number;
	to?: number;
	/** measured = ciclo misurato dal sensore, previous = dalla stagione precedente. */
	basis?: 'measured' | 'previous';
}

export interface Plant {
	id: string;
	name: string;
	nickname?: string;
	species: string;
	location: string;
	imageUrl?: string;
	// Deprecated: use wateringSchedule instead.
	wateringIntervalDays?: number;
	// Deprecated: use fertilizingSchedule instead.
	fertilizingIntervalDays?: number;
	lastWatered?: string;
	lastFertilized?: string;
	lastRepotted?: string;
	lastPruned?: string;
	/**
	 * Ultima prova del dito che ha trovato il terreno ancora umido o bagnato, se è
	 * più recente dell'ultima irrigazione. Copia denormalizzata delle azioni `check`
	 * (come lastWatered per `water`), così scheda e MQTT calcolano il rinvio senza
	 * leggere lo storico.
	 */
	lastSoilCheck?: SoilCheck;
	purchaseDate?: string;
	recommendedFertilizer?: string;
	potSizeCm?: number;
	wateringSchedule?: SeasonalSchedule;
	fertilizingSchedule?: SeasonalSchedule;
	seasonStart?: SeasonStart;
	healthIssues?: HealthIssue[];
	productHistory?: ProductUsage[];
	notes?: string;
	createdAt: string;
	//Homeassistant:
	sensors?: PlantSensors;
}

/**
 * Chi ha dato l'acqua. È solo provenienza: la calibrazione tratta le tre allo
 * stesso modo, perché il sensore misura l'acqua arrivata al vaso, non chi l'ha
 * versata. Una pioggia che sul balcone coperto non bagna il terreno non produce
 * nessuna risalita, quindi non insegna niente — se ne occupa già la curva.
 */
export type WaterSource = 'manual' | 'rain' | 'irrigation';

/**
 * Quanta acqua, a occhio. Niente ml: nessuno misura l'acqua che dà alle piante, e
 * i ml dello storico erano quasi sempre il valore proposto dallo slider. Tre
 * livelli si scelgono senza pensarci, e col sensore si verifica se bastavano.
 */
export type WaterAmount = 'little' | 'normal' | 'lots';

/**
 * Cosa dice il dito nel terreno. "Asciutto" non ha bisogno di un tipo suo: vuol
 * dire che la pianta va innaffiata, e diventa un'irrigazione.
 */
export type SoilFeel = 'moist' | 'wet';

export interface SoilCheck {
	date: string;
	soil: SoilFeel;
}

export type ActionType = 'water' | 'fertilize' | 'repot' | 'prune' | 'check';

export interface PlantAction {
	id: string;
	plantId: string;
	type: ActionType;
	date: string;
	notes?: string;
	/** Solo irrigazioni: quanta acqua, a occhio. */
	amount?: WaterAmount;
	/** Storico (<= 1.13): ml dallo slider. Non più chiesti, si leggono e basta. */
	amountMl?: number;
	amountGrams?: number;
	potSizeCm?: number;
	// Solo per le irrigazioni. Assente = 'manual', così le azioni già registrate
	// restano valide senza migrazione.
	source?: WaterSource;
	/** Solo per le prove del dito (`check`). */
	soil?: SoilFeel;
}

export interface PlantActionOptions {
	notes?: string;
	amount?: WaterAmount;
	amountMl?: number;
	amountGrams?: number;
	potSizeCm?: number;
	source?: WaterSource;
	soil?: SoilFeel;
	// Assente = adesso. Serve a registrare a posteriori un'irrigazione dimenticata:
	// la calibrazione guarda la curva attorno a questa data, quindi l'ora conta.
	date?: string;
}

/**
 * Modifica di una riga già in archivio. `null` cancella il campo: da tabella
 * "lascio il campo vuoto" e "non tocco il campo" sono due cose diverse.
 */
export interface PlantActionPatch {
	date?: string;
	notes?: string | null;
	amount?: WaterAmount | null;
	amountMl?: number | null;
	amountGrams?: number | null;
	potSizeCm?: number | null;
	source?: WaterSource | null;
	soil?: SoilFeel;
}

// ── Assistente (Gemini) ──────────────────────────────────────────────────────

/**
 * Cosa può fare l'assistente, e niente altro: il server rifiuta qualunque azione
 * fuori da questo elenco. Registrare irrigazioni o concimazioni non c'è di
 * proposito: sono fatti, e li conosce solo chi era davanti alla pianta.
 */
export type AssistantActionType =
	| 'set_watering_schedule'
	| 'set_fertilizing_schedule'
	| 'set_soil_threshold'
	| 'add_health_issue'
	| 'resolve_health_issue'
	| 'append_note'
	| 'set_plant_info'
	| 'update_memo';

/** set_plant_info: i dati della scheda che l'assistente può proporre di compilare. */
export type AssistantInfoField = 'species' | 'location' | 'potSizeCm';

export interface AssistantAction {
	type: AssistantActionType;
	/** set_*_schedule: stagione da cambiare. */
	season?: Season;
	/** set_*_schedule: giorni; set_soil_threshold: percentuale. */
	value?: number;
	/** add_health_issue */
	issueType?: HealthIssueType;
	issueName?: string;
	/** resolve_health_issue */
	issueId?: string;
	/** update_memo: un appunto corretto dall'utente, che si riscrive solo col suo consenso. */
	memoId?: string;
	/** append_note, add_health_issue, resolve_health_issue (trattamento), set_plant_info (specie, posizione), update_memo. */
	text?: string;
	/** set_plant_info: quale dato; il valore è in `text` (specie, posizione) o `value` (vaso in cm). */
	field?: AssistantInfoField;
}

export type AssistantCardKind = 'advice' | 'question' | 'action' | 'reminder';
export type AssistantCardStatus = 'open' | 'answered' | 'applied' | 'dismissed' | 'undone';

export interface AssistantCard {
	id: string;
	createdAt: string;
	/** Pianta a cui si riferisce; assente = riguarda tutte. */
	plantId?: string;
	kind: AssistantCardKind;
	title: string;
	body: string;
	/** Solo per le domande: le risposte possibili, una si sceglie con un tocco. */
	options?: string[];
	answer?: string;
	/** Cosa ne ha pensato l'assistente dopo la risposta (una richiesta a parte, subito). */
	followUp?: string;
	/** true mentre l'assistente ci sta pensando. */
	followUpPending?: boolean;
	action?: AssistantAction;
	/** L'assistente l'ha applicata da sé (solo cambi piccoli, vedi server/assistant.ts). */
	autoApplied?: boolean;
	/** Valore prima del cambio, per annullare. */
	previous?: unknown;
	status: AssistantCardStatus;
	/** Chiusa da sé perché superata, non ignorata dall'utente: per l'assistente è un'altra cosa. */
	expired?: boolean;
	updatedAt: string;
}

/**
 * Un appunto dell'assistente su una pianta: ciò che ha capito dalle risposte e dai
 * dati ("in inverno la innaffi ogni 3 settimane, va bene così"). Non è una nota
 * dell'utente né un dato definitivo: si modifica o si cancella dalla scheda, e
 * torna nel contesto di ogni giro — un appunto corretto a mano vale come un fatto.
 */
export interface AssistantMemo {
	id: string;
	plantId: string;
	text: string;
	createdAt: string;
	updatedAt: string;
	/** rhythm = come si asciuga la pianta: ce n'è uno solo, e il nuovo prende il posto del vecchio. */
	topic?: AssistantMemoTopic;
	/** La card da cui è nato, se c'è. */
	cardId?: string;
	/** Modificato dall'utente: l'assistente non lo riscrive più. */
	editedByUser?: boolean;
}

export type AssistantMemoTopic = 'rhythm' | 'other';

export interface AssistantState {
	/** false = nessuna chiave Gemini configurata. */
	enabled: boolean;
	model: string;
	lastRunAt: string | null;
	lastError: string | null;
	running: boolean;
	cards: AssistantCard[];
	memos: AssistantMemo[];
}

/** Accesso diretto fuori dall'ingress: `disabled` = nessuna password impostata nell'add-on. */
export interface SessionState {
	status: 'ok' | 'login' | 'disabled';
}

/** Le prime tre sono righe del riepilogo del mattino, soilJump è "hai innaffiato?". */
export type PushKind = 'water' | 'fertilize' | 'assistant' | 'soilJump';
/** Scelte per dispositivo, salvate sul server (è lui che manda). */
export type PushPrefs = Record<PushKind, boolean>;
export const PUSH_KINDS: PushKind[] = ['water', 'fertilize', 'assistant', 'soilJump'];
export const DEFAULT_PUSH_PREFS: PushPrefs = { water: true, fertilize: true, assistant: true, soilJump: true };

export interface PushInfo {
	/** Chiave pubblica VAPID, per iscrivere il browser. */
	publicKey: string;
	/** Opzione external_url: dove si trova l'app fuori da Home Assistant. */
	externalUrl: string | null;
}
