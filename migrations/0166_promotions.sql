-- v0.18.213 draft (contract.json#promotions; Rules plan/PROMOTIONS-STEPS-S2.md a1, Lane B job 2): rider promotions and
-- vouchers, built OFF. NEW tables only (Rule 21, Rule 46): nothing existing is changed, rewritten or locked. The on/off
-- switch is CountryRules.promotions.enabled in each country's settings document (no table here, default off).
-- One discount per ride; Movera pays (the driver earns the full fare and is credited the discount, Lane B job 1).

-- A promotion (admin form steps 1-8). Fraud limits are required: cap per ride, rides per rider, total budget.
-- starts_at / ends_at are the zone-local start and end (starts_local / ends_local in time_zone) as instants.
-- paid_minor = discount counted at completion; held_minor = discount held by booked rides not yet completed. Both are
-- changed only under a row lock on this row (holds.ts), so paid + held never passes the budget.
CREATE TABLE IF NOT EXISTS promotions (
  promotion_id        text PRIMARY KEY,
  country             text NOT NULL,
  zone_ids            text[] NOT NULL DEFAULT '{}',
  names               jsonb NOT NULL,
  texts               jsonb NOT NULL DEFAULT '{}',
  audience            text NOT NULL CHECK (audience IN ('everyone', 'group', 'picked')),
  group_id            text,
  picked_rider_ids    text[] NOT NULL DEFAULT '{}',
  percent_off         integer NOT NULL CHECK (percent_off BETWEEN 1 AND 100),
  cap_minor           bigint NOT NULL CHECK (cap_minor > 0),
  min_fare_minor      bigint NOT NULL DEFAULT 0 CHECK (min_fare_minor >= 0),
  category_ids        text[] NOT NULL DEFAULT '{}',
  rides_per_rider     integer NOT NULL CHECK (rides_per_rider > 0),
  budget_minor        bigint NOT NULL CHECK (budget_minor > 0),
  max_riders          integer CHECK (max_riders IS NULL OR max_riders > 0),
  min_distance_meters integer NOT NULL DEFAULT 0 CHECK (min_distance_meters >= 0),
  currency            text NOT NULL,
  time_zone           text NOT NULL,
  starts_local        text NOT NULL,
  ends_local          text NOT NULL,
  starts_at           timestamptz NOT NULL,
  ends_at             timestamptz NOT NULL,
  band_colour         text NOT NULL DEFAULT '#000000',
  tag_colour          text NOT NULL DEFAULT '#2563EB',
  show_on_home        boolean NOT NULL DEFAULT false,
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'paused', 'ended')),
  paused_reason       text CHECK (paused_reason IS NULL OR paused_reason IN ('admin', 'budget')),
  paid_minor          bigint NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),
  held_minor          bigint NOT NULL DEFAULT 0 CHECK (held_minor >= 0),
  version             integer NOT NULL DEFAULT 1,
  created_by          text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK (audience <> 'group' OR group_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS promotions_country_status ON promotions (country, status);

-- Step 8 Home designs: a design stores ONLY the media id of the Home cards upload (HOMECARDS job); no own upload here.
CREATE TABLE IF NOT EXISTS promotion_designs (
  design_id    text PRIMARY KEY,
  promotion_id text NOT NULL REFERENCES promotions (promotion_id),
  media_id     text NOT NULL,
  enabled      boolean NOT NULL DEFAULT true,
  position     integer NOT NULL DEFAULT 0,
  descriptions jsonb NOT NULL DEFAULT '{}',
  views        bigint NOT NULL DEFAULT 0,
  taps         bigint NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS promotion_designs_promotion ON promotion_designs (promotion_id, position);

-- Enrolment: enrolled on first qualifying while running; stays until the end or the rides are used, even after the
-- rider leaves the group. waiting = qualified while max_riders was full (entered in matched_at order). Deleted with
-- the rider's account.
CREATE TABLE IF NOT EXISTS promotion_enrolments (
  promotion_id text NOT NULL REFERENCES promotions (promotion_id),
  rider_id     text NOT NULL,
  state        text NOT NULL CHECK (state IN ('enrolled', 'waiting')),
  matched_at   timestamptz NOT NULL,
  enrolled_at  timestamptz,
  PRIMARY KEY (promotion_id, rider_id)
);
CREATE INDEX IF NOT EXISTS promotion_enrolments_rider ON promotion_enrolments (rider_id);

-- A voucher (step 7 Code). code is stored upper case and unique. Same fraud limits; max uses total and per rider.
CREATE TABLE IF NOT EXISTS vouchers (
  voucher_id          text PRIMARY KEY,
  code                text NOT NULL CHECK (code = upper(code) AND code ~ '^[A-Z0-9-]{4,24}$'),
  country             text NOT NULL,
  promotion_id        text REFERENCES promotions (promotion_id),
  percent_off         integer NOT NULL CHECK (percent_off BETWEEN 1 AND 100),
  cap_minor           bigint NOT NULL CHECK (cap_minor > 0),
  min_fare_minor      bigint NOT NULL DEFAULT 0 CHECK (min_fare_minor >= 0),
  category_ids        text[] NOT NULL DEFAULT '{}',
  max_uses_total      integer NOT NULL CHECK (max_uses_total > 0),
  max_uses_per_rider  integer NOT NULL CHECK (max_uses_per_rider > 0),
  budget_minor        bigint NOT NULL CHECK (budget_minor > 0),
  min_distance_meters integer NOT NULL DEFAULT 0 CHECK (min_distance_meters >= 0),
  currency            text NOT NULL,
  time_zone           text NOT NULL,
  starts_local        text NOT NULL,
  ends_local          text NOT NULL,
  starts_at           timestamptz NOT NULL,
  ends_at             timestamptz NOT NULL,
  status              text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'paused', 'ended')),
  paused_reason       text CHECK (paused_reason IS NULL OR paused_reason IN ('admin', 'budget')),
  paid_minor          bigint NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),
  held_minor          bigint NOT NULL DEFAULT 0 CHECK (held_minor >= 0),
  version             integer NOT NULL DEFAULT 1,
  created_by          text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS vouchers_code ON vouchers (code);

