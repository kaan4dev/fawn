/**
 * Small, original marks for projects (not any company's logo): drawn as 16px strokes, shown white
 * on the project's light. A project can also use the first letter, or an image of your own.
 */
export const PROJECT_ICONS: Record<string, { name: string; path: string }> = {
  ram: { name: "Horn", path: '<path d="M4.2 11.8c-1.7-1.3-2.2-3.9-.9-5.8 1.4-2 4.3-2.4 6-.8 1.5 1.4 1.3 3.7-.3 4.7-1.3.8-2.9.2-3.2-1.2-.2-1 .6-1.9 1.6-1.8"/><path d="M9.6 5.4c1.6-1.5 3.6-1.3 4.2.4"/>' },
  hub: { name: "Hub", path: '<circle cx="8" cy="8" r="2"/><circle cx="3" cy="3.5" r="1.3"/><circle cx="13" cy="3.5" r="1.3"/><circle cx="3" cy="12.5" r="1.3"/><circle cx="13" cy="12.5" r="1.3"/><path d="M4 4.4 6.5 6.7M12 4.4 9.5 6.7M4 11.6l2.5-2.3M12 11.6 9.5 9.3"/>' },
  road: { name: "Road", path: '<path d="M5.5 14 7 2M10.5 14 9 2"/><path d="M8 4.2v1.6M8 7.6v1.6M8 11v1.6"/>' },
  chart: { name: "Chart", path: '<path d="M2.5 13.5h11"/><path d="M4.5 11V8M8 11V4.5M11.5 11V6.5"/>' },
  database: { name: "Data", path: '<ellipse cx="8" cy="3.8" rx="5" ry="1.8"/><path d="M3 3.8v8.4c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V3.8"/><path d="M3 8c0 1 2.2 1.8 5 1.8S13 9 13 8"/>' },
  building: { name: "Building", path: '<path d="M3 14V3.5L9 2v12M9 6h4v8M2 14h12"/><path d="M5 5.5h1.5M5 8h1.5M5 10.5h1.5"/>' },
  leaf: { name: "Leaf", path: '<path d="M3 13c0-6 4-9.5 10-10-.5 6-4 10-10 10Z"/><path d="M3 13 9 7"/>' },
  bolt: { name: "Bolt", path: '<path d="M9 1.8 3.5 9H8l-1 5.2L12.5 7H8z"/>' },
  people: { name: "People", path: '<circle cx="6" cy="5.2" r="2.2"/><path d="M2 13.5c.4-2.4 2-3.8 4-3.8s3.6 1.4 4 3.8"/><circle cx="11.3" cy="6" r="1.7"/><path d="M11 9.8c1.6.1 2.7 1.3 3 3.2"/>' },
  globe: { name: "Globe", path: '<circle cx="8" cy="8" r="5.8"/><path d="M2.2 8h11.6M8 2.2c1.8 1.8 2.6 3.7 2.6 5.8S9.8 12 8 13.8C6.2 12 5.4 10 5.4 8S6.2 4 8 2.2Z"/>' },
  shield: { name: "Shield", path: '<path d="M8 1.8 13 3.6v4c0 3-2 5.3-5 6.6-3-1.3-5-3.6-5-6.6v-4Z"/><path d="m5.8 8 1.6 1.6 3-3.2"/>' },
  spark: { name: "Spark", path: '<path d="M8 2v3M8 11v3M2 8h3M11 8h3M4 4l2 2M10 10l2 2M12 4l-2 2M6 10l-2 2"/>' },
};

/** A first guess from the project's name: the three projects here get their own mark. */
export function defaultIcon(name: string): string | null {
  const n = name.toLocaleLowerCase("tr");
  if (/ko[çc]/.test(n)) return "ram";
  if (/data|hub/.test(n)) return "hub";
  if (/ford/.test(n)) return "road";
  return null;
}

export function iconSvg(id: string, size = 14): string {
  const ic = Object.prototype.hasOwnProperty.call(PROJECT_ICONS, id) ? PROJECT_ICONS[id] : null;
  return ic ? `<svg viewBox="0 0 16 16" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ic.path}</svg>` : "";
}
