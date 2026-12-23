/** One-colour line icons. Only static path definitions are used in toolbar markup. */
const paths = {
  pan: 'M8 13V6a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-5a1.5 1.5 0 0 1 3 0v6-3a1.5 1.5 0 0 1 3 0v5c0 4-2 7-6 7h-2c-2 0-4-1-5-3l-4-6a1.6 1.6 0 0 1 2.5-2Z',
  frontline: 'M3 18c8 0 7-12 18-12M8 16l2 2m1-6 3 2m1-6 2 3',
  arrow: 'M3 20Q5 8 15 7V3l6 6-6 6v-4Q8 11 3 20Z',
  select: 'M4 3l16 8-7 2-2 7L4 3ZM13 13l7 7',
  ruler: 'M3 15 15 3l6 6L9 21ZM6 12l3 3m0-6 2 2m1-5 3 3',
  battle: 'M4 3l3 1 12 12-3 3L4 7ZM15 19l5-5m-2 4 3 3M14 8l4-4 3-1-1 4-4 4M9 14l-4 4m-1-4 6 6m-4-2-3 3',
  map: 'M3 5l6-2 6 3 6-2v15l-6 2-6-3-6 2ZM9 3v15m6-12v15',
  units: 'M3 5h18v14H3ZM3 5l18 14M3 19 21 5',
  brush: 'M8 13 18 3a2 2 0 0 1 3 3L11 16m-3-3c-5-1-3 5-6 7 4 1 10 0 9-4Z',
  flag: 'M5 21V4c5-4 10 4 15 0v10c-5 4-10-4-15 0',
  province: 'M9 3 6 21M18 3l-3 18M3 9h18M3 15h18',
  city: 'M3 21h18M5 21V9h6v12m0-17h8v17M8 13v1m7-6v1m0 4v1',
  fit: 'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6M7 9h10v6H7Z',
  close: 'M6 6l12 12M6 18 18 6',
};

export type ToolIcon = keyof typeof paths;

export function toolIcon(icon: ToolIcon): string {
  return `<svg class="tool-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[icon]}"/></svg>`;
}
