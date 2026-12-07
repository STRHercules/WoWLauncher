import assert from "node:assert/strict";
import { test } from "node:test";
import { BattleforgeTickets, hubSecretMatches } from "../src/social/battleforge-tickets.js";

test("a Battleforge ticket redeems once, for its holder, before it expires", () => {
  let now = 1_000;
  const tickets = new BattleforgeTickets(() => now);
  const { ticket } = tickets.issue({ accountId: 7, username: "THRALL" });
  assert.match(ticket, /^[0-9a-f]{64}$/);
  assert.deepEqual(tickets.redeem(ticket), { accountId: 7, username: "THRALL" });
  assert.equal(tickets.redeem(ticket), null, "spent tickets do not redeem again");
  const late = tickets.issue({ accountId: 8, username: "JAINA" }).ticket;
  now += 2 * 60_000;
  assert.equal(tickets.redeem(late), null, "expired tickets do not redeem");
  assert.equal(tickets.redeem("not-a-ticket"), null);
});

test("the hub secret must be configured, long enough, and match", () => {
  const secret = "s".repeat(32);
  assert.equal(hubSecretMatches(secret, secret), true);
  assert.equal(hubSecretMatches(secret, secret + "x"), false);
  assert.equal(hubSecretMatches(secret, undefined), false);
  assert.equal(hubSecretMatches("short", "short"), false);
  assert.equal(hubSecretMatches(undefined, ""), false);
});
