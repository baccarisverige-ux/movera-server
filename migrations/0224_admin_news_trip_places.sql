-- contract.json#adminLiveEvents (trip.changed): a trip whose pickup, destination, stops or price changed is news for the
-- admin panel too. Only the trigger function of 0067 is replaced (Rule 46: no table is locked or rewritten); the
-- running server needs no change.
CREATE OR REPLACE FUNCTION admin_live_trips() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status OR NEW.driver_id IS DISTINCT FROM OLD.driver_id
     OR NEW.zone_id IS DISTINCT FROM OLD.zone_id OR NEW.payment_status IS DISTINCT FROM OLD.payment_status
     OR NEW.fare_minor IS DISTINCT FROM OLD.fare_minor OR NEW.pickup IS DISTINCT FROM OLD.pickup
     OR NEW.dropoff IS DISTINCT FROM OLD.dropoff OR NEW.stops IS DISTINCT FROM OLD.stops THEN
    PERFORM admin_live_publish('trip.changed', NEW.trip_id, NEW.zone_id);
  END IF;
  IF NEW.payment_status = 'failed' AND (TG_OP = 'INSERT' OR OLD.payment_status IS DISTINCT FROM 'failed') THEN
    PERFORM admin_live_publish('payment.failed', NEW.trip_id, NEW.zone_id);
  END IF;
  RETURN NULL;
END $$;

-- undo: (the function of 0067)
-- CREATE OR REPLACE FUNCTION admin_live_trips() RETURNS trigger LANGUAGE plpgsql AS $$
-- BEGIN
--   IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status OR NEW.driver_id IS DISTINCT FROM OLD.driver_id
--      OR NEW.zone_id IS DISTINCT FROM OLD.zone_id OR NEW.payment_status IS DISTINCT FROM OLD.payment_status THEN
--     PERFORM admin_live_publish('trip.changed', NEW.trip_id, NEW.zone_id);
--   END IF;
--   IF NEW.payment_status = 'failed' AND (TG_OP = 'INSERT' OR OLD.payment_status IS DISTINCT FROM 'failed') THEN
--     PERFORM admin_live_publish('payment.failed', NEW.trip_id, NEW.zone_id);
--   END IF;
--   RETURN NULL;
-- END $$;
