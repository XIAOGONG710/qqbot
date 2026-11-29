export interface NotebookRequest {
    date?: string;
    topic: string;
    keyword: string;
    chronology: boolean;
    explicit?: 'date' | 'topic';
    key: string;
}
export interface NotebookAttempt {
    id: string;
    key: string;
    at: number;
    method: 'date' | 'topic';
    hits: string[];
}
interface NotebookTake {
    id: string;
    kind: string;
    title: string;
    names: string[];
    text: string;
    at: number;
}
interface NotebookEvidence {
    method: 'topic';
    evidence: string[];
    hits: string[];
}
export function notebookRequest(text: string): NotebookRequest | undefined;
export function notebookEvidence(attempts: readonly NotebookAttempt[], key: string, now: number, maxAge: number): NotebookEvidence | undefined;
export function notebookMatches<T extends NotebookTake>(takes: readonly T[], request: NotebookRequest, method: 'date' | 'topic', now: number, date: Intl.DateTimeFormat): T[];
export function notebookPrompt(request: NotebookRequest, takes: readonly NotebookTake[], now: number, date: Intl.DateTimeFormat, evidence?: NotebookEvidence): string;
