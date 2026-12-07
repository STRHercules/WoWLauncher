import crypto from 'node:crypto';
import { ApiError, type SocialService } from './service.js';
import type { Account, Community, CommunityChannel, CommunityMember, CommunityMessage, CommunityRole, Store } from './store.js';
import { formatTag } from './store.js';

export interface CommunityLimits {
	maxMembers: number;
	maxChannels: number;
	maxOwned: number;
	maxJoined: number;
	retentionDays: number;
	messageLength: number;
}
export const defaultCommunityLimits = (): CommunityLimits => ({ maxMembers: 200, maxChannels: 20, maxOwned: 3, maxJoined: 10, retentionDays: 365, messageLength: 2000 });

export const rank: Record<CommunityRole, number> = { owner: 4, admin: 3, moderator: 2, member: 1 };
const text = (value: unknown, max: number, label: string, required = false) => {
	const clean = typeof value === 'string' ? value.trim() : '';
	if (required && !clean) throw new ApiError(400, 'invalid_input', `${label} is required.`);
	if (clean.length > max) throw new ApiError(400, 'invalid_input', `${label} must be ${max} characters or fewer.`);
	return clean;
};
const CHANNEL_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const roleName = (value: unknown): Exclude<CommunityRole, 'owner'> => {
	if (value !== 'admin' && value !== 'moderator' && value !== 'member') throw new ApiError(400, 'invalid_role', 'Choose admin, moderator or member.');
	return value;
};

/**
 * Persistent communities: roles, text channels, invitations, moderation, history and notification controls.
 * Every operation checks the caller's role; account blocks hide a blocked player's messages from the blocker.
 */
export class CommunityService {
	limits = defaultCommunityLimits();

	constructor(private readonly store: Store, private readonly social: SocialService) {}

	private get data() {
		const d = this.store.socialData;
		d.communities ??= [];
		d.communityMessages ??= [];
		d.communityReads ??= {};
		d.nextCommunityId ??= 1;
		d.nextCommunityMessageId ??= 1;
		return d as typeof d & { communities: Community[]; communityMessages: CommunityMessage[]; communityReads: Record<string, number>; nextCommunityId: number; nextCommunityMessageId: number };
	}
	private blocked(a: number, b: number) {
		return this.social.chat?.blocked(a, b) === true;
	}

	// ---- lookups and permission checks -------------------------------------
	private community(id: unknown): Community {
		const found = this.data.communities.find((c) => c.id === Number(id));
		if (!found) throw new ApiError(404, 'unknown_community', 'That community no longer exists.');
		return found;
	}
	private member(community: Community, accountId: number): CommunityMember | undefined {
		return community.members.find((m) => m.accountId === accountId);
	}
	/** Throws unless the caller belongs to the community and holds at least the given role. */
	private require(community: Community, account: Account, minimum: CommunityRole = 'member'): CommunityMember {
		const me = this.member(community, account.id);
		if (!me) throw new ApiError(403, 'not_a_member', 'You are not in that community.');
		if (rank[me.role] < rank[minimum]) throw new ApiError(403, 'forbidden', `That needs the ${minimum} role or higher.`);
		return me;
	}
	private target(community: Community, tag: unknown): CommunityMember {
		const player = this.social.findByHandle(String(tag ?? ''));
		const found = player && this.member(community, player.id);
		if (!found) throw new ApiError(404, 'unknown_member', 'That player is not in this community.');
		return found;
	}
	/** Moderation only reaches people ranked below the actor. */
	private outranks(actor: CommunityMember, target: CommunityMember) {
		if (rank[actor.role] <= rank[target.role]) throw new ApiError(403, 'forbidden', 'You can only act on members ranked below you.');
	}
	private channel(community: Community, id: unknown): CommunityChannel {
		const found = community.channels.find((c) => c.id === Number(id));
		if (!found) throw new ApiError(404, 'unknown_channel', 'That channel no longer exists.');
		return found;
	}
	private joinedCount(accountId: number) {
		return this.data.communities.filter((c) => this.member(c, accountId)).length;
	}
	private audience(community: Community, except: number, predicate: (m: CommunityMember) => boolean = () => true) {
		return community.members.filter((m) => m.accountId !== except && predicate(m));
	}

