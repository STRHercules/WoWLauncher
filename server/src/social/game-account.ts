import { ApiError, SocialService } from './service.js';
import { verifyPassword } from './store.js';

// Only the server owner chooses this origin; never accept it from a launcher request.
export const gameAccountRequest = async (route: string, body: unknown, token = '', clientIp = '') => {
  const base = (process.env.GAME_API_URL || 'http://127.0.0.1:8095').replace(/\/+$/, '');
  try {
    const response = await fetch(`${base}/launcher/v1/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(clientIp ? { 'X-Launcher-Client-IP': clientIp } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
    const payload = await response.json() as { token?: string; username?: string; accountId?: number; message?: string; error?: string };
    if (!response.ok) throw new ApiError(response.status, payload.error || 'game_account', payload.message || 'The game server rejected the request.');
    return payload;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, 'game_unreachable', 'The game account service is unavailable. Please try again.');
  }
};

export const signInGameAccount = async (
  service: SocialService,
  input: { username: string; password: string; email: string; legacyUsername: string; legacyPassword: string },
  register: boolean,
  clientIp: string
) => {
  const username = input.username.trim();
  if (register) {
    if (!/^[A-Za-z0-9]{3,17}$/.test(username))
      throw new ApiError(400, 'invalid_username', 'Use 3-17 letters or numbers for your account name.');
    if (!/^[\x20-\x7e]{6,16}$/.test(input.password))
      throw new ApiError(400, 'invalid_password', 'Use 6-16 English letters, numbers or symbols for your game password.');
    if (input.email.length > 120 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.email))
      throw new ApiError(400, 'invalid_email', 'Enter a valid email address.');
    // Verify an existing launcher profile before creating its new game identity.
    const previous = service.findByUsername(input.legacyUsername || username);
    if ((input.legacyUsername && !previous) || (previous && (previous.gameAccount ||
      !verifyPassword(input.legacyPassword || input.password, previous.passwordSalt, previous.passwordHash))))
      throw new ApiError(409, 'legacy_profile', 'This launcher profile already exists. Use Sign in if you have a game account, or verify your previous launcher credentials below.');
    await gameAccountRequest('register', { username, password: input.password, email: input.email }, '', clientIp);
  }
  let game: { token?: string; username?: string; accountId?: number } = {};
  try {
    game = await gameAccountRequest('login', { username, password: input.password }, '', clientIp);
    if (!game.token || !game.username) throw new ApiError(502, 'invalid_game_session', 'The game server did not return a valid session.');
    const result = await service.signInGameProfile(game.username, input.password, input.legacyUsername, input.legacyPassword, game.accountId);
    return { ...result, game: { token: game.token, username: game.username } };
  } catch (error) {
    if (game.token) await gameAccountRequest('logout', {}, game.token).catch(() => {});
    if (register) throw new ApiError(503, 'registration_incomplete', 'Your game account was created. Switch to Sign in with the same credentials to finish setting up your launcher profile.');
    throw error;
  }
};
