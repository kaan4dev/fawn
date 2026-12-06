// Hand-drawn 16px stroke icons. One weight, one style, nothing decorative.
const P: Record<string, string> = {
  up: '<path d="M8 12.5V3.5M4 7.5l4-4 4 4"/>',
  follow: '<path d="M6.5 9.5l3-3"/><path d="M7 4.5l1.2-1.2a2.6 2.6 0 0 1 3.7 3.7L10.7 8.2"/><path d="M9 11.5l-1.2 1.2a2.6 2.6 0 0 1-3.7-3.7L5.3 7.8"/>',
  eye: '<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="1.8"/>',
  folderPlus: '<path d="M1.5 4.5v8h13v-7H7.5L6 3.5H1.5z"/><path d="M8 7.5v3.5M6.25 9.25h3.5"/>',
  folder: '<path d="M1.5 4.5v8h13v-7H7.5L6 3.5H1.5z"/>',
  file: '<path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3h3"/>',
  insert: '<path d="M13 3.5v4.5a2 2 0 0 1-2 2H3.5"/><path d="M6 7.5L3.5 10 6 12.5"/>',
  run: '<path d="M5 3.5v9l7-4.5z"/>',
  reveal: '<circle cx="7" cy="7" r="4"/><path d="M10 10l3.5 3.5"/>',
  open: '<path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5"/><path d="M11.5 9.5v4h-9v-9h4"/>',
  chevron: '<path d="M6 3.5L10.5 8 6 12.5"/>',
  collapse: '<path d="M4.5 6l3.5-3 3.5 3M4.5 10l3.5 3 3.5-3"/>',
  sidebar: '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M6 2.5v11"/>',
  play: '<path d="M5 3.5l7 4.5-7 4.5z"/>',
  repo: '<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5.5" r="1.5"/><path d="M4.5 5v6M11.5 7c0 2.5-2 3-5.5 4"/>',
  notes: '<path d="M3.5 1.5h9v13h-9z"/><path d="M6 5h4M6 8h4M6 11h2.5"/>',
  expand: '<path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9"/>',
  key: '<circle cx="5.5" cy="10.5" r="3"/><path d="M7.7 8.3l6-6M11.5 4.5l2 2M10 6l1.5 1.5"/>',
  todo: '<rect x="2.5" y="2.5" width="4" height="4" rx="1"/><path d="M3.4 4.5l.8.8 1.5-1.6"/><rect x="2.5" y="9.5" width="4" height="4" rx="1"/><path d="M9 4.5h4.5M9 11.5h4.5"/>',
  queue: '<path d="M5.5 4h8M5.5 8h8M5.5 12h8"/><path d="M2.3 3.2l1 .8-1 .8M2.3 7.2l1 .8-1 .8"/><circle cx="2.8" cy="12" r=".6"/>',
  close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
  newfile: '<path d="M9 2H4.5v12h7V4.5z"/><path d="M9 2v2.5h2.5"/><path d="M8 7.5v4M6 9.5h4"/>',
  awake: '<path d="M3 6.5h8v3.5a3.5 3.5 0 0 1-3.5 3.5h-1A3.5 3.5 0 0 1 3 10z"/><path d="M11 7.5h1a1.75 1.75 0 0 1 0 3.5h-1.2"/><path d="M5.5 2v2M8 2v2"/>',
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
  claude: '<path d="M8 2.5v11M2.5 8h11M4.1 4.1l7.8 7.8M11.9 4.1l-7.8 7.8"/>',
  terminal: '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M4.5 6.5l2 1.5-2 1.5M8 10h3"/>',
  codex: '<path d="M3 5l3 3-3 3"/><path d="M8 11.5h5"/>',
};

export function icon(name: keyof typeof P | string, size = 16): string {
  return `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] ?? ""}</svg>`;
}

/** Replace every `<i data-icon="x">` placeholder in the static markup. */
export function hydrateIcons(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>("i[data-icon]").forEach((el) => { el.outerHTML = icon(el.dataset.icon!); });
}