	// ---- wires ---------------------------------------------------------------
	private memberWire(viewer: Account, m: CommunityMember) {
		const account = this.social.accountFor(m.accountId);
		return { tag: this.social.handleFor(viewer.id, m.accountId), displayName: account?.displayName ?? 'Unknown', role: m.role,
			joinedAt: new Date(m.joinedAt).toISOString(), muted: !!m.mutedUntil && m.mutedUntil > Date.now() };
	}
	private summary(viewer: Account, c: Community) {
		const me = this.member(c, viewer.id)!;
		return { id: c.id, name: c.name, description: c.description, role: me.role, notify: me.notify, memberCount: c.members.length,
			owner: this.social.handleFor(viewer.id, c.ownerId),
			channels: c.channels.slice().sort((a, b) => a.position - b.position).map((ch) => ({ id: ch.id, name: ch.name, topic: ch.topic, postRole: ch.postRole,
				unread: this.unread(c, ch, viewer.id) })) };
	}
	private messageWire(viewer: Account, m: CommunityMessage) {
		return { id: m.id, communityId: m.communityId, channelId: m.channelId, from: this.social.handleFor(viewer.id, m.from),
			displayName: this.social.accountFor(m.from)?.displayName ?? 'Unknown', body: m.body, createdAt: new Date(m.createdAt).toISOString() };
	}
	private unread(c: Community, ch: CommunityChannel, accountId: number) {
		const last = this.data.communityReads[`${c.id}:${ch.id}:${accountId}`] ?? 0;
		return this.data.communityMessages.filter((m) => m.communityId === c.id && m.channelId === ch.id && m.id > last && m.from !== accountId && !this.blocked(accountId, m.from)).length;
	}

	// ---- communities ---------------------------------------------------------
	list(account: Account) {
		return { communities: this.data.communities.filter((c) => this.member(c, account.id)).map((c) => this.summary(account, c)), invites: this.pendingFor(account) };
	}
	get(account: Account, id: unknown) {
		const c = this.community(id);
		const me = this.require(c, account);
		return { ...this.summary(account, c), members: c.members.map((m) => this.memberWire(account, m)),
			...(rank[me.role] >= rank.moderator ? { invites: c.invites.filter((i) => i.expiresAt > Date.now() && i.uses < i.maxUses).map((i) => ({ code: i.code, uses: i.uses, maxUses: i.maxUses, expiresAt: new Date(i.expiresAt).toISOString() })) } : {}) };
	}
	async create(account: Account, name: unknown, description: unknown) {
		const owned = this.data.communities.filter((c) => c.ownerId === account.id).length;
		if (owned >= this.limits.maxOwned) throw new ApiError(403, 'limit', `You can own up to ${this.limits.maxOwned} communities.`);
		if (this.joinedCount(account.id) >= this.limits.maxJoined) throw new ApiError(403, 'limit', `You can be in up to ${this.limits.maxJoined} communities.`);
		const community: Community = {
			id: this.data.nextCommunityId++, name: text(name, 40, 'Name', true), description: text(description, 300, 'Description'), ownerId: account.id,
			createdAt: Date.now(), members: [{ accountId: account.id, role: 'owner', joinedAt: Date.now(), notify: 'all' }],
			channels: [{ id: 1, name: 'general', topic: '', postRole: 'member', position: 0, createdAt: Date.now() }],
			invites: [], pending: [], bans: [], nextChannelId: 2,
		};
		this.data.communities.push(community);
		await this.store.saveSocial();
		return this.summary(account, community);
	}
	async update(account: Account, id: unknown, patch: { name?: unknown; description?: unknown }) {
		const c = this.community(id);
		this.require(c, account, 'admin');
		if (patch.name !== undefined) c.name = text(patch.name, 40, 'Name', true);
		if (patch.description !== undefined) c.description = text(patch.description, 300, 'Description');
		await this.store.saveSocial();
		return this.summary(account, c);
	}
	async remove(account: Account, id: unknown) {
		const c = this.community(id);
		this.require(c, account, 'owner');
		this.data.communities = this.data.communities.filter((x) => x !== c);
		this.data.communityMessages = this.data.communityMessages.filter((m) => m.communityId !== c.id);
		for (const key of Object.keys(this.data.communityReads)) if (key.startsWith(`${c.id}:`)) delete this.data.communityReads[key];
		for (const m of c.members) if (m.accountId !== account.id) this.social.events.emit(m.accountId, 'community_removed', { communityId: c.id, name: c.name });
		await this.store.saveSocial();
		return { deleted: true };
	}

