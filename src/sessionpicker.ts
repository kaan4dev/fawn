import { invoke } from "@tauri-apps/api/core";
import type { Tabs, Workspace } from "./tabs";
import * as palette from "./palette";
import { ago } from "./sessionlib";

export const AGENT = { claude: "Claude", codex: "Codex" } as const;

export interface Session { agent: "claude" | "codex"; id: string; title: string; updated: number }

/** Past conversations of a project; Enter resumes one in a new terminal. */
export async function pickSession(kind: "claude" | "codex" | null, w: Workspace, tabs: Tabs) {
  let all: Session[] | null = null;
  palette.openList({
    placeholder: `Resume a ${kind ? AGENT[kind] : "Claude or Codex"} conversation in ${w.name}`,
    empty: "No past conversations for this project.",
    onClose: () => tabs.active?.term.focus(),
    items: async (q) => {
      all ??= (await invoke<Session[]>("agent_sessions", { root: w.root })).filter((s) => !kind || s.agent === kind);
      return all
        .map((s) => ({ s, score: palette.fuzzy(q, s.title, 0) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => (q ? b.score - a.score : 0))
        .map(({ s }) => ({
          label: s.title,
          detail: `${AGENT[s.agent]}, ${ago(s.updated)}`,
          run: () => tabs.goAI(s.agent, true, w, { session: s.id }),
        }));
    },
  });
}
