import { join } from 'node:path';
import { readJsonOr, writeJsonAtomic } from '../memory/json-file.ts';
import { MEMORY_THRESHOLDS } from '../memory/thresholds.ts';
import { loadTakesState } from './reading-takes.ts';
import { notebookEvidence, notebookMatches, notebookPrompt, notebookRequest, type NotebookAttempt } from '../../../../dsh-plugins/dsh-linmengyao-memory/notebook-query.mjs';

export function notebookToneHint(text: string): string | undefined {
    return /^(?:你)?(?:刚才|这次|刚刚)?说话(?:有点|实在)?太直(?:了)?[。！!\s]*$/.test(text.trim())
        ? '[这条反馈只用于这轮语气。可以把刚才那句话说得柔和一点，原来的看法和直率仍由你自己把握。]' : undefined;
}

export function notebookLearning(dataDir: string, timeZone: string, log: (message: string) => void, owner?: number) {
    const file = join(dataDir, owner === undefined ? 'notebook-learning.json' : `notebook-learning-${owner}.json`);
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const attempts = (): NotebookAttempt[] => {
        const saved = readJsonOr<unknown>(file, [], undefined, { invalid: 'throw' });
        if (!Array.isArray(saved)) throw new Error('读书笔记经验格式无效');
        return saved.filter(row => typeof row?.id === 'string' && typeof row.key === 'string' && Number.isFinite(row.at)
            && (row.method === 'date' || row.method === 'topic') && Array.isArray(row.hits) && row.hits.every((id: unknown) => typeof id === 'string'));
    };
    const learned = (key: string, now: number) => notebookEvidence(attempts(), key, now, MEMORY_THRESHOLDS.notebookMaxAgeMs);
    return {
        observe(id: string, text: string, now: number): void {
            const request = notebookRequest(text);
            if (!request || request.chronology || !request.explicit || (request.explicit === 'date' && !request.date)) return;
            try {
                const old = attempts();
                if (old.some(row => row.id === id)) return;
                const takes = loadTakesState(dataDir).takes;
                if (!takes.some(take => take.kind === 'book' && take.at > 0 && take.at <= now)) return;
                const hits = notebookMatches(takes, request, request.explicit, now, date).map(note => note.id);
                writeJsonAtomic(file, [...old, { id, key: request.key, at: now, method: request.explicit, hits }].slice(-MEMORY_THRESHOLDS.notebookMaxAttempts));
            } catch { log('读书笔记经验未写入，保留原记录'); }
        },
        preference(text: string, now = Date.now()) {
            const request = notebookRequest(text);
            const result = request && !request.chronology ? learned(request.key, now) : undefined;
            return result && { method: result.method, evidence: result.evidence };
        },
        reply(text: string, now = Date.now()): string | undefined {
            const request = notebookRequest(text);
            if (!request) return undefined;
            let evidence: ReturnType<typeof learned>;
            try { if (!request.chronology && !request.explicit) evidence = learned(request.key, now); }
            catch { log('读书笔记经验暂不可读，使用普通查询'); }
            return notebookPrompt(request, loadTakesState(dataDir).takes, now, date, evidence);
        },
    };
}
