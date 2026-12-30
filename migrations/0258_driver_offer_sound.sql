-- contract.json#driverSound.offerSounds (0.18.346 working number; owner ~19:20 UTC 30 Dec "Yes, use all 10 + today's as
-- no. 1", locked phone too): the driver's own new-offer sound (DriverPreferences.offerSoundId), read by the offer push.
-- Additive, nullable, no default, no rewrite of the table; NULL = none saved (the zone's start sound). Safe to run twice.
ALTER TABLE driver_phone_data ADD COLUMN IF NOT EXISTS offer_sound_id text;
-- undo:
-- ALTER TABLE driver_phone_data DROP COLUMN IF EXISTS offer_sound_id;
