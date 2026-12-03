import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  ERROR_CODES, REDIS_KEYS,
  SUPER_LIKE_LIMIT_DAILY_FREE, SUPER_LIKE_LIMIT_DAILY_PREMIUM, PREMIUM_DAILY_LIKE_LIMIT,
  EVENT_BUS_CHANNELS, encryptMessage, decryptMessage, getOpeningLine,
  h3ToGeo,
} from '@kinetik/shared';
import { v4 as uuidv4 } from 'uuid';
import { query, TABLES } from '../services/database';
import { transaction } from '@kinetik/shared';
import { notificationEvents } from '../services/notificationService';
import { hasActivePremium, getChatAccess, isChatLocked, invalidateFreeChatCache, CHAT_LOCKED } from '../services/premiumAccess';
import { eventBus } from '../services/eventBus';
import { isBlockedPair, isReportedPair } from '../services/blocks';
import { getRedis, publishChatMessage } from '../services/redis';
import { saveChatImage, ChatImageRejected, saveEncryptedChatFile, getEncryptedChatFileBuffer, deleteChatFile } from '../services/photoStorage';
import { cursorTimestampSql, decodeCursor, encodeCursor, pageLimit } from '../services/listCursor';
import { isMessageId, quoteFromRow, ReplyQuote } from '../services/messageReply';
import { isPlanDayOver } from '../services/planDay';
import { countLikes, likeAllowance } from '../services/likeAllowance';

const MESSAGE_ENCRYPTION_KEY = process.env.MESSAGE_ENCRYPTION_KEY || '';
const redis = getRedis();

/** Extract a MinIO storage key from a chat media URL. */
function chatMediaKeyFromUrl(url: string): string | null {
  if (url.startsWith('/api/v1/matches/media/')) {
    const path = url.split('/api/v1/matches/media/')[1];
    return path ? path.split('?')[0] : null;
  }
  if (url.startsWith('/uploads/')) {
    const key = url.replace('/uploads/', '');
    return key || null;
  }
  return null;
}

// Every chat endpoint answers a locked conversation the same way, so the app
// can show its Premium upsell (see services/premiumAccess.ts).
function sendChatLocked(reply: FastifyReply) {
  return reply.status(402).send({
    success: false,
    error: {
      code: CHAT_LOCKED,
      message: 'Free accounts can chat with one match. Upgrade to Premium to unlock every chat.',
    },
  });
}

/**
 * How many likers a free account may reveal in its lifetime. Answering a
 * revealed like never frees the slot (migration 025).
 */
const FREE_VISIBLE_LIKES = 5;

/**
 * Days a profile the viewer rejected stays out of their Explore: one they
 * passed on, or whose like they discarded. After that it circulates again.
 * Other viewers are unaffected.
 */
const REJECT_COOLDOWN_DAYS = 2;

/**
 * Genders shown to every viewer in the deck and Explore, male and female
 * included. A viewer with one of these genders sees everyone in turn.
 */
const OPEN_GENDERS = ['non_binary', 'other', 'prefer_not_to_say'];

/**
 * Who the viewer ($1) cannot swipe on, for the deck and Explore alike:
 * people they are chatting with (an active match), people with a like
 * waiting on them (those are answered from the Likes list, where a like-back
 * makes the match; one the viewer discarded stays out for the cooldown),
 * people the viewer has a pending like on (they come back only if that like
 * is rejected), people the viewer passed on for the cooldown, and blocks
 * either way. Someone who passed on the viewer stays visible: they can still
 * be liked, and a like-back from their Likes list makes the match.
 */
const NOT_SWIPEABLE_SQL = `
  SELECT user_b_id FROM ${TABLES.MATCHES} WHERE user_a_id = $1 AND is_active = TRUE
  UNION
  SELECT user_a_id FROM ${TABLES.MATCHES} WHERE user_b_id = $1 AND is_active = TRUE
  UNION
  -- Incoming like: a pending one is answered from the Likes list,
  -- not here; one the viewer discarded stays out for the cooldown
  SELECT actor_id FROM ${TABLES.USER_INTERACTIONS}
  WHERE target_id = $1 AND action IN ('like', 'super_like') AND is_mutual = FALSE
    AND (responded_at IS NULL
         OR responded_at > NOW() - INTERVAL '${REJECT_COOLDOWN_DAYS} days')
  UNION
  -- Pending outgoing like: the viewer already liked them; they come
  -- back only if that like is rejected (responded_at set, no match).
  -- A pass keeps them out for the cooldown.
  SELECT target_id FROM ${TABLES.USER_INTERACTIONS}
  WHERE actor_id = $1 AND is_mutual = FALSE
    AND ((action IN ('like', 'super_like') AND responded_at IS NULL)
         OR (action = 'pass'
             AND created_at > NOW() - INTERVAL '${REJECT_COOLDOWN_DAYS} days'))
  UNION
  -- Blocked either way (routes/safety.ts)
  SELECT blocked_id FROM ${TABLES.USER_BLOCKS} WHERE blocker_id = $1
  UNION
  SELECT blocker_id FROM ${TABLES.USER_BLOCKS} WHERE blocked_id = $1
`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The viewer's ($1) active match with `other`, as a LATERAL subquery `m`. */
const SENT_LIKE_MATCH_SQL = (other: string) => `
  SELECT id FROM ${TABLES.MATCHES}
  WHERE is_active = TRUE
    AND ((user_a_id = $1 AND user_b_id = ${other}) OR (user_a_id = ${other} AND user_b_id = $1))
  LIMIT 1`;

/**
 * Which of the viewer's ($1) likes `ui` the "You liked" page lists, joined to
 * the liked user `u` and match `m` (SENT_LIKE_MATCH_SQL): one still waiting,
 * or one that became a match still active. Never across a block.
 */
const SENT_LIKE_LISTED_SQL = `
  ui.action IN ('like', 'super_like')
  AND ((ui.is_mutual = FALSE AND ui.responded_at IS NULL) OR (ui.is_mutual = TRUE AND m.id IS NOT NULL))
  AND NOT EXISTS (
    SELECT 1 FROM ${TABLES.USER_BLOCKS} b
    WHERE (b.blocker_id = $1 AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = $1)
  )`;

/**
 * Profile cards for these user rows, as the deck and the Explore grid show
 * them, and as a liker opened from the Likes list is shown.
 */
async function buildProfileCards(rows: any[], canSeeLikes: boolean) {
  const now = new Date();

  // Fetch photos and interests for all profiles in two batched queries
  // (was one pair of queries per profile — 41 queries per feed request)
  const profileIds = rows.map((row: any) => row.id);
  const photosByUser = new Map<string, any[]>();
  const interestsByUser = new Map<string, any[]>();

  if (profileIds.length > 0) {
    const photosResult = await query(
      `SELECT user_id, id, url, thumbnail_url, is_primary FROM ${TABLES.PROFILE_PHOTOS}
       WHERE user_id = ANY($1) ORDER BY is_primary DESC, order_index ASC`,
      [profileIds],
    );
    for (const p of photosResult.rows) {
      if (!photosByUser.has(p.user_id)) photosByUser.set(p.user_id, []);
      photosByUser.get(p.user_id)!.push(p);
    }

    const interestsResult = await query(
      `SELECT ui.user_id, i.id, i.name, i.emoji, i.category
       FROM ${TABLES.USER_INTERESTS} ui
       JOIN ${TABLES.INTERESTS} i ON i.id = ui.interest_id
       WHERE ui.user_id = ANY($1)`,
      [profileIds],
    );
    for (const i of interestsResult.rows) {
      if (!interestsByUser.has(i.user_id)) interestsByUser.set(i.user_id, []);
      interestsByUser.get(i.user_id)!.push(i);
    }
  }

  return rows.map((row: any) => {
    const age = row.date_of_birth
      ? Math.floor((now.getTime() - new Date(row.date_of_birth).getTime()) / 31557600000)
      : 0;

    // Coarse location = center of the user's res-7 H3 cell (~5 km² hexagon).
    // The client sorts the deck nearest-first from this; exact coordinates
    // never leave the server.
    let approxLocation: { latitude: number; longitude: number } | undefined;
    if (row.h3_index) {
      try {
        approxLocation = h3ToGeo(row.h3_index);
      } catch {
        // Malformed cell — profile simply has no distance
      }
    }

    return {
      approxLocation,
      // Km from the feed origin (own or preferred location); undefined when
      // the viewer has no origin. The app keeps this order when present.
      distanceKm: row.distance_km != null ? Math.max(1, Math.round(Number(row.distance_km))) : undefined,
      userId: row.id,
      displayName: row.display_name,
      age,
      bio: row.bio || '',
      occupation: row.occupation || undefined,
      education: row.education || undefined,
      pronouns: row.pronouns || undefined,
      // What they said they are here for; shown as a badge on their card.
      datingCategory: row.dating_category || undefined,
      photos: (photosByUser.get(row.id) || []).map((p: any) => ({
        id: p.id,
        url: p.url,
        thumbnailUrl: p.thumbnail_url || undefined,
        isPrimary: p.is_primary,
      })),
      interests: (interestsByUser.get(row.id) || []).map((i: any) => ({
        id: i.id,
        name: i.name,
        emoji: i.emoji,
        category: i.category,
      })),
      aboutAnswers: row.about_answers || undefined,
      isVerified: row.is_verified,
      // Set by the explore query and for a liker; undefined (→ false) for
      // the deck. Never sent to free users, who may only see how many liked them.
      likedYou: canSeeLikes && Boolean(row.liked_you),
    };
  });
}

/**
 * One user's row for buildProfileCards, with their distance from the
 * viewer's feed origin (preferred city, else their own location) as the deck
 * card shows it. `likedYou` is what the card may say about them liking the
 * viewer.
 */
async function loadProfileRow(targetId: string, viewerId: string, likedYou: boolean) {
  return query(
    `SELECT u.id, u.display_name, u.date_of_birth, u.bio, u.occupation, u.education,
            u.pronouns, u.is_verified, u.dating_category, u.about_answers, u.h3_index,
            ${likedYou ? 'TRUE' : 'FALSE'} AS liked_you,
            CASE WHEN o.lat IS NULL OR o.lng IS NULL OR u.latitude IS NULL OR u.longitude IS NULL THEN NULL
                 ELSE 6371 * acos(LEAST(1, GREATEST(-1,
                   cos(radians(o.lat)) * cos(radians(u.latitude)) * cos(radians(u.longitude) - radians(o.lng))
                   + sin(radians(o.lat)) * sin(radians(u.latitude)))))
            END AS distance_km
     FROM ${TABLES.USERS} u,
          (SELECT COALESCE(preferred_latitude, latitude) AS lat, COALESCE(preferred_longitude, longitude) AS lng
           FROM ${TABLES.USERS} WHERE id = $2) o
     WHERE u.id = $1 AND u.is_active = TRUE`,
    [targetId, viewerId],
  );
}

