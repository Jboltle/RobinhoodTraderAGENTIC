import assert from "node:assert/strict";
import { test } from "node:test";
import { createRailwayContext, project } from "railway/iac";
import program from "./railway.ts";

const PAPER_ONLY = { type: "literal", value: "paper_only" };

const evaluate = async (environment: string, command?: string) => program(createRailwayContext({ environment, command }), project);
const resourceNames = async (environment: string): Promise<string[]> =>
  ((await evaluate(environment, "plan")).resources ?? []).flat().map((resource) => resource.name);

for (const environment of ["production", "Staging"]) {
  test(`${environment} can be planned but never applied`, async () => {
    await assert.doesNotReject(evaluate(environment, "plan"));
    await assert.rejects(evaluate(environment, "apply"), /Refusing to apply/);
    await assert.rejects(evaluate(environment), /Refusing to/);
  });
}

test("callout-trader can be planned and applied", async () => {
  await assert.doesNotReject(evaluate("callout-trader", "plan"));
  await assert.doesNotReject(evaluate("callout-trader", "apply"));
});

for (const environment of ["RelayDesk", "Callout-Trader", "staging", "Production", "pr-40", ""]) {
  test(`an unknown environment throws: "${environment}"`, async () => {
    await assert.rejects(evaluate(environment, "plan"), /does not describe the environment/);
  });
}

test("callout-trader includes enabled callout-trader services", async () => {
  assert.deepEqual(await resourceNames("callout-trader"), [
    "RobinhoodTradingServer",
    "Postgres",
    "RobinhoodTraderWebsite",
    "RelayDeskWorker",
  ]);
});

test("callout-trader's database has no public address", async () => {
  const { resources = [] } = await evaluate("callout-trader", "plan");
  const database = resources.flat().find((resource) => resource.name === "Postgres");
  assert.deepEqual((database as { networking?: { tcpProxies?: unknown } }).networking?.tcpProxies, { "5432": null });
});

test("Staging trades on paper only", async () => {
  const { resources = [] } = await evaluate("Staging", "plan");
  const trader = resources.flat().find((resource) => resource.name === "RobinhoodTradingServer");
  assert.deepEqual((trader as { variables?: Record<string, unknown> }).variables?.TRADE_EXECUTION_MODE, PAPER_ONLY);
});

const APPROVAL = { type: "literal", value: "approval" };

test("callout-trader allows Robinhood connect and Alpaca paper", async () => {
  const { resources = [] } = await evaluate("callout-trader", "plan");
  const trader = resources.flat().find((resource) => resource.name === "RobinhoodTradingServer");
  const variables = (trader as { variables?: Record<string, unknown> }).variables ?? {};
  assert.deepEqual(variables.TRADE_EXECUTION_MODE, APPROVAL);
  assert.deepEqual(variables.ALPACA_API_KEY, { type: "preserve" });
});

test("callout-trader wires Postgres as DATABASE_URL, not legacy SUPABASE_DB_URL", async () => {
  const { resources = [] } = await evaluate("callout-trader", "plan");
  const trader = resources.flat().find((resource) => resource.name === "RobinhoodTradingServer");
  const worker = resources.flat().find((resource) => resource.name === "RelayDeskWorker");
  const traderVars = (trader as { variables?: Record<string, unknown> }).variables ?? {};
  const workerVars = (worker as { variables?: Record<string, unknown> }).variables ?? {};
  assert.ok(traderVars.DATABASE_URL);
  assert.equal(traderVars.SUPABASE_DB_URL, undefined);
  assert.ok(workerVars.DATABASE_URL);
  assert.equal(workerVars.SUPABASE_DB_URL, undefined);
});
