// The pictures both pages share: the real marks of the products Morse names
// (stored next to this file, never fetched: app/README.md says where each comes
// from and its licence), the icon of the app Morse is over, and a select whose
// options each carry an icon. All drawn with kit pieces.

import { LogoTile, Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@sam/design-system";
import { AppWindowIcon } from "lucide-react";
import type { ReactNode } from "react";

import claudeCode from "../assets/brands/claude-code.svg?inline";
import codex from "../assets/brands/codex.svg?inline";
import docker from "../assets/brands/docker.svg?inline";
import zai from "../assets/brands/zai.svg?inline";
import openai from "../assets/brands/openai.svg?inline";

export type BrandName = "claude-code" | "codex" | "openai" | "docker" | "zai";

const MARKS: Record<BrandName, { src: string; invertInDark: boolean }> = {
  "claude-code": { src: claudeCode, invertInDark: false },
  codex: { src: codex, invertInDark: true },
  openai: { src: openai, invertInDark: true },
  docker: { src: docker, invertInDark: false },
  zai: { src: zai, invertInDark: false },
};

/** A product's own mark, at an icon's size. */
export function Brand({ name, size = "mark" }: { name: BrandName; size?: "mark" | "glyph" | "tile" }) {
  const m = MARKS[name];
  return <LogoTile src={m.src} variant={size} invertInDark={m.invertInDark} />;
}

/** The mark for a name that is one of these products ("OpenAI API key", "api.openai.com"), else null. */
export function brandFor(text: string | undefined | null): BrandName | null {
  const t = String(text || "").toLowerCase();
  if (/claude/.test(t)) return "claude-code";
  if (/codex/.test(t)) return "codex";
  if (/openai/.test(t)) return "openai";
  if (/docker/.test(t)) return "docker";
  if (/z\.ai|\bglm\b|abliterat/.test(t)) return "zai";
  return null;
}

/** The app Morse is over: its own icon when the shell sent one, else a plain window. */
export function AppIcon({ icon, size = "mark" }: { icon?: string | undefined; size?: "mark" | "glyph" | "tile" }) {
  return icon ? <LogoTile src={icon} variant={size} /> : <AppWindowIcon aria-hidden />;
}

export interface IconOption<T extends string> { value: T; label: string; icon: ReactNode }

/** The kit's ChoiceSelect, with each option's icon before its name. */
export function IconSelect<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: readonly IconOption<T>[];
  onChange: (value: T) => void;
}) {
  const current = options.find((o) => o.value === value) ?? options[0];
  const row = (o: IconOption<T>) => <span className="inline-flex items-center gap-2">{o.icon}{o.label}</span>;
  return (
    <Select
      value={value}
      onValueChange={(next) => { const found = options.find((o) => o.value === next); if (found) onChange(found.value); }}
    >
      <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={label}>
        <SelectValue>{current ? row(current) : value}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {options.map((o) => (
          <SelectItem key={o.value} hideIndicator value={o.value}>{row(o)}</SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
