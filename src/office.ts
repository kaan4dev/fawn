/**
 * Spreadsheet and Word documents, viewed and edited inside the preview.
 * Heavy libraries are imported only when such a file is opened.
 */
import { invoke } from "@tauri-apps/api/core";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { safeHtml, neuterLinks, writeOwn } from "./util";

const openUrl = (url: string) => invoke("open_url", { url });

export const SHEET = /\.(xlsx|xlsm|csv|tsv)$/i;
export const DOC = /\.docx$/i;

export async function readBytes(path: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("read_bytes", { path });
}

export async function writeBytes(path: string, data: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  return writeOwn(path, bytes);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** A toolbar row with a status line and a Save button that lights up after edits. */
function toolbar(host: HTMLElement) {
  const bar = el("div", "office-bar");
  const status = el("span", "office-status");
  const save = el("button", "office-save", "Save");
  save.disabled = true;
  bar.append(status, save);
  host.appendChild(bar);
  return {
    bar, status, save,
    dirty() { save.disabled = false; status.textContent = "Edited"; host.dataset.unsaved = "1"; },
    clean(msg: string) { save.disabled = true; status.textContent = msg; delete host.dataset.unsaved; },
  };
}

// ---------------------------------------------------------------- spreadsheets

/** The full editor lives in grid.ts and is loaded only now. */
export async function openSheet(host: HTMLElement, path: string, alive: () => boolean) {
  const { openGrid } = await import("./grid");
  if (alive()) await openGrid(host, path, alive);
}

// ---------------------------------------------------------------- Word documents

export async function openDoc(host: HTMLElement, path: string, alive: () => boolean) {
  const bytes = await readBytes(path);
  if (!alive()) return;
  const tb = toolbar(host);
  const editBtn = el("button", "office-edit", "Edit");
  tb.bar.insertBefore(editBtn, tb.save);
  tb.save.classList.add("hidden");
  tb.clean("Word document");
  const page = el("div", "doc-view");
  host.appendChild(page);

  const { renderAsync } = await import("docx-preview");
  if (!alive()) return;
  // altChunks would embed the document's own HTML in a same-origin frame: never render them.
  await renderAsync(bytes, page, undefined, { inWrapper: true, ignoreLastRenderedPageBreak: true, experimental: true, renderAltChunks: false });
  page.querySelectorAll("iframe, script, object, embed").forEach((n) => n.remove());
  // docx-preview writes the document's styles into <style> elements, and a crafted style value
  // can break out of its rule ("000;} body::before{…}") to paint fake UI over the whole app.
  // Keep plain style rules only (no @font-face, @import...) and scope them to the document.
  page.querySelectorAll("style").forEach((st) => {
    const sheet = new CSSStyleSheet();
    try { sheet.replaceSync(st.textContent ?? ""); } catch { st.remove(); return; }
    const kept = [...sheet.cssRules].filter((r) => r instanceof CSSStyleRule).map((r) => r.cssText).join("\n");
    st.textContent = `@scope (.doc-view) {\n${kept}\n}`;
  });
  neuterLinks(page, openUrl);

  editBtn.onclick = async () => {
    const ok = await ask(
      "Editing keeps text, headings, lists, bold, italic, underline and tables. Images, comments, tracked changes and page layout are not kept when you save. The original is backed up first.",
      { title: "Edit this document?", kind: "info", okLabel: "Edit", cancelLabel: "Cancel" });
    if (!ok || !alive()) return;
    const mammoth = (await import("mammoth")).default;
    const { value } = await mammoth.convertToHtml({ arrayBuffer: bytes.slice(0) });
    const editor = el("div", "doc-edit");
    editor.contentEditable = "true";
    editor.innerHTML = await safeHtml(value.replace(/<img\b[^>]*>/gi, ""));
    neuterLinks(editor, openUrl);
    const fmt = el("div", "doc-format");
    const cmds: [string, string, string?][] = [["B", "bold"], ["I", "italic"], ["U", "underline"], ["H1", "formatBlock", "h1"], ["H2", "formatBlock", "h2"], ["¶", "formatBlock", "p"], ["• List", "insertUnorderedList"], ["1. List", "insertOrderedList"]];
    for (const [label, cmd, arg] of cmds) {
      const b = el("button", "", label);
      b.onmousedown = (e) => { e.preventDefault(); document.execCommand(cmd, false, arg); tb.dirty(); };
      fmt.appendChild(b);
    }
    editor.addEventListener("input", () => tb.dirty());
    page.replaceWith(fmt, editor);
    editBtn.classList.add("hidden");
    tb.save.classList.remove("hidden");
    tb.clean("Editing");
    editor.focus();
    tb.save.onclick = async () => {
      try {
        const out = await htmlToDocx(editor);
        await writeBytes(path, out);
        tb.clean("Saved. The original is in Fawn’s backups.");
      } catch (err) {
        message(`The document was not saved: ${err}`, { title: "Could not save", kind: "error" });
      }
    };
  };
}

/** Turn the edited HTML back into a .docx with the formatting the editor supports. */
export async function htmlToDocx(root: HTMLElement): Promise<ArrayBuffer> {
  const d = await import("docx");
  type Fmt = { bold?: boolean; italics?: boolean; underline?: object };
  const runs = (node: Node, f: Fmt = {}): any[] => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ? [new d.TextRun({ text: node.textContent, ...f })] : [];
    if (!(node instanceof HTMLElement)) return [];
    const tag = node.tagName;
    if (tag === "BR") return [new d.TextRun({ text: "", break: 1 })];
    const next: Fmt = { ...f };
    if (tag === "B" || tag === "STRONG") next.bold = true;
    if (tag === "I" || tag === "EM") next.italics = true;
    if (tag === "U") next.underline = {};
    return Array.from(node.childNodes).flatMap((c) => runs(c, next));
  };
  const blocks: any[] = [];
  const heading: Record<string, any> = { H1: d.HeadingLevel.HEADING_1, H2: d.HeadingLevel.HEADING_2, H3: d.HeadingLevel.HEADING_3, H4: d.HeadingLevel.HEADING_4 };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.textContent?.trim()) blocks.push(new d.Paragraph({ children: runs(node) }));
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.tagName;
    if (heading[tag]) blocks.push(new d.Paragraph({ heading: heading[tag], children: runs(node) }));
    else if (tag === "UL" || tag === "OL") {
      for (const li of Array.from(node.children)) {
        blocks.push(new d.Paragraph(tag === "UL"
          ? { bullet: { level: 0 }, children: runs(li) }
          : { numbering: { reference: "fawn-numbers", level: 0 }, children: runs(li) }));
      }
    } else if (tag === "TABLE") {
      const rows = Array.from(node.querySelectorAll("tr")).map((tr) => new d.TableRow({
        children: Array.from(tr.children).map((cell) => new d.TableCell({ children: [new d.Paragraph({ children: runs(cell) })] })),
      }));
      if (rows.length) blocks.push(new d.Table({ rows, width: { size: 100, type: d.WidthType.PERCENTAGE } }));
    } else if (tag === "P" || tag === "DIV" || tag === "BLOCKQUOTE" || tag === "PRE") {
      if (Array.from(node.children).some((c) => /^(P|DIV|UL|OL|TABLE|H\d)$/.test(c.tagName))) Array.from(node.childNodes).forEach(walk);
      else blocks.push(new d.Paragraph({ children: runs(node) }));
    } else Array.from(node.childNodes).forEach(walk);
  };
  Array.from(root.childNodes).forEach(walk);
  const doc = new d.Document({
    numbering: { config: [{ reference: "fawn-numbers", levels: [{ level: 0, format: d.LevelFormat.DECIMAL, text: "%1.", alignment: d.AlignmentType.START }] }] },
    sections: [{ children: blocks.length ? blocks : [new d.Paragraph("")] }],
  });
  const blob = await d.Packer.toBlob(doc);
  return blob.arrayBuffer();
}
