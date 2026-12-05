import { describe, expect, test } from "vitest";
import { questionOf, gist, screenAsk, isQuestion } from "../src/reply";

describe("agent replies", () => {
  test("a reply that ends on a question is a question for you", () => {
    expect(questionOf("Ekledim.\n\nPaleti de değiştireyim mi?")).toBe("Paleti de değiştireyim mi?");
    expect(questionOf("Done: 3 files.\n\nThe tests pass. **Which option do you prefer, A or B?**")).toBe("Which option do you prefer, A or B?");
    expect(questionOf("Report\n- a\n- b\n\nŞunu mu kastettin (koc-holding)?")).toBe("Şunu mu kastettin (koc-holding)?");
  });
  test("a question earlier in the reply, or none, is not", () => {
    expect(questionOf("Why did it fail? The path was wrong.\n\nFixed and pushed.")).toBe("");
    expect(questionOf("All done.")).toBe("");
    expect(questionOf("")).toBe("");
    expect(questionOf("Run this:\n\n```\nls ?\n```")).toBe("");
  });
  test("Turkish questions without a question mark", () => {
    expect(questionOf("Hazır.\n\nŞimdi release keseyim mi")).toBe("Şimdi release keseyim mi");
    expect(questionOf("Testler geçti. Kurmamı ister misin.")).toBe("Kurmamı ister misin.");
    expect(questionOf("İki yol var.\n\nHangisini istediğini söyle.")).toBe("Hangisini istediğini söyle.");
    expect(questionOf("Planı yazdım.\n\nOnayını bekliyorum.")).toBe("Onayını bekliyorum.");
    expect(questionOf("Dosyayı sildim, mimari değişmedi.")).toBe("");
  });
  test("English asks without a question mark", () => {
    expect(questionOf("Two ways to do it.\n\nLet me know which one you prefer.")).toBe("Let me know which one you prefer.");
    expect(questionOf("Plan is ready. Please confirm before I run the migration.")).toBe("Please confirm before I run the migration.");
  });
  test("options after the question still count", () => {
    expect(questionOf("Bitti.\n\nHangisini yapayım?\n\n1. Hızlı yol\n2. Temiz yol")).toBe("Hangisini yapayım?");
    expect(questionOf("Done.\n\nWhich would you like:\n- keep it\n- drop it")).toBe("Which would you like:");
    expect(questionOf("Two things to decide:\n\n1. Should I bump the version?\n2. Should I push?")).toBe("Should I bump the version?");
    expect(questionOf("Changes:\n\n- a.ts\n- b.ts")).toBe("");
  });
  test("a short recommendation after the question", () => {
    expect(questionOf("Hangisini yapayım?\n\nÖnerim 1 ve 3.")).toBe("Hangisini yapayım?");
    expect(questionOf("Should I merge it?\nI recommend waiting for CI.")).toBe("Should I merge it?");
  });
  test("polite closers are not questions", () => {
    expect(questionOf("Fixed it.\n\nAnything else?")).toBe("");
    expect(questionOf("Done.\n\nLet me know if you need anything else.")).toBe("");
    expect(questionOf("Tamamdır.\n\nBaşka bir şey olursa yaz.")).toBe("");
    expect(isQuestion("Başka bir şey var mı?")).toBe(false);
  });
  test("gist is the first sentence", () => {
    expect(gist("**Park tamam.** Açık kalan iki iş var.\n\nDetay")).toBe("Park tamam.");
  });
});

describe("choice menus on an agent's screen", () => {
  test("Claude's permission prompt", () => {
    const screen = [
      "╭──────────────────────────────────────────╮",
      "│ Edit file                                 │",
      "│ src/main.ts                               │",
      "│ Do you want to make this edit to main.ts? │",
      "│ ❯ 1. Yes                                  │",
      "│   2. Yes, allow all edits during this session (shift+tab) │",
      "│   3. No, and tell Claude what to do differently (esc) │",
      "╰──────────────────────────────────────────╯",
    ];
    expect(screenAsk(screen)).toBe("Do you want to make this edit to main.ts?");
  });
  test("a multiple-choice question and Codex's approval", () => {
    expect(screenAsk(["Which database should I use?", "", "❯ 1. Postgres", "  2. SQLite", "", "Enter to select · ↑/↓ to navigate · Esc to cancel"])).toBe("Which database should I use?");
    expect(screenAsk(["Would you like to run the following command?", "  $ rm -rf build", "› 1. Yes, proceed", "  2. No, and tell Codex what to do differently"])).toBe("Would you like to run the following command?");
  });
  test("ordinary output is not a menu", () => {
    expect(screenAsk(["Steps:", "1. Build", "2. Test", "> "])).toBe("");
    expect(screenAsk(["> 1. first thing", "  2. second thing", "esc to interrupt"])).toBe("");
    expect(screenAsk([])).toBe("");
  });
});
