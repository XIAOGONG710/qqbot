export type CatchUpParamReader = 'qq' | 'desk' | 'app';
export interface CatchUpParamSpec { value: number; min: number; max: number; readers: readonly CatchUpParamReader[]; where: string; note: string }
export type CatchUpParamKey =
    | 'qqBackfillPageSize' | 'qqBackfillPages' | 'qqBackfillBudgetMs' | 'qqCatchUpReplyMs'
    | 'deskHistoryPageSize' | 'deskHistoryPages'
    | 'appReplayMax';
export type CatchUpParams = Readonly<Record<CatchUpParamKey, number>>;
export interface CatchUpParamsResult { values: CatchUpParams; issue?: string }

export const CATCH_UP_PARAM_SPECS: Readonly<Record<CatchUpParamKey, CatchUpParamSpec>>;
export const CATCH_UP_PARAM_KEYS: readonly CatchUpParamKey[];
export const CATCH_UP_PARAM_DEFAULTS: CatchUpParams;
export function resolveCatchUpParams(overrides: unknown): CatchUpParamsResult;
export function loadCatchUpParams(file: string | undefined, read?: (file: string, encoding: 'utf8') => string): CatchUpParamsResult;
export function tunedCatchUpKeys(result: CatchUpParamsResult): CatchUpParamKey[];
export function catchUpParamsLogLine(result: CatchUpParamsResult): string | undefined;