export async function matchRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    // Skip JWT auth ONLY for the GET media proxy endpoint — native audio/video
    // players cannot set custom HTTP headers, so they pass the JWT as a query
    // parameter (?token=...). The proxy verifies it manually and has its own
    // access control via the key structure and match-membership DB check.
    //
    // POST /media/:mediaId/view (markMediaViewed) must NOT skip auth — it
    // relies on request.user being populated by jwtVerify().
    if (request.method === 'GET' && request.url.startsWith('/api/v1/matches/media/')) return;
    try {
      await request.jwtVerify();
    } catch {
      reply.status(401).send({
        success: false,
        error: { code: ERROR_CODES.UNAUTHORIZED, message: 'Authentication required' },
      });
    }
  });

  // ─── Get Swipe Profiles ──────────────────────────────
  // Two modes, same response shape, the same people (NOT_SWIPEABLE_SQL):
  //  - default (swipe deck): 20 profiles within the distance preference,
  //    nearest first (a random draw when the viewer has no location)
  //  - ?scope=explore&offset=N&limit=M: paginated browse with no distance
  //    cut-off, deterministic ordering — a cheap indexed OFFSET/LIMIT query,
  //    no ORDER BY RANDOM(). Adds hasMore.
  app.get('/profiles', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const q = request.query as { scope?: string; offset?: string; limit?: string };
    const isExplore = q.scope === 'explore';
    // "Liked you" tags reveal who liked the user, a Premium feature
    const canSeeLikes = await hasActivePremium(userId);
    const exploreOffset = Math.max(0, parseInt(q.offset || '0', 10) || 0);
    const exploreLimit = Math.min(50, Math.max(1, parseInt(q.limit || '24', 10) || 24));

    // Get user's preferences for filtering
    const prefsResult = await query(
      `SELECT age_min, age_max, max_distance_km
       FROM ${TABLES.USER_PREFERENCES} WHERE user_id = $1`,
      [userId],
    );
    const prefs = prefsResult.rows[0] || {};
    const ageMin = prefs.age_min ?? 18;
    const ageMax = prefs.age_max ?? 60;


    // The viewer's own row: gender for the filter, and the feed origin.
    const userResult = await query(
      `SELECT h3_index, date_of_birth, gender, latitude, longitude, preferred_latitude, preferred_longitude
       FROM ${TABLES.USERS} WHERE id = $1`,
      [userId],
    );
    const userRow = userResult.rows[0];
    if (!userRow) {
      return reply.send({ success: true, data: { profiles: [] } });
    }

    // Feed origin: the "preferred location" city if one is set, else the
    // user's own location (GPS, or the signup city). No origin → no geo.
    const originLat: number | null = userRow.preferred_latitude ?? userRow.latitude ?? null;
    const originLng: number | null = userRow.preferred_longitude ?? userRow.longitude ?? null;
    const hasOrigin = originLat != null && originLng != null;
    const maxDistanceKm: number = prefs.max_distance_km ?? 50;

    // Calculate min birth date from age
    const now = new Date();
    const minBirthDate = new Date(now.getFullYear() - ageMax, now.getMonth(), now.getDate()).toISOString().split('T')[0];
    const maxBirthDate = new Date(now.getFullYear() - ageMin, now.getMonth(), now.getDate()).toISOString().split('T')[0];

    // Build gender filter — the viewer's own gender decides who they see:
    // male → female profiles, female → male profiles, and both also see
    // every open-gender profile (non_binary / other / prefer_not_to_say).
    // An open-gender viewer sees everyone, so those profiles are shown to
    // all genders and their owners see all genders.
    let genderFilter = '';
    const genderParams: any[] = [userId, minBirthDate, maxBirthDate];
    if (userRow.gender === 'male' || userRow.gender === 'female') {
      genderFilter = `AND u.gender = ANY($${genderParams.length + 1})`;
      genderParams.push([userRow.gender === 'male' ? 'female' : 'male', ...OPEN_GENDERS]);
    }

    // Great-circle km from the origin to each row (haversine on lat/lng, no
    // extension needed). NULL when the viewer has no origin, so the column is
    // always present and the ORDER BY below can name it.
    let distanceExpr = 'NULL::double precision';
    if (hasOrigin) {
      const latP = `$${genderParams.length + 1}`;
      const lngP = `$${genderParams.length + 2}`;
      genderParams.push(originLat, originLng);
      distanceExpr = `(6371 * acos(LEAST(1, GREATEST(-1,
          cos(radians(${latP})) * cos(radians(u.latitude)) * cos(radians(u.longitude) - radians(${lngP}))
          + sin(radians(${latP})) * sin(radians(u.latitude))))))`;
    }

    // Swipe deck: only people within the max-distance preference, nearest
    // first. Without an origin it stays a random draw over everyone.
    const swipeParams = hasOrigin ? [...genderParams, maxDistanceKm] : genderParams;
    const swipeDistanceWhere = hasOrigin
      ? `AND u.latitude IS NOT NULL AND u.longitude IS NOT NULL AND ${distanceExpr} <= $${swipeParams.length}`
      : '';
    const swipeOrderBy = hasOrigin ? 'ORDER BY distance_km ASC, RANDOM()' : 'ORDER BY RANDOM()';

    // The swipe deck: everyone swipeable, minus the distance cut-off
    const selectAndWhere = `
      SELECT
        u.id,
        u.display_name,
        u.date_of_birth,
        u.bio,
        u.occupation,
        u.education,
        u.pronouns,
        u.is_verified,
        u.dating_category,
        u.about_answers,
        u.h3_index,
        u.latitude,
        u.longitude,
        ${distanceExpr} AS distance_km
      FROM %SOURCE% u
      WHERE u.id != $1
        AND u.is_active = TRUE
        AND u.onboarding_complete = TRUE
        AND u.date_of_birth >= $2
        AND u.date_of_birth <= $3
        ${genderFilter}
        ${swipeDistanceWhere}
        AND u.id NOT IN (${NOT_SWIPEABLE_SQL})
      ${swipeOrderBy}
      LIMIT 20
    `;

    // Explore mode: paginated browse over everyone swipeable
    let profilesResult;
    let hasMore = false;
    if (isExplore) {
      const exploreSql = `
        SELECT
          u.id, u.display_name, u.date_of_birth, u.bio, u.occupation,
          u.education, u.pronouns, u.is_verified, u.dating_category, u.about_answers,
          u.h3_index, u.latitude, u.longitude,
          ${distanceExpr} AS distance_km
        FROM ${TABLES.USERS} u
        WHERE u.id != $1
          AND u.is_active = TRUE
          AND u.onboarding_complete = TRUE
          AND u.date_of_birth >= $2
          AND u.date_of_birth <= $3
          ${genderFilter}
          AND u.id NOT IN (${NOT_SWIPEABLE_SQL})
        -- Explore browses everyone (no distance cut-off) but nearest first
        -- when the viewer has an origin; profiles without a location go last.
        ORDER BY ${hasOrigin ? 'distance_km ASC NULLS LAST, ' : ''}u.created_at DESC, u.id
        OFFSET $${genderParams.length + 1} LIMIT $${genderParams.length + 2}
      `;
      // Fetch one extra row to know whether another page exists
      profilesResult = await query(exploreSql, [...genderParams, exploreOffset, exploreLimit + 1]);
      hasMore = (profilesResult.rowCount ?? 0) > exploreLimit;
      profilesResult.rows = profilesResult.rows.slice(0, exploreLimit);
    } else if (hasOrigin) {
      // Nearest-first must see the whole pool, so no block sample here: the
      // distance cut-off already keeps the candidate set small.
      profilesResult = await query(selectAndWhere.replace('%SOURCE%', TABLES.USERS), swipeParams);
    } else {
      // Try a 10% block sample first — ORDER BY RANDOM() over the sample instead
      // of the whole table. If the sample can't fill 20 (small table, small
      // remaining pool), fall back to the original full-table query, so the
      // result is always exactly what the unsampled query would return.
      profilesResult = await query(
        selectAndWhere.replace('%SOURCE%', `(SELECT * FROM ${TABLES.USERS} TABLESAMPLE SYSTEM (10))`),
        genderParams,
      );
      if ((profilesResult.rowCount ?? 0) < 20) {
        profilesResult = await query(
          selectAndWhere.replace('%SOURCE%', TABLES.USERS),
          genderParams,
        );
      }
    }

    const profiles = await buildProfileCards(profilesResult.rows, canSeeLikes);

    return reply.send({
      success: true,
      data: isExplore ? { profiles, hasMore, offset: exploreOffset } : { profiles },
    });
  });

  // ─── Swipe (Like / Pass / Super Like) ────────────────
  app.post('/swipe', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const { targetUserId, action } = request.body as { targetUserId: string; action: 'like' | 'pass' | 'super_like' };

    if (!targetUserId || !action || !['like', 'pass', 'super_like'].includes(action)) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'targetUserId and action (like|pass|super_like) required' },
      });
    }

    if (targetUserId === userId) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'Cannot interact with yourself' },
      });
    }

    const likes = action === 'like' || action === 'super_like';

    // Every read the checks below need, in one round trip to the database:
    // they do not depend on each other, and each alone is a network round
    // trip (the swipe took two seconds when they ran one after another).
    const [blocked, existing, premium, likeCounts, swiperNameResult, mutualCheck] = await Promise.all([
      isBlockedPair(userId, targetUserId),
      query(
        `SELECT id, action, is_mutual, responded_at FROM ${TABLES.USER_INTERACTIONS}
         WHERE actor_id = $1 AND target_id = $2`,
        [userId, targetUserId],
      ),
      // The same Premium answer the chat gate uses (Play expiry checked, cached)
      hasActivePremium(userId),
      // Likes sent, all-time and today (services/likeAllowance.ts)
      likes ? countLikes(userId) : null,
      // The swiper's name, for notifications
      likes ? query(`SELECT display_name FROM ${TABLES.USERS} WHERE id = $1`, [userId]) : null,
      // Whether the target has already liked this user (regular or super like)
      likes
        ? query(
            `SELECT id, action FROM ${TABLES.USER_INTERACTIONS}
             WHERE actor_id = $1 AND target_id = $2 AND action IN ('like', 'super_like')`,
            [targetUserId, userId],
          )
        : null,
    ]);

    // A blocked pair can never like each other (only a stale card reaches here)
    if (blocked) {
      return reply.status(404).send({
        success: false,
        error: { code: ERROR_CODES.NOT_FOUND, message: 'This profile is no longer available' },
      });
    }

    // Check for existing interaction. A pass, or a like the other person
    // rejected, may be replaced: that person is browsable again in Explore
    // (a pass after REJECT_COOLDOWN_DAYS), so swiping on them has to work. A like still pending, or a mutual one
    // (they are matched), is refused as before.
    const prior = existing.rows[0];
    const priorCanBeReplaced =
      prior && !prior.is_mutual && (prior.action === 'pass' || prior.responded_at !== null);
    if (prior && !priorCanBeReplaced) {
      return reply.status(409).send({
        success: false,
        error: { code: ERROR_CODES.ALREADY_MATCHED, message: 'Already interacted with this user' },
      });
    }

    // Like limit (services/likeAllowance.ts): free accounts get 30 for life,
    // Premium gets 100 a day with no lifetime total. Only right swipes
    // (like / super_like) count; passing left is always free.
    let swipesRemaining: number | undefined;
    let likesPeriod: 'day' | 'lifetime' | undefined;
    if (likeCounts) {
      const allowance = likeAllowance(premium, likeCounts);
      if (allowance.used >= allowance.limit) {
        return reply.status(429).send({
          success: false,
          error: premium
            ? {
                // Not the paywall code: this user already pays. Older apps
                // show this message in their generic "Swipe failed" toast.
                code: ERROR_CODES.DAILY_LIKE_LIMIT_REACHED,
                message: `You've used today's ${allowance.limit} likes. More at midnight.`,
                details: { used: allowance.used, limit: allowance.limit, period: allowance.period },
              }
            : {
                code: ERROR_CODES.SWIPE_LIMIT_REACHED,
                message: `You've used all your free likes. Premium gives you ${PREMIUM_DAILY_LIKE_LIMIT} likes a day.`,
                details: { used: allowance.used, limit: allowance.limit, period: allowance.period },
              },
        });
      }
      // Remaining AFTER this swipe lands (recorded below)
      swipesRemaining = Math.max(0, allowance.limit - allowance.used - 1);
      likesPeriod = allowance.period;
    }

    // Check daily super like limit
    let superLikeRemaining = 0;
    if (action === 'super_like') {
      const dailyLimit = premium ? SUPER_LIKE_LIMIT_DAILY_PREMIUM : SUPER_LIKE_LIMIT_DAILY_FREE;

      const used = await redis.get(REDIS_KEYS.USER_SUPERLIKE_COUNT(userId));
      const usedCount = used ? parseInt(used, 10) : 0;
      superLikeRemaining = Math.max(0, dailyLimit - usedCount);

      if (usedCount >= dailyLimit) {
        return reply.status(429).send({
          success: false,
          error: { code: ERROR_CODES.SUPER_LIKE_LIMIT_REACHED, message: 'Daily super like limit reached' },
        });
      }

      // Increment daily usage with 24h expiry
      const multi = redis.multi();
      multi.incr(REDIS_KEYS.USER_SUPERLIKE_COUNT(userId));
      multi.expire(REDIS_KEYS.USER_SUPERLIKE_COUNT(userId), 86400);
      await multi.exec();
    }

    // Record interaction. The pair is unique, so a replaced pass or rejected
    // like is rewritten in place as a fresh, pending one.
    await query(
      `INSERT INTO ${TABLES.USER_INTERACTIONS} (actor_id, target_id, action)
       VALUES ($1, $2, $3)
       ON CONFLICT (actor_id, target_id) DO UPDATE
         SET action = EXCLUDED.action, is_mutual = FALSE, responded_at = NULL, created_at = NOW()
       RETURNING *`,
      [userId, targetUserId, action],
    );


    // If it's a like or super_like, check for mutual like
    const isSuperLike = action === 'super_like';
    if (swiperNameResult && mutualCheck) {
      const swiperName = swiperNameResult.rows[0]?.display_name || 'Someone';

      if (mutualCheck.rows.length > 0) {
        // Mutual like! Matching is free for everyone; the chat that follows
        // is what Premium unlocks (services/premiumAccess.ts).

        // Create a match (or reuse the active one if a racing
        // request / the Likes-screen respond flow already created it)
        const { match, created } = await getOrCreateActiveMatch(userId, targetUserId);

        if (match) {
          // Mark both interactions as mutual, and read what the response,
          // the event and the notification need, in one round trip
          const [, partnerResult, swiperPhotoResult] = await Promise.all([
            query(
              `UPDATE ${TABLES.USER_INTERACTIONS} SET is_mutual = TRUE, responded_at = NOW()
               WHERE (actor_id = $1 AND target_id = $2) OR (actor_id = $2 AND target_id = $1)`,
              [userId, targetUserId],
            ),
            query(
              `SELECT u.display_name, pp.url as photo_url
               FROM ${TABLES.USERS} u
               LEFT JOIN ${TABLES.PROFILE_PHOTOS} pp ON pp.user_id = u.id AND pp.is_primary = TRUE
               WHERE u.id = $1`,
              [targetUserId],
            ),
            // The swiper's photo, for the match event of a fresh match
            created
              ? query(
                  `SELECT pp.url as photo_url
                   FROM ${TABLES.PROFILE_PHOTOS} pp
                   WHERE pp.user_id = $1 AND pp.is_primary = TRUE`,
                  [userId],
                )
              : null,
          ]);
          const partnerName = partnerResult.rows[0]?.display_name || 'Someone';
          const partnerPhotoUrl = partnerResult.rows[0]?.photo_url || '';

          // Side effects only for a freshly created match — a reused match
          // already had its event, opening line, and notification sent
          if (created) {
            const swiperPhotoUrl = swiperPhotoResult?.rows[0]?.photo_url || '';

            // Auto-send an opening line as the first message. Insert it
            // BEFORE publishing match.created so that the moment either
            // side receives match:new, the conversation (and its unread
            // state) already exists server-side — clients refetch on
            // match:new and must not race a not-yet-written message.
            await sendOpeningLineAsMessage(match.id, userId, targetUserId);

            // Publish `match.created` event via Redis event bus.
            // initiatorId = the user who completed the match (the one who
            // liked back / swiped last). The realtime service passes it
            // through so the client shows the "It's a Match!" modal only to
            // this user — the other side learns about the match via the
            // chat badge (the opening line counts as an unseen message).
            await eventBus.publish(EVENT_BUS_CHANNELS.MATCH_EVENTS, {
              type: 'match.created',
              payload: {
                userAId: userId,
                userBId: targetUserId,
                matchId: match.id,
                userAName: swiperName,
                userAPhotoUrl: swiperPhotoUrl,
                userBName: partnerName,
                userBPhotoUrl: partnerPhotoUrl,
                initiatorId: userId,
                timestamp: new Date().toISOString(),
              },
            }).catch((err) => {
              console.error('[EventBus] Failed to publish match.created:', err);
            });

            notificationEvents
              .newMatch(targetUserId, { matchId: match.id, partnerId: userId, partnerName: swiperName })
              .catch(() => {});
          }

          return reply.status(201).send({
            success: true,
            data: {
              matched: true,
              isSuperLike,
              matchId: match.id,
              partnerName,
              partnerId: targetUserId,
              swipesRemaining,
              likesPeriod,
            },
          });
        }
        // No active match row could be created or found (pair unmatched in a
        // concurrent request) — fall through and treat this as a plain like.
      }

      // Who liked them: Premium always. A free recipient learns who only if
      // this like is revealed — which happens here, at like time, while
      // their lifetime allowance (FREE_VISIBLE_LIKES) has room, in one
      // statement so a concurrent load cannot over-reveal. An already
      // revealed like (a repeat after a rejection) stays revealed and costs
      // nothing. Otherwise the event and push say someone liked them, never
      // who, and the like stays hidden until they subscribe.
      let targetCanSeeLikes = await hasActivePremium(targetUserId);
      if (!targetCanSeeLikes) {
        // The recipient's row is locked first and the like is re-checked as
        // it is stamped, and only a like stamped here is counted: a likes
        // load revealing the same like at the same moment cannot have it
        // counted twice.
        await query(
          `WITH room AS (
             SELECT free_likes_revealed < $3 AS ok FROM ${TABLES.USERS} WHERE id = $1 FOR UPDATE
           ),
           revealed AS (
             UPDATE ${TABLES.USER_INTERACTIONS} SET revealed_at = NOW()
             WHERE actor_id = $2 AND target_id = $1 AND revealed_at IS NULL AND (SELECT ok FROM room)
             RETURNING id
           )
           UPDATE ${TABLES.USERS} SET free_likes_revealed = free_likes_revealed + 1
           WHERE id = $1 AND EXISTS (SELECT 1 FROM revealed)`,
          [targetUserId, userId, FREE_VISIBLE_LIKES],
        );
        const revealed = await query(
          `SELECT revealed_at IS NOT NULL AS revealed FROM ${TABLES.USER_INTERACTIONS}
           WHERE actor_id = $1 AND target_id = $2`,
          [userId, targetUserId],
        );
        targetCanSeeLikes = Boolean(revealed.rows[0]?.revealed);
      }

      // Publish `like.created` event via Redis event bus
      await eventBus.publish(EVENT_BUS_CHANNELS.MATCH_EVENTS, {
        type: 'like.created',
        payload: {
          actorId: targetCanSeeLikes ? userId : null,
          targetId: targetUserId,
          action,
          actorName: targetCanSeeLikes ? swiperName : null,
          timestamp: new Date().toISOString(),
        },
      }).catch((err) => {
        console.error('[EventBus] Failed to publish like.created:', err);
      });

      // Send push notification: it counts the likes waiting, never names them
      notificationEvents.newLike(targetUserId).catch(() => {});

      return reply.send({
        success: true,
        data: {
          matched: false,
          isSuperLike,
          superLikesRemaining: action === 'super_like' ? superLikeRemaining - 1 : undefined,
          swipesRemaining,
          likesPeriod,
        },
      });
    }

    // Pass — just acknowledge
    return reply.send({
      success: true,
      data: { matched: false },
    });
  });

  // ─── Get Incoming Likes ──────────────────────────────
  app.get('/likes', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const q = request.query as { limit?: string; cursor?: string };
    const limit = pageLimit(q.limit, 25, 50);
    const after = q.cursor ? decodeCursor(q.cursor, ['timestamp', 'uuid']) : null;
    if (q.cursor && !after) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'Invalid page cursor' },
      });
    }

    // A free account sees only the likers it has revealed, at most
    // FREE_VISIBLE_LIKES in its lifetime: hidden pending likes are revealed
    // newest-first while reveals remain, and answering a revealed like never
    // frees its slot. The rest are counted but not sent, and the app shows
    // that many blurred cards. Premium sees everyone and reveals nothing.
    const premium = await hasActivePremium(userId);
    if (!premium) {
      // One statement, so two loads at once cannot reveal more than allowed.
      // The stamp re-checks revealed_at: a like another request revealed
      // meanwhile (this one picked from an older snapshot) is not counted again.
      await query(
        `WITH slots AS (
           SELECT GREATEST(0, $2 - free_likes_revealed) AS n
           FROM ${TABLES.USERS} WHERE id = $1 FOR UPDATE
         ),
         pick AS (
           SELECT ui.id FROM ${TABLES.USER_INTERACTIONS} ui
           WHERE ui.target_id = $1 AND ui.action IN ('like', 'super_like')
             AND ui.is_mutual = FALSE AND ui.responded_at IS NULL
             AND ui.revealed_at IS NULL
           ORDER BY ui.created_at DESC
           LIMIT (SELECT n FROM slots)
         ),
         revealed AS (
           UPDATE ${TABLES.USER_INTERACTIONS} SET revealed_at = NOW()
           WHERE id IN (SELECT id FROM pick) AND revealed_at IS NULL RETURNING id
         )
         UPDATE ${TABLES.USERS}
            SET free_likes_revealed = free_likes_revealed + (SELECT COUNT(*) FROM revealed)
          WHERE id = $1`,
        [userId, FREE_VISIBLE_LIKES],
      );
    }

    // Newest first, one page at a time: `cursor` is where the previous page
    // ended, as (liked at, like id), both descending, so a page boundary
    // inside one timestamp is exact. One row more than the page tells
    // whether another exists. A free account only ever has its revealed
    // likes here, so it never has a second page. The count of everyone
    // waiting comes with the first page: the tab badge and, for a free
    // account, the "N more people like you" footer need it whatever is shown.
    const [result, count] = await Promise.all([
      query(
        `SELECT ui.created_at as liked_at,
                ui.is_mutual,
                ui.responded_at,
                ui.revealed_at,
                ui.action,
                u.id as user_id,
                u.display_name,
                u.bio,
                u.date_of_birth,
                u.is_verified,
                u.dating_category,
                pp.url as photo_url,
                pp.thumbnail_url as thumbnail_url,
                ui.id as like_id,
                ${cursorTimestampSql('ui.created_at')} as liked_at_text
         FROM ${TABLES.USER_INTERACTIONS} ui
         JOIN ${TABLES.USERS} u ON u.id = ui.actor_id
         LEFT JOIN LATERAL (
           SELECT url, thumbnail_url
           FROM ${TABLES.PROFILE_PHOTOS}
           WHERE user_id = u.id AND is_primary = TRUE
           LIMIT 1
         ) pp ON TRUE
         WHERE ui.target_id = $1
          AND ui.action IN ('like', 'super_like')
          AND ui.is_mutual = FALSE
          -- Discarded likes are gone for good: /respond stamps responded_at,
          -- and the UNIQUE (actor_id, target_id) constraint means the liker
          -- can never create a fresh row to reappear here.
          AND ui.responded_at IS NULL
          -- A free account sees only the likes it has revealed
          AND ($2::boolean OR ui.revealed_at IS NOT NULL)
          ${after ? 'AND (ui.created_at, ui.id) < ($4::timestamptz, $5::uuid)' : ''}
         ORDER BY ui.created_at DESC, ui.id DESC
         LIMIT $3`,
        after ? [userId, premium, limit + 1, after[0], after[1]] : [userId, premium, limit + 1],
      ),
      after
        ? null
        : query(
            `SELECT COUNT(*)::int AS pending_count FROM ${TABLES.USER_INTERACTIONS}
             WHERE target_id = $1 AND action IN ('like', 'super_like')
               AND is_mutual = FALSE AND responded_at IS NULL`,
            [userId],
          ),
    ]);

    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
    const now = new Date();
    const likes = rows.map((row: any) => ({
      likedAt: row.liked_at,
      userId: row.user_id,
      displayName: row.display_name,
      bio: row.bio || '',
      age: row.date_of_birth
        ? Math.floor((now.getTime() - new Date(row.date_of_birth).getTime()) / 31557600000)
        : 0,
      photoUrl: row.photo_url || undefined,
      thumbnailUrl: row.thumbnail_url || undefined,
      isVerified: row.is_verified,
      datingCategory: row.dating_category || undefined,
      respondedAt: row.responded_at || undefined,
      isSuperLike: row.action === 'super_like',
    }));
    const last = rows[rows.length - 1];

    return reply.send({
      success: true,
      data: {
        likes,
        locked: !premium,
        nextCursor: hasMore ? encodeCursor([last.liked_at_text, last.like_id]) : null,
        ...(count ? { totalCount: count.rows[0]?.pending_count ?? 0 } : {}),
      },
    });
  });

  // ─── One liker's full profile ────────────────────────
  // Opened from the Likes list, to see everything before answering. Only for
  // someone whose like on the viewer is still waiting and visible to them:
  // any like for Premium, a revealed one for a free account (as in GET
  // /likes), and never across a block.
  app.get('/likes/:userId/profile', async (request: FastifyRequest<{ Params: { userId: string } }>, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const { userId: likerId } = request.params;
    const notFound = () => reply.status(404).send({
      success: false,
      error: { code: ERROR_CODES.NOT_FOUND, message: 'This profile is no longer available' },
    });
    if (!UUID_RE.test(likerId)) return notFound();

    const [premium, likeResult, blocked] = await Promise.all([
      hasActivePremium(userId),
      query(
        `SELECT revealed_at FROM ${TABLES.USER_INTERACTIONS}
         WHERE actor_id = $1 AND target_id = $2 AND action IN ('like', 'super_like')
           AND is_mutual = FALSE AND responded_at IS NULL`,
        [likerId, userId],
      ),
      isBlockedPair(userId, likerId),
    ]);
    const like = likeResult.rows[0];
    if (!like || blocked || (!premium && like.revealed_at === null)) return notFound();

    const userResult = await loadProfileRow(likerId, userId, true);
    if (!userResult.rows[0]) return notFound();

    const [profile] = await buildProfileCards(userResult.rows, true);
    return reply.send({ success: true, data: { profile } });
  });

  // ─── People the viewer liked ─────────────────────────
  // Newest first, paged like GET /likes. Listed: likes still waiting for an
  // answer, and likes that became a match still active. A like the other
  // person rejected leaves the list without saying so (they return to the
  // deck, NOT_SWIPEABLE_SQL), as does a closed account or a block either way.
  app.get('/liked', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const q = request.query as { limit?: string; cursor?: string };
    const limit = pageLimit(q.limit, 25, 50);
    const after = q.cursor ? decodeCursor(q.cursor, ['timestamp', 'uuid']) : null;
    if (q.cursor && !after) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'Invalid page cursor' },
      });
    }

    const result = await query(
      `SELECT ui.id as like_id,
              ui.created_at as liked_at,
              ui.action,
              u.id as user_id,
              u.display_name,
              u.bio,
              u.date_of_birth,
              u.is_verified,
              u.dating_category,
              pp.url as photo_url,
              pp.thumbnail_url as thumbnail_url,
              m.id as match_id,
              ${cursorTimestampSql('ui.created_at')} as liked_at_text
       FROM ${TABLES.USER_INTERACTIONS} ui
       JOIN ${TABLES.USERS} u ON u.id = ui.target_id AND u.is_active = TRUE
       LEFT JOIN LATERAL (
         SELECT url, thumbnail_url FROM ${TABLES.PROFILE_PHOTOS}
         WHERE user_id = u.id AND is_primary = TRUE LIMIT 1
       ) pp ON TRUE
       LEFT JOIN LATERAL (${SENT_LIKE_MATCH_SQL('u.id')}) m ON TRUE
       WHERE ui.actor_id = $1
         AND ${SENT_LIKE_LISTED_SQL}
         ${after ? 'AND (ui.created_at, ui.id) < ($3::timestamptz, $4::uuid)' : ''}
       ORDER BY ui.created_at DESC, ui.id DESC
       LIMIT $2`,
      after ? [userId, limit + 1, after[0], after[1]] : [userId, limit + 1],
    );

    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
    const now = new Date();
    const liked = rows.map((row: any) => ({
      likedAt: row.liked_at,
      userId: row.user_id,
      displayName: row.display_name,
      bio: row.bio || '',
      age: row.date_of_birth
        ? Math.floor((now.getTime() - new Date(row.date_of_birth).getTime()) / 31557600000)
        : 0,
      photoUrl: row.photo_url || undefined,
      thumbnailUrl: row.thumbnail_url || undefined,
      isVerified: row.is_verified,
      datingCategory: row.dating_category || undefined,
      isSuperLike: row.action === 'super_like',
      matched: row.match_id != null,
    }));
    const last = rows[rows.length - 1];

    return reply.send({
      success: true,
      data: {
        liked,
        nextCursor: hasMore ? encodeCursor([last.liked_at_text, last.like_id]) : null,
      },
    });
  });

  // ─── The full profile of someone the viewer liked ────
  // Read only, opened from that list. Only for someone GET /liked lists.
  app.get('/liked/:userId/profile', async (request: FastifyRequest<{ Params: { userId: string } }>, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const { userId: likedId } = request.params;
    const notFound = () => reply.status(404).send({
      success: false,
      error: { code: ERROR_CODES.NOT_FOUND, message: 'This profile is no longer available' },
    });
    if (!UUID_RE.test(likedId)) return notFound();

    const likeResult = await query(
      `SELECT 1 FROM ${TABLES.USER_INTERACTIONS} ui
       JOIN ${TABLES.USERS} u ON u.id = ui.target_id AND u.is_active = TRUE
       LEFT JOIN LATERAL (${SENT_LIKE_MATCH_SQL('u.id')}) m ON TRUE
       WHERE ui.actor_id = $1 AND ui.target_id = $2
         AND ${SENT_LIKE_LISTED_SQL}`,
      [userId, likedId],
    );
    if (!likeResult.rows[0]) return notFound();

    // Never says "Liked you": a like back would have made it a match
    const userResult = await loadProfileRow(likedId, userId, false);
    if (!userResult.rows[0]) return notFound();

    const [profile] = await buildProfileCards(userResult.rows, false);
    return reply.send({ success: true, data: { profile } });
  });

  // ─── A match partner's full profile ──────────────────
  // Opened from a chat by tapping the partner's photo: the same card the
  // deck shows. Only for the other person in one of the viewer's active
  // matches, and never across a block.
  app.get('/:id/partner', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const { id: matchId } = request.params;
    const notFound = () => reply.status(404).send({
      success: false,
      error: { code: ERROR_CODES.NOT_FOUND, message: 'This profile is no longer available' },
    });
    if (!UUID_RE.test(matchId)) return notFound();

    const matchResult = await query(
      `SELECT CASE WHEN user_a_id = $2 THEN user_b_id ELSE user_a_id END AS partner_id
       FROM ${TABLES.MATCHES}
       WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2) AND is_active = TRUE`,
      [matchId, userId],
    );
    const partnerId: string | undefined = matchResult.rows[0]?.partner_id;
    if (!partnerId) return notFound();

    const [blocked, userResult] = await Promise.all([
      isBlockedPair(userId, partnerId),
      loadProfileRow(partnerId, userId, false),
    ]);
    if (blocked || !userResult.rows[0]) return notFound();

    const [profile] = await buildProfileCards(userResult.rows, false);
    return reply.send({ success: true, data: { profile } });
  });

  // ─── Respond to Incoming Like ────────────────────────
  app.post('/respond', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const { targetUserId, action } = request.body as { targetUserId: string; action: 'like' | 'discard' };

    if (!targetUserId || !action || !['like', 'discard'].includes(action)) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'targetUserId and action (like|discard) required' },
      });
    }

    // A blocked pair can never match: block closes their likes, but a closed
    // like is still found below and could otherwise be liked back
    if (await isBlockedPair(userId, targetUserId)) {
      return reply.status(404).send({
        success: false,
        error: { code: ERROR_CODES.NOT_FOUND, message: 'No incoming like from this user' },
      });
    }

    // Verify there's an incoming like from targetUserId (regular or super)
    const incomingLike = await query(
      `SELECT id FROM ${TABLES.USER_INTERACTIONS}
       WHERE actor_id = $1 AND target_id = $2 AND action IN ('like', 'super_like') AND is_mutual = FALSE`,
      [targetUserId, userId],
    );
    if (incomingLike.rows.length === 0) {
      return reply.status(404).send({
        success: false,
        error: { code: ERROR_CODES.NOT_FOUND, message: 'No incoming like from this user' },
      });
    }

    if (action === 'discard') {
      // Mark as responded (discarded)
      await query(
        `UPDATE ${TABLES.USER_INTERACTIONS} SET responded_at = NOW()
         WHERE actor_id = $1 AND target_id = $2`,
        [targetUserId, userId],
      );
      return reply.send({ success: true, data: { matched: false } });
    }

    // Like back. Matching is free for everyone; the chat that follows is
    // what Premium unlocks (services/premiumAccess.ts).

    // Create match (or reuse the active one if a racing /swipe
    // from the other side already created it)
    const { match, created } = await getOrCreateActiveMatch(targetUserId, userId);
    if (!match) {
      // Active match vanished in a concurrent unmatch — nothing to link to
      return reply.send({ success: true, data: { matched: false } });
    }

    // Mark both interactions as mutual
    await query(
      `UPDATE ${TABLES.USER_INTERACTIONS} SET is_mutual = TRUE, responded_at = NOW()
       WHERE (actor_id = $1 AND target_id = $2) OR (actor_id = $2 AND target_id = $1)`,
      [targetUserId, userId],
    );

    // Get partner details (the original liker)
    const partnerResult = await query(
      `SELECT u.display_name, pp.url as photo_url
       FROM ${TABLES.USERS} u
       LEFT JOIN ${TABLES.PROFILE_PHOTOS} pp ON pp.user_id = u.id AND pp.is_primary = TRUE
       WHERE u.id = $1`,
      [targetUserId],
    );
    const partnerName = partnerResult.rows[0]?.display_name || 'Someone';
    const partnerPhotoUrl = partnerResult.rows[0]?.photo_url || '';

    // Side effects only for a freshly created match — a reused match already
    // had its event, opening line, and notifications sent
    if (created) {
      // Get the responder's (current user's) name and photo for the match event
      const responderResult = await query(
        `SELECT u.display_name, pp.url as photo_url
         FROM ${TABLES.USERS} u
         LEFT JOIN ${TABLES.PROFILE_PHOTOS} pp ON pp.user_id = u.id AND pp.is_primary = TRUE
         WHERE u.id = $1`,
        [userId],
      );
      const responderName = responderResult.rows[0]?.display_name || 'Someone';
      const responderPhotoUrl = responderResult.rows[0]?.photo_url || '';

      // Auto-send an opening line as the first message. Insert it BEFORE
      // publishing match.created so the conversation and its unread state
      // already exist when either side receives match:new (see /swipe).
      await sendOpeningLineAsMessage(match.id, userId, targetUserId);

      // Publish `match.created` event via Redis event bus.
      // The realtime service uses:
      //   - userAId (original liker) → sees userBName as their partner's name
      //   - userBId (responder)       → sees userAName as their partner's name
      // initiatorId = the responder (the one who liked back) — the only user
      // who should get the "It's a Match!" modal.
      await eventBus.publish(EVENT_BUS_CHANNELS.MATCH_EVENTS, {
        type: 'match.created',
        payload: {
          userAId: targetUserId,
          userBId: userId,
          matchId: match.id,
          userAName: partnerName,          // original liker's name — shown to responder
          userAPhotoUrl: partnerPhotoUrl,  // original liker's photo — shown to responder
          userBName: responderName,        // responder's name — shown to original liker
          userBPhotoUrl: responderPhotoUrl,// responder's photo — shown to original liker
          initiatorId: userId,
          timestamp: new Date().toISOString(),
        },
      }).catch((err) => {
        console.error('[EventBus] Failed to publish match.created:', err);
      });

      // Notify both users
      await notificationEvents.newMatch(userId, { matchId: match.id, partnerId: targetUserId, partnerName });
      await notificationEvents.newMatch(targetUserId, { matchId: match.id, partnerId: userId, partnerName: responderName });
    }

    return reply.status(201).send({
      success: true,
      data: {
        matched: true,
        matchId: match.id,
        partnerName,
        partnerId: targetUserId,
      },
    });
  });

  // ─── List Conversations ──────────────────────────────
  // Active matches with the latest activity first, one page at a time:
  // `cursor` is where the previous page ended and `nextCursor` is null on
  // the last page. The first page also carries every active match id (the
  // app joins their socket rooms) and the ids with unread messages (the tab
  // badge): both are cheap, and neither may depend on how far the list has
  // been paged.
  app.get('/conversations', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const q = request.query as { limit?: string; cursor?: string };
    const limit = pageLimit(q.limit, 25, 50);
    const after = q.cursor ? decodeCursor(q.cursor, ['flag', 'timestamp', 'uuid']) : null;
    if (q.cursor && !after) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'Invalid page cursor' },
      });
    }

    // Chats with a message come first, newest message first, then matches
    // without one, newest match first. That order is the cursor: (has a
    // message, time of that message or of the match, match id), each
    // descending, so a page boundary inside one timestamp is exact and a
    // chat that moves up after its page was shown is not shown again. One
    // row more than the page tells whether another page exists.
    const [result, ids, access] = await Promise.all([
      query(
        `SELECT
           m.id as match_id,
           CASE WHEN m.user_a_id = $1 THEN m.user_b_id ELSE m.user_a_id END as partner_id,
           u.display_name as partner_name,
           pp.url as partner_photo_url,
           pp.thumbnail_url as partner_thumbnail_url,
           m.is_active,
           msg.content as last_message_content,
           msg.created_at as last_message_at,
           msg.sender_id as last_message_sender_id,
           (SELECT COUNT(*)::int FROM ${TABLES.MESSAGES} msg2
            WHERE msg2.match_id = m.id AND msg2.sender_id != $1 AND msg2.read_at IS NULL
           ) as unread_count,
           CASE WHEN msg.created_at IS NULL THEN 0 ELSE 1 END as has_message,
           ${cursorTimestampSql('COALESCE(msg.created_at, m.matched_at)')} as activity_text
         FROM ${TABLES.MATCHES} m
         JOIN ${TABLES.USERS} u ON u.id = CASE WHEN m.user_a_id = $1 THEN m.user_b_id ELSE m.user_a_id END
         LEFT JOIN ${TABLES.PROFILE_PHOTOS} pp ON pp.user_id = u.id AND pp.is_primary = TRUE
         LEFT JOIN LATERAL (
           SELECT content, created_at, sender_id
           FROM ${TABLES.MESSAGES}
           WHERE match_id = m.id
           ORDER BY created_at DESC
           LIMIT 1
         ) msg ON TRUE
         WHERE (m.user_a_id = $1 OR m.user_b_id = $1) AND m.is_active = TRUE
           ${after ? `AND (CASE WHEN msg.created_at IS NULL THEN 0 ELSE 1 END, COALESCE(msg.created_at, m.matched_at), m.id) < ($3::int, $4::timestamptz, $5::uuid)` : ''}
         ORDER BY has_message DESC, COALESCE(msg.created_at, m.matched_at) DESC, m.id DESC
         LIMIT $2`,
        after ? [userId, limit + 1, after[0], after[1], after[2]] : [userId, limit + 1],
      ),
      after
        ? null
        : query(
            `SELECT m.id,
                    EXISTS (SELECT 1 FROM ${TABLES.MESSAGES} msg
                            WHERE msg.match_id = m.id AND msg.sender_id != $1 AND msg.read_at IS NULL) AS unread
             FROM ${TABLES.MATCHES} m
             WHERE (m.user_a_id = $1 OR m.user_b_id = $1) AND m.is_active = TRUE`,
            [userId],
          ),
      // Locked chats stay listed (the user knows the match) but carry no
      // message text; unreadCount still shows that something is waiting
      getChatAccess(userId),
    ]);

    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;

    const conversations = rows.map((row: any) => {
      const locked = access.isLocked(row.match_id);
      return {
        matchId: row.match_id,
        partnerId: row.partner_id,
        partnerName: row.partner_name,
        partnerPhotoUrl: row.partner_photo_url || undefined,
        partnerThumbnailUrl: row.partner_thumbnail_url || undefined,
        lastMessage: !locked && row.last_message_content
          ? decryptMessage(row.last_message_content, MESSAGE_ENCRYPTION_KEY)
          : undefined,
        lastMessageAt: row.last_message_at || undefined,
        lastMessageSenderId: row.last_message_sender_id || undefined,
        unreadCount: row.unread_count || 0,
        isActive: row.is_active,
        locked,
      };
    });
    const last = rows[rows.length - 1];

    return reply.send({
      success: true,
      data: {
        conversations,
        nextCursor: hasMore
          ? encodeCursor([String(last.has_message), last.activity_text, last.match_id])
          : null,
        ...(ids
          ? {
              matchIds: ids.rows.map((row: any) => row.id),
              unreadMatchIds: ids.rows.filter((row: any) => row.unread).map((row: any) => row.id),
            }
          : {}),
      },
    });
  });

  // ─── Unmatch (Delete Conversation) ──────────────────
  // Permanently deletes all messages, media files, and deactivates the match.
  // Both users lose access to the conversation. Exception: when either person
  // has reported the other, the messages and media are kept for review and
  // only the match is ended.
  //
  // Deletion order makes the operation atomic from the user's perspective:
  // media files are removed from object storage FIRST, and only if every
  // delete succeeds are the DB records removed. If storage is unreachable,
  // nothing is deleted and the client gets a retryable 503 — S3 DeleteObject
  // is idempotent (deleting a missing key succeeds), so retries are safe.
  app.delete('/conversations/:id', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const { id: matchId } = request.params;
    const { sub: userId } = request.user as any;

    // Verify the user is part of this active match
    const matchCheck = await query(
      `SELECT id, user_a_id, user_b_id FROM ${TABLES.MATCHES}
       WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2) AND is_active = TRUE`,
      [matchId, userId],
    );
    if (!matchCheck.rows[0]) {
      return reply.status(404).send({
        success: false,
        error: { code: ERROR_CODES.NOT_FOUND, message: 'Match not found or inactive' },
      });
    }



    // A chat that either person has reported is evidence: unmatching ends it
    // for both but keeps its messages and media for review (and for the
    // authorities, where the law requires). The moderation tool purges it
    // once the reports are resolved (src/admin/moderation.ts).
    const { user_a_id: pairA, user_b_id: pairB } = matchCheck.rows[0];
    const keepForReview = await isReportedPair(pairA, pairB);

    // ─── 1. Collect media file keys (read-only) ─────────
    const mediaResult = keepForReview ? { rows: [] as any[] } : await query(
      `SELECT cm.url, cm.thumbnail_url FROM ${TABLES.CHAT_MEDIA} cm
       WHERE cm.message_id IN (SELECT id FROM ${TABLES.MESSAGES} WHERE match_id = $1)`,
      [matchId],
    );
    const chatMediaUrls: string[] = [];
    for (const row of mediaResult.rows) {
      if (row.url) chatMediaUrls.push(row.url);
      if (row.thumbnail_url) chatMediaUrls.push(row.thumbnail_url);
    }

    // ─── 2. Delete media files from object storage FIRST ─
    // Any failure aborts the unmatch before a single record is touched.
    try {
      for (const url of chatMediaUrls) {
        const key = chatMediaKeyFromUrl(url);
        if (!key) continue;
        await deleteChatFile(key);
        // Also delete thumbnails for /uploads/ webp files
        if (url.startsWith('/uploads/') && key.endsWith('.webp')) {
          const thumbKey = key.replace('.webp', '_thumb.webp');
          await deleteChatFile(thumbKey);
        }
      }
    } catch (err: any) {
      console.error(`[unmatch] Storage delete failed for match ${matchId}: ${err.message}`);
      return reply.status(503).send({
        success: false,
        error: {
          code: 'STORAGE_BUSY',
          message: 'Server is busy! Please try again in a few moments.',
        },
      });
    }

    // ─── 3. Delete records in a single transaction ───────
    const { user_a_id: userAId, user_b_id: userBId } = matchCheck.rows[0];
    await transaction(async (q) => {
      if (!keepForReview) {
        await q(`DELETE FROM ${TABLES.CHAT_MEDIA} WHERE message_id IN (SELECT id FROM ${TABLES.MESSAGES} WHERE match_id = $1)`, [matchId]);
        await q(`DELETE FROM ${TABLES.MESSAGES} WHERE match_id = $1`, [matchId]);
      }
      await q(`UPDATE ${TABLES.MATCHES} SET is_active = FALSE WHERE id = $1`, [matchId]);
      // If this was either user's free chat, it is spent for good: the next
      // match does not take its place (see services/premiumAccess.ts).
      await q(
        `UPDATE ${TABLES.USERS} SET free_chat_spent = TRUE
          WHERE id IN ($1, $2) AND free_chat_match_id = $3`,
        [userAId, userBId, matchId],
      );
      // Clear the pair's interaction history so both users can organically
      // meet and like again after an unmatch. Without this the UNIQUE
      // (actor_id, target_id) rows lock the pair forever: every future
      // swipe between them 409s and no like can ever be delivered.
      await q(
        `DELETE FROM ${TABLES.USER_INTERACTIONS}
         WHERE (actor_id = $1 AND target_id = $2) OR (actor_id = $2 AND target_id = $1)`,
        [userAId, userBId],
      );
    });

    // The unmatched chat may have been either user's free chat: drop the
    // cached answer so the lock applies at once (never throws).
    await Promise.all([invalidateFreeChatCache(userAId), invalidateFreeChatCache(userBId)]);

    // Publish unmatch event so partner's realtime client removes the conversation
    publishChatMessage(REDIS_KEYS.CHAT_MESSAGES_CHANNEL, {
      type: 'match:unmatched',
      matchId,
      unmatchedByUserId: userId,
    });

    return reply.send({ success: true, data: { unmatched: true } });
  });

  // ─── Get Messages for a Conversation ─────────────────
  app.get('/conversations/:id/messages', async (request: FastifyRequest<{ Params: { id: string }; Querystring: { beforeId?: string } }>, reply: FastifyReply) => {
    const { id: matchId } = request.params;
    const { sub: userId } = request.user as any;
    // Older history is paged by message id: the page returned is the one
    // strictly before that message. Without it, the newest page is returned.
    const beforeId = typeof request.query?.beforeId === 'string' && request.query.beforeId ? request.query.beforeId : null;
    if (beforeId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(beforeId)) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'beforeId must be a message id' },
      });
    }

    // Verify user is part of this match
    const matchCheck = await query(
      `SELECT id FROM ${TABLES.MATCHES}
       WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2) AND is_active = TRUE`,
      [matchId, userId],
    );
    if (!matchCheck.rows[0]) {
      return reply.status(404).send({
        success: false,
        error: { code: ERROR_CODES.NOT_FOUND, message: 'Match not found or inactive' },
      });
    }
    if (await isChatLocked(userId, matchId)) return sendChatLocked(reply);

    // One more than a page is fetched so hasMore is known without a second
    // query; the extra (oldest) message is dropped below.
    const PAGE = 200;
    const rawMessages = await query(
      `SELECT
         m.id, m.match_id, m.sender_id, m.content, m.created_at, m.read_at,
         cm.id as media_id,
         cm.media_type,
         cm.url as media_url,
         cm.thumbnail_url as media_thumbnail_url,
         cm.mime_type as media_mime_type,
         cm.file_size as media_file_size,
         cm.duration_secs as media_duration_secs,
         cm.width as media_width,
         cm.height as media_height,
         cm.is_view_once as media_is_view_once,
         cm.viewed_at as media_viewed_at,
         cm.preview as media_preview,
         cm.file_removed_at as media_file_removed_at,
         r.id as reply_id,
         r.sender_id as reply_sender_id,
         r.content as reply_content,
         (SELECT rcm.media_type FROM ${TABLES.CHAT_MEDIA} rcm WHERE rcm.message_id = r.id LIMIT 1) as reply_media_type
       FROM (
         -- The newest page, not the oldest: with the limit applied in
         -- ascending order a long chat never showed anything after its
         -- 200th message. The outer ORDER BY keeps the response oldest-first,
         -- which is the order the screen renders. (created_at, id) is the
         -- cursor order, so a page boundary inside one timestamp is exact.
         SELECT id, match_id, sender_id, content, created_at, read_at, reply_to_id
         FROM ${TABLES.MESSAGES}
         WHERE match_id = $1
           ${beforeId ? `AND (created_at, id) < (SELECT created_at, id FROM ${TABLES.MESSAGES} WHERE id = $3 AND match_id = $1)` : ''}
         ORDER BY created_at DESC, id DESC
         LIMIT $2
       ) m
       LEFT JOIN ${TABLES.CHAT_MEDIA} cm ON cm.message_id = m.id
       -- The message a reply answers (swipe-to-reply), by primary key; its
       -- media kind comes from a subselect so a quoted message with several
       -- media rows never multiplies this one
       LEFT JOIN ${TABLES.MESSAGES} r ON r.id = m.reply_to_id
       ORDER BY m.created_at ASC, m.id ASC`,
      beforeId ? [matchId, PAGE + 1, beforeId] : [matchId, PAGE + 1],
    );

    // A message may carry more than one media row, so the page size is
    // counted in distinct messages. Rows are oldest-first, so the extra
    // message, when present, is the first distinct id.
    const distinctIds: string[] = [];
    for (const m of rawMessages.rows as any[]) {
      if (distinctIds[distinctIds.length - 1] !== m.id && !distinctIds.includes(m.id)) distinctIds.push(m.id);
    }
    const hasMore = distinctIds.length > PAGE;
    const messages = {
      rows: hasMore ? rawMessages.rows.filter((m: any) => m.id !== distinctIds[0]) : rawMessages.rows,
    };

    // Mark unread messages as read. Only for the newest page: the update is
    // match-wide, so older pages never need it. Skipped when the page shows
    // none from the partner, which is most opens and every reconnect
    // resync. A full page may hide older unread rows, so it always runs then.
    const mayHaveUnread =
      beforeId === null &&
      (hasMore ||
        messages.rows.some((m: any) => m.sender_id !== userId && m.read_at === null));
    if (mayHaveUnread) {
      await query(
        `UPDATE ${TABLES.MESSAGES} SET read_at = NOW()
         WHERE match_id = $1 AND sender_id != $2 AND read_at IS NULL`,
        [matchId, userId],
      );
    }

    return reply.send({
      success: true,
      data: {
        hasMore,
        messages: messages.rows.map((m: any) => {
          // Build media object if this message has a media attachment
          let media: any = undefined;
          if (m.media_id) {
            media = {
              id: m.media_id,
              messageId: m.id,
              senderId: m.sender_id,
              mediaType: m.media_type,
              // A photo the receiver's phone saved is no longer on the server:
              // no url, only its blurred preview
              url: m.media_file_removed_at ? '' : m.media_url,
              thumbnailUrl: m.media_thumbnail_url || undefined,
              preview: m.media_preview || undefined,
              mimeType: m.media_mime_type,
              fileSize: m.media_file_size,
              width: m.media_width || undefined,
              height: m.media_height || undefined,
              durationSecs: m.media_duration_secs != null ? m.media_duration_secs : undefined,
              isViewOnce: m.media_is_view_once || false,
              viewedAt: m.media_viewed_at || undefined,
            };
          }

          return {
            id: m.id,
            matchId: m.match_id,
            senderId: m.sender_id,
            content: decryptMessage(m.content, MESSAGE_ENCRYPTION_KEY),
            createdAt: m.created_at,
            readAt: m.read_at,
            media,
            replyTo: m.reply_id
              ? quoteFromRow({
                  id: m.reply_id,
                  sender_id: m.reply_sender_id,
                  content: decryptMessage(m.reply_content, MESSAGE_ENCRYPTION_KEY),
                  media_type: m.reply_media_type,
                })
              : undefined,
          };
        }),
      },
    });
  });

  // ─── Send a Message ─────────────────────────────────
  app.post('/conversations/:id/messages', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const { id: matchId } = request.params;
    const { sub: userId } = request.user as any;
    const { content, replyToId } = request.body as { content: string; replyToId?: unknown };

    if (!content || content.trim().length === 0) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'Message content is required' },
      });
    }

    if (content.length > 2000) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'Message too long (max 2000 characters)' },
      });
    }

    // Swipe-to-reply: the answered message, when given, is named by id
    if (replyToId !== undefined && replyToId !== null && !isMessageId(replyToId)) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'replyToId must be a message id' },
      });
    }

    // Verify user is part of this match. The lock check is read-only and
    // independent of it, so the two round trips overlap instead of
    // queueing; the decisions below are made in the same order as before.
    const [matchCheck, senderLocked] = await Promise.all([
      query(
        `SELECT id, user_a_id, user_b_id FROM ${TABLES.MATCHES}
         WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2) AND is_active = TRUE`,
        [matchId, userId],
      ),
      isChatLocked(userId, matchId),
    ]);
    if (!matchCheck.rows[0]) {
      return reply.status(404).send({
        success: false,
        error: { code: ERROR_CODES.NOT_FOUND, message: 'Match not found or inactive' },
      });
    }
    if (senderLocked) return sendChatLocked(reply);

    // The quoted message must belong to this chat; its snippet is stored
    // nowhere, it is read here for the live payload and again with history
    let replyTo: ReplyQuote | null = null;
    if (isMessageId(replyToId)) {
      const quoted = await query(
        `SELECT m.id, m.sender_id, m.content,
                (SELECT cm.media_type FROM ${TABLES.CHAT_MEDIA} cm WHERE cm.message_id = m.id LIMIT 1) AS media_type
         FROM ${TABLES.MESSAGES} m
         WHERE m.id = $1 AND m.match_id = $2`,
        [replyToId, matchId],
      );
      const row = quoted.rows[0];
      if (!row) {
        return reply.status(400).send({
          success: false,
          error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'The message you are replying to is not in this chat' },
        });
      }
      replyTo = quoteFromRow({ ...row, content: decryptMessage(row.content, MESSAGE_ENCRYPTION_KEY) });
    }

    const plainContent = content.trim();
    const encryptedContent = encryptMessage(plainContent, MESSAGE_ENCRYPTION_KEY);

    const matchRow = matchCheck.rows[0];
    const partnerId = matchRow.user_a_id === userId ? matchRow.user_b_id : matchRow.user_a_id;
    const result = await query(
      `INSERT INTO ${TABLES.MESSAGES} (match_id, sender_id, content, reply_to_id)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [matchId, userId, encryptedContent, replyTo?.id ?? null],
    );
    const message = result.rows[0];

    // Publish to Redis pub/sub with PLAINTEXT (clients render plaintext)
    const messagePayload = {
      id: message.id,
      matchId: message.match_id,
      senderId: message.sender_id,
      content: plainContent,
      createdAt: message.created_at,
      // Absent (not null) for an ordinary message, so the payload is as before
      replyTo: replyTo ?? undefined,
    };
    // Publish with retry/backoff — this client fails fast on a Redis
    // reconnect blip, which would otherwise silently drop the live broadcast
    publishChatMessage(REDIS_KEYS.CHAT_MESSAGES_CHANNEL, messagePayload);

    // Notify the partner via push. The push names nobody and shows no text.
    notificationEvents.newMessage(partnerId).catch(() => {});

    return reply.status(201).send({
      success: true,
      data: {
        id: message.id,
        matchId: message.match_id,
        senderId: message.sender_id,
        content: plainContent,
        createdAt: message.created_at,
        readAt: message.read_at,
        replyTo: replyTo ?? undefined,
      },
    });
  });

  // ─── Existing: List Matches ──────────────────────────
  app.get('/', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;

    const result = await query(
      `SELECT m.*,
              u.display_name as partner_name,
              pp.url as partner_photo_url,
              pp.thumbnail_url as partner_thumbnail_url
       FROM ${TABLES.MATCHES} m
       JOIN ${TABLES.USERS} u ON u.id = CASE WHEN m.user_a_id = $1 THEN m.user_b_id ELSE m.user_a_id END
       LEFT JOIN ${TABLES.PROFILE_PHOTOS} pp ON pp.user_id = u.id AND pp.is_primary = TRUE
       WHERE (m.user_a_id = $1 OR m.user_b_id = $1) AND m.is_active = TRUE
       ORDER BY m.matched_at DESC
       LIMIT 50`,
      [userId],
    );

    return reply.send({ success: true, data: result.rows });
  });

  // ─── Send Media Message ────────────────────────────────
  // Upload a media file (image/video/audio/file) and attach it to a chat message.
  // Query params: ?media_type=image|video|audio|file&caption=optional
  app.post('/conversations/:id/media', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const { id: matchId } = request.params;
    const { sub: userId } = request.user as any;

    // Verify user is part of this match
    const matchCheck = await query(
      `SELECT id, user_a_id, user_b_id FROM ${TABLES.MATCHES}
       WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2) AND is_active = TRUE`,
      [matchId, userId],
    );
    if (!matchCheck.rows[0]) {
      return reply.status(404).send({
        success: false,
        error: { code: ERROR_CODES.NOT_FOUND, message: 'Match not found or inactive' },
      });
    }
    if (await isChatLocked(userId, matchId)) return sendChatLocked(reply);

    const mediaType = (request.query as any).media_type || 'image';
    const caption = (request.query as any).caption || '';
    const durationSecs = parseInt((request.query as any).duration_secs, 10) || null;
    const viewOnce = (request.query as any).view_once === 'true';

    if (!['image', 'video', 'audio', 'file'].includes(mediaType)) {
      return reply.status(400).send({
        success: false,
        error: { code: 'INVALID_MEDIA_TYPE', message: 'media_type must be image, video, audio, or file' },
      });
    }

    // Parse multipart file
    const file = await request.file();
    if (!file) {
      return reply.status(400).send({
        success: false,
        error: { code: 'NO_FILE', message: 'No media file provided.' },
      });
    }

    const mimeType = file.mimetype;

    // Read the file buffer
    const chunks: Buffer[] = [];
    for await (const chunk of file.file) {
      chunks.push(chunk);
    }
    const fileBuffer = Buffer.concat(chunks);

    if (fileBuffer.length === 0) {
      return reply.status(400).send({
        success: false,
        error: { code: 'EMPTY_FILE', message: 'Media data is empty.' },
      });
    }

    // Busboy silently truncates at the multipart fileSize limit — reject
    // instead of storing a corrupt (cut-off) file
    if ((file.file as any).truncated) {
      return reply.status(400).send({
        success: false,
        error: { code: 'FILE_TOO_LARGE', message: 'File too large. Max 10MB.' },
      });
    }

    const fileId = uuidv4();

    // Save to storage
    let url: string;
    let thumbnailUrl: string | null = null;
    let storedMimeType = mimeType;
    let storedSize = fileBuffer.length;
    let preview: string | null = null;
    let width: number | null = null;
    let height: number | null = null;

    if (mediaType === 'image') {
      // Kept as the phone sent it, metadata stripped, until the receiver's
      // phone saves it (see saveChatImage). The stored type comes from the
      // bytes, not from what the client claimed.
      let saved: Awaited<ReturnType<typeof saveChatImage>>;
      try {
        saved = await saveChatImage(userId, fileBuffer);
      } catch (err) {
        if (err instanceof ChatImageRejected) {
          return reply.status(400).send({
            success: false,
            error: { code: 'INVALID_IMAGE', message: err.message },
          });
        }
        throw err;
      }
      url = saved.url;
      storedMimeType = saved.mimeType;
      storedSize = saved.sizeBytes;
      preview = saved.preview;
      width = saved.width;
      height = saved.height;
    } else {
      // All non-image media (audio, video, file) use encrypted-at-rest storage
      const saved = await saveEncryptedChatFile(userId, fileBuffer, mimeType, fileId);
      url = saved.url;
    }

    // Create the message
    const content = caption || `Sent a ${mediaType}`;
    const encryptedContent = encryptMessage(content, MESSAGE_ENCRYPTION_KEY);

    const messageResult = await query(
      `INSERT INTO ${TABLES.MESSAGES} (match_id, sender_id, content)
       VALUES ($1, $2, $3) RETURNING *`,
      [matchId, userId, encryptedContent],
    );
    const message = messageResult.rows[0];

    // Insert chat_media record
    const mediaResult = await query(
      `INSERT INTO ${TABLES.CHAT_MEDIA}
         (message_id, sender_id, media_type, url, thumbnail_url, mime_type, file_size, duration_secs, is_view_once,
          preview, width, height)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [message.id, userId, mediaType, url, thumbnailUrl, storedMimeType, storedSize, durationSecs, viewOnce,
        preview, width, height],
    );
    const media = mediaResult.rows[0];

    // Prepare plaintext payload for realtime delivery
    const mediaPayload = {
      id: media.id,
      messageId: media.message_id,
      senderId: media.sender_id,
      mediaType: media.media_type,
      url: media.url,
      thumbnailUrl: media.thumbnail_url || undefined,
      preview: media.preview || undefined,
      mimeType: media.mime_type,
      fileSize: media.file_size,
      width: media.width || undefined,
      height: media.height || undefined,
      durationSecs: media.duration_secs != null ? media.duration_secs : undefined,
      isViewOnce: viewOnce || false,
      viewedAt: undefined,
    };

    const messagePayload = {
      id: message.id,
      matchId: message.match_id,
      senderId: message.sender_id,
      content,
      media: mediaPayload,
      createdAt: message.created_at,
    };

    // Publish with retry/backoff — this client fails fast on a Redis
    // reconnect blip, which would otherwise silently drop the live broadcast
    publishChatMessage(REDIS_KEYS.CHAT_MESSAGES_CHANNEL, messagePayload);

    // Notify the partner. The push names nobody and says nothing about the
    // media.
    const matchRow = matchCheck.rows[0];
    const partnerId = matchRow.user_a_id === userId ? matchRow.user_b_id : matchRow.user_a_id;
    notificationEvents.newMessage(partnerId).catch(() => {});

    return reply.status(201).send({
      success: true,
      data: {
        id: message.id,
        matchId: message.match_id,
        senderId: message.sender_id,
        content,
        media: mediaPayload,
        createdAt: message.created_at,
        readAt: null,
      },
    });
  });

  // ─── Serve Decrypted Media File ─────────────────────────
  // Proxy endpoint that reads an encrypted file from MinIO, decrypts it
  // on-the-fly, and streams the plaintext.
  //
  // URL format: /api/v1/matches/media/chat/{userId}/{fileId}.enc?ext=m4a
  //
  // Auth: this endpoint is excluded from the JWT preHandler because native
  // media players (AVPlayer, ExoPlayer, MediaPlayer) cannot send custom HTTP
  // headers. Instead, the client passes the JWT token as a query parameter:
  //   ?ext=m4a&token=<jwt_token>
  //
  // Security: the token is verified manually; the key contains a random UUID
  // making it cryptographically unguessable; the file is encrypted at rest.
  app.get('/media/*', async (request: FastifyRequest, reply: FastifyReply) => {
    // Resolve user identity: try JWT from query param first, then fall back
    // to request.user (set by the preHandler for any requests that DO have
    // the Authorization header, e.g. fetch() calls from JS).
    let userId: string | undefined;

    const urlObj = new URL(request.url, 'http://localhost');
    const tokenFromQuery = urlObj.searchParams.get('token');

    if (tokenFromQuery) {
      try {
        // request.jwtVerify() only reads from Authorization header — it does NOT
        // accept a raw token string. Use request.server.jwt.verify() instead.
        const decoded = request.server.jwt.verify(tokenFromQuery);
        userId = (decoded as any).sub;
      } catch {
        return reply.status(401).send({
          success: false,
          error: { code: ERROR_CODES.UNAUTHORIZED, message: 'Invalid or expired token.' },
        });
      }
    } else {
      // Fallback: request.user is set by the preHandler JWT hook
      const user = request.user as any;
      userId = user?.sub;
    }

    if (!userId) {
      return reply.status(401).send({
        success: false,
        error: { code: ERROR_CODES.UNAUTHORIZED, message: 'Authentication required.' },
      });
    }

    // Extract the MinIO key from the wildcard path (everything after /media/)
    // e.g., /api/v1/matches/media/chat/user123/abc.enc?ext=m4a
    //   → key = "chat/user123/abc.enc"
    const fullPath = request.url;
    const mediaPath = fullPath.split('/media/')[1];
    if (!mediaPath) {
      return reply.status(400).send({
        success: false,
        error: { code: 'INVALID_PATH', message: 'Invalid media path.' },
      });
    }

    // Extract the extension query param for Content-Type
    const ext = urlObj.searchParams.get('ext') || 'bin';

    // The key is the path up to ?ext=...
    const key = mediaPath.split('?')[0];

    // Verify the user is part of the match by checking the chat/media ownership
    // The key format is: chat/{ownerUserId}/{fileId}.enc
    // We check if the requesting userId matches the owner userId in the key
    // or if they're matched with the owner
    const ownerMatch = key.match(/^chat\/([^/]+)\//);
    if (!ownerMatch) {
      return reply.status(400).send({
        success: false,
        error: { code: 'INVALID_KEY', message: 'Invalid media key format.' },
      });
    }

    const ownerId = ownerMatch[1];

    // Verify the requesting user is either the owner or matched with the owner
    if (ownerId !== userId) {
      const matchCheck = await query(
        `SELECT id FROM ${TABLES.MATCHES}
         WHERE is_active = TRUE
           AND ((user_a_id = $1 AND user_b_id = $2) OR (user_a_id = $2 AND user_b_id = $1))`,
        [userId, ownerId],
      );
      if (!matchCheck.rows[0]) {
        return reply.status(403).send({
          success: false,
          error: { code: ERROR_CODES.FORBIDDEN, message: 'Not authorized to access this media.' },
        });
      }
      // Media a match sent lives in that chat, so a locked chat locks it too
      if (await isChatLocked(userId, matchCheck.rows[0].id)) return sendChatLocked(reply);
    }

    try {
      const { buffer } = await getEncryptedChatFileBuffer(key);

      // Map extension to MIME type
      const mimeMap: Record<string, string> = {
        m4a: 'audio/mp4',
        mp4: 'video/mp4',
        mp3: 'audio/mpeg',
        wav: 'audio/wav',
        ogg: 'audio/ogg',
        webm: 'video/webm',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        webp: 'image/webp',
        gif: 'image/gif',
        pdf: 'application/pdf',
        bin: 'application/octet-stream',
      };
      const contentType = mimeMap[ext] || 'application/octet-stream';

      reply
        .header('Content-Type', contentType)
        .header('Accept-Ranges', 'bytes')
        .header('Cache-Control', 'private, max-age=3600');

      // Byte-range support — iOS AVPlayer requires it for audio/video streaming
      const total = buffer.length;
      const rangeMatch = typeof request.headers.range === 'string'
        ? /^bytes=(\d*)-(\d*)$/.exec(request.headers.range)
        : null;
      if (rangeMatch && (rangeMatch[1] !== '' || rangeMatch[2] !== '')) {
        const start = rangeMatch[1] === ''
          ? Math.max(0, total - parseInt(rangeMatch[2], 10))
          : parseInt(rangeMatch[1], 10);
        const end = rangeMatch[1] !== '' && rangeMatch[2] !== ''
          ? Math.min(parseInt(rangeMatch[2], 10), total - 1)
          : total - 1;
        if (start > end || start >= total) {
          return reply.status(416).header('Content-Range', `bytes */${total}`).send();
        }
        return reply
          .status(206)
          .header('Content-Range', `bytes ${start}-${end}/${total}`)
          .header('Content-Length', String(end - start + 1))
          .send(buffer.subarray(start, end + 1));
      }

      return reply.header('Content-Length', String(total)).send(buffer);
    } catch (err: any) {
      console.error('[MediaProxy] Failed to serve encrypted file:', err.message);
      return reply.status(404).send({
        success: false,
        error: { code: 'MEDIA_NOT_FOUND', message: 'Media file not found.' },
      });
    }
  });

  // ─── A chat photo is saved on the receiver's phone ──────
  // The phones keep chat photos; the server holds one only until the
  // receiver's phone has saved it. This call says it has: the file is
  // deleted and only the row (with its blurred preview) stays. Only the
  // receiver can say so, for a photo in a chat they are in, and only once.
  // One-time photos have their own rule (/media/:mediaId/view).
  app.post(
    '/:id/media/:mediaId/saved',
    async (request: FastifyRequest<{ Params: { id: string; mediaId: string } }>, reply: FastifyReply) => {
      const { sub: userId } = request.user as any;
      const { id: matchId, mediaId } = request.params;
      if (!UUID_RE.test(matchId) || !UUID_RE.test(mediaId)) {
        return reply.status(404).send({ success: false, error: { code: 'MEDIA_NOT_FOUND', message: 'Photo not found.' } });
      }

      const result = await query<{ url: string; thumbnail_url: string | null }>(
        `UPDATE ${TABLES.CHAT_MEDIA} cm
            SET delivered_at = NOW(), file_removed_at = NOW()
           FROM ${TABLES.MESSAGES} msg, ${TABLES.MATCHES} mt
          WHERE cm.id = $1
            AND msg.id = cm.message_id
            AND msg.match_id = $2
            AND mt.id = msg.match_id
            AND (mt.user_a_id = $3 OR mt.user_b_id = $3)
            AND cm.sender_id <> $3
            AND cm.media_type = 'image'
            AND cm.is_view_once = FALSE
            AND cm.file_removed_at IS NULL
          RETURNING cm.url, cm.thumbnail_url`,
        [mediaId, matchId, userId],
      );
      const row = result.rows[0];
      if (row) {
        // The photo, and the thumbnail file photos sent before this change have
        for (const url of [row.url, row.thumbnail_url]) {
          const key = url?.startsWith('/uploads/') ? url.replace('/uploads/', '') : null;
          if (!key) continue;
          await deleteChatFile(key).catch((err: Error) => {
            console.error(`[ChatPhoto] Could not delete ${key}:`, err.message);
          });
        }
      }
      // Said twice, or by someone it is not for: nothing to do either way
      return reply.send({ success: true, data: { removed: !!row } });
    },
  );

  // ─── Which of these chats still exist ───────────────────
  // The phone keeps each chat's photos in a folder per match. Once a chat is
  // gone (unmatched, or the other account deleted) its photos go from the
  // phone too; the app asks here which of its folders' chats are still
  // active. One indexed query; called once per app start.
  app.post('/active-check', async (request: FastifyRequest, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const ids = (request.body as { matchIds?: unknown } | undefined)?.matchIds;
    if (!Array.isArray(ids) || ids.length > 500 || !ids.every((x) => typeof x === 'string' && UUID_RE.test(x))) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'matchIds must be a list of up to 500 ids.' },
      });
    }
    if (ids.length === 0) return reply.send({ success: true, data: { active: [] } });
    const result = await query<{ id: string }>(
      `SELECT id FROM ${TABLES.MATCHES}
        WHERE id = ANY($1::uuid[]) AND is_active = TRUE AND (user_a_id = $2 OR user_b_id = $2)`,
      [ids, userId],
    );
    return reply.send({ success: true, data: { active: result.rows.map((r) => r.id) } });
  });

  // ─── Mark One-Time View Media as Viewed ─────────────────
  // Marks a one-time view media as viewed and deletes the actual file from storage.
  // After this call, the media URL becomes invalid.
  app.post('/media/:mediaId/view', async (request: FastifyRequest<{ Params: { mediaId: string } }>, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const { mediaId } = request.params;

    // Opening view-once media is reading the chat: refuse it in a locked chat
    // before anything is marked viewed
    const owning = await query(
      `SELECT msg.match_id FROM ${TABLES.CHAT_MEDIA} cm
       JOIN ${TABLES.MESSAGES} msg ON msg.id = cm.message_id
       WHERE cm.id = $1`,
      [mediaId],
    );
    if (owning.rows[0] && (await isChatLocked(userId, owning.rows[0].match_id))) {
      return sendChatLocked(reply);
    }

    // Atomically mark as viewed — only succeeds if it hasn't been viewed yet.
    // Using a single UPDATE ... WHERE viewed_at IS NULL RETURNING * avoids a
    // race condition where two concurrent requests could both view the same media.
    const mediaResult = await query(
      `UPDATE ${TABLES.CHAT_MEDIA} SET viewed_at = NOW()
       WHERE id = $1 AND is_view_once = TRUE AND viewed_at IS NULL
       RETURNING id, sender_id, url, thumbnail_url, message_id`,
      [mediaId],
    );

    const mediaRow = mediaResult.rows[0];
    if (!mediaRow) {
      return reply.status(404).send({
        success: false,
        error: { code: 'MEDIA_NOT_FOUND', message: 'View-once media not found or already viewed.' },
      });
    }

    // Verify the requesting user is the recipient (not the sender)
    if (mediaRow.sender_id === userId) {
      return reply.status(403).send({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Cannot mark your own sent media as viewed.' },
      });
    }

    // Delete the file from storage (best-effort, non-critical if it fails)
    const url = mediaRow.url;
    let keyToDelete: string | null = null;

    if (url.startsWith('/api/v1/matches/media/')) {
      // Encrypted file URL — extract the MinIO key from the proxy path
      // Format: /api/v1/matches/media/chat/{userId}/{fileId}.enc?ext=...
      const pathPart = url.split('/api/v1/matches/media/')[1];
      if (pathPart) {
        keyToDelete = pathPart.split('?')[0];
      }
    } else if (url.startsWith('/uploads/')) {
      // Direct upload URL — extract the key from /uploads/{key}
      const uploadKey = url.replace('/uploads/', '');
      if (uploadKey) {
        await deleteChatFile(uploadKey).catch(() => {});
        // The thumbnail goes too. Its URL is on the row: a chat photo may be
        // .jpg or .png, so the key cannot be derived from the photo's own.
        const thumbUrl: string | null = mediaRow.thumbnail_url;
        const thumbKey = thumbUrl?.startsWith('/uploads/')
          ? thumbUrl.replace('/uploads/', '')
          : uploadKey.replace('.webp', '_thumb.webp');
        if (thumbKey && thumbKey !== uploadKey) {
          await deleteChatFile(thumbKey).catch(() => {});
        }
      }
    }

    if (keyToDelete) {
      await deleteChatFile(keyToDelete).catch((err: Error) => {
        console.error(`[MediaView] Failed to delete file ${keyToDelete}:`, err.message);
      });
    }

    // Look up the matchId for this message so we can route the view event to the right room
    const msgResult = await query(
      `SELECT match_id FROM ${TABLES.MESSAGES} WHERE id = $1`,
      [mediaRow.message_id],
    );
    const matchIdForEvent = msgResult.rows[0]?.match_id;

    if (matchIdForEvent) {
      // Publish a view event so the realtime service can notify the sender
      publishChatMessage(REDIS_KEYS.CHAT_MESSAGES_CHANNEL, {
        type: 'media:viewed',
        matchId: matchIdForEvent,
        mediaId,
        viewedAt: new Date().toISOString(),
      });
    }

    return reply.send({
      success: true,
      data: { viewedAt: new Date().toISOString() },
    });
  });

  // ─── Get Date Planner Data ─────────────────────────────
  // Returns the collaborative planner data (activities, todos, notes) for
  // a match. Both users share the same planner — changes are synced live
  // via the planner:update socket event.
  app.get('/:id/planner', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const { id: matchId } = request.params;
    const { sub: userId } = request.user as any;
    // Part of the conversation, so a locked chat locks it too
    if (await isChatLocked(userId, matchId)) return sendChatLocked(reply);

    const matchCheck = await query(
      `SELECT id FROM ${TABLES.MATCHES}
       WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2) AND is_active = TRUE`,
      [matchId, userId],
    );
    if (!matchCheck.rows[0]) {
      return reply.status(404).send({
        success: false,
        error: { code: ERROR_CODES.NOT_FOUND, message: 'Match not found or inactive' },
      });
    }

    const result = await query(
      `SELECT planner_data FROM ${TABLES.MATCHES} WHERE id = $1`,
      [matchId],
    );
    const stored = result.rows[0]?.planner_data || null;
    // A plan whose day is over is not handed out: the planner opens empty
    // for the next one, on every app version. The row stays as it is.
    const plannerData = stored && isPlanDayOver(stored.date) ? null : stored;

    return reply.send({ success: true, data: { plannerData } });
  });

  // ─── Update Date Planner Data ──────────────────────────
  // Saves the collaborative planner data and notifies the partner via
  // the planner:update socket event so their open DM reflects changes
  // in real time.
  app.put('/:id/planner', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const { id: matchId } = request.params;
    const { plannerData } = request.body as { plannerData?: any };
    // Part of the conversation, so a locked chat locks it too
    if (await isChatLocked(userId, matchId)) return sendChatLocked(reply);

    if (!plannerData || typeof plannerData !== 'object') {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'plannerData object is required' },
      });
    }

    const matchCheck = await query(
      `SELECT id FROM ${TABLES.MATCHES}
       WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2) AND is_active = TRUE`,
      [matchId, userId],
    );
    if (!matchCheck.rows[0]) {
      return reply.status(404).send({
        success: false,
        error: { code: ERROR_CODES.NOT_FOUND, message: 'Match not found or inactive' },
      });
    }

    await query(
      `UPDATE ${TABLES.MATCHES} SET planner_data = $1 WHERE id = $2`,
      [JSON.stringify(plannerData), matchId],
    );

    // Notify the partner in real time
    publishChatMessage(REDIS_KEYS.CHAT_MESSAGES_CHANNEL, {
      type: 'planner:update',
      matchId,
      plannerData,
      updatedByUserId: userId,
    });

    return reply.send({ success: true, data: { plannerData } });
  });

  // ─── Fix a Date ──────────────────────────────────────
  // Stores a date both users have agreed on for their meet-up (the DM
  // "fix a date" flow). The date is a plain YYYY-MM-DD (the sender's local
  // calendar day) so both ends display the same day regardless of timezone.
  // A day that is already over is refused. The row is kept after the date
  // passes (the profile counts dates planned); the app drops the pinned
  // banner and the plan once the day is over.
  app.put('/:id/date', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const { sub: userId } = request.user as any;
    const { id: matchId } = request.params;
    const { date } = request.body as { date?: string };
    // Part of the conversation, so a locked chat locks it too
    if (await isChatLocked(userId, matchId)) return sendChatLocked(reply);

    // Validate YYYY-MM-DD format AND that it is a real calendar date
    // (e.g. 2026-02-31 is rejected even though it matches the regex)
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'date (YYYY-MM-DD) is required' },
      });
    }
    const [y, m, d] = date.split('-').map(Number);
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (
      parsed.getUTCFullYear() !== y ||
      parsed.getUTCMonth() !== m - 1 ||
      parsed.getUTCDate() !== d
    ) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'date is not a valid calendar date' },
      });
    }
    if (isPlanDayOver(date)) {
      return reply.status(400).send({
        success: false,
        error: { code: ERROR_CODES.VALIDATION_ERROR, message: 'That day has already passed. Pick today or a later date.' },
      });
    }

    // Verify the user is part of this active match
    const matchCheck = await query(
      `SELECT id FROM ${TABLES.MATCHES}
       WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2) AND is_active = TRUE`,
      [matchId, userId],
    );
    if (!matchCheck.rows[0]) {
      return reply.status(404).send({
        success: false,
        error: { code: ERROR_CODES.NOT_FOUND, message: 'Match not found or inactive' },
      });
    }

    const result = await query(
      `UPDATE ${TABLES.MATCHES} SET date_scheduled = $1::date
       WHERE id = $2
       RETURNING to_char(date_scheduled, 'YYYY-MM-DD') as date_scheduled`,
      [date, matchId],
    );
    const dateScheduled = result.rows[0]?.date_scheduled || null;

    // Live-update the partner's open DM via the chat room
    publishChatMessage(REDIS_KEYS.CHAT_MESSAGES_CHANNEL, {
      type: 'date:set',
      matchId,
      dateScheduled,
      setByUserId: userId,
    });

    return reply.send({ success: true, data: { dateScheduled } });
  });

  // ─── Existing: Get Match Detail ──────────────────────
  app.get('/:id', async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const { id } = request.params;
    const { sub: userId } = request.user as any;

    const result = await query(
      `SELECT m.*,
              u.display_name as partner_name,
              u.bio as partner_bio,
              u.date_of_birth as partner_dob,
              u.occupation as partner_occupation,
              pp.url as partner_photo_url,
              v.name as venue_name,
              v.address as venue_address,
              v.category as venue_category,
              v.image_url as venue_image_url
       FROM ${TABLES.MATCHES} m
       LEFT JOIN ${TABLES.RESERVATIONS} r ON r.match_id = m.id
       LEFT JOIN ${TABLES.VENUES} v ON r.venue_id = v.id
       JOIN ${TABLES.USERS} u ON u.id = CASE WHEN m.user_a_id = $1 THEN m.user_b_id ELSE m.user_a_id END
       LEFT JOIN ${TABLES.PROFILE_PHOTOS} pp ON pp.user_id = u.id AND pp.is_primary = TRUE
       WHERE m.id = $1 AND (m.user_a_id = $2 OR m.user_b_id = $2)`,
      [id, userId],
    );

    const row = result.rows[0];
    if (!row) {
      return reply.status(404).send({
        success: false,
        error: { code: ERROR_CODES.NOT_FOUND, message: 'Match not found' },
      });
    }

    // Expose the scheduled date as a clean YYYY-MM-DD (it is stored at
    // midnight UTC; slicing the ISO keeps the calendar day exact)
    return reply.send({
      success: true,
      data: {
        ...row,
        dateScheduled: row.date_scheduled
          ? new Date(row.date_scheduled).toISOString().slice(0, 10)
          : null,
      },
    });
  });
}