	// ---- channels --------------------------------------------------------------
	async createChannel(account: Account, id: unknown, input: { name?: unknown; topic?: unknown; postRole?: unknown }) {
		const c = this.community(id);
		this.require(c, account, 'admin');
		if (c.channels.length >= this.limits.maxChannels) throw new ApiError(403, 'limit', `A community can have up to ${this.limits.maxChannels} channels.`);
		const name = text(input.name, 32, 'Channel name', true).toLowerCase();
		if (!CHANNEL_NAME.test(name)) throw new ApiError(400, 'invalid_input', 'Channel names use lowercase letters, numbers and dashes.');
		if (c.channels.some((ch) => ch.name === name)) throw new ApiError(409, 'duplicate', 'A channel with that name exists.');
		const postRole = input.postRole === undefined ? 'member' : roleName(input.postRole);
		const channel: CommunityChannel = { id: c.nextChannelId++, name, topic: text(input.topic, 120, 'Topic'), postRole, position: c.channels.length, createdAt: Date.now() };
		c.channels.push(channel);
		await this.store.saveSocial();
		return { channel };
	}
	async updateChannel(account: Account, id: unknown, channelId: unknown, patch: { name?: unknown; topic?: unknown; postRole?: unknown }) {
		const c = this.community(id);
		this.require(c, account, 'admin');
		const ch = this.channel(c, channelId);
		if (patch.name !== undefined) {
			const name = text(patch.name, 32, 'Channel name', true).toLowerCase();
			if (!CHANNEL_NAME.test(name)) throw new ApiError(400, 'invalid_input', 'Channel names use lowercase letters, numbers and dashes.');
			if (c.channels.some((x) => x !== ch && x.name === name)) throw new ApiError(409, 'duplicate', 'A channel with that name exists.');
			ch.name = name;
		}
		if (patch.topic !== undefined) ch.topic = text(patch.topic, 120, 'Topic');
		if (patch.postRole !== undefined) ch.postRole = roleName(patch.postRole);
		await this.store.saveSocial();
		return { channel: ch };
	}
	async removeChannel(account: Account, id: unknown, channelId: unknown) {
		const c = this.community(id);
		this.require(c, account, 'admin');
		const ch = this.channel(c, channelId);
		if (c.channels.length <= 1) throw new ApiError(400, 'last_channel', 'A community keeps at least one channel.');
		c.channels = c.channels.filter((x) => x !== ch);
		this.data.communityMessages = this.data.communityMessages.filter((m) => !(m.communityId === c.id && m.channelId === ch.id));
		await this.store.saveSocial();
		return { deleted: true };
	}

