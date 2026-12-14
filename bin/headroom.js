#!/usr/bin/env node
import { main } from "../dist/cli.js";
main(process.argv.slice(2)).then((code) => { if (typeof code === "number") process.exitCode = code; }, (e) => { console.error(e?.stack ?? e); process.exit(1); });
