// The version of this Morse: the service reports it in `status`, the CLI
// prints it, and the desktop app compares it with the service it finds running
// (app/daemon.js), so an app update never talks to the old service. It is the
// desktop app's version too: app/package.json must say the same (a test
// checks), and a release bumps both (docs/dev/releasing.md).
export const VERSION = "2.1.25";
