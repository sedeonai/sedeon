import { scanSnippetsYielding, type ScanRow } from './grep-scan.ts';

declare const self: Worker;

self.onmessage = async (ev: MessageEvent<{ rows: ScanRow[]; source: string; flags: string; ctx: number }>) => {
  try {
    const { rows, source, flags, ctx } = ev.data;
    postMessage({ ok: true, snips: await scanSnippetsYielding(rows, source, flags, ctx) });
  } catch (e) {
    postMessage({ ok: false, error: (e as Error).message });
  }
};
