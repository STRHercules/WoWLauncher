export interface SocialEvent {
	seq: number;
	type: 'friend_request' | 'friend_accepted' | 'friend_removed' | 'message' | 'group_message' | 'presence' | 'community_message' | 'community_invite' | 'community_removed';
	at: number;
	data: Record<string, unknown>;
}

const KEEP = 100;

/**
 * Per-account event log plus live subscribers. Sequence numbers start at the boot time so they keep rising
 * across restarts. Events are transient notifications: history stays in the message stores.
 */
export class EventHub {
	private seq = Date.now();
	private readonly log = new Map<number, SocialEvent[]>();
	private readonly listeners = new Map<number, Set<(event: SocialEvent) => void>>();

	head(): number {
		return this.seq;
	}

	emit(accountId: number, type: SocialEvent['type'], data: Record<string, unknown>): void {
		const event: SocialEvent = { seq: ++this.seq, type, at: Date.now(), data };
		const events = this.log.get(accountId) ?? [];
		events.push(event);
		if (events.length > KEEP) events.shift();
		this.log.set(accountId, events);
		for (const listener of this.listeners.get(accountId) ?? []) listener(event);
	}

	/** Events the caller missed. A cursor from before a restart or past the retained window returns reset. */
	since(accountId: number, after: number): { events: SocialEvent[]; reset: boolean } {
		const events = this.log.get(accountId) ?? [];
		const reset = after > this.seq || (events.length >= KEEP && events[0]!.seq > after + 1);
		return { events: events.filter(event => event.seq > after), reset };
	}

	subscribe(accountId: number, listener: (event: SocialEvent) => void): () => void {
		const set = this.listeners.get(accountId) ?? new Set();
		set.add(listener);
		this.listeners.set(accountId, set);
		return () => {
			set.delete(listener);
			if (!set.size) this.listeners.delete(accountId);
		};
	}
}
