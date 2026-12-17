// Sign in to a Morse account: an email, then the 6-digit code Morse mails to
// it. The same form in the Morse window (first run, the Account page) and in
// the overlay, so it reads and behaves the same everywhere. Whoever shows it
// passes `act`, the channel to the shell:
//   act({ action: "sendCode", email })        -> { ok, email } | { error }
//   act({ action: "verify", email, code })    -> { ok } | { error }
//   act({ action: "provider", provider })     -> { ok } | { error }: Google or GitHub, in
//                                                the browser; resolves once the person is back
//   act({ action: "providerCancel" })
// The account is made the first time an email signs in. `providers` are the
// ones Morse's server has switched on: their buttons come first.

import { useEffect, useRef, useState } from "react";
import { Button, Field, Input, Separator, StatusNote } from "@sam/design-system";
import { ArrowLeftIcon, MailIcon, RotateCwIcon } from "lucide-react";
import { Brand } from "./marks";

export type SignInAnswer = { ok?: boolean; error?: string; email?: string };
export type Provider = "google" | "github";
export type SignInAct = (payload:
  | { action: "sendCode"; email: string }
  | { action: "verify"; email: string; code: string }
  | { action: "provider"; provider: Provider }
  | { action: "providerCancel" }) => Promise<SignInAnswer>;

const PROVIDER_NAMES: Record<Provider, string> = { google: "Google", github: "GitHub" };
const isProvider = (p: unknown): p is Provider => p === "google" || p === "github";

/** The server sends at most one code a minute to an address. */
export const RESEND_AFTER_S = 60;
const CODE_LENGTH = 6;

export function SignInForm({ act, onSignedIn, size = "lg", hint, providers = [] }: {
  act: SignInAct;
  /** The providers Morse's server has on (account.status providers). */
  providers?: readonly string[];
  /** Called once the code worked. */
  onSignedIn?: (email: string) => void;
  size?: "default" | "lg";
  /** Under the email field, before the code is sent. */
  hint?: string;
}) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [sentAt, setSentAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState<Provider | null>(null);
  const offered = providers.filter(isProvider);
  const emailField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);

  useEffect(() => { (sentTo ? codeField : emailField).current?.focus({ preventScroll: true }); }, [sentTo]);
  // The resend wait counts down once a second, only while there is one.
  const wait = sentTo ? Math.max(0, RESEND_AFTER_S - Math.floor((now - sentAt) / 1000)) : 0;
  useEffect(() => {
    if (!wait) return;
    const t = setTimeout(() => setNow(Date.now()), 1000);
    return () => clearTimeout(t);
  }, [wait, now]);

  const send = async () => {
    const e = email.trim();
    if (!e || busy) return;
    setBusy(true); setError("");
    const r = await act({ action: "sendCode", email: e });
    setBusy(false);
    if (r.error) { setError(r.error); return; }
    setSentTo(r.email || e); setCode(""); setSentAt(Date.now()); setNow(Date.now());
  };
  const verify = async (value = code) => {
    const c = value.replace(/\D/g, "");
    if (!sentTo || c.length !== CODE_LENGTH || busy) return;
    setBusy(true); setError("");
    const r = await act({ action: "verify", email: sentTo, code: c });
    setBusy(false);
    if (r.error) { setError(r.error); codeField.current?.select(); return; }
    onSignedIn?.(sentTo);
  };
  // Digits only; the 6th signs in, so a pasted code needs no press.
  const typeCode = (value: string) => {
    const digits = value.replace(/\D/g, "").slice(0, CODE_LENGTH);
    setCode(digits);
    if (error) setError("");
    if (digits.length === CODE_LENGTH) void verify(digits);
  };
  // Google and the rest: their page opens in the browser; this waits for the person to come back.
  const withProvider = async (provider: Provider) => {
    if (busy || waiting) return;
    setWaiting(provider); setError("");
    const r = await act({ action: "provider", provider });
    setWaiting(null);
    if (r.error) { if (!/cancelled|started again/i.test(r.error)) setError(r.error); return; }
    onSignedIn?.(r.email || "");
  };
  const onEnter = (fn: () => void) => (e: { key: string; preventDefault(): void }) => { if (e.key === "Enter") { e.preventDefault(); fn(); } };

  if (waiting) {
    return (
      <div className="flex flex-col items-start gap-3">
        <StatusNote tone="working">Finish signing in with {PROVIDER_NAMES[waiting]} in your browser.</StatusNote>
        <Button variant="ghost" size={size} onClick={() => void act({ action: "providerCancel" })}>Cancel</Button>
      </div>
    );
  }
  if (!sentTo) {
    return (
      <div className="flex flex-col gap-3">
        {offered.length ? (
          <>
            <div className="flex flex-wrap gap-2">
              {offered.map((p) => (
                <Button key={p} variant="outline" size={size} disabled={busy} onClick={() => void withProvider(p)}>
                  <Brand name={p} size="glyph" /> Continue with {PROVIDER_NAMES[p]}
                </Button>
              ))}
            </div>
            <div className="flex items-center gap-3 text-caption text-muted-foreground" role="presentation">
              <Separator className="flex-1" /> or with your email <Separator className="flex-1" />
            </div>
          </>
        ) : null}
        <Field label="Email" htmlFor="morse-sign-in-email" error={error || null} {...(hint ? { hint } : {})}>
          <Input id="morse-sign-in-email" ref={emailField} size={size} type="email" autoComplete="email" placeholder="you@example.com"
            leading={<MailIcon />} value={email} onChange={(e) => { setEmail(e.target.value); if (error) setError(""); }} onKeyDown={onEnter(send)} />
        </Field>
        <Button variant="primary" size={size} kbd="enter" className="self-start" loading={busy} disabled={!email.trim()} onClick={send}>
          Send code
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <Field label="Code" htmlFor="morse-sign-in-code" error={error || null} hint={`Sent to ${sentTo}. Check your email.`}>
        <Input id="morse-sign-in-code" ref={codeField} size={size} font="mono" inputMode="numeric" autoComplete="one-time-code"
          placeholder="123456" value={code} onChange={(e) => typeCode(e.target.value)} onKeyDown={onEnter(() => void verify())} />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" size={size} kbd="enter" loading={busy} disabled={code.length !== CODE_LENGTH} onClick={() => void verify()}>
          Sign in
        </Button>
        <Button variant="ghost" size={size} disabled={busy} onClick={() => { setSentTo(null); setCode(""); setError(""); }}>
          <ArrowLeftIcon /> Use another email
        </Button>
        <Button variant="ghost" size={size} disabled={busy || wait > 0} onClick={send}>
          <RotateCwIcon /> {wait > 0 ? `Send a new code in ${wait}s` : "Send a new code"}
        </Button>
      </div>
    </div>
  );
}
