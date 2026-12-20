// A system notification without the Morse app: used when the service runs
// alone and a feature calls ctx.notify. The words are passed as arguments or
// environment variables, never put inside a script, so nothing in them runs.
//   macOS:   osascript, `display notification`
//   Linux:   notify-send
//   Windows: PowerShell, a toast through Windows.UI.Notifications

import { execFile } from "node:child_process";

const MAC_SCRIPT = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"];
const WIN_SCRIPT = [
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
  "$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "$x = $t.GetElementsByTagName('text')",
  "$x.Item(0).AppendChild($t.CreateTextNode($env:MORSE_NOTE_TITLE)) > $null",
  "$x.Item(1).AppendChild($t.CreateTextNode($env:MORSE_NOTE_BODY)) > $null",
  // PowerShell's own app id: Windows shows toasts only for an app it knows.
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($t))",
].join("; ");

/** The program and arguments that show { title, body } on this platform; null where there's none. */
export function osNotifyCommand({ title, body = "", featureName = "" }, platform = process.platform) {
  const head = featureName && featureName !== title ? `${title} · ${featureName}` : String(title);
  const text = String(body || "");
  if (platform === "darwin") return { file: "osascript", args: [...MAC_SCRIPT.flatMap((l) => ["-e", l]), head, text] };
  if (platform === "linux" || platform === "freebsd" || platform === "openbsd") return { file: "notify-send", args: ["--app-name=Morse", "--", head, text] };
  if (platform === "win32") return { file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", WIN_SCRIPT], env: { MORSE_NOTE_TITLE: head, MORSE_NOTE_BODY: text } };
  return null;
}

export function osNotify(note, { platform = process.platform, run = execFile } = {}) {
  const cmd = osNotifyCommand(note, platform);
  if (!cmd) return Promise.reject(new Error(`no system notifications on ${platform}`));
  return new Promise((resolve, reject) => {
    run(cmd.file, cmd.args, { timeout: 10_000, windowsHide: true, ...(cmd.env && { env: { ...process.env, ...cmd.env } }) }, (err) => (err ? reject(err) : resolve(true)));
  });
}
