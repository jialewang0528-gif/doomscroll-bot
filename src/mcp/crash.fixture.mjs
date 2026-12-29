// Loaded with --import before a script. Kills the process at one chosen write, as a crash or a closed laptop would.
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import pg from "pg";

const [target, when] = (process.env.CRASH_AT ?? "").split(":");
let count = 0;
const die = () => { process.kill(process.pid, "SIGKILL"); return new Promise(() => {}); };

function wrap(owner, name, half) {
  const real = owner[name];
  owner[name] = async function (...args) {
    if (String(++count) !== target) return real.apply(this, args);
    if (when === "before") return die();
    if (when === "half") return half ? (await real.apply(this, half(args)), die()) : die();
    await real.apply(this, args);
    return die();
  };
}

const halfText = ([path, text, ...rest]) => [path, text.slice(0, Math.floor(text.length * 0.6)), ...rest];
for (const name of ["writeFile", "appendFile"]) wrap(fs, name, halfText);
for (const name of ["rename", "chmod", "rm", "link"]) wrap(fs, name);
wrap(pg.Client.prototype, "query");
syncBuiltinESMExports();
