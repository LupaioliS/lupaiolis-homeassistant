import { useState } from 'react';
import type { AssistantMemo, AssistantState } from '../../shared/types';
import { api } from '../api';
import { t } from '../i18n';

interface AssistantMemosProps {
	memos: AssistantMemo[];
	onChange: (state: AssistantState) => void;
}

/**
 * Gli appunti dell'assistente su una pianta, sulla sua scheda. Non sono le note
 * dell'utente: sono ipotesi che l'assistente si è fatto dalle risposte e dai dati.
 * Si correggono (e allora valgono come fatti per l'assistente) o si cancellano.
 */
export function AssistantMemos({ memos, onChange }: AssistantMemosProps) {
	const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
	const [busy, setBusy] = useState(false);

	if (memos.length === 0) return null;

	const run = async (work: () => Promise<AssistantState>) => {
		setBusy(true);
		try {
			onChange(await work());
			setEditing(null);
		} catch (err) {
			console.error('Failed to update assistant note:', err);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="assistant-memos" title={t('assistant.memosHint')}>
			<div className="assistant-memos-title">🤖 {t('assistant.memos')}</div>
			<ul>
				{memos.map((memo) =>
					editing?.id === memo.id ? (
						<li key={memo.id} className="assistant-memo is-editing">
							<textarea
								autoFocus
								rows={3}
								maxLength={560}
								value={editing.text}
								onChange={(e) => setEditing({ id: memo.id, text: e.target.value })}
							/>
							<div className="assistant-memo-buttons">
								<button type="button" className="btn btn-primary" disabled={busy} onClick={() => run(() => api.updateAssistantMemo(memo.id, editing.text))}>
									{t('assistant.save')}
								</button>
								<button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setEditing(null)}>
									{t('assistant.cancel')}
								</button>
							</div>
						</li>
					) : (
						<li key={memo.id} className="assistant-memo">
							<span className="assistant-memo-text">
								{memo.text}
								{memo.editedByUser && <em className="assistant-memo-edited"> · {t('assistant.editedByYou')}</em>}
							</span>
							<button
								type="button"
								className="assistant-memo-btn"
								disabled={busy}
								aria-label={t('assistant.editMemo')}
								title={t('assistant.editMemo')}
								onClick={() => setEditing({ id: memo.id, text: memo.text })}
							>
								✏️
							</button>
							<button
								type="button"
								className="assistant-memo-btn"
								disabled={busy}
								aria-label={t('assistant.deleteMemo')}
								title={t('assistant.deleteMemo')}
								onClick={() => run(() => api.deleteAssistantMemo(memo.id))}
							>
								✕
							</button>
						</li>
					),
				)}
			</ul>
		</div>
	);
}
