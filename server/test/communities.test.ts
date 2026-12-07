import assert from "node:assert/strict";
import { before, test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Store, formatTag, type Account } from "../src/social/store.js";
import { SocialService } from "../src/social/service.js";
import { ChatService } from "../src/social/chat.js";
import { CommunityService } from "../src/social/communities.js";

let social: SocialService, communities: CommunityService, store: Store;
let owner: Account, admin: Account, mod: Account, alice: Account, bob: Account, outsider: Account;
let id = 0;
const tag = (a: Account) => formatTag(a);
const reject = (work: Promise<unknown>, pattern: RegExp, why: string) => assert.rejects(work, pattern, why);

before(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "communities-"));
  store = new Store(dir);
  await store.load();
  social = new SocialService(store);
  social.chat = new ChatService(store, social);
  communities = new CommunityService(store, social);
  social.communities = communities;
  const make = async (name: string) => { await social.register(name, "long enough password", ""); return social.findByUsername(name)!; };
  [owner, admin, mod, alice, bob, outsider] = [await make("ownerone"), await make("adminone"), await make("modone"), await make("aliceone"), await make("bobone"), await make("outsider")];
});

async function fresh(name = "Raid Team") {
  const created = await communities.create(owner, name, "A place to raid");
  id = created.id;
  const { code } = await communities.createInvite(owner, id, { maxUses: 50, hours: 24 });
  for (const a of [admin, mod, alice, bob]) await communities.join(a, code);
  await communities.setRole(owner, id, tag(admin), "admin");
  await communities.setRole(owner, id, tag(mod), "moderator");
  return created;
}

test("creating a community gives a general channel and enforces the owner cap", async () => {
  communities.limits.maxOwned = 2;
  const first = await communities.create(owner, "Alpha", "");
  assert.deepEqual(first.channels.map((c) => c.name), ["general"]);
  assert.equal(first.role, "owner");
  await communities.create(owner, "Beta", "");
  await reject(communities.create(owner, "Gamma", ""), /own up to 2/, "owner cap");
  communities.limits.maxOwned = 10;
  await reject(communities.create(alice, "   ", ""), /Name is required/, "names are required");
});

test("invites, member caps, bans and direct invitations", async () => {
  await fresh("Guild One");
  const info = communities.get(owner, id);
  assert.equal(info.memberCount, 5);
  assert.ok(info.invites?.length, "moderators see invite codes");
  assert.equal(communities.get(alice, id).invites, undefined, "members do not");
  await reject(communities.join(outsider, "nonsense"), /invalid or has expired/, "bad code");
  communities.limits.maxMembers = 5;
  const { code } = await communities.createInvite(mod, id, { maxUses: 5, hours: 1 });
  await reject(communities.join(outsider, code), /full/, "member cap");
  communities.limits.maxMembers = 200;
  await communities.ban(admin, id, tag(bob));
  assert.equal(communities.get(owner, id).memberCount, 4, "banning removes the member");
  await reject(communities.join(bob, code), /cannot join/, "bans stop rejoining");
  await reject(communities.ban(mod, id, tag(alice)), /admin role/, "only admins ban");
  await communities.ban(admin, id, tag(bob), true);
  const seen: any[] = [];
  social.events.subscribe(outsider.id, (e) => seen.push(e));
  await communities.inviteByTag(mod, id, tag(outsider));
  assert.equal(seen.at(-1).type, "community_invite");
  assert.equal(communities.list(outsider).invites.length, 1);
  assert.equal((await communities.respondToInvite(outsider, id, true) as any).name, "Guild One");
  await reject(communities.inviteByTag(mod, id, tag(outsider)), /already in/, "no double membership");
});

