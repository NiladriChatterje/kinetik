import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';

// ─── "You liked" page ─────────────────────────────────────────────
// GET /matches/liked lists the people the viewer liked; GET
// /matches/liked/:userId/profile opens one of them, read only. The database
// answers by statement.

const VIEWER = '11111111-1111-4111-8111-111111111111';
const LIKED = '22222222-2222-4222-8222-222222222222';
const OTHER = '44444444-4444-4444-8444-444444444444';

const { state, mockQuery } = vi.hoisted(() => {
  const state = {
    listRows: [] as Record<string, any>[],
    likeFound: true,
    userRow: null as Record<string, any> | null,
  };
  const mockQuery = vi.fn(async (sql: string, _params?: any[]) => {
    if (sql.includes('as liked_at_text')) return { rows: state.listRows, rowCount: state.listRows.length };
    if (sql.includes('SELECT 1 FROM user_interactions ui')) {
      return { rows: state.likeFound ? [{ '?column?': 1 }] : [], rowCount: state.likeFound ? 1 : 0 };
    }
    if (sql.includes('FALSE AS liked_you')) {
      return { rows: state.userRow ? [state.userRow] : [], rowCount: state.userRow ? 1 : 0 };
    }
    if (sql.includes('FROM profile_photos')) {
      return {
        rows: [
          { user_id: '22222222-2222-4222-8222-222222222222', id: 'ph1', url: '/uploads/a.webp', thumbnail_url: null, is_primary: true },
          { user_id: '22222222-2222-4222-8222-222222222222', id: 'ph2', url: '/uploads/b.webp', thumbnail_url: null, is_primary: false },
        ],
        rowCount: 2,
      };
    }
    return { rows: [], rowCount: 0 };
  });
  return { state, mockQuery };
});

vi.mock('../services/database', async () => {
  const shared = await vi.importActual<any>('@kinetik/shared');
  return { query: mockQuery, TABLES: shared.TABLES };
});
vi.mock('../services/premiumAccess', () => ({
  hasActivePremium: vi.fn(async () => false),
  getChatAccess: vi.fn(),
  isChatLocked: vi.fn(),
  invalidateFreeChatCache: vi.fn(),
  CHAT_LOCKED: 'CHAT_LOCKED',
}));
vi.mock('../services/blocks', () => ({
  isBlockedPair: vi.fn(async () => false),
  isReportedPair: vi.fn(async () => false),
}));
vi.mock('../services/notificationService', () => ({ notificationEvents: {} }));
vi.mock('../services/eventBus', () => ({ eventBus: { publish: vi.fn(), sendMatchEvent: vi.fn() } }));
vi.mock('../services/redis', () => ({ getRedis: () => ({}), publishChatMessage: vi.fn() }));
vi.mock('../services/photoStorage', () => ({
  savePhoto: vi.fn(),
  saveEncryptedChatFile: vi.fn(),
  getEncryptedChatFileBuffer: vi.fn(),
  deleteChatFile: vi.fn(),
}));

let app: FastifyInstance;
let token: string;

beforeAll(async () => {
  const { matchRoutes } = await import('../routes/matches');
  app = Fastify();
  await app.register(jwt, { secret: 'test-secret' });
  await app.register(matchRoutes, { prefix: '/api/v1/matches' });
  await app.ready();
  token = app.jwt.sign({ sub: VIEWER });
});

afterAll(async () => {
  await app.close();
});

const row = (id: string, extra: Record<string, any> = {}) => ({
  like_id: `9999999${id.slice(-1)}-9999-4999-8999-999999999999`,
  liked_at: '2026-12-01T10:00:00.000Z',
  liked_at_text: '2026-12-01 10:00:00.000000+00',
  action: 'like',
  user_id: id,
  display_name: 'Priya',
  bio: 'Trekker',
  date_of_birth: '1999-05-05',
  is_verified: true,
  dating_category: 'serious',
  photo_url: '/uploads/a.webp',
  thumbnail_url: '/uploads/a_thumb.webp',
  match_id: null,
  ...extra,
});

beforeEach(() => {
  mockQuery.mockClear();
  state.listRows = [];
  state.likeFound = true;
  state.userRow = {
    id: LIKED, display_name: 'Priya', date_of_birth: '1999-05-05', bio: 'Trekker', occupation: null,
    education: null, pronouns: null, is_verified: true, dating_category: 'serious',
    about_answers: null, h3_index: null, liked_you: false,
  };
});

const get = (url: string) =>
  app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

describe('GET /matches/liked', () => {
  it('lists the people the viewer liked, newest first, with match and super like flags', async () => {
    state.listRows = [row(LIKED, { action: 'super_like' }), row(OTHER, { match_id: 'm1' })];
    const res = await get('/api/v1/matches/liked');
    expect(res.statusCode).toBe(200);
    const { liked, nextCursor } = res.json().data;
    expect(liked).toHaveLength(2);
    expect(liked[0]).toMatchObject({ userId: LIKED, displayName: 'Priya', isSuperLike: true, matched: false });
    expect(liked[1]).toMatchObject({ userId: OTHER, isSuperLike: false, matched: true });
    expect(nextCursor).toBeNull();

    const [sql, params] = mockQuery.mock.calls[0];
    expect(params).toEqual([VIEWER, 26]);
    // Only the viewer's own likes, open accounts, no blocks, no rejected likes
    expect(sql).toContain('WHERE ui.actor_id = $1');
    expect(sql).toContain('u.is_active = TRUE');
    expect(sql).toContain('user_blocks');
    expect(sql).toContain('ui.is_mutual = FALSE AND ui.responded_at IS NULL');
  });

  it('gives a cursor when another page exists, and reads after it', async () => {
    state.listRows = [row(LIKED), row(OTHER)];
    let res = await get('/api/v1/matches/liked?limit=1');
    const { liked, nextCursor } = res.json().data;
    expect(liked).toHaveLength(1);
    expect(nextCursor).toEqual(expect.any(String));

    mockQuery.mockClear();
    res = await get(`/api/v1/matches/liked?limit=1&cursor=${nextCursor}`);
    expect(res.statusCode).toBe(200);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('(ui.created_at, ui.id) < ($3::timestamptz, $4::uuid)');
    expect(params).toEqual([VIEWER, 2, '2026-12-01 10:00:00.000000+00', row(LIKED).like_id]);
  });

  it('400 for a cursor this list did not make', async () => {
    const res = await get('/api/v1/matches/liked?cursor=bogus');
    expect(res.statusCode).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('GET /matches/liked/:userId/profile', () => {
  it('returns the full card, every photo included, never marked as liked you', async () => {
    const res = await get(`/api/v1/matches/liked/${LIKED}/profile`);
    expect(res.statusCode).toBe(200);
    const { profile } = res.json().data;
    expect(profile).toMatchObject({ userId: LIKED, displayName: 'Priya', likedYou: false });
    expect(profile.photos).toHaveLength(2);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(params).toEqual([VIEWER, LIKED]);
    expect(sql).toContain('user_blocks');
  });

  it('404 for someone the viewer has no listed like on', async () => {
    state.likeFound = false;
    expect((await get(`/api/v1/matches/liked/${LIKED}/profile`)).statusCode).toBe(404);
  });

  it('404 for a closed account', async () => {
    state.userRow = null;
    expect((await get(`/api/v1/matches/liked/${LIKED}/profile`)).statusCode).toBe(404);
  });

  it('404 for a malformed id, without touching the database', async () => {
    expect((await get('/api/v1/matches/liked/not-a-user/profile')).statusCode).toBe(404);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