	// ---- joining and invitations ---------------------------------------------
	private addMember(c: Community, account: Account) {
		if (c.bans.includes(account.id)) throw new ApiError(403, 'banned', 'You cannot join this community.');
		if (this.member(c, account.id)) throw new ApiError(409, 'already_member', 'You are already in this community.');
		if (c.members.length >= this.limits.maxMembers) throw new ApiError(403, 'full', 'This community is full.');
		if (this.joinedCount(account.id) >= this.limits.maxJoined) throw new ApiError(403, 'limit', `You can be in up to ${this.limits.maxJoined} communities.`);
		if (c.members.some((m) => this.blocked(account.id, m.accountId) && rank[m.role] >= rank.admin)) throw new ApiError(403, 'blocked', 'You cannot join this community.');
		c.members.push({ accountId: account.id, role: 'member', joinedAt: Date.now(), notify: 'all' });
	}
	async createInvite(account: Account, id: unknown, options: { maxUses?: unknown; hours?: unknown }) {
		const c = this.community(id);
		this.require(c, account, 'moderator');
		const maxUses = Math.min(1000, Math.max(1, Number(options.maxUses) || 10));
		const hours = Math.min(24 * 30, Math.max(1, Number(options.hours) || 24));
		c.invites = c.invites.filter((i) => i.expiresAt > Date.now() && i.uses < i.maxUses).slice(-49);
		const invite = { code: crypto.randomBytes(6).toString('base64url'), createdBy: account.id, createdAt: Date.now(), expiresAt: Date.now() + hours * 3600_000, maxUses, uses: 0 };
		c.invites.push(invite);
		await this.store.saveSocial();
		return { code: invite.code, expiresAt: new Date(invite.expiresAt).toISOString(), maxUses };
	}
	async join(account: Account, code: unknown) {
		const wanted = String(code ?? '').trim();
		const c = this.data.communities.find((x) => x.invites.some((i) => i.code === wanted));
		const invite = c?.invites.find((i) => i.code === wanted);
		if (!c || !invite || invite.expiresAt <= Date.now() || invite.uses >= invite.maxUses) throw new ApiError(404, 'invalid_invite', 'That invite is invalid or has expired.');
		this.addMember(c, account);
		invite.uses++;
		c.pending = c.pending.filter((p) => p.accountId !== account.id);
		await this.store.saveSocial();
		return this.summary(account, c);
	}
	async inviteByTag(account: Account, id: unknown, tag: unknown) {
		const c = this.community(id);
		this.require(c, account, 'moderator');
		const target = this.social.findByHandle(String(tag ?? ''));
		if (!target || target.id === account.id) throw new ApiError(404, 'unknown_player', 'No player with that tag.');
		if (this.blocked(account.id, target.id)) throw new ApiError(403, 'blocked', 'Player unavailable.');
		if (this.member(c, target.id)) throw new ApiError(409, 'already_member', 'That player is already in the community.');
		if (c.bans.includes(target.id)) throw new ApiError(403, 'banned', 'That player is banned from this community.');
		if (!c.pending.some((p) => p.accountId === target.id)) {
			c.pending.push({ accountId: target.id, from: account.id, at: Date.now() });
			await this.store.saveSocial();
			this.social.events.emit(target.id, 'community_invite', { communityId: c.id, name: c.name, from: formatTag(account) });
		}
		return { invited: true };
	}
	private pendingFor(account: Account) {
		return this.data.communities.flatMap((c) => c.pending.filter((p) => p.accountId === account.id).map((p) => ({ communityId: c.id, name: c.name, from: this.social.handleFor(account.id, p.from), at: new Date(p.at).toISOString() })));
	}
	async respondToInvite(account: Account, id: unknown, accept: boolean) {
		const c = this.community(id);
		const index = c.pending.findIndex((p) => p.accountId === account.id);
		if (index < 0) throw new ApiError(404, 'no_invite', 'That invitation no longer exists.');
		c.pending.splice(index, 1);
		if (accept) this.addMember(c, account);
		await this.store.saveSocial();
		return accept ? this.summary(account, c) : { declined: true };
	}
	async leave(account: Account, id: unknown) {
		const c = this.community(id);
		const me = this.require(c, account);
		if (me.role === 'owner') {
			if (c.members.length > 1) throw new ApiError(400, 'owner_leaves', 'Transfer ownership before leaving.');
			return this.remove(account, id);
		}
		c.members = c.members.filter((m) => m !== me);
		await this.store.saveSocial();
		return { left: true };
	}

