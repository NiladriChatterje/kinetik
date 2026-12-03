import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useNavigation, useRoute } from '@react-navigation/native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { api } from '../../services/api';
import { emitProfileBlocked } from '../../services/appEvents';
import { Button } from '../../components/common/Button';
import { ReportBlockSheet } from '../../components/safety/ReportBlockSheet';
import { useChatPaneStore } from '../../store/chatPaneStore';
import { SwipeCard, SwipeProfile } from './MatchScreen';
import { colors, typography, spacing, radius } from '../../theme';

/**
 * The full profile of someone this account liked, opened from "You liked":
 * the deck's card with its photo carousel (tap left / right), read only,
 * with report / block.
 */
export const LikedProfileScreen: React.FC = () => {
  const navigation = useNavigation<any>();
  const { userId, name } = useRoute<any>().params as { userId: string; name: string };
  const [profile, setProfile] = useState<SwipeProfile | null>(null);
  const [loading, setLoading] = useState(true);
  // The server said the profile is gone (like rejected, block, account closed)
  const [unavailable, setUnavailable] = useState(false);
  const [safetyVisible, setSafetyVisible] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getLikedProfile(userId);
      if (res.success && res.data?.profile) {
        setProfile(res.data.profile);
      } else if (res.error?.code === 'NOT_FOUND') {
        setUnavailable(true);
      }
    } catch {
      // Shown as a failed load, with Try again
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backBtn} hitSlop={8} accessibilityLabel="Back">
          <Ionicons name="chevron-back" size={24} color={colors.textPrimary} />
        </TouchableOpacity>
        <Text style={styles.headerTitle} numberOfLines={1}>{name}</Text>
        <TouchableOpacity
          style={styles.safetyBtn}
          onPress={() => setSafetyVisible(true)}
          activeOpacity={0.7}
          accessibilityLabel="Report or block"
        >
          <Ionicons name="flag-outline" size={20} color={colors.textSecondary} />
        </TouchableOpacity>
      </View>

      {loading ? (
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : profile ? (
        <View style={styles.card}>
          <SwipeCard profile={profile} />
        </View>
      ) : (
        <View style={styles.centered}>
          <Ionicons name="cloud-offline-outline" size={28} color={colors.textSecondary} />
          <Text style={styles.noticeText}>
            {unavailable ? 'This profile is no longer available.' : "Couldn't load this profile."}
          </Text>
          {!unavailable && <Button title="Try again" onPress={load} variant="outline" size="sm" />}
        </View>
      )}

      <ReportBlockSheet
        visible={safetyVisible}
        userId={userId}
        name={name}
        onClose={() => setSafetyVisible(false)}
        onBlocked={() => {
          // Gone everywhere: this list, Explore, and a chat with them if open
          // beside the chat list on a large screen
          emitProfileBlocked(userId);
          const pane = useChatPaneStore.getState();
          if (pane.chat?.partnerId === userId) pane.close();
          navigation.goBack();
        }}
      />
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.md,
  },
  backBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: { ...typography.h2, color: colors.textPrimary, flex: 1 },
  safetyBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // The deck's card: rounded at the top, flat, running to the bottom
  card: {
    flex: 1,
    marginHorizontal: spacing.md,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    backgroundColor: colors.background,
    overflow: 'hidden',
  },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.md, padding: spacing.xxl },
  noticeText: { ...typography.body2, color: colors.textSecondary, textAlign: 'center' },
});