// ─── Helper: Get-or-create the active match for a pair ────
// Insert an active match, or return the existing one. Backed by the
// uniq_matches_active_pair partial unique index (order-insensitive on the
// pair, active rows only), so two racing mutual-like requests can no longer
// create duplicate active matches.
async function getOrCreateActiveMatch(
  userAId: string,
  userBId: string,
): Promise<{ match: any | null; created: boolean }> {
  // The insert and the first-match bookkeeping commit together: a match
  // that exists without being recorded as a user's first would leave that
  // user with no free chat at all.
  const inserted = await transaction(async (q) => {
    const result = await q(
      `INSERT INTO ${TABLES.MATCHES} (user_a_id, user_b_id, is_active)
       VALUES ($1, $2, TRUE)
       ON CONFLICT ((LEAST(user_a_id, user_b_id)), (GREATEST(user_a_id, user_b_id)))
       WHERE is_active = TRUE
       DO NOTHING
       RETURNING *`,
      [userAId, userBId],
    );
    if (result.rows[0]) {
      // A user's first match ever is their free chat; later matches never
      // move it (see services/premiumAccess.ts).
      await q(
        `UPDATE ${TABLES.USERS} SET free_chat_match_id = $1
          WHERE id IN ($2, $3) AND free_chat_match_id IS NULL`,
        [result.rows[0].id, userAId, userBId],
      );
    }
    return result;
  });
  if (inserted.rows[0]) {
    // Drop both users' cached free-chat answer so the next check reads the
    // row just written (never throws).
    await Promise.all([invalidateFreeChatCache(userAId), invalidateFreeChatCache(userBId)]);
    return { match: inserted.rows[0], created: true };
  }
  const existing = await query(
    `SELECT * FROM ${TABLES.MATCHES}
     WHERE is_active = TRUE
       AND ((user_a_id = $1 AND user_b_id = $2) OR (user_a_id = $2 AND user_b_id = $1))`,
    [userAId, userBId],
  );
  return { match: existing.rows[0] ?? null, created: false };
}