	// ---- moderation --------------------------------------------------------------
	async kick(account: Account, id: unknown, tag: unknown) {
		const c = this.community(id);
		const actor = this.require(c, account, 'moderator');
		const target = this.target(c, tag);
		this.outranks(actor, target);
		c.members = c.members.filter((m) => m !== target);
		await this.store.saveSocial();
		this.social.events.emit(target.accountId, 'community_removed', { communityId: c.id, name: c.name });
		return { removed: true };
	}
	async ban(account: Account, id: unknown, tag: unknown, remove = false) {
		const c = this.community(id);
		const actor = this.require(c, account, 'admin');
		const player = this.social.findByHandle(String(tag ?? ''));
		if (!player) throw new ApiError(404, 'unknown_player', 'No player with that tag.');
		if (remove) c.bans = c.bans.filter((b) => b !== player.id);
		else {
			const member = this.member(c, player.id);
			if (member) { this.outranks(actor, member); c.members = c.members.filter((m) => m !== member); this.social.events.emit(player.id, 'community_removed', { communityId: c.id, name: c.name }); }
			if (!c.bans.includes(player.id)) c.bans.push(player.id);
		}
		await this.store.saveSocial();
		return { banned: !remove };
	}
	async setRole(account: Account, id: unknown, tag: unknown, role: unknown) {
		const c = this.community(id);
		const actor = this.require(c, account, 'admin');
		const target = this.target(c, tag);
		const next = roleName(role);
		this.outranks(actor, target);
		if (rank[next] >= rank[actor.role]) throw new ApiError(403, 'forbidden', 'You can only grant roles below your own.');
		target.role = next;
		await this.store.saveSocial();
		return { role: next };
	}
	async transferOwnership(account: Account, id: unknown, tag: unknown) {
		const c = this.community(id);
		const me = this.require(c, account, 'owner');
		const target = this.target(c, tag);
		if (target === me) throw new ApiError(400, 'invalid_input', 'Choose someone else.');
		target.role = 'owner';
		me.role = 'admin';
		c.ownerId = target.accountId;
		await this.store.saveSocial();
		return { owner: formatTag(this.social.accountFor(target.accountId)!) };
	}
	async mute(account: Account, id: unknown, tag: unknown, minutes: unknown) {
		const c = this.community(id);
		const actor = this.require(c, account, 'moderator');
		const target = this.target(c, tag);
		this.outranks(actor, target);
		const length = Math.min(60 * 24 * 30, Math.max(0, Number(minutes) || 0));
		target.mutedUntil = length ? Date.now() + length * 60_000 : undefined;
		await this.store.saveSocial();
		return { mutedUntil: target.mutedUntil ? new Date(target.mutedUntil).toISOString() : null };
	}
	async setNotify(account: Account, id: unknown, mode: unknown) {
		if (mode !== 'all' && mode !== 'mentions' && mode !== 'none') throw new ApiError(400, 'invalid_input', 'Choose all, mentions or none.');
		const c = this.community(id);
		this.require(c, account).notify = mode;
		await this.store.saveSocial();
		return { notify: mode };
	}

	// ---- messages ----------------------------------------------------------------
	async send(account: Account, id: unknown, channelId: unknown, body: unknown, requestId = '') {
		const c = this.community(id);
		const me = this.require(c, account);
		const ch = this.channel(c, channelId);
		if (rank[me.role] < rank[ch.postRole]) throw new ApiError(403, 'forbidden', `Only ${ch.postRole}s and above can post in #${ch.name}.`);
		if (me.mutedUntil && me.mutedUntil > Date.now()) throw new ApiError(403, 'muted', 'You are muted in this community.');
		const clean = text(body, this.limits.messageLength, 'Message', true);
		if (requestId && !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) throw new ApiError(400, 'invalid_request_id', 'Invalid request ID.');
		this.social.chat?.rate(`send:${account.id}`, 30);
		const previous = requestId ? this.data.communityMessages.find((m) => m.from === account.id && m.requestId === requestId) : undefined;
		if (previous) {
			if (previous.body !== clean || previous.channelId !== ch.id) throw new ApiError(409, 'request_conflict', 'Request ID already used for different content.');
			return this.messageWire(account, previous);
		}
		const message: CommunityMessage = { id: this.data.nextCommunityMessageId++, communityId: c.id, channelId: ch.id, from: account.id, body: clean, createdAt: Date.now(), requestId: requestId || undefined };
		this.data.communityMessages.push(message);
		await this.store.saveSocial();
		const tag = formatTag(account);
		const mention = (m: CommunityMember) => { const a = this.social.accountFor(m.accountId); return !!a && clean.toLowerCase().includes(`@${(a.tagName ?? '').toLowerCase()}`); };
		for (const m of this.audience(c, account.id, (x) => x.notify === 'all' || (x.notify === 'mentions' && mention(x))))
			if (!this.blocked(account.id, m.accountId))
				this.social.events.emit(m.accountId, 'community_message', { communityId: c.id, channelId: ch.id, id: message.id, from: tag, community: c.name, channel: ch.name });
		// The sender's other surfaces (launcher and game) refresh quietly: own is a signal to reload, never to notify.
		this.social.events.emit(account.id, 'community_message', { communityId: c.id, channelId: ch.id, id: message.id, from: tag, community: c.name, channel: ch.name, own: true });
		return this.messageWire(account, message);
	}
	history(account: Account, id: unknown, channelId: unknown, since = 0, before = Infinity, limit = 50) {
		const c = this.community(id);
		this.require(c, account);
		const ch = this.channel(c, channelId);
		const rows = this.data.communityMessages.filter((m) => m.communityId === c.id && m.channelId === ch.id && m.id > since && m.id < before && !this.blocked(account.id, m.from));
		const page = since > 0 ? rows.slice(0, limit) : rows.slice(-limit);
		return { messages: page.map((m) => this.messageWire(account, m)), hasMore: since > 0 ? rows.length > page.length : rows.length > page.length };
	}
	async deleteMessage(account: Account, id: unknown, messageId: unknown) {
		const c = this.community(id);
		const me = this.require(c, account);
		const message = this.data.communityMessages.find((m) => m.id === Number(messageId) && m.communityId === c.id);
		if (!message) throw new ApiError(404, 'unknown_message', 'That message no longer exists.');
		if (message.from !== account.id) {
			if (rank[me.role] < rank.moderator) throw new ApiError(403, 'forbidden', 'Only moderators can delete other people\'s messages.');
			const author = this.member(c, message.from);
			if (author && rank[author.role] >= rank[me.role]) throw new ApiError(403, 'forbidden', 'You cannot delete messages from someone ranked at or above you.');
		}
		this.data.communityMessages = this.data.communityMessages.filter((m) => m !== message);
		await this.store.saveSocial();
		return { deleted: true };
	}
	async markRead(account: Account, id: unknown, channelId: unknown, cursor: unknown) {
		const c = this.community(id);
		this.require(c, account);
		const ch = this.channel(c, channelId);
		const key = `${c.id}:${ch.id}:${account.id}`;
		const value = Number(cursor);
		if (!Number.isSafeInteger(value) || value < 0) throw new ApiError(400, 'invalid_cursor', 'Invalid read cursor.');
		this.data.communityReads[key] = Math.max(this.data.communityReads[key] ?? 0, value);
		await this.store.saveSocial();
		return { ok: true };
	}
	/** Removes messages older than the admin-configured retention. Returns how many were removed. */
	async prune(now = Date.now()): Promise<number> {
		const cutoff = now - this.limits.retentionDays * 86_400_000;
		const before = this.data.communityMessages.length;
		this.data.communityMessages = this.data.communityMessages.filter((m) => m.createdAt >= cutoff);
		const removed = before - this.data.communityMessages.length;
		if (removed) await this.store.saveSocial();
		return removed;
	}

