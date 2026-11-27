import { spawnSync } from "node:child_process";
import { cp, readdir, rm } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const out = resolve(root, "dist", "desktop");
const routerOut = resolve(out, "router");

// Only replace generated outputs; a Node runtime placed next to the exe (node\ or node.exe) survives.
const keep = new Set(["node", "node.exe"]);
for (const entry of await readdir(out).catch(() => [])) {
  if (!keep.has(entry.toLowerCase())) await rm(resolve(out, entry), { recursive: true, force: true });
}

const publish = spawnSync(
  "dotnet",
  ["publish", resolve(root, "desktop", "FreeApiRouter.Desktop.csproj"), "-c", "Release", "-o", out, "--nologo"],
  { stdio: "inherit" },
);
if (publish.error) throw publish.error;
if (publish.status !== 0) process.exit(publish.status ?? 1);

// The tray app looks for router\src\index.ts next to the exe.
for (const directory of ["src", "ui"]) await cp(resolve(root, directory), resolve(routerOut, directory), { recursive: true });
for (const file of ["package.json", "config.example.json"]) await cp(resolve(root, file), resolve(routerOut, file));

console.log(`Built ${resolve(out, "FreeApiRouter.exe")}`);
