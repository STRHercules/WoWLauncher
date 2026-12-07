import crypto from 'node:crypto';

/**
 * One-time tickets that sign a launcher player into Battleforge. The launcher asks for one just
 * before it starts the game; the Battleforge hub redeems it once, with the secret it shares with
 * this service, to learn which launcher account the player is. Tickets live only in memory.
 */
export interface TicketHolder {
	accountId: number;
	username: string;
}

const TICKET_LIFETIME_MS = 2 * 60_000;
const MAX_TICKETS = 4096;
const MIN_SECRET = 32;

export class BattleforgeTickets {
	private readonly tickets = new Map<string, TicketHolder & { expiresAt: number }>();

	constructor(private readonly now: () => number = Date.now) {}

	issue(holder: TicketHolder): { ticket: string; expiresAt: number } {
		const now = this.now();
		for (const [ticket, entry] of this.tickets) if (entry.expiresAt <= now) this.tickets.delete(ticket);
		// Map keeps insertion order, so the first entry is the oldest.
		while (this.tickets.size >= MAX_TICKETS) this.tickets.delete(this.tickets.keys().next().value!);
		const ticket = crypto.randomBytes(32).toString('hex');
		const expiresAt = now + TICKET_LIFETIME_MS;
		this.tickets.set(ticket, { ...holder, expiresAt });
		return { ticket, expiresAt };
	}

	/** Spends a ticket; `null` when it is unknown, expired or already spent. */
	redeem(ticket: string): TicketHolder | null {
		const entry = this.tickets.get(ticket);
		if (!entry) return null;
		this.tickets.delete(ticket);
		if (entry.expiresAt <= this.now()) return null;
		return { accountId: entry.accountId, username: entry.username };
	}
}

/** Whether `presented` is the configured hub secret; always false while none (or a short one) is set. */
export const hubSecretMatches = (configured: string | undefined, presented: string | undefined): boolean => {
	if (!configured || configured.length < MIN_SECRET || !presented) return false;
	const a = crypto.createHash('sha256').update(configured).digest();
	const b = crypto.createHash('sha256').update(presented).digest();
	return crypto.timingSafeEqual(a, b);
};
