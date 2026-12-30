import { defineRailway, github, postgres, preserve, project, service, volume } from "railway/iac";

// The branch each environment deploys. Railway's names; the match is exact.
const BRANCHES = { production: "main", Staging: "staging", "callout-trader": "relaydesk" };

// Which callout-trader services exist. A service that is off is left out of the plan,
// so nothing can start it. Turning one off again deletes it from callout-trader
// with its variables. The trader needs the ported schema and a sign-in with a
// password first. README.md has the order for turning one on.
const CALLOUT_TRADER_RUNS = { trader: true, worker: true };

// The port callout-trader's site finds its trader on; the trader has no public address.
const CALLOUT_TRADER_PORT = "3000";

// One file for all Railway environments. `railway config plan` against
// production must always report no changes. Production and Staging are described
// here, never applied from here. Railway does not read this file during deploys.
export default defineRailway((ctx) => {
  const environment = Object.entries(BRANCHES).find(([name]) => ctx.isEnvironment(name));
  // An environment this file has never heard of must not get a trader.
  if (!environment) {
    throw new Error(`.railway/railway.ts does not describe the environment "${ctx.environment}". Expected one of: ${Object.keys(BRANCHES).join(", ")}.`);
  }
  const branch = environment[1];
  const isProd = ctx.isEnvironment("production");
  const isCalloutTrader = ctx.isEnvironment("callout-trader");
  // Refused whatever the token can reach. `apply --plan <file>` does not run this
  // file, so a saved plan gets past the check: never use one.
  if (ctx.command !== "plan" && !isCalloutTrader) {
    throw new Error(`Refusing to ${ctx.command ?? "run an unknown command"} on "${ctx.environment}": this file is only ever applied to callout-trader.`);
  }
  const hasTrader = !isCalloutTrader || CALLOUT_TRADER_RUNS.trader;
  const calloutTraderUrl = "http://${{RobinhoodTradingServer.RAILWAY_PRIVATE_DOMAIN}}:" + CALLOUT_TRADER_PORT;
  const stagingTraderUrl = "https://${{RobinhoodTradingServer.RAILWAY_PUBLIC_DOMAIN}}";
  // Staging services sleep when idle and wake on the next request; the others
  // never sleep. Absent rather than false for production, which has no such key.
  const sleepWhenIdle = ctx.isEnvironment("Staging") ? { sleepApplication: true } : {};

  const Postgres = postgres("Postgres", { region: "us-east4-eqdc4a" });
  // Spread, not replace: the import overwrote the region postgres() had just set,
  // which production tolerates but would leave a new database without one.
  Postgres.deploy = { ...Postgres.deploy, limitOverride: { containers: { cpu: 1, memoryBytes: 1000000000 } } };
  // Null closes a public address on callout-trader's database; leaving the port
  // out would only ignore one that somebody opened.
  Postgres.networking = { privateNetworkEndpoint: "postgres", tcpProxies: { "5432": isCalloutTrader ? null : {} } };
  const postgresVolume = volume("postgres-volume", { alerts: { usage: { "100": {}, "80": {}, "95": {} } }, allowOnlineResize: true, region: "us-east4-eqdc4a", sizeMB: 5000 });
  const RobinhoodTradingServer = service("RobinhoodTradingServer", {
    source: github("Jboltle/RobinhoodTraderAGENTIC", { branch, checkSuites: isCalloutTrader, rootDirectory: "server/" }),
    build: { buildCommand: "", buildEnvironment: "V3", builder: "DOCKERFILE", dockerfilePath: "Dockerfile.server", nixpacksPlan: { providers: ["...", "node"] }, watchPatterns: ["/server/**"] },
    // One Discord token allows one Listener, so only production runs it; the
    // others run the trader alone.
    // Production sets no start command and runs the image's CMD, the supervisor
    // that starts the trader and the Listener. This is the supervisor's own
    // trader command; `npm run trader` needs tsx and src/, which the image omits.
    ...(isProd ? {} : { start: "node dist/trader/index.js" }),
    healthcheck: "/health",
    preDeploy: [],
    replicas: { "us-east4-eqdc4a": 1 },
    deploy: { limitOverride: { containers: { cpu: 0.5, memoryBytes: 1000000000 } }, ...sleepWhenIdle },
    networking: { privateNetworkEndpoint: "robinhoodtradingserver" },
    // Production only. Railway rejects edge caching on a service with no public
    // address, and a new environment has none until `railway domain` is run, so
    // with this set for staging the whole apply fails and creates nothing.
    ...(isProd ? { cdn: { enabled: true } } : {}),
    env: {
      // The Postgres in the same environment, so staging cannot be pointed at
      // production's database by a typo. callout-trader uses Railway's DATABASE_URL
      // name; production and Staging keep the legacy SUPABASE_DB_URL for the Listener.
      ...(isCalloutTrader
        ? { DATABASE_URL: Postgres.env.DATABASE_URL }
        : { SUPABASE_DB_URL: Postgres.env.DATABASE_URL }),
      // Only production can place a real-money order: elsewhere only a paper account
      // trades (server/src/trader/broker/paperAccount.ts). Production's kill switch
      // stays a value held in Railway so it can be flipped there without a file change.
      // callout-trader allows Robinhood OAuth (approval parks orders); staging stays paper_only.
      TRADE_EXECUTION_MODE: isProd ? preserve() : isCalloutTrader ? "approval" : "paper_only",
      // No Discord token outside production: a Listener cannot run there.
      ...(isProd ? { DISCORD_USER_TOKEN: preserve() } : {}),
      // callout-trader gets no broker, Discord or parser keys, so none can be the live ones.
      ...(isCalloutTrader
        ? {
            PORT: CALLOUT_TRADER_PORT,
            DECISION_ENGINE: "parser",
            // Shared Alpaca paper keys; without them Connect Alpaca stays off.
            ALPACA_API_KEY: preserve(),
            ALPACA_API_SECRET: preserve(),
            ALPACA_PAPER: preserve(),
            ALPACA_OWNER_EMAIL: preserve(),
          }
        : {
            // Shared Alpaca paper keys (deployment-level). Under paper_only only the
            // paper account trades; production can still use the same keys for testing.
            ALPACA_API_KEY: preserve(),
            ALPACA_API_SECRET: preserve(),
            ALPACA_PAPER: preserve(),
            ALPACA_OWNER_EMAIL: preserve(),
            DISCORD_ALLOWED_AUTHOR_IDS: preserve(),
            DISCORD_ALLOWED_CHANNEL_IDS: preserve(),
            DISCORD_RECAP_CHANNEL_IDS: preserve(),
            OPENAI_API_KEY: preserve(),
          }),
      JEV_API_KEY: preserve(),
      LLM_MODEL: preserve(),
      NODE_ENV: isCalloutTrader ? "production" : preserve(),
      RH_TOKENS_VAULT_KEY: preserve(),
    },
  });
  const RobinhoodTraderWebsite = service("RobinhoodTraderWebsite", {
    // Only staging's site deploys without waiting for CI.
    source: github("Jboltle/RobinhoodTraderAGENTIC", { branch, checkSuites: !ctx.isEnvironment("Staging"), rootDirectory: "/" }),
    build: { buildCommand: "", buildEnvironment: "V3", builder: "DOCKERFILE", dockerfilePath: "/Dockerfile.client", watchPatterns: ["/client/**"] },
    healthcheck: "/health",
    replicas: { "us-east4-eqdc4a": 1 },
    deploy: { limitOverride: { containers: { cpu: 1, memoryBytes: 1000000000 } }, restartPolicyMaxRetries: 5, ...sleepWhenIdle },
    networking: { privateNetworkEndpoint: "robinhoodtraderagentic" },
    ...(isProd ? { cdn: { defaultTtlSeconds: 86400, enabled: true } } : {}), // as on the trader
    env: {
      // Production's value is a fixed address and is left as it is. The others get
      // a Railway reference to the trader in their own environment, so their
      // site can never drive the production trader. Written as Railway's own
      // ${{ }} syntax because the SDK's `service.env.X` reference is an object
      // and cannot carry the https:// prefix. Without a trader there is nothing
      // to refer to, and the site answers 503 on /api.
      ...(hasTrader ? { API_URL: isProd ? preserve() : isCalloutTrader ? calloutTraderUrl : stagingTraderUrl } : {}),
    },
  });
  // callout-trader only: copies RelayDesk alerts into the database and never trades.
  // It has no web server, so there is no healthcheck.
  const RelayDeskWorker = service("RelayDeskWorker", {
    source: github("Jboltle/RobinhoodTraderAGENTIC", { branch, checkSuites: true, rootDirectory: "server/" }),
    build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile.server", watchPatterns: ["/server/**"] },
    start: "node dist/relaydesk/index.js",
    replicas: { "us-east4-eqdc4a": 1 },
    deploy: { limitOverride: { containers: { cpu: 0.5, memoryBytes: 1000000000 } } },
    env: {
      DATABASE_URL: Postgres.env.DATABASE_URL,
      RELAYDESK_FIREBASE_API_KEY: preserve(),
      RELAYDESK_FIREBASE_REFRESH_TOKEN: preserve(),
      HEALTHCHECKS_WORKER_URL: preserve(),
      // The worker's own notices check. The trader will need a different one.
      HEALTHCHECKS_NOTICE_URL: preserve(),
      NODE_ENV: "production",
    },
  });

  return project("RobinhoodTrader", {
    // @ts-expect-error The pinned SDK's types miss this option. Newer versions have
    // it, but from 3.19.1 on they change what this file describes for production.
    variables: { managed: true },
    resources: [
      ...(hasTrader ? [RobinhoodTradingServer] : []),
      Postgres,
      RobinhoodTraderWebsite,
      // A new database comes with its own volume; declaring one adds a second, unused.
      ...(isCalloutTrader ? [] : [postgresVolume]),
      ...(isCalloutTrader && CALLOUT_TRADER_RUNS.worker ? [RelayDeskWorker] : []),
    ],
  });
});
