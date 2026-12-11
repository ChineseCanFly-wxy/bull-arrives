import { invoke } from '@tauri-apps/api/core';
import type { StockAnalysis } from '@/types/analysis';

export const remarkKey = (code: string, market: string) => `stock_remark_${market}_${code}`;
export function levelsText(analysis: StockAnalysis): string {
  return (analysis.levels ?? []).map(level => `${level.kind === 'resistance' ? '压力' : '支撑'} ${level.label} ${level.price.toFixed(2)}`).join('\n');
}
export async function readRemarks() { return invoke<Record<string, string>>('get_settings'); }
export async function saveRemark(code: string, market: string, value: string) {
  await invoke('set_setting', { key: remarkKey(code, market), value });
}
export async function initRemark(code: string, market: string, value: string) {
  return invoke<boolean>('init_stock_remark', { key: remarkKey(code, market), value });
}
