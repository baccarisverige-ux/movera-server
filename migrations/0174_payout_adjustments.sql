-- DRIVER-WALLET-PAYOUT-DETAILS (owner 2026-12-14; contract v0.18.225, contract.json#driverPayoutDetails). Additive only.
-- After 0172 (card payments) and 0173 (airport pickups, server PR #397); nothing here depends on 0173.

-- An admin's "Add or take money" (POST /admin/drivers/{driverId}/payout-adjustments): one row per adjustment, with the
-- earnings entry (kind adjustment, no trip) that carries the money into the driver's next payout. The reason and the
-- optional trip are kept here so the payout can list it under "Other".
CREATE TABLE IF NOT EXISTS payout_adjustments (
  adjustment_id text PRIMARY KEY,
  driver_id     text NOT NULL REFERENCES drivers (driver_id),
  type          text NOT NULL CHECK (type IN ('dispute', 'bonus', 'correction')),
  reason        text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 300),
  trip_id       text REFERENCES trips (trip_id),
  currency      char(3) NOT NULL,
  amount_minor  bigint NOT NULL CHECK (amount_minor <> 0),
  entry_id      text NOT NULL UNIQUE REFERENCES earnings_entries (entry_id),
  created_by    text,
  created_at    timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS payout_adjustments_driver ON payout_adjustments (driver_id, created_at);

-- A lost dispute names the exact money it took, so a payout lists each part once (contract driverPayoutDetails.disputes):
-- entry_id = the earnings entry of its payout line part (payout_line_minor); held_payout_id = the payout whose card
-- transfer held the share Movera kept (held_kept_minor). Never read again from card_transfer_items.forfeited_minor.
ALTER TABLE card_dispute_adjustments ADD COLUMN IF NOT EXISTS entry_id text;
ALTER TABLE card_dispute_adjustments ADD COLUMN IF NOT EXISTS held_payout_id text;
-- Rows written before this file (none on a server without 0172 live): the line entry is the one adjustment entry the
-- dispute wrote (same driver, trip, amount and moment); the held payout is the first payout of that trip with a kept part.
UPDATE card_dispute_adjustments a SET entry_id = (
  SELECT e.entry_id FROM earnings_entries e
  WHERE e.driver_id = a.driver_id AND e.trip_id = a.trip_id AND e.kind = 'adjustment' AND e.amount_minor = -a.payout_line_minor AND e.at = a.created_at
  ORDER BY e.entry_id LIMIT 1)
WHERE a.entry_id IS NULL AND a.payout_line_minor > 0;
UPDATE card_dispute_adjustments a SET held_payout_id = (
  SELECT min(i.payout_id) FROM card_transfer_items i WHERE i.trip_id = a.trip_id AND i.forfeited_minor > 0)
WHERE a.held_payout_id IS NULL AND a.held_kept_minor > 0;

-- undo:
-- ALTER TABLE card_dispute_adjustments DROP COLUMN IF EXISTS held_payout_id;
-- ALTER TABLE card_dispute_adjustments DROP COLUMN IF EXISTS entry_id;
-- DROP TABLE IF EXISTS payout_adjustments;
