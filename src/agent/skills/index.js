// The skills Morse gives the model, and the one place they are read from.
//
// A "skill" is a self-contained teaching document (a Markdown file beside this
// one) that the agent reads when it needs that knowledge: how a request is
// engineered, the Morse Backend, native code, and the program capability. They ride in the model's
// instructions after the briefing (instructions.js instructionsText, and the
// local runner's developer message), each under a "SKILL:" heading the
// briefing points at. Add a skill here and every runner, and Morse's server,
// picks it up.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const DIR = fileURLToPath(new URL(".", import.meta.url));

// The catalogue. `when` is the one-line trigger the briefing shows.
export const SKILLS = [
  {
    id: "morse-engineering",
    title: "engineering it: from the request to the build",
    file: "morse-engineering.md",
    when: "always, first: understand the request, turn it into engineering steps, learn the app's architecture, build each step as code; never through the app's own settings, themes or extensions",
  },
  {
    id: "morse-real-route",
    title: "building it the real way",
    file: "morse-real-route.md",
    when: "always: the app's own components and data first, and data the app lacks made, not looked up",
  },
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
  {
    id: "morse-surfaces",
    title: "ways into an app (the surface map)",
    file: "morse-surfaces.md",
    when: "choosing a surface from the dossier: system web views, JVM/Qt/ObjC/Dart/CLR methods, playback audio filters, virtual MIDI/mic, Apple Events/COM, document import, unnamed controls, or host commands",
  },
];

// How the briefing points at one skill: by its heading in the instructions.
export function skillRef(id) {
  const s = SKILLS.find((x) => x.id === id);
  return `the "SKILL: ${s ? s.title : id}" section below`;
}

export function skillPath(skill) {
  return path.join(DIR, skill.file);
}

export function readSkill(skill) {
  return readFileSync(skillPath(skill), "utf8");
}

// Every skill as one block of text, for the end of the model's instructions.
// The files ship with the code and don't change while it runs, so they are
// read once per process, not on every model step.
let allText = null;
export function skillsText() {
  allText ??= SKILLS
    .map((s) => `===== SKILL: ${s.title} =====\n\n${readSkill(s)}`)
    .join("\n\n");
  return allText;
}

export default { SKILLS, skillRef, skillPath, readSkill, skillsText };