-- A code typed by a rider, bound to the quote it priced ("redeem at quote"). Deleted with the rider's account.
CREATE TABLE IF NOT EXISTS voucher_redemptions (
  redemption_id text PRIMARY KEY,
  voucher_id    text NOT NULL REFERENCES vouchers (voucher_id),
  rider_id      text NOT NULL,
  quote_id      text NOT NULL UNIQUE,
  amount_minor  bigint NOT NULL CHECK (amount_minor >= 0),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voucher_redemptions_rider ON voucher_redemptions (rider_id);

-- One discount per ride: held at booking (locked % + cap + amount), counted at completion, released on cancel or when
-- the quote / booking is abandoned (expires_at). Counted rows keep the amount (money record); the rider id is cleared
-- when the account is erased, the rest of the rider's rows are deleted.
CREATE TABLE IF NOT EXISTS promotion_holds (
  hold_id        text PRIMARY KEY,
  source_type    text NOT NULL CHECK (source_type IN ('promotion', 'voucher')),
  source_id      text NOT NULL,
  rider_id       text,
  quote_id       text NOT NULL UNIQUE,
  trip_id        text UNIQUE,
  currency       text NOT NULL,
  percent_off    integer NOT NULL,
  cap_minor      bigint NOT NULL,
  amount_minor   bigint NOT NULL CHECK (amount_minor >= 0),
  state          text NOT NULL DEFAULT 'held' CHECK (state IN ('held', 'counted', 'released')),
  release_reason text,
  expires_at     timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  settled_at     timestamptz
);
CREATE INDEX IF NOT EXISTS promotion_holds_source ON promotion_holds (source_type, source_id, state);
CREATE INDEX IF NOT EXISTS promotion_holds_rider ON promotion_holds (rider_id, source_id);
CREATE INDEX IF NOT EXISTS promotion_holds_open ON promotion_holds (expires_at) WHERE state = 'held';
-- undo:
-- (the tables are new; only rows written by this feature go with them)
-- DROP TABLE IF EXISTS promotion_holds;
-- DROP TABLE IF EXISTS voucher_redemptions;
-- DROP TABLE IF EXISTS vouchers;
-- DROP TABLE IF EXISTS promotion_enrolments;
-- DROP TABLE IF EXISTS promotion_designs;
-- DROP TABLE IF EXISTS promotions;
