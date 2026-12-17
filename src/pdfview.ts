/**
 * PDF preview drawn with pdf.js (Apache-2.0) instead of WebKit's PDF plugin, which a framed
 * blob does not always get. Pages are drawn when they scroll into view; text stays selectable.
 * Loaded with import() only when a PDF is opened.
 */
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

/** Show `data` (the bytes of a PDF) in `host`. Returns a function that frees everything. */
export async function mountPdf(host: HTMLElement, data: Uint8Array): Promise<() => void> {
  const task = pdfjs.getDocument({ data, enableXfa: false, useWasm: false });
  const doc = await task.promise;
  let gone = false;

  const wrap = document.createElement("div");
  wrap.className = "pdfv";
  const bar = document.createElement("div");
  bar.className = "pdfv-bar";
  const pageNo = document.createElement("span");
  pageNo.className = "pdfv-page";
  const mk = (label: string, title: string, run: () => void) => {
    const b = document.createElement("button");
    b.textContent = label; b.title = title;
    b.addEventListener("click", run);
    return b;
  };
  const zoomLabel = document.createElement("span");
  zoomLabel.className = "pdfv-zoom";
  const pages = document.createElement("div");
  pages.className = "pdfv-pages";
  pages.tabIndex = 0;
  wrap.append(bar, pages);
  host.appendChild(wrap);

  // Zoom: "fit" follows the panel width; a number is a fixed scale relative to the page size.
  let zoom: "fit" | number = "fit";
  const first = await doc.getPage(1);
  const base = first.getViewport({ scale: 1 });
  const fitScale = () => Math.max(0.2, (pages.clientWidth - 32) / base.width);
  const scale = () => (zoom === "fit" ? fitScale() : zoom);
  const setZoom = (z: "fit" | number) => {
    const keep = pages.scrollTop / Math.max(1, pages.scrollHeight);
    zoom = z;
    layout();
    pages.scrollTop = keep * pages.scrollHeight;
  };
  const step = (d: number) => {
    const now = scale();
    const next = d > 0 ? ZOOMS.find((z) => z > now + 0.01) : [...ZOOMS].reverse().find((z) => z < now - 0.01);
    setZoom(next ?? now);
  };
  bar.append(pageNo, mk("−", "Zoom out (⌘−)", () => step(-1)), zoomLabel, mk("+", "Zoom in (⌘+)", () => step(1)), mk("Fit", "Fit to width (⌘0)", () => setZoom("fit")));
  pages.addEventListener("keydown", (e) => {
    if (!e.metaKey) return;
    if (e.key === "=" || e.key === "+") { e.preventDefault(); step(1); }
    else if (e.key === "-") { e.preventDefault(); step(-1); }
    else if (e.key === "0") { e.preventDefault(); setZoom("fit"); }
  });

  // One box per page at its final size; drawn when near the screen, dropped when far away.
  const boxes: { el: HTMLDivElement; drawn: number; task: { cancel(): void } | null }[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const el = document.createElement("div");
    el.className = "pdfv-p";
    el.dataset.n = String(n);
    pages.appendChild(el);
    boxes.push({ el, drawn: 0, task: null });
  }

  const sizes = new Map<number, { w: number; h: number }>();
  const sizeOf = async (n: number) => {
    if (!sizes.has(n)) { const v = (await doc.getPage(n)).getViewport({ scale: 1 }); sizes.set(n, { w: v.width, h: v.height }); }
    return sizes.get(n)!;
  };
  sizes.set(1, { w: base.width, h: base.height });

  const draw = async (i: number) => {
    const b = boxes[i];
    const s = scale();
    if (b.drawn === s || gone) return;
    b.task?.cancel();
    const page = await doc.getPage(i + 1);
    const vp = page.getViewport({ scale: s });
    const dpr = window.devicePixelRatio || 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    canvas.style.width = `${vp.width}px`;
    canvas.style.height = `${vp.height}px`;
    const task = page.render({ canvas, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
    b.task = task;
    try { await task.promise; } catch { return; } // cancelled by a newer draw
    if (gone) return;
    const text = document.createElement("div");
    text.className = "textLayer";
    b.el.style.setProperty("--scale-factor", String(s));
    b.el.style.setProperty("--total-scale-factor", String(s));
    b.el.replaceChildren(canvas, text);
    b.drawn = s;
    b.task = null;
    void new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport: vp }).render().catch(() => {});
  };

  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const i = Number((e.target as HTMLElement).dataset.n) - 1;
      if (e.isIntersecting) void draw(i);
      else if (boxes[i].drawn) { boxes[i].el.replaceChildren(); boxes[i].drawn = 0; } // free far pages
    }
  }, { root: pages, rootMargin: "800px 0px" });

  const layout = () => {
    const s = scale();
    zoomLabel.textContent = `${Math.round(s * 100)}%`;
    boxes.forEach((b, i) => {
      const sz = sizes.get(i + 1) ?? { w: base.width, h: base.height };
      b.el.style.width = `${Math.floor(sz.w * s)}px`;
      b.el.style.height = `${Math.floor(sz.h * s)}px`;
      if (b.drawn && b.drawn !== s) { io.unobserve(b.el); b.drawn = 0; b.el.replaceChildren(); io.observe(b.el); }
    });
  };
  layout();
  boxes.forEach((b) => io.observe(b.el));
  // The first pages right away, without waiting for the observer's first report.
  for (let i = 0; i < Math.min(2, boxes.length); i++) void draw(i);
  // Real sizes of the other pages (mixed sizes are common in scans), a few at a time.
  void (async () => { for (let n = 2; n <= doc.numPages && !gone; n++) { await sizeOf(n); if (n % 20 === 0 || n === doc.numPages) layout(); } })();

  const showPage = () => {
    const mid = pages.scrollTop + pages.clientHeight / 3;
    const i = boxes.findIndex((b) => b.el.offsetTop + b.el.offsetHeight > mid);
    pageNo.textContent = `${Math.max(1, i + 1)} / ${doc.numPages}`;
  };
  pages.addEventListener("scroll", showPage, { passive: true });
  showPage();
  const ro = new ResizeObserver(() => { if (zoom === "fit") layout(); });
  ro.observe(pages);

  return () => {
    gone = true;
    io.disconnect(); ro.disconnect();
    boxes.forEach((b) => b.task?.cancel());
    void task.destroy();
  };
}