test("roles gate channels, moderation and role changes", async () => {
  await fresh("Roles");
  await reject(communities.createChannel(alice, id, { name: "secret" }), /admin role/, "members cannot create channels");
  await reject(communities.createInvite(alice, id, {}), /moderator role/, "members cannot invite");
  const made = await communities.createChannel(admin, id, { name: "announcements", postRole: "moderator" });
  communities.limits.maxChannels = 2;
  await reject(communities.createChannel(admin, id, { name: "extra" }), /up to 2 channels/, "channel cap");
  communities.limits.maxChannels = 20;
  await reject(communities.createChannel(admin, id, { name: "Bad Name!" }), /lowercase/, "channel names are validated");
  await reject(communities.send(alice, id, made.channel.id, "hello"), /Only moderators/, "channel post role");
  await communities.send(mod, id, made.channel.id, "news");
  await reject(communities.kick(mod, id, tag(admin)), /ranked below you/, "moderators cannot kick admins");
  await reject(communities.kick(alice, id, tag(bob)), /moderator role/, "members cannot kick");
  await communities.kick(mod, id, tag(bob));
  await reject(communities.setRole(admin, id, tag(alice), "admin"), /below your own/, "no granting your own rank");
  await communities.setRole(admin, id, tag(alice), "moderator");
  await reject(communities.setRole(mod, id, tag(alice), "member"), /admin role/, "moderators cannot change roles");
  await reject(communities.setRole(admin, id, tag(owner), "member"), /ranked below you/, "nobody demotes the owner");
  await reject(communities.removeChannel(admin, id, 1).then(() => communities.removeChannel(admin, id, made.channel.id)), /at least one channel/, "last channel stays");
});

test("messages: idempotency, mute, unread, history paging and blocks", async () => {
  await fresh("Chatter");
  const general = communities.get(owner, id).channels[0]!.id;
  const first = await communities.send(alice, id, general, "hello", "req_alice_0001");
  const again = await communities.send(alice, id, general, "hello", "req_alice_0001");
  assert.equal(again.id, first.id, "a retried request does not duplicate");
  await reject(communities.send(alice, id, general, "different", "req_alice_0001"), /already used/, "request ids bind to content");
  for (let i = 0; i < 5; i++) await communities.send(mod, id, general, `msg ${i}`);
  assert.equal(communities.get(owner, id).channels[0]!.unread, 6, "unread counts other people's messages");
  const page = communities.history(owner, id, general, 0, Infinity, 3);
  assert.deepEqual(page.messages.map((m) => m.body), ["msg 2", "msg 3", "msg 4"], "the newest page comes first");
  assert.equal(page.hasMore, true);
  const older = communities.history(owner, id, general, 0, page.messages[0]!.id, 10);
  assert.equal(older.messages.length, 3);
  await communities.markRead(owner, id, general, page.messages.at(-1)!.id);
  assert.equal(communities.get(owner, id).channels[0]!.unread, 0);
  await communities.mute(mod, id, tag(alice), 10);
  await reject(communities.send(alice, id, general, "muted?"), /muted/, "muted members cannot post");
  await communities.mute(mod, id, tag(alice), 0);
  await communities.send(alice, id, general, "back");
  await social.chat!.block(owner, tag(alice), false);
  assert.ok(!communities.history(owner, id, general).messages.some((m) => m.from === tag(alice)), "a blocked player's messages are hidden from the blocker");
  assert.ok(communities.history(bob, id, general).messages.some((m) => m.from === tag(alice)), "other members still see them");
  await social.chat!.block(owner, tag(alice), true);
  assert.equal(communities.history(owner, id, general).messages[0]!.from.includes("ownerone"), false, "no logins leak in message wires");
  assert.equal((await reject(communities.send(outsider, id, general, "hi"), /not in that community/, "non-members cannot post"), undefined), undefined);
  await reject(Promise.resolve().then(() => communities.history(outsider, id, general)), /not in that community/, "non-members cannot read");
});

