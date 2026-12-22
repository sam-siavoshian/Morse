// A test run is nobody's use of Morse: it sends no usage statistics, and neither
// does anything it starts. Loaded into every test file: by `bun run test`
// (--import, package.json) and by home.js, for a file that is run by itself.
process.env.MORSE_TELEMETRY = "off";
process.env.DO_NOT_TRACK = "1";