// ─── Helper: Auto-send opening line on match ─────────────
// Picks a curated line based on the dating category of either user,
// encrypts it at rest, inserts as a message, and publishes via Redis pub/sub.
async function sendOpeningLineAsMessage(
  matchId: string,
  userAId: string,
  userBId: string,
): Promise<void> {
  try {
    // Get dating category from both users — prefer userB (target), fallback to userA (actor)
    const catResult = await query(
      `SELECT id, dating_category FROM ${TABLES.USERS}
       WHERE id IN ($1, $2)`,
      [userAId, userBId],
    );

    const userACat = catResult.rows.find((r: any) => r.id === userAId)?.dating_category;
    const userBCat = catResult.rows.find((r: any) => r.id === userBId)?.dating_category;

    // Prefer userB's category for the line, then userA's, then default to 'casual'
    const category: string = userBCat || userACat || 'casual';
    const openingLine = getOpeningLine(category as any, matchId);

    const encryptedContent = encryptMessage(openingLine, MESSAGE_ENCRYPTION_KEY);

    // Insert the message (sender = userA, the one who initiated the match)
    const result = await query(
      `INSERT INTO ${TABLES.MESSAGES} (match_id, sender_id, content)
       VALUES ($1, $2, $3) RETURNING *`,
      [matchId, userAId, encryptedContent],
    );
    const message = result.rows[0];

    // Publish via Redis pub/sub so realtime service delivers it
    const messagePayload = {
      id: message.id,
      matchId: message.match_id,
      senderId: message.sender_id,
      content: openingLine,
      createdAt: message.created_at,
    };
    publishChatMessage(REDIS_KEYS.CHAT_MESSAGES_CHANNEL, messagePayload);

    console.log(`[OpeningLine] Sent to match ${matchId} (category: ${category}): "${openingLine.slice(0, 50)}..."`);
  } catch (err) {
    // Non-critical — match already created, opening line is best-effort
    console.error('[OpeningLine] Failed to send opening line:', err);
  }
}