test("notifications respect each member's preference and send tags only", async () => {
  await fresh("Notify");
  const general = communities.get(owner, id).channels[0]!.id;
  const log = (a: Account) => { const events: any[] = []; social.events.subscribe(a.id, (e) => events.push(e)); return events; };
  const [ownerEvents, aliceEvents, bobEvents, modEvents] = [log(owner), log(alice), log(bob), log(mod)];
  await communities.setNotify(alice, id, "none");
  await communities.setNotify(bob, id, "mentions");
  await communities.send(mod, id, general, "plain message");
  assert.equal(ownerEvents.filter((e) => e.type === "community_message").length, 1);
  assert.equal(aliceEvents.filter((e) => e.type === "community_message").length, 0, "notify none stays quiet");
  assert.equal(bobEvents.filter((e) => e.type === "community_message").length, 0, "mentions-only ignores plain messages");
  const own = modEvents.filter((e) => e.type === "community_message");
  assert.equal(own.length, 1, "the sender's other surfaces are told to reload");
  assert.equal(own[0].data.own, true, "and the event says it is their own message");
  await communities.send(mod, id, general, `ping @${bob.tagName}`);
  const hit = bobEvents.find((e) => e.type === "community_message")!;
  assert.equal(hit.data.from, tag(mod));
  assert.ok(!JSON.stringify(hit).includes("modone"), "events never carry logins");
  await reject(communities.setNotify(alice, id, "loud"), /all, mentions or none/, "invalid mode");
});

test("deleting messages, ownership, leaving and removing a community", async () => {
  await fresh("Lifecycle");
  const general = communities.get(owner, id).channels[0]!.id;
  const bobMsg = await communities.send(bob, id, general, "from bob");
  const modMsg = await communities.send(mod, id, general, "from mod");
  await reject(communities.deleteMessage(alice, id, bobMsg.id), /Only moderators/, "members delete only their own");
  await reject(communities.deleteMessage(mod, id, modMsg.id).then(() => communities.deleteMessage(alice, id, modMsg.id)), /Only moderators|no longer exists/, "gone or forbidden");
  await communities.deleteMessage(mod, id, bobMsg.id);
  assert.ok(!communities.history(owner, id, general).messages.some((m) => m.id === bobMsg.id));
  await reject(communities.leave(owner, id), /Transfer ownership/, "an owner cannot just leave");
  await communities.transferOwnership(owner, id, tag(admin));
  assert.equal(communities.get(admin, id).role, "owner");
  assert.equal(communities.get(owner, id).role, "admin", "the old owner becomes an admin");
  await communities.leave(owner, id);
  await reject(Promise.resolve().then(() => communities.get(owner, id)), /not in that community/);
  await reject(communities.remove(mod, id), /owner role/, "only the owner deletes");
  await communities.remove(admin, id);
  await reject(Promise.resolve().then(() => communities.get(admin, id)), /no longer exists/);
});

test("retention removes old community messages and the shared dispatcher works", async () => {
  await fresh("Retention");
  const general = communities.get(owner, id).channels[0]!.id;
  await communities.send(alice, id, general, "ancient");
  await communities.send(alice, id, general, "recent");
  const all = (store.socialData.communityMessages ?? []);
  all.find((m) => m.body === "ancient")!.createdAt = Date.now() - 400 * 86_400_000;
  communities.limits.retentionDays = 365;
  assert.equal(await communities.prune(), 1);
  assert.deepEqual(communities.history(owner, id, general).messages.map((m) => m.body).slice(-1), ["recent"]);
  const viaOp = await communities.operate(alice, { op: "cSend", id, channelId: general, body: "through the dispatcher", requestId: "dispatch_0001" }) as any;
  assert.equal(viaOp.message.body, "through the dispatcher");
  await reject(communities.operate(alice, { op: "cNope" }), /Unsupported community operation/, "unknown ops are refused");
  const listed = await communities.operate(bob, { op: "cList" }) as any;
  assert.ok(listed.communities.some((c: any) => c.id === id));
});
