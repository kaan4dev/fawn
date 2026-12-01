import type ExcelJS from "exceljs";
import { themeColor } from "./gridlib";

function argb(color: any, wb: ExcelJS.Workbook): string | null {
  if (!color) return null;
  if (color.argb && /^[0-9A-F]{8}$/i.test(color.argb)) return "#" + color.argb.slice(2);
  if (color.theme !== undefined) return themeColor(color.theme, color.tint ?? 0, wb);
  return null;
}

/** Convert workbook styles to inline CSS, treating workbook-provided values as untrusted. */
export function styleCss(cell: ExcelJS.Cell, value: any, wb: ExcelJS.Workbook): string {
  let css = "";
  const f: any = cell.font;
  if (f) {
    if (f.name) {
      const family = String(f.name).replace(/[^\p{L}\p{N} _-]/gu, "");
      if (family) css += `font-family:"${family}",-apple-system,sans-serif;`;
    }
    if (f.size) css += `font-size:${Math.round(f.size * 4 / 3)}px;`;
    if (f.bold) css += "font-weight:700;";
    if (f.italic) css += "font-style:italic;";
    const deco = [f.underline ? "underline" : "", f.strike ? "line-through" : ""].filter(Boolean).join(" ");
    if (deco) css += `text-decoration:${deco};`;
    const col = argb(f.color, wb);
    if (col) css += `color:${col};`;
  }
  const fill: any = cell.fill;
  if (fill?.type === "pattern" && fill.pattern !== "none") {
    const col = argb(fill.fgColor, wb) ?? argb(fill.bgColor, wb);
    if (col) css += `background:${col};`;
  }
  const a: any = cell.alignment ?? {};
  const h = a.horizontal ?? (typeof value === "number" ? "right" : typeof value === "boolean" || (typeof value === "string" && /^#/.test(value)) ? "center" : "left");
  css += `justify-content:${h === "center" || h === "centerContinuous" ? "center" : h === "right" ? "flex-end" : "flex-start"};`;
  css += `align-items:${a.vertical === "top" ? "flex-start" : a.vertical === "middle" ? "center" : "flex-end"};`;
  if (a.wrapText) css += "white-space:normal;";
  if (a.indent) css += `padding-left:${4 + a.indent * 10}px;`;
  const b: any = cell.border;
  if (b) for (const side of ["top", "right", "bottom", "left"]) {
    const s = b[side];
    if (!s?.style) continue;
    const w = s.style === "thick" ? 3 : s.style === "medium" || s.style.startsWith("medium") ? 2 : 1;
    const kind = /dash|dot/i.test(s.style) ? "dashed" : s.style === "double" ? "double" : "solid";
    css += `border-${side}:${s.style === "double" ? 3 : w}px ${kind} ${argb(s.color, wb) ?? "#000"};`;
  }
  return css;
}
