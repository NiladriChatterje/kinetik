import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, FlatList, Image, TouchableOpacity, ActivityIndicator, RefreshControl,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useNavigation } from '@react-navigation/native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { api } from '../../services/api';
import { onProfileLiked } from '../../services/appEvents';
import { resolveUrl } from '../../config';
import { Button } from '../../components/common/Button';
import { DatingCategoryBadge, DatingCategory } from '../../components/common/DatingCategoryBadge';
import { colors, typography, spacing, radius } from '../../theme';

interface SentLike {
  likedAt: string;
  userId: string;
  displayName: string;
  bio: string;
  age: number;
  photoUrl?: string;
  thumbnailUrl?: string;
  isVerified: boolean;
  datingCategory?: DatingCategory;
  isSuperLike: boolean;
  matched: boolean;
}

/** When they were liked: "now", "5m", "3h", "2d", "4w". */
function likedAgo(iso: string): string {
  const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `${days}d` : `${Math.floor(days / 7)}w`;
}

/**
 * The people this account liked, opened from the Likes list. Read only: a
 * tap opens their full profile (LikedProfileScreen). Likes still waiting and
 * matches are listed; a rejected like leaves quietly (server, GET /liked).
 */
export const SentLikesScreen: React.FC = () => {
  const navigation = useNavigation<any>();
  const [liked, setLiked] = useState<SentLike[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const likedRef = useRef(liked);
  likedRef.current = liked;
  // Where the next page starts; null once everyone is listed
  const nextCursorRef = useRef<string | null>(null);
  const loadingMoreRef = useRef(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);

  const load = useCallback(async (pull = false) => {
    if (pull) setRefreshing(true);
    else setLoading(true);
    try {
      const res = await api.getSentLikes();
      if (!res.success || !res.data) throw new Error(res.error?.message);
      setLiked(res.data.liked || []);
      nextCursorRef.current = res.data.nextCursor ?? null;
      setFailed(false);
      setMoreFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  // The next page, appended; one request at a time
  const loadMore = useCallback(async () => {
    const cursor = nextCursorRef.current;
    if (!cursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const res = await api.getSentLikes({ cursor });
      if (!res.success || !res.data) throw new Error(res.error?.message);
      const page = (res.data.liked || []).filter(
        (like: SentLike) => !likedRef.current.some((k) => k.userId === like.userId),
      );
      nextCursorRef.current = res.data.nextCursor ?? null;
      setLiked((prev) => [...prev, ...page]);
      setMoreFailed(false);
    } catch {
      setMoreFailed(true);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, []);

  useEffect(() => {
    load();
    // A like from the deck adds someone; a block from their profile drops
    // them (the same event). Either way the first page is read again.
    return onProfileLiked(() => load(true));
  }, [load]);

  const renderItem = ({ item }: { item: SentLike }) => (
    <TouchableOpacity
      style={styles.card}
      activeOpacity={0.7}
      onPress={() => navigation.navigate('LikedProfile', { userId: item.userId, name: item.displayName })}
      accessibilityRole="button"
      accessibilityLabel={`Open ${item.displayName}'s profile`}
    >
      <View>
        {item.thumbnailUrl || item.photoUrl ? (
          <Image
            source={{ uri: resolveUrl(item.thumbnailUrl || item.photoUrl!) }}
            style={styles.avatar}
            resizeMethod="resize"
          />
        ) : (
          <View style={[styles.avatar, styles.noAvatar]}>
            <Ionicons name="person-outline" size={26} color={colors.textMuted} />
          </View>
        )}
        {item.isSuperLike && (
          <View style={styles.superLikeStar}>
            <Ionicons name="star" size={10} color={colors.textInverse} />
          </View>
        )}
      </View>

      <View style={styles.info}>
        <View style={styles.nameRow}>
          <Text style={styles.name} numberOfLines={1}>
            {item.displayName}
            <Text style={styles.age}>  {item.age}</Text>
          </Text>
          {item.isVerified && (
            <Ionicons
              name="checkmark-circle"
              size={15}
              color={colors.textPrimary}
              style={styles.verifiedTick}
              accessibilityLabel="Face verified"
            />
          )}
          <Text style={styles.ago}>{likedAgo(item.likedAt)}</Text>
        </View>
        {item.bio ? <Text style={styles.bio} numberOfLines={2}>{item.bio}</Text> : null}
        <View style={styles.tags}>
          <DatingCategoryBadge category={item.datingCategory} compact />
          {item.isSuperLike && (
            <View style={[styles.tag, styles.darkTag]}>
              <Ionicons name="star" size={10} color={colors.textInverse} />
              <Text style={[styles.tagText, styles.darkTagText]}>Super like</Text>
            </View>
          )}
          <View style={styles.tag}>
            <Ionicons
              name={item.matched ? 'heart' : 'time-outline'}
              size={10}
              color={colors.textSecondary}
            />
            <Text style={styles.tagText}>{item.matched ? 'Matched' : 'Waiting'}</Text>
          </View>
        </View>
      </View>
      <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
    </TouchableOpacity>
  );

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} hitSlop={10} accessibilityLabel="Back">
          <Ionicons name="chevron-back" size={24} color={colors.textPrimary} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>You liked</Text>
        <View style={{ width: 24 }} />
      </View>

      {loading ? (
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : failed && liked.length === 0 ? (
        <View style={styles.centered}>
          <Ionicons name="cloud-offline-outline" size={28} color={colors.textSecondary} />
          <Text style={styles.emptySubtitle}>Couldn't load the people you liked.</Text>
          <Button title="Try again" onPress={() => load()} variant="outline" size="sm" />
        </View>
      ) : liked.length === 0 ? (
        <View style={styles.centered}>
          <Ionicons name="heart-outline" size={64} color={colors.textMuted} />
          <Text style={styles.emptyTitle}>No likes sent yet</Text>
          <Text style={styles.emptySubtitle}>People you like in Discover and Explore will appear here</Text>
        </View>
      ) : (
        <FlatList
          data={liked}
          keyExtractor={(item) => item.userId}
          renderItem={renderItem}
          contentContainerStyle={styles.list}
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => load(true)} colors={[colors.primary]} />
          }
          onEndReached={loadMore}
          onEndReachedThreshold={0.5}
          ListFooterComponent={
            loadingMore ? (
              <ActivityIndicator color={colors.primary} style={styles.footer} />
            ) : moreFailed ? (
              <TouchableOpacity style={styles.footer} onPress={loadMore} accessibilityRole="button">
                <Text style={styles.footerText}>Couldn't load more · Tap to retry</Text>
              </TouchableOpacity>
            ) : null
          }
        />
      )}
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: spacing.xxl,
    paddingVertical: spacing.md,
  },
  headerTitle: { ...typography.h2, color: colors.textPrimary },
  centered: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: spacing.md, padding: spacing.xxl },
  emptyTitle: { ...typography.h2, color: colors.textPrimary },
  emptySubtitle: { ...typography.body1, color: colors.textMuted, textAlign: 'center' },
  list: { padding: spacing.lg, gap: spacing.md },
  footer: { alignItems: 'center', paddingVertical: spacing.lg },
  footerText: { ...typography.body2, color: colors.textSecondary },
  // Same card as the Likes list
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    backgroundColor: colors.background,
    borderRadius: radius.xl,
    paddingVertical: 14,
    paddingHorizontal: spacing.lg,
    borderWidth: 1,
    borderColor: colors.cardBorder,
  },
  avatar: { width: 60, height: 60, borderRadius: 30 },
  noAvatar: { backgroundColor: colors.surfaceHighlight, justifyContent: 'center', alignItems: 'center' },
  superLikeStar: {
    position: 'absolute',
    right: -1,
    bottom: -1,
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: colors.textPrimary,
    borderWidth: 2,
    borderColor: colors.background,
    justifyContent: 'center',
    alignItems: 'center',
  },
  info: { flex: 1 },
  nameRow: { flexDirection: 'row', alignItems: 'center' },
  name: { ...typography.h3, color: colors.textPrimary, flexShrink: 1 },
  age: { ...typography.body1, color: colors.textMuted, fontWeight: '400' },
  verifiedTick: { marginLeft: 5 },
  ago: { ...typography.caption, color: colors.textMuted, marginLeft: 'auto', paddingLeft: spacing.sm },
  bio: { ...typography.body2, color: colors.textSecondary, marginTop: 3 },
  tags: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: spacing.sm },
  tag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.full,
    backgroundColor: colors.surfaceHighlight,
  },
  tagText: { ...typography.caption, fontSize: 9, fontWeight: '600', color: colors.textSecondary },
  darkTag: { backgroundColor: colors.textPrimary },
  darkTagText: { color: colors.textInverse },
});
