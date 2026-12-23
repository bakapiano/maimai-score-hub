-- 0009_auto_update_dxnet_friend_cooldown.sql — Cooldown timestamp on
-- auto_update_probe_states when SEGA UserFriendRegistApi returns (0, 0)
-- (target DXNet friend list full at 100), skipping auto-update DXNet
-- enrichment/full-update jobs without disabling rival hash score probing.

ALTER TABLE "public"."auto_update_probe_states"
  ADD COLUMN IF NOT EXISTS "dxnet_friend_blocked_until" timestamp(3) with time zone;
