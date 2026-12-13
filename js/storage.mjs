// storage.mjs — 每日记录复盘，localStorage + 导入导出 JSON
const KEY = 'dividend_lowvol_records_v1';

export function loadRecords() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function saveRecord(record) {
  const list = loadRecords();
  const idx = list.findIndex((r) => r.date === record.date);
  if (idx >= 0) list[idx] = record; else list.push(record);
  list.sort((a, b) => a.date < b.date ? -1 : 1);
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (e) { /* 配额满则忽略 */ }
  return list;
}

export function clearRecords() {
  localStorage.removeItem(KEY);
}

export function exportJson() {
  const blob = new Blob([JSON.stringify(loadRecords(), null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'dividend-lowvol-records.json';
  a.click();
  URL.revokeObjectURL(a.href);
}

export function importJson(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const arr = JSON.parse(reader.result);
        if (!Array.isArray(arr)) throw new Error('格式错误');
        localStorage.setItem(KEY, JSON.stringify(arr));
        resolve(arr);
      } catch (e) { reject(e); }
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}
