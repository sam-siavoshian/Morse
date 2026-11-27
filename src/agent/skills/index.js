// The skills Morse injects into every agent, and one place every runner reads
// them from.
//
// A "skill" is a self-contained teaching document (a Markdown file beside this
// one) that the agent reads when it needs that knowledge: the Morse Backend,
// native code, and the program capability. The point of this module is that there is a single
// source of truth: a runner makes the skills available by placing the files in
// the agent's workspace under `.reference/skills/` (file-workspace runners:
// Claude Code, Codex) and/or by appending their text to the system prompt
// (the API / self-hosted path, which has no reliable file workspace). The
// briefing points the agent at the workspace copy. Add a skill here (and, if it
// grows past one, an index.md) and every runner picks it up; a brand-new runner
// only has to read from this module too.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const DIR = fileURLToPath(new URL(".", import.meta.url));

// Where runners drop the skills inside the agent's workspace (relative to it),
// and where the briefing tells the agent to read them.
export const WORKSPACE_SKILLS_DIR = ".reference/skills";

// The catalogue. `when` is the one-line trigger the briefing shows.
export const SKILLS = [
  {
    id: "morse-backend",
    title: "the Morse Backend",
    file: "morse-backend.md",
    when: "the feature needs a server, storage, background work or pushes",
  },
  {
    id: "morse-native",
    title: "changing a native app's running code",
    file: "morse-native.md",
    when: "the feature hooks, calls or replaces functions in a native program",
  },
  {
    id: "morse-program",
    title: "the program capability (tabs)",
    file: "morse-program.md",
    when: "the feature must list, open, close or focus the program's own tabs at runtime",
  },
];

// The workspace path the briefing (and the agent) refer to for one skill.
export function skillRef(id) {
  const s = SKILLS.find((x) => x.id === id);
  return `${WORKSPACE_SKILLS_DIR}/${s ? s.file : `${id}.md`}`;
}

export function skillPath(skill) {
  return path.join(DIR, skill.file);
}

export function readSkill(skill) {
  return readFileSync(skillPath(skill), "utf8");
}

// The files to place into the agent's workspace: [{ src (abs), dest (rel) }].
// File-workspace runners copy these; the briefing points at `dest`.
export function skillFiles() {
  return SKILLS.map((s) => ({ src: skillPath(s), dest: `${WORKSPACE_SKILLS_DIR}/${s.file}` }));
}

// Every skill as one block of text, for runners that append to the system
// prompt instead of (or as well as) placing files. Each block names its
// workspace path so the agent can cite it.
export function skillsText() {
  return SKILLS
    .map((s) => `===== SKILL: ${s.title} (also in your workspace at ${skillRef(s.id)}) =====\n\n${readSkill(s)}`)
    .join("\n\n");
}

export default { SKILLS, WORKSPACE_SKILLS_DIR, skillRef, skillPath, readSkill, skillFiles, skillsText };
