/**
 * Code blocks in chat messages: coloured by language (the same parsers the preview uses, loaded
 * on demand) and a Copy button. Text only: the code is never run or inserted as HTML.
 */
import { highlightCode, classHighlighter } from "@lezer/highlight";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";

const ALIAS: Record<string, string> = { py: "python", js: "javascript", ts: "typescript", sh: "shell", bash: "shell", zsh: "shell", yml: "yaml", md: "markdown", ps1: "powershell", rs: "rust" };

export async function dressCodeBlocks(root: HTMLElement, copy: (text: string) => void) {
  for (const pre of root.querySelectorAll<HTMLPreElement>("pre")) {
    if (pre.dataset.dressed) continue;
    pre.dataset.dressed = "1";
    const code = pre.querySelector("code");
    const text = (code ?? pre).textContent ?? "";
    const lang = (code?.className.match(/language-([\w+-]+)/)?.[1] ?? "").toLowerCase();
    const btn = document.createElement("button");
    btn.className = "code-copy";
    btn.textContent = "Copy";
    btn.addEventListener("click", (e) => { e.stopPropagation(); copy(text.replace(/\n$/, "")); btn.textContent = "Copied"; setTimeout(() => (btn.textContent = "Copy"), 1400); });
    pre.classList.add("code-block");
    if (lang) { const tag = document.createElement("span"); tag.className = "code-lang"; tag.textContent = lang; pre.append(tag); }
    pre.append(btn);
    if (!lang || !code) continue;
    const desc = LanguageDescription.matchLanguageName(languages, ALIAS[lang] ?? lang, true);
    if (!desc) continue;
    try {
      const support = await desc.load();
      const tree = support.language.parser.parse(text);
      const out = document.createDocumentFragment();
      highlightCode(text, tree, classHighlighter, (t, cls) => {
        if (!cls) { out.append(t); return; }
        const s = document.createElement("span"); s.className = cls; s.textContent = t; out.append(s);
      }, () => out.append("\n"));
      code.replaceChildren(out);
    } catch { /* leave it plain */ }
  }
}