	/** One dispatcher shared by the launcher endpoint and the in-game bridge. */
	async operate(account: Account, p: Record<string, unknown>): Promise<unknown> {
		const num = (v: unknown, d = 0) => (v === undefined || v === null ? d : Number(v));
		switch (p.op) {
			case 'cList': return this.list(account);
			case 'cGet': return this.get(account, p.id);
			case 'cCreate': return this.create(account, p.name, p.description);
			case 'cUpdate': return this.update(account, p.id, p);
			case 'cDelete': return this.remove(account, p.id);
			case 'cChannelCreate': return this.createChannel(account, p.id, p);
			case 'cChannelUpdate': return this.updateChannel(account, p.id, p.channelId, p);
			case 'cChannelDelete': return this.removeChannel(account, p.id, p.channelId);
			case 'cInviteCreate': return this.createInvite(account, p.id, p);
			case 'cJoin': return this.join(account, p.code);
			case 'cInviteTag': return this.inviteByTag(account, p.id, p.tag);
			case 'cInviteRespond': return this.respondToInvite(account, p.id, p.accept === true);
			case 'cLeave': return this.leave(account, p.id);
			case 'cKick': return this.kick(account, p.id, p.tag);
			case 'cBan': return this.ban(account, p.id, p.tag, p.remove === true);
			case 'cRole': return this.setRole(account, p.id, p.tag, p.role);
			case 'cTransfer': return this.transferOwnership(account, p.id, p.tag);
			case 'cMute': return this.mute(account, p.id, p.tag, p.minutes);
			case 'cNotify': return this.setNotify(account, p.id, p.mode);
			case 'cSend': return { message: await this.send(account, p.id, p.channelId, p.body, typeof p.requestId === 'string' ? p.requestId : '') };
			case 'cHistory': return this.history(account, p.id, p.channelId, num(p.since), p.before === undefined ? Infinity : num(p.before), Math.min(100, Math.max(1, num(p.limit, 50))));
			case 'cMessageDelete': return this.deleteMessage(account, p.id, p.messageId);
			case 'cRead': return this.markRead(account, p.id, p.channelId, p.cursor);
			default: throw new ApiError(400, 'unknown_operation', 'Unsupported community operation.');
		}
	}
}
