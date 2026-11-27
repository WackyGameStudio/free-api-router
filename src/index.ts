import { readFileSync } from "node:fs";
import { loadRouterConfig, type LoadedConfig } from "./config.ts";
import { createRouterServer } from "./http-server.ts";
import { LogBuffer, Logger } from "./log.ts";
import { abortableSleep, FreeApiRouter } from "./router.ts";
import { QuotaStore } from "./state.ts";

const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const COMMANDS = ["serve", "token", "config-path", "check", "status", "ui-url"];
const USAGE = `Usage: node src/index.ts [${COMMANDS.join("|")}]`;

function report(loaded: LoadedConfig): void {
  if (loaded.created) process.stderr.write(`Created ${loaded.config.configPath}. Add providers (see config.example.json).\n`);
  if (loaded.tokenAdded) process.stderr.write(`Generated a new local token in ${loaded.config.configPath}.\n`);
  for (const warning of loaded.warnings) process.stderr.write(`warning: ${warning}\n`);
  for (const error of loaded.errors) process.stderr.write(`error: ${error}\n`);
}

function printProviders(loaded: LoadedConfig): void {
  const { providers } = loaded.config;
  if (providers.length === 0) {
    process.stdout.write("providers: none\n");
    return;
  }
  for (const [index, provider] of providers.entries()) {
    const state = !provider.enabled ? "disabled" : provider.configDisabledReason ? `skipped (${provider.configDisabledReason})` : "ready";
    const limits = Object.entries(provider.limits).map(([key, value]) => `${key}=${value}`).join(" ") || "learned at runtime";
    process.stdout.write(
      `${index + 1}. ${provider.id} [${provider.preset}] ${state}\n` +
        `   model=${provider.model} host=${new URL(provider.baseUrl).host} key=${provider.apiKeySource}\n` +
        `   limits: ${limits}; reset=${provider.reset}; concurrency=${provider.concurrency}\n`,
    );
  }
}

function printProfiles(loaded: LoadedConfig): void {
  const { profiles, defaultProfile, configVersion } = loaded.config;
  const fallback = profiles.includes(defaultProfile) ? defaultProfile.id : "none (generic route over every provider)";
  process.stdout.write(`profiles (config version ${configVersion}; "auto" uses ${fallback}):\n`);
  if (profiles.length === 0) process.stdout.write("  none\n");
  for (const profile of profiles) {
    const order = profile.providersListed ? profile.providers.join(", ") || "(none)" : `all (${profile.providers.join(", ") || "none yet"})`;
    const options = [`check=${profile.outputCheck}`, `json=${profile.jsonMode ? "on" : "off"}`];
    if (profile.timeoutMs !== undefined) options.push(`timeout=${profile.timeoutMs / 1_000}s`);
    if (profile.requestDeadlineMs !== undefined) options.push(`deadline=${profile.requestDeadlineMs / 1_000}s`);
    process.stdout.write(`  model "${profile.id}" [${profile.template}]${profile.implicit ? " (implicit)" : ""}: ${order}; ${options.join(" ")}\n`);
  }
  if (configVersion === 1) {
    process.stdout.write("  Version 1 file: the implicit profiles are added automatically. Saving from the settings UI writes version 2, where every profile can be removed.\n");
  }
}

async function main(): Promise<void> {
  const command = process.argv[2] || "serve";
  if (!COMMANDS.includes(command)) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  const loaded = await loadRouterConfig();
  const { config } = loaded;

  if (command === "config-path") {
    process.stdout.write(`${config.configPath}\n`);
    return;
  }
  if (command === "token") {
    if (!config.authToken) {
      report(loaded);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${config.authToken}\n`);
    return;
  }
  if (command === "ui-url") {
    if (!config.authToken) {
      report(loaded);
      process.exitCode = 1;
      return;
    }
    // The token travels in the fragment, which browsers never send to the server.
    process.stdout.write(`http://${config.host}:${config.port}/ui/#token=${encodeURIComponent(config.authToken)}\n`);
    return;
  }
  report(loaded);
  if (command === "check") {
    process.stdout.write(`config: ${config.configPath}\nendpoint: http://${config.host}:${config.port}/v1/chat/completions\n`);
    printProviders(loaded);
    printProfiles(loaded);
    if (loaded.errors.length) process.exitCode = 1;
    return;
  }
  if (command === "status") {
    const store = new QuotaStore(config.statePath);
    await store.load();
    process.stdout.write(`${JSON.stringify(store.snapshot(config.providers), null, 2)}\n`);
    return;
  }
  if (loaded.errors.length) {
    process.stderr.write("Fix the errors above, then run `npm run check`.\n");
    process.exitCode = 1;
    return;
  }

  const logs = new LogBuffer();
  const logger = new Logger(undefined, line => {
    process.stdout.write(`${line}\n`);
    logs.push(line);
  });
  logger.protect(config.authToken);
  for (const provider of config.providers) if (provider.apiKey) logger.protect(provider.apiKey);
  const store = new QuotaStore(config.statePath);
  await store.load();
  const router = new FreeApiRouter(config, store, { fetch: (input, init) => fetch(input, init), now: Date.now, sleep: abortableSleep, logger });
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    logger.log("shutting_down", {});
    server.close();
    server.closeAllConnections();
    void store.flush().finally(() => process.exit(0));
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  const server = createRouterServer({ config, router, store, logger, logs, version: VERSION, shutdown });

  server.on("error", error => {
    logger.log("listen_failed", { error: error.message, port: config.port, hint: "EADDRINUSE: another router is already running on this port" }, "error");
    process.exitCode = 1;
  });
  server.listen(config.port, config.host, () => {
    logger.log("listening", {
      version: VERSION,
      endpoint: `http://${config.host}:${config.port}/v1/chat/completions`,
      config: config.configPath,
      providers: config.providers.filter(provider => provider.enabled && !provider.configDisabledReason).map(provider => provider.id),
      profiles: config.profiles.map(profile => profile.id),
      default_profile: config.defaultProfile.id,
    });
    process.stderr.write(
      `free-api-router ${VERSION} on http://${config.host}:${config.port}/v1/chat/completions\n` +
        `API key for clients: npm run token\nSettings UI: npm run ui-url\n`,
    );
  });

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

void main().catch(error => {
  process.stderr.write(`free-api-router failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
