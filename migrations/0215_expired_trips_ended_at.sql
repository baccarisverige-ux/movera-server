-- One-time repair: a search that ended by itself (dispatch/runtime/end.ts expireSearch) set the trip to 'expired' without
-- an end time. The card job releases a hold only for a trip with ended_at, and RENEWS the hold of a trip without one, so
-- such a trip kept the rider's money held. From this version the end writes ended_at; this fills the old rows, and the
-- next run of the card job then lets their holds go.
-- updated_at is the last change of the trip (the end itself, unless it was edited later), and the time the reports already use for these trips (coalesce(ended_at,
-- updated_at)), so no trip moves to another day. Only rows with no end time are touched: a second run changes nothing.
-- Row locks on those few rows only; no table lock, nothing removed or renamed.
UPDATE trips SET ended_at = updated_at WHERE status = 'expired' AND ended_at IS NULL;

-- undo: (nothing to undo: the end time is a fact the old version already accepts; there is no column or constraint to drop)
-- SELECT count(*) FROM trips WHERE status = 'expired' AND ended_at = updated_at;
