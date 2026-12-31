-- contract.json#driverSound.offerSounds (0.18.346 working number; owner ~19:20 UTC 30 Dec "Yes, use all 10 + today's as
-- no. 1", locked phone too): the driver's own new-offer sound (DriverPreferences.offerSoundId), read by the offer push.
-- Additive, nullable, no default, no rewrite of the table; NULL = none saved (the zone's start sound). Safe to run twice.
-- offer_sounds_app (Fable check F1, 30 Dec): true once the driver's app sent the offerSoundId key (only a build with the
-- picker and the 11 channels does), so only then may a push use the zone's start sound. A constant default is stored in
-- the catalog (PostgreSQL 11+), so the table is not rewritten.
ALTER TABLE driver_phone_data ADD COLUMN IF NOT EXISTS offer_sound_id text;
ALTER TABLE driver_phone_data ADD COLUMN IF NOT EXISTS offer_sounds_app boolean NOT NULL DEFAULT false;
-- undo:
-- ALTER TABLE driver_phone_data DROP COLUMN IF EXISTS offer_sounds_app;
-- ALTER TABLE driver_phone_data DROP COLUMN IF EXISTS offer_sound_id;
