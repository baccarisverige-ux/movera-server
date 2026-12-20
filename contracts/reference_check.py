"""Reference engine for contract.json: replays fixtures/scenarios.json, events.json, money.json, cancel_fees.json, pickup_pay.json, surge.json, payouts.json,
fares.json, dispatch.json and settings_flow.json (v0.8.0), and checks the pricing and dispatch sample documents agree with contract.json#configDefaults.
Each app's contract tests must give the same answers."""
import json, sys
c = json.load(open('contract.json'))
term = set(c['tripStatus']['terminal'])
def step(status, command, actor, kind):
    for t in c['transitions']:
        if t['command'] == command and t['actor'] == actor and status in t['from'] and t.get('when', kind) == kind:
            return t['to']
    return None
def may_rate(rater, status, ended_by):
    return any(r['rater'] == rater and r['status'] == status and r.get('command', ended_by) == ended_by
               for r in c['ratingAllowed']['rules'])
bad = 0
for s in json.load(open('fixtures/scenarios.json'))['scenarios']:
    st, ended_by = 'draft', None
    for cmd, actor, expect in s['steps']:
        nxt = step(st, cmd, actor, s['kind'])
        got = nxt if nxt else 'invalid_transition'
        if got != expect:
            bad += 1; print('SCENARIO', s['id'], cmd, actor, 'from', st, 'expected', expect, 'got', got)
        if nxt: st, ended_by = nxt, cmd
    for rater, expect in s.get('rating', {}).items():
        got = 'allowed' if st in term and may_rate(rater, st, ended_by) else 'invalid_transition'
        if got != expect:
            bad += 1; print('RATING', s['id'], rater, 'after', st, 'by', ended_by, 'expected', expect, 'got', got)
after = set(c['realtime']['afterTerminal'])
for case in json.load(open('fixtures/events.json'))['cases']:
    last, seen, terminal = 0, set(), False
    for e in case['events']:
        if e['sequence'] < 1 or not e['tripId']: got = 'invalid'
        elif e['eventId'] in seen or e['sequence'] <= last: got = 'duplicate'
        elif terminal and e['kind'] not in after: got = 'blocked_after_terminal'; last = e['sequence']; seen.add(e['eventId'])
        else:
            got = 'accepted_with_gap' if last and e['sequence'] > last + 1 else 'accepted'
            last = e['sequence']; seen.add(e['eventId'])
            if e.get('status') in term: terminal = True
        if got != e['expect']:
            bad += 1; print('EVENT', case['id'], e['eventId'], 'expected', e['expect'], 'got', got)
exp = c['currencies']
for m in json.load(open('fixtures/money.json'))['cases']:
    n = exp[m['money']['currency']]['exponent']; a = m['money']['amountMinor']
    major = ('-' if a < 0 else '') + f"{abs(a)//10**n}.{abs(a)%10**n:0{n}d}"
    if major != m['major']: bad += 1; print('MONEY', m, major)
for f in json.load(open('fixtures/cancel_fees.json'))['cases']:
    r = f['rule']; fare = f['fare']['amountMinor']
    free = f['minutesSinceAccept'] < r['freeMin'] if f['kind'] == 'live' else f['minutesBeforePickup'] >= r['freeMin']
    fee = 0 if free else (r['value'] if r['type'] == 'fixed' else (fare * r['value'] * 2 + 100) // 200)
    if not free and r['min']: fee = max(fee, r['min']['amountMinor'])
    if not free and r['max']: fee = min(fee, r['max']['amountMinor'])
    if fee != f['fee']['amountMinor']: bad += 1; print('FEE', f['id'], fee)
import math
def _half_up(x): return int(math.floor(x + 0.5))
def pickup_pay(rate, offers, kind, km, minutes):
    """contract.json#pickupPay: tiered ranges, minutes split by km share, capped at maxPerRide; 0 when off."""
    if kind == 'scheduled' or not offers.get(kind) or not rate['enabled'] or not rate['ranges']: return 0
    km, minutes, total, rs = max(0.0, km), max(0.0, minutes), 0, rate['ranges']
    for i, r in enumerate(rs):
        end = math.inf if r['toKm'] is None or i == len(rs) - 1 else r['toKm']
        inr = max(0.0, min(km, end) - r['fromKm'])
        share = inr / km if km > 0 else (1.0 if i == 0 else 0.0)
        if inr <= 0 and share <= 0: continue
        total += _half_up(inr * r['perKm']['amountMinor']) + _half_up(minutes * share * r['perMin']['amountMinor'])
    mx = rate['maxPerRide']
    return min(total, mx['amountMinor']) if mx is not None else total
for p in json.load(open('fixtures/pickup_pay.json'))['cases']:
    got = pickup_pay(p['rate'], p['offers'], p['offerKind'], p['pickupKm'], p['pickupMinutes'])
    if got != p['pay']['amountMinor']: bad += 1; print('PICKUP', p['id'], 'expected', p['pay']['amountMinor'], 'got', got)
from datetime import datetime, timezone
def _ts(t): return datetime.strptime(t, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc)
def _value_at(points, minute):
    if minute <= points[0]['atMin']: return points[0]['multiplier']
    for i in range(1, len(points)):
        a, b = points[i - 1], points[i]
        if minute <= b['atMin']:
            span = b['atMin'] - a['atMin']
            return b['multiplier'] if span <= 0 else a['multiplier'] + (b['multiplier'] - a['multiplier']) * (minute - a['atMin']) / span
    return points[-1]['multiplier']
def surge_at(s, at):
    """contract.json#surge: the curve's value at the start of the current step slot, rounded half-up to 0.1, within [1, cap]; None outside the schedule."""
    start, end, now = _ts(s['startAt']), _ts(s['endAt']), _ts(at)
    if now < start or now >= end: return None
    minute = int((now - start).total_seconds() // 60)
    slot = (minute // s['stepMinutes']) * s['stepMinutes']
    return min(s['cap'], max(1.0, math.floor(_value_at(s['points'], slot) * 10 + 0.5) / 10))
sj = json.load(open('fixtures/surge.json'))
for case in sj['cases']:
    got = surge_at(sj['schedule'], case['at'])
    if got != case['multiplier']: bad += 1; print('SURGE', case['at'], 'expected', case['multiplier'], 'got', got)
# ---- v0.7.1: overlapping planned surges (the higher counts) and smart surge (contract.json#smartSurge)
from datetime import datetime as _dt
_ts = lambda x: _dt.fromisoformat(x.replace('Z', '+00:00'))
ov = sj['scheduledOverlap']
for case in ov['cases']:
    got = max([w['multiplier'] for w in ov['windows'] if _ts(w['startsAt']) <= _ts(case['at']) < _ts(w['endsAt'])] or [1.0])
    if got != case['multiplier']: bad += 1; print('SURGE OVERLAP', case['at'], 'expected', case['multiplier'], 'got', got)
def hm(s): h, m = s.split(':'); return int(h) * 60 + int(m)
def profile_at(smart, weekday, minute):
    """First non-default profile from the top whose days and windows match (a window may wrap midnight; from == to is all day), else the default."""
    for p in smart['profiles']:
        if p['isDefault']: continue
        for w in p['windows']:
            f, t = hm(w['from']), hm(w['to'])
            y = (weekday + 6) % 7
            if (f == t and weekday in p['days']) or (f < t and weekday in p['days'] and f <= minute < t) or \
               (f > t and ((weekday in p['days'] and minute >= f) or (y in p['days'] and minute < t))): return p['id']
    return next((p['id'] for p in smart['profiles'] if p['isDefault']), None)
def in_hours(smart, minute):
    f, t = hm(smart['activeFrom']), hm(smart['activeTo'])
    return f == t or (f < t and f <= minute < t) or (f > t and (minute >= f or minute < t))
def target(profile, ratio, max_mult):
    m = 1.0
    for s in profile['steps']:
        if ratio >= s['ratio']: m = s['multiplier']
    return min(m, profile['cap'], max_mult)
def run(smart, profile, max_mult, checks):
    """checks: [{atMin, ratio}] in order. Returns the applied multiplier after each check."""
    cur, up_since, low_since, last = 1.0, None, None, None
    levels = sorted({min(s['multiplier'], profile['cap'], max_mult) for s in profile['steps']})
    out = []
    for c in checks:
        t, tg = c['atMin'], target(profile, c['ratio'], max_mult)
        cool = last is None or t - last >= smart['cooldownMin']
        low_since = (low_since if low_since is not None else t) if tg == 1.0 else None
        if tg > cur:
            up_since = up_since if up_since is not None else t
            if t - up_since >= smart['holdMin'] and cool: cur, last, up_since = tg, t, None
        else:
            up_since = None
            if tg < cur:
                if low_since is not None and t - low_since >= smart['stopAfterMin']: cur, last = 1.0, t
                elif cool:
                    lower = [l for l in levels if l < cur]
                    cur, last = max(max(lower) if lower else 1.0, tg), t
        out.append(cur)
    return out
ssj = json.load(open('fixtures/smart_surge.json')); _smart = json.load(open('fixtures/config/pricing_document.json'))['surge']['smart']
for case in ssj['cases']:
    prof = next(p for p in _smart['profiles'] if p['id'] == case['profileId'])
    got = run(_smart, prof, case['maxMultiplier'], case['checks'])
    if got != case['expect']: bad += 1; print('SMART SURGE', case['id'], 'expected', case['expect'], 'got', got)
for pk in ssj['profilePicks']:
    if profile_at(_smart, pk['weekday'], pk['minute']) != pk['expect']: bad += 1; print('SMART PROFILE', pk)
# v0.7.1: the sample app documents carry each seed category's sub-line (contract.json#categoryCatalog.seedLines)
for _f in ('fixtures/config/rider_app_config.json', 'fixtures/config/driver_app_config.json'):
    for _cat in json.load(open(_f)).get('catalog', {}).get('categories', []):
        if _cat['id'] in c['categoryCatalog']['seedLines'] and _cat.get('line') != c['categoryCatalog']['seedLines'][_cat['id']]: bad += 1; print('CATALOG LINE', _f, _cat['id'])
# ---- v0.5.1: fares (contract.json#pricing, CONTRACT.md §3.5)
from fractions import Fraction as Fr
def _hu(x): return math.floor(x + Fr(1, 2))
def _merge(a, b):
    if isinstance(a, dict) and isinstance(b, dict): return {**a, **{k: _merge(a[k], v) if k in a else v for k, v in b.items()}}
    return b
def seats(cat, inp, amt, cid):
    """v0.7.1: ONE seat fee, only on child_seat (owner 2026-10-27): a child_seat trip always includes one seat, its fee once.
    The rider never sends a number; babySeats / childSeats above 0 on another category are refused."""
    if cid != 'child_seat' and any(inp.get(k, 0) for k in ('babySeats', 'childSeats')): raise ValueError('seat_not_offered')
    return amt(cat['childSeatFee']) if cid == 'child_seat' and 'childSeatFee' in cat else Fr(0)
def steps_problem(steps):
    """v0.18.86 (J5b, owner 2026-11-13 ~20:48 UTC, contract.json#commissionSteps.validation): None when the admin's steps are valid,
    else (step index or None, problem) — the first problem in step order (400 invalid_request, reason commission_steps_invalid)."""
    V = c['commissionSteps']['validation']
    if steps is None: return None   # null = no steps
    if not isinstance(steps, list): return (None, 'not_a_list')
    if len(steps) > V['maxSteps']: return (None, 'too_many_steps')
    prev = None
    for k, st in enumerate(steps):
        if not isinstance(st, dict) or ('pct' in st) == ('amountMinor' in st): return (k, 'pct_or_amount')
        if 'upToMinor' not in st: return (k, 'up_to_missing')
        last, up = k == len(steps) - 1, st['upToMinor']
        if 'pct' in st and (isinstance(st['pct'], bool) or not isinstance(st['pct'], (int, float)) or not V['pctMin'] <= st['pct'] <= V['pctMax']): return (k, 'pct_out_of_range')
        if 'amountMinor' in st and (isinstance(st['amountMinor'], bool) or not isinstance(st['amountMinor'], int) or st['amountMinor'] < 0): return (k, 'amount_out_of_range')
        if up is None and not last: return (k, 'above_not_last')
        if up is not None and last: return (k, 'last_not_above')
        if up is not None and (isinstance(up, bool) or not isinstance(up, int) or up <= 0): return (k, 'up_to_out_of_range')
        if up is not None and prev is not None and up <= prev: return (k, 'up_to_not_increasing')
        prev = up
    return None
def pick_step(base, steps):
    """v0.18.86: the first step whose upToMinor is null ("above") or >= the exact commission base ("up to" includes X); None = no steps."""
    return next((k for k, st in enumerate(steps or []) if st['upToMinor'] is None or base <= st['upToMinor']), None)
def driver_ride_part(base, cat):
    """v0.18.86: the driver's part of the commission base, half-up to a minor unit, never below 0. No steps = commissionPct (unchanged);
    a % step = base x (1 - pct/100); a fixed step = base - min(amountMinor, base) (a fixed commission is never bigger than the base)."""
    steps = cat.get('commissionSteps') or []
    k = pick_step(base, steps)
    if k is None: return max(0, _hu(base * (1 - Fr(str(cat['commissionPct'])) / 100)))
    st = steps[k]
    if 'pct' in st: return max(0, _hu(base * (1 - Fr(str(st['pct'])) / 100)))
    return max(0, _hu(base - min(Fr(st['amountMinor']), base)))
def steps_warnings(steps):
    """v0.18.86 (owner 2026-11-13 ~21:40 UTC "Yes, warn", contract.json#commissionSteps.warn; ADVISORY, the server never refuses):
    for each limit L with a next step, warn when the driver's ride part at base L (step i) > at base L + 1 minor unit (step i+1)."""
    out = []
    for k, st in enumerate((steps or [])[:-1]):
        L = st['upToMinor']
        a = driver_ride_part(Fr(L), {'commissionPct': 0, 'commissionSteps': [{**st, 'upToMinor': None}]})
        j = driver_ride_part(Fr(L + 1), {'commissionPct': 0, 'commissionSteps': [{**steps[k + 1], 'upToMinor': None}]})
        if pick_step(Fr(L), steps) != k or pick_step(Fr(L + 1), steps) != k + 1: raise ValueError('warn: steps not in order')
        if a > j: out.append({'step': k, 'upToMinor': L, 'atLimit': int(a), 'justAbove': int(j)})
    return out
def price(doc, inp):
    """Every line exact until rounded half-up to a minor unit; the total rounded once to priceStep; outstanding_fee after that
    (v0.18.84: only in the price of the trip being PAID, the debt read from the wallet then — never on a quote, debtModel.readAtPayment)."""
    cat, amt, lines = doc['categories'][inp['categoryId']], (lambda m: Fr(m['amountMinor'])), []
    add = lambda code, v, keep=False: lines.append((code, v)) if (v != 0 or keep) else None
    ee = inp.get('endEarly')
    km, mins = Fr(str(ee['kmDriven'] if ee else inp['km'])), Fr(str(ee['minutesOnBoard'] if ee else inp['minutes']))
    route = None if ee else next((r for r in doc['fixedRoutes'] if r['id'] == inp.get('fixedRouteId') and r['categoryId'] == inp['categoryId']), None)
    if route: ride = amt(route['price']); add('fixed_route', ride, True)
    else:
        parts = [('base', amt(cat['base'])), ('distance', amt(cat['perKm']) * km), ('time', amt(cat['perMin']) * mins)]
        for code, v in parts: add(code, v, True)
        ride = sum(v for _, v in parts)
        mult = min(max(Fr(str(inp.get('surgeMultiplier', 1))), Fr(1)), Fr(str(c['pricing']['maxMultiplier'])))   # v0.7.1: the slider's top; no zone maximum
        if mult > 1: add('surge', ride * (mult - 1)); ride *= mult
        if ride < amt(cat['minimum']): add('minimum_adjust', amt(cat['minimum']) - ride); ride = amt(cat['minimum'])
        if cat['maximum'] is not None and ride > amt(cat['maximum']): add('maximum_adjust', amt(cat['maximum']) - ride); ride = amt(cat['maximum'])
    pct = Fr(str(cat['appFeePct'])) / 100
    fee = cat['riderPickupFee']['reservation' if inp['kind'] == 'scheduled' else 'live']
    fee = amt(fee) if fee else Fr(0)
    extras = waiting = Fr(0); wait_lines = 0
    if ee:
        cap = (amt(ee['bookedFare']) - fee) / (1 + pct)
        if ride > cap: add('maximum_adjust', cap - ride); ride = cap
    else:
        stops = inp.get('stopWaitSeconds', [])   # v0.7.1: arrived-at-stop to leaving-stop, no free minutes
        w = Fr(inp.get('waitingChargedSeconds', 0)) / 60 * amt(cat['waiting']['perMin'])
        sw = Fr(sum(max(0, x) for x in stops)) / 60 * amt(cat['stopWaitPerMin'])
        f = doc['fees']
        for code, v in [('waiting', w), ('stops', len(stops) * amt(cat['extraStopFee'])), ('stop_waiting', sw),
                        ('extras', seats(cat, inp, amt, inp['categoryId'])),
                        ('airport', (amt(f['airportPickup']) if inp.get('pickupInAirportZone') else 0) + (amt(f['airportDropoff']) if inp.get('dropoffInAirportZone') else 0)),
                        ('reservation_fee', amt(f['reservationFee']) if inp['kind'] == 'scheduled' else 0)]:
            if v > 0: add(code, v); extras += v
        waiting, wait_lines = w + sw, _hu(w) + _hu(sw)
    before = ride + extras
    add('app_fee', before * pct); add('pickup_fee', fee)
    step = amt(doc['priceStep'])
    total = _hu((before + before * pct + fee) / step) * step
    out = [{'code': k, 'amount': int(_hu(v))} for k, v in lines]
    if total != sum(l['amount'] for l in out): out.append({'code': 'rounding', 'amount': int(total - sum(l['amount'] for l in out))})
    driver = int(max(0, min(total, driver_ride_part(before - waiting, cat) + wait_lines)))   # v0.18.86: the step picked by the commission base
    owed = inp.get('outstandingFee')
    if owed: out.append({'code': 'outstanding_fee', 'amount': owed['amountMinor']}); total += owed['amountMinor']
    return int(total), out, driver
riders = set(c['fareLines']['rider'])
fj = json.load(open('fixtures/fares.json')); pdoc = json.load(open(fj['document']))
for f in fj['cases']:
    e = f['expect']
    try: total, lines, driver = price(_merge(pdoc, f.get('overrides', {})), f['input'])
    except ValueError as err:
        if e.get('error') != str(err): bad += 1; print('FARE', f['id'], 'expected', e, 'got error', err)
        continue
    if 'error' in e: bad += 1; print('FARE', f['id'], 'expected error', e['error'], 'got', total); continue
    want = [{'code': l['code'], 'amount': l['amount']['amountMinor']} for l in e['fareLines']]
    if (total, lines, driver, total - driver) != (e['total']['amountMinor'], want, e['driverEarnings']['amountMinor'], e['moveraShare']['amountMinor']) \
            or not all(l['code'] in riders for l in want) or sum(l['amount'] for l in want) != total:
        bad += 1; print('FARE', f['id'], 'expected', e['total']['amountMinor'], want, e['driverEarnings']['amountMinor'], 'got', total, lines, driver)
se = c['configDefaults']['pricing']['countries']['SE']
for cid, row in se['categories'].items():
    x = pdoc['categories'][cid]
    got = {'base': x['base'], 'perKm': x['perKm'], 'perMin': x['perMin'], 'minimum': x['minimum'], 'maximum': x['maximum'], 'extraStopFee': x['extraStopFee'],
           'stopWaitPerMin': x['stopWaitPerMin'], 'childSeatFee': x.get('childSeatFee'), 'waitPerMin': x['waiting']['perMin'], 'noShowFee': x['waiting']['noShowFee']}
    got = {k: (v['amountMinor'] if v else None) for k, v in got.items() if v is not None or k != 'childSeatFee'}
    got.update(appFeePct=x['appFeePct'], commissionPct=x['commissionPct'], freeWaitMin=x['waiting']['freeWaitMin'])
    row = dict(row); _cs = row.pop('commissionSteps', None)   # v0.18.86: defaults carry [] (no steps); the fixture document has no field = the same
    if _cs != [] or x.get('commissionSteps', []) != []: bad += 1; print('PRICING DEFAULTS commissionSteps', cid, _cs)
    if got != dict(row) or x['waiting']['noShowAfterMin'] != x['waiting']['freeWaitMin']: bad += 1; print('PRICING DEFAULTS', cid, got, row)
if (pdoc['priceStep']['amountMinor'], pdoc['surge']['maxMultiplier'], pdoc['surge']['smart']['enabled']) != \
        (se['priceStep'], se['surgeMaxMultiplier'], se['smartSurge']): bad += 1; print('PRICING DEFAULTS zone')
# v0.18.13 (owner G10-1): no fleet-owner % anywhere.
if 'fleetCommissionPct' in pdoc or 'fleetCommissionPct' in se: bad += 1; print('FLEET % NOT REMOVED')
# ---- v0.5.1: automatic dispatch (contract.json#dispatch, CONTRACT.md §3.6)
def _round1(x): return math.floor(x * 10 + 0.5) / 10
def search(doc, case):
    """One search from t = 0: the start mode, every offer, the rider-waiting steps that fired and the end."""
    K, ctl = c['dispatch'], case.get('control') or c['dispatch']['control']['default']
    busy = _round1(case['waitingRequests'] / max(1, case['freeDrivers']))
    hm = lambda s: int(s[:2]) * 60 + int(s[3:])
    def in_time(r):
        now, a, b = hm(case['localTime']), hm(r['from']), hm(r['to'])
        return a <= now < b if a < b else (now >= a or now < b)
    ch = doc['choose']
    timed = next((r for r in ch['times'] if r['on'] and doc[r['mode']]['on'] and in_time(r)), None)
    if ctl['paused']: mode = None
    elif ctl['mode']: mode = ctl['mode']
    elif timed: mode = timed['mode']
    elif ch['how'] == 'auto' and doc['radar']['on'] and doc['exclusive']['on']: mode = 'radar' if busy >= ch['radarAbove'] else 'exclusive'
    else: mode = ch['main'] if doc[ch['main']]['on'] else 'radar' if doc['radar']['on'] else 'exclusive' if doc['exclusive']['on'] else None
    sc, fb, fin = K['score'], K['fallbacks'], doc['finishing']
    weights = {f['id']: f['weight'] for f in doc['factors'] if f['on']}; wsum = sum(weights.values()) or 1
    steps = doc['radius']['steps']
    rows = []
    for d in case['drivers']:
        f = d.get('finishing')
        near = bool(f) and fin['exclusive'] and 'finishing' in weights and f['inMin'] <= fin['withinMin'] and f['dropKm'] <= fin['withinKm']
        km = f['dropKm'] if f else d['km']
        eta = max(1, _half_up(km / sc['pickupKmh'] * 60) + (f['inMin'] if f else 0))
        fav = bool(d.get('favourite')) and doc['favourite']['on'] and km <= doc['favourite']['maxKm']
        ratios = {'eta': 1 - eta / sc['etaFullMin'], 'rating': (d.get('rating', fb['rating']) - sc['ratingFloor']) / sc['ratingSpan'],
                  'acceptance': d.get('acceptancePct', fb['acceptancePct']) / 100, 'cancel': 1 - d.get('cancelPct', fb['cancelPct']) / sc['cancelZeroPct'],
                  'idle': d.get('idleMin', 0) / sc['idleFullMin'], 'finishing': 1 if near else None, 'favourite': 1 if fav else None}
        score = sum(_half_up(w / wsum * 100 * max(0.0, min(1.0, ratios[k]))) for k, w in weights.items() if w and ratios[k] is not None)
        out = (f and not near) or case['categoryId'] not in d.get('categoryIds', [case['categoryId']]) or km > steps[-1]
        rows.append({'id': d['driverId'], 'km': km, 'score': score, 'fav': fav and weights.get('favourite'), 'near': near, 'riding': bool(f), 'from': d.get('freeFromSec', 0), 'out': out})
    rows.sort(key=lambda r: (-r['score'], r['km'], r['id']))
    def in_range(m, t, km): return [r for r in rows if not r['out'] and r['from'] <= t and r['km'] <= km and
                                    (not r['riding'] or (m == 'exclusive' and fin['exclusive'] and doc['exclusiveWhileDriving']['on']))]
    waits = sorted([dict(w, at=w['afterMin'] * 60) for w in doc['waiting'] if w['on'] and w['kind'] not in K['skippedWaitingKinds']], key=lambda w: w['afterMin'])
    S = {'end': min([doc['radius']['maxWaitMin'] * 60] + [w['at'] for w in waits if w['kind'] == 'busy']), 'outcome': None, 'fired': [], 'done': set()}
    answers = case.get('riderAnswers', [])
    def run_until(upto):
        while S['outcome'] is None:
            fired = {f['id'] for f in S['fired']}
            items = [(w['at'], 0, w) for w in waits if w['id'] not in S['done']] + [(a['atSec'], 1, a) for a in answers if a['stepId'] in fired and id(a) not in S['done']]
            if not items: return
            at, kind, it = min(items, key=lambda x: (x[0], x[1]))
            if at > upto or at > S['end']: return
            if kind == 0:
                S['done'].add(it['id']); S['fired'].append({'id': it['id'], 'kind': it['kind'], 'atSec': at})
                if it['kind'] == 'busy': S['end'] = at
            else:
                S['done'].add(id(it))
                if it['answer'] == 'stop': S['outcome'], S['end'] = ('cancelled_by_rider', at, None), at
                else:
                    S['end'] += next(w for w in waits if w['id'] == it['stepId'])['extraMin'] * 60
                    for w in waits:
                        if w['kind'] == 'busy' and w['id'] not in S['done']: w['at'] = max(w['at'], S['end'])
    offers, nth = [], {}
    def offer(kind, t, km, ids, reason=None):
        exp = min(t + doc[kind]['seconds'], S['end'])
        offers.append({'atSec': t, 'kind': kind, 'radiusKm': km, 'driverIds': ids, 'expiresAtSec': exp, **({'reasonCode': reason} if reason else {})})
        won, declined = None, {}
        for i in ids:
            nth[i] = nth.get(i, 0) + 1
            for a in case.get('offerAnswers', []):
                at = t + a['afterSec']
                if a['driverId'] == i and a.get('nth', 1) == nth[i] and at < exp:
                    if a['answer'] == 'accept' and (won is None or at < won[0]): won = (at, i)
                    if a['answer'] == 'decline': declined[i] = at
        if won:
            run_until(won[0])
            if S['outcome'] is None: S['outcome'] = ('accepted', won[0], won[1])
            return won[0]
        nxt = max(declined.values()) if len(declined) == len(ids) else exp
        run_until(nxt)
        return nxt
    t, step, cur, tried, asked, switched, repeat, again = 0, 0, mode, 0, set(), set(), False, False
    while mode:
        run_until(t)
        if S['outcome'] or t >= S['end']: break
        if repeat:  # steps used up (owner decision 22): Exclusive to a driver not yet asked, else a Radar round, else wait and look again
            km = steps[-1]; ex = in_range('exclusive', t, km); nxt = next((r for r in ex if r['id'] not in asked), None)
            shown = in_range('radar', t, km)[:doc['radar']['drivers']]
            if doc['exclusive']['on'] and nxt:
                asked.add(nxt['id']); again = False
                t = offer('exclusive', t, km, [nxt['id']], 'favourite' if nxt['fav'] else 'finishing-nearby' if nxt['near'] else 'best-match' if nxt is ex[0] else 'nearby')
            elif doc['radar']['on'] and shown: t = offer('radar', t, km, [r['id'] for r in shown])
            elif doc['exclusive']['on'] and not doc['radar']['on'] and ex and again:
                # v0.18.27 (owner Q1 2026-11-04, BL M6-e): Radar off and everyone in range asked -> after one wait, a new Exclusive cycle
                asked -= {r['id'] for r in ex}; again = False; first = ex[0]; asked.add(first['id'])
                t = offer('exclusive', t, km, [first['id']], 'favourite' if first['fav'] else 'finishing-nearby' if first['near'] else 'best-match')
            else:
                if doc['exclusive']['on'] and not doc['radar']['on'] and ex:
                    again = True; t += doc['exclusive'].get('reaskAfterSeconds', doc['exclusive']['seconds'])
                else: t += doc['radar']['seconds'] if doc['radar']['on'] else doc['exclusive']['seconds']
            continue
        km = steps[step]; ring = in_range(cur, t, km); widest = step == len(steps) - 1
        if cur == 'radar':
            shown = ring[:doc['radar']['drivers']]
            if shown: t = offer('radar', t, km, [r['id'] for r in shown])
            then = doc['radar']['then']
            if then in ('widen', 'widen_then_exclusive') and not widest: step += 1
            elif then in ('exclusive', 'widen_then_exclusive') and doc['exclusive']['on'] and 'exclusive' not in switched: switched.add('exclusive'); cur, tried = 'exclusive', 0
            elif not widest: step += 1
            else: repeat = True
        else:
            nxt = next((r for r in ring if r['id'] not in asked), None)
            if nxt and tried < doc['exclusive']['drivers']:
                asked.add(nxt['id']); tried += 1
                t = offer('exclusive', t, km, [nxt['id']], 'favourite' if nxt['fav'] else 'finishing-nearby' if nxt['near'] else 'best-match' if nxt is ring[0] else 'nearby')
                continue
            then = doc['exclusive']['then']
            if then in ('widen', 'widen_then_radar') and not widest: step, tried = step + 1, 0
            elif then in ('radar', 'widen_then_radar') and doc['radar']['on'] and 'radar' not in switched: switched.add('radar'); cur = 'radar'
            elif not widest: step, tried = step + 1, 0
            else: repeat = True
    run_until(S['end'])
    outcome, at, who = S['outcome'] or ('expired', S['end'], None)
    return {'busy': busy, 'mode': mode, 'offers': offers, 'searchSteps': S['fired'], 'end': {'atSec': at, 'outcome': outcome, **({'driverId': who} if who else {})}}
dj = json.load(open('fixtures/dispatch.json')); ddoc = json.load(open(dj['document']))
for case in dj['cases']:
    got = search(ddoc, case)
    if got != case['expect']: bad += 1; print('DISPATCH', case['id'], 'expected', case['expect'], 'got', got)
dz = c['configDefaults']['dispatch']['zone']
if any(ddoc[k] != v for k, v in dz.items()): bad += 1; print('DISPATCH DEFAULTS differ from fixtures/config/dispatch_document.json')
# v0.6.0: seat fees only on child_seat (owner 2026-10-27); child_seat in the seed with its label.
if any('babySeatFee' in x or ('childSeatFee' in x) != (cid == 'child_seat') for cid, x in pdoc['categories'].items()): bad += 1; print('SEAT FEE not only on child_seat (v0.7.1: one seat fee, no baby seat fee)')
if 'stopFreeWaitMin' in pdoc: bad += 1; print('stopFreeWaitMin is gone in v0.7.1 (no free minutes at a stop)')
if 'child_seat' not in c['categories']['seed'] or set(c['categories']['labels']) != set(c['categories']['seed']): bad += 1; print('CATEGORY seed / labels')
if not (1 <= pdoc['surge']['maxMultiplier'] <= c['pricing']['maxMultiplier'] == c['surge']['capMax']): bad += 1; print('SURGE maximum')
# configDocs.mustMatch against the sample app documents (aligned with the pricing document in v0.6.0).
rcfg = json.load(open('fixtures/config/rider_app_config.json')); dcfg = json.load(open('fixtures/config/driver_app_config.json'))
WK = ('freeWaitMin', 'perMin', 'noShowAfterMin', 'noShowFee')
head = pdoc['categories']['economy' if 'economy' in pdoc['categories'] else next(iter(pdoc['categories']))]
for name, cfg in (('rider', rcfg), ('driver', dcfg)):
    if any(cfg['waiting'][k] != head['waiting'][k] for k in WK): bad += 1; print('MUSTMATCH', name, 'top-level waiting')
    for cid, w in cfg['waiting']['byCategory'].items():
        if any(w[k] != pdoc['categories'][cid]['waiting'][k] for k in WK): bad += 1; print('MUSTMATCH', name, 'waiting', cid)
for cid, fee in rcfg['pickupFee']['byCategory'].items():
    if fee != pdoc['categories'][cid]['riderPickupFee']: bad += 1; print('MUSTMATCH rider pickupFee', cid)
for cid, rate in dcfg['pickupPay']['byCategory'].items():
    if rate['riderFee'] != pdoc['categories'][cid]['riderPickupFee']: bad += 1; print('MUSTMATCH driver riderFee', cid)
# v0.8.0 settings flow: country standard, server-stamped versions, country rules, auto-offline, booking snapshot.
sf = json.load(open('fixtures/settings_flow.json'))
def served(own, standard, zone):
    if zone['zoneId'] in own: return {'usesStandard': False, 'version': own[zone['zoneId']]}
    if zone['country'] in standard: return {'usesStandard': True, 'version': standard[zone['country']]}
    return {'usesStandard': False, 'version': None}
for case in sf['standard']:
    got = served(case['own'], case['standard'], case['zone'])
    if got != case['expect']: bad += 1; print('STANDARD', case['id'], 'expected', case['expect'], 'got', got)
for case in sf['versions']:
    own, std, seen = None, None, 0
    for st in case['steps']:
        if st['publish'] == 'standard': std = (std or 0) + 1
        else: own = max(own or 0, seen, std or 0) + 1
        seen = own if own is not None else std   # what the zone's apps see (adminVersion is ignored)
        if seen != st['expect']: bad += 1; print('VERSION', case['id'], st, 'got', seen)
for case in sf['countryRules']:
    got = dict(case['document']) if case['rules'] is None else {k: case['rules'][k] for k in ('tips', 'raiseSteps', 'driverBonus')}
    if got != case['expect']: bad += 1; print('COUNTRY RULES', case['id'], 'got', got)
def auto_offline(limit, offers):
    run = 0
    for idx, o in enumerate(offers):
        if o == 'on': run = 0; continue
        kind, outcome = o[0], o[1]
        if outcome == 'a': run = 0; continue          # any accepted offer starts the run again
        if outcome == 'd': continue                   # v0.18.120 (owner 2026-11-16): a decline never counts and does not reset the run
        if kind not in ('x', 'a'): continue           # v0.18.6 (G4-E3): Exclusive and hand-sent (assigned) ignored offers count; radar, scheduled and on-trip ('t') never
        run += 1
        if run >= limit: return idx
    return None
if c['autoOffline']['counts'] != ['exclusive', 'assigned'] or c['autoOffline']['countsStatuses'] != ['expired'] or 'assigned' in c['autoOffline']['neverCounts'] or c['autoOffline']['resets'][0] != 'any offer accepted' or c['configDefaults']['missedExclusiveBeforeOffline'] != 10: bad += 1; print('AUTO OFFLINE rule')
for case in sf['autoOffline']:
    got = auto_offline(case['limit'], case['offers'])
    if got != case['expectOfflineAt']: bad += 1; print('AUTO OFFLINE', case['id'], 'expected', case['expectOfflineAt'], 'got', got)
for case in sf['snapshot']:
    kept = case['atBooking']   # the trip's rules are the ones of booking time; publishedLater must not matter
    fee = kept['cancelRule']['value'] if kept['cancelRule']['type'] == 'fixed' else None
    got = {'cancelFee': fee, 'cancelDriverPart': fee * kept['cancelDriverSharePct'] // 100,
           'noShowFee': kept['noShowFee'], 'noShowDriverPart': kept['noShowFee'] * kept['noShowDriverSharePct'] // 100}
    if got != case['expect']: bad += 1; print('SNAPSHOT', case['id'], 'got', got)
if not (c['configDefaults']['cancelDriverSharePct'] == c['cancelFees']['driverSharePctDefault'] == 100): bad += 1; print('CANCEL SHARE default')
for case in sf['useStandard']:
    std = max(case['standard'], case['own']) + 1
    got = {'standard': std, 'servedVersion': std, 'usesStandard': True}
    if got != case['expect']: bad += 1; print('USE STANDARD', case['id'], 'got', got)
# v0.18.6 (driver group 4): no driver-visible surge words; the raise limit per zone agrees everywhere; the push sound rule (E6).
_tip = c['driverSurgeMap']['tipTexts']
if set(_tip) != {'sv', 'fr', 'en'} or any(w.lower() in _tip[l].lower() for l in _tip for w in c['driverSurgeMap']['forbiddenWords'][l]): bad += 1; print('SURGE WORD in driver tip')
def _texts(o, path=''):
    if isinstance(o, dict):
        if {'sv', 'fr', 'en'} <= set(o) and all(isinstance(o[k], str) for k in ('sv', 'fr', 'en')): yield path, o
        for k, v in o.items(): yield from _texts(v, path + '.' + k)
for _p, _t in _texts(c['driverOffers']):
    if any(w.lower() in _t[l].lower() for l in ('sv', 'fr', 'en') for w in c['driverSurgeMap']['forbiddenWords'][l]): bad += 1; print('SURGE WORD', _p)
    if any(not _t[l].strip() for l in ('sv', 'fr', 'en')): bad += 1; print('EMPTY TEXT', _p)
_rp = c['dispatch']['raisePrice']
if not (_rp['maxFactor'] == c['configDefaults']['raiseMaxFactor'] == ddoc['raisePrice']['maxFactor'] == rcfg['raisePrice']['maxFactor'] == c['configDefaults']['dispatch']['zone']['raisePrice']['maxFactor'] == 2) \
        or not (_rp['range'][0] <= _rp['maxFactor'] <= _rp['range'][1]) or c['dispatch']['ranges']['raisePrice.maxFactor'] != _rp['range']: bad += 1; print('RAISE maxFactor')
_push = c['driverOffers']['push']
if _push['sound'] != {'exclusive': 'offer', 'assigned': 'offer', 'radar': 'none'} or _push['vibrate'] != {'exclusive': True, 'assigned': True, 'radar': False}: bad += 1; print('OFFER PUSH sound rule (E6)')
if dcfg['offers']['offerCard'].get('riderRating') is not c['configDefaults']['offerCardRiderRating'] is not True or 'exclusiveReasons' in dcfg['offers']: bad += 1; print('OFFER CARD rider rating / why-you line')
# v0.18.6 (G4-F2..F6, offline reason): every text in sv / fr / en, no surge word; ranges sane.
for _p, _t in list(_texts(c['dispatchTools'])) + list(_texts(c['driverHome']['setOffline']['reasons'])):
    if any(not _t[l].strip() for l in ('sv', 'fr', 'en')): bad += 1; print('EMPTY TEXT', _p)
    if any(w.lower() in _t[l].lower() for l in ('sv', 'fr', 'en') for w in c['driverSurgeMap']['forbiddenWords'][l]): bad += 1; print('SURGE WORD', _p)
if set(c['driverHome']['setOffline']['offlineReasons']) | {'app_restart'} != set(c['driverHome']['setOffline']['reasons']): bad += 1; print('OFFLINE REASONS')
if c['dispatchTools']['radarZones']['ranges'] != {'seconds': [5, 120], 'maxDrivers': [1, 10]} or c['dispatchTools']['groups']['sendMax'] != c['adminDispatch']['radarGroup']['maxDrivers']: bad += 1; print('DISPATCH TOOLS ranges')
# v0.7.2: the driver map's colour levels (contract.json#driverSurgeMap.levels)
def surge_level(m):
    return None if m <= 1.0 else 'low' if m < 1.5 else 'medium' if m <= 2.5 else 'high'
for case in json.load(open('fixtures/surge_levels.json'))['cases']:
    if surge_level(case['multiplier']) != case['level']: bad += 1; print('SURGE LEVEL', case)
# v0.9.0: payout lines (fixtures/payouts.json, contract.json#payouts).
def payout(entries):
    lines = {code: 0 for code in c['payouts']['lines']}
    trips = 0
    for e in entries:
        if e.get('inPayout'): continue
        k, a = e['kind'], e['amountMinor']
        if k == 'trip':
            trips += 1; lines['waiting'] += e['waitingMinor']; lines['trips'] += a - e['waitingMinor']; lines['cash_collected'] -= e['cashMinor']
        elif k == 'adjustment': lines['trips'] += a
        elif k == 'pickup_pay': lines['pickup_pay'] += a
        elif k == 'bonus': lines['bonus'] += a
        elif k == 'tip': lines['tips'] += a
        elif k == 'fee_share': lines['fees'] += a
    kept = {c: v for c, v in lines.items() if v != 0 or c == 'trips'}
    return kept, trips, sum(lines.values())
for case in json.load(open('fixtures/payouts.json'))['cases']:
    got = payout(case['entries'])
    want = case['expect']
    if got != (want['lines'], want['tripCount'], want['amountMinor']): bad += 1; print('PAYOUT', case['id'], got, want)
# v0.11.0: zones from the server (fixtures/zones.json, contract.json#zones): point in polygon, bounds, lookup order.
def in_polygon(lat, lng, poly):
    inside = False
    for k in range(len(poly)):
        (y1, x1), (y2, x2) = poly[k], poly[(k + 1) % len(poly)]
        if (x1 == x2 == lng and min(y1, y2) <= lat <= max(y1, y2)) or (y1 == y2 == lat and min(x1, x2) <= lng <= max(x1, x2)): return True
        if (y1 > lat) != (y2 > lat):
            x = x1 + (lat - y1) * (x2 - x1) / (y2 - y1)
            if x == lng: return True
            if x > lng: inside = not inside
    return inside
zf = json.load(open('fixtures/zones.json'))
for z in zf['zones']:
    p = z['polygon']
    want = {'south': min(a for a, _ in p), 'west': min(b for _, b in p), 'north': max(a for a, _ in p), 'east': max(b for _, b in p)}
    if want != z['bounds']: bad += 1; print('ZONE BOUNDS', z['zoneId'])
    if not 3 <= len(p) <= 500 or p[0] == p[-1]: bad += 1; print('ZONE POLYGON', z['zoneId'])
def zone_at(lat, lng):
    hits = [z for z in zf['zones'] if z['bounds']['south'] <= lat <= z['bounds']['north'] and z['bounds']['west'] <= lng <= z['bounds']['east'] and in_polygon(lat, lng, z['polygon'])]
    area = lambda z: (z['bounds']['north'] - z['bounds']['south']) * (z['bounds']['east'] - z['bounds']['west'])
    hits.sort(key=lambda z: (not z['open'], z['kind'] == 'airport', area(z)))
    return hits[0]['zoneId'] if hits else None
for pt in zf['points']:
    if zone_at(pt['lat'], pt['lng']) != pt['zoneId']: bad += 1; print('ZONE AT', pt['name'], zone_at(pt['lat'], pt['lng']))
    airport = next((z['zoneId'] for z in zf['zones'] if z['kind'] == 'airport' and in_polygon(pt['lat'], pt['lng'], z['polygon'])), None)
    if airport != pt.get('airport'): bad += 1; print('AIRPORT', pt['name'], airport)
for z in c['zones']['seed']:
    if set(z['names']) != {'sv', 'fr', 'en'}: bad += 1; print('ZONE NAMES', z['zoneId'])
# v0.10.4: ONE STATUS WORD LIST (contract.json#statusWords): every code of every family has a non-empty sv, fr and en word.
def _at(path):
    o = c
    for part in path.split('.'): o = o[part]
    return o
_sw = c['statusWords']
if set(_sw['sources']) != set(_sw['families']): bad += 1; print('STATUS WORDS families', sorted(set(_sw['sources']) ^ set(_sw['families'])))
for fam, path in _sw['sources'].items():
    codes, got = _at(path), _sw['families'].get(fam, {})
    for code in codes:
        for lang in c['languages']['values']:
            if not str(got.get(code, {}).get(lang, '')).strip(): bad += 1; print('STATUS WORD MISSING', fam, code, lang)
    for code in set(got) - set(codes): bad += 1; print('STATUS WORD UNKNOWN CODE', fam, code)
for fam, codes in _sw['families'].items():
    for code, w in codes.items():
        if 'Passagerare' in w.get('sv', ''): bad += 1; print('STATUS WORD sv rider is Resenär', fam, code)
# v0.15.0 (CONTRACT.md §24): sign-in group 1.
_au = c['auth']
def wait_display(sec):
    return {'unit': 'seconds', 'value': sec} if sec < 60 else {'unit': 'minutes', 'value': -(-sec // 60)}
for case in json.load(open('fixtures/sign_in.json'))['waitDisplay']:
    if wait_display(case['retryAfterSeconds']) != case['expect']: bad += 1; print('SIGN-IN WAIT', case)
if _au['slowStart']['waitSeconds'] < 50 or _au['slowStart']['showAfterSeconds'] >= _au['slowStart']['waitSeconds']: bad += 1; print('SLOW START wait')
if (_au['limits']['perPhonePerHour'], _au['limits']['perIpPerHour']) != (10, 60): bad += 1; print('SIGN-IN LIMITS')
for r in ['invalid_otp_code', 'invalid_otp_session', 'otp_expired', 'otp_too_many_attempts', 'otp_resend_too_soon', 'otp_too_many', 'sign_in_restricted']:
    if r not in _au['signInErrors']: bad += 1; print('SIGN-IN REASON missing', r)
if not set(c['driverAccountStatus']) <= set(_au['testAccounts']['statuses']) or 'test' not in _au['testAccounts']['statuses']: bad += 1; print('TEST ACCOUNT statuses')
# v0.16.0 (CONTRACT.md §11): Crashes & errors.
_tc = c['telemetry']['crashReport']; _te = c['telemetry']['errorGroups']
if set(_tc['apps']) != {'driver', 'rider'} or not set(_tc['apps']) < set(_te['apps']) or 'server' not in _te['apps']: bad += 1; print('ERROR GROUP apps')
if not set(_tc['platforms']) < set(_te['platforms']) or _tc['defaultKind'] not in _tc['kinds']: bad += 1; print('ERROR GROUP platforms/kind')
if _te['statuses'] != ['open', 'fixed'] or _te['maxEventsPerGroup'] < 1 or 'every role' not in _te['permission']: bad += 1; print('ERROR GROUP statuses/permission')
if 'system.read' not in c['adminPermissions']['values']: bad += 1; print('ERROR GROUP system.read missing')
# v0.18.0 (CONTRACT.md §27): driver onboarding group 2, France and Sweden alike, Tunisia closed.
_do = c['driverOnboarding']; _st = _do['settings']; _ty = _do['documents']['types']
if set(_st['defaults']) != set(_do['countries']): bad += 1; print('ONBOARDING defaults countries')
_base = {'SE': 2015, 'FR': 2016, 'TN': 2012}
for _cc, _d in _st['defaults'].items():
    _req = _do['documents']['required'].get(_cc, {'driver': [], 'fleet': [], 'vehicle': []})
    if _d['documents'] != _req: bad += 1; print('ONBOARDING defaults documents differ from required', _cc)
    # v0.18.164 (documents.ownerFleet): person and company lists take owner driver or fleet; cars take vehicle.
    for _scope, _owners in [('driver', ('driver', 'fleet')), ('fleet', ('driver', 'fleet')), ('vehicle', ('vehicle',))]:
        for _t in _d['documents'][_scope]:
            if _ty.get(_t, {}).get('owner') not in _owners: bad += 1; print('ONBOARDING type owner', _cc, _scope, _t)
    if _do['countries'][_cc]['open'] and 'driving_license' not in _d['documents']['driver']: bad += 1; print('ONBOARDING driving_license', _cc)
    if [s['id'] for s in _d['steps']] != _st['stepIds'] or [s['days'] for s in _d['steps']] != [3, 7, 3, 5, 2]: bad += 1; print('ONBOARDING steps', _cc)
    if _d['signUpReminders'] != {'on': True, 'everyDays': 2, 'stuckAfterDays': 10}: bad += 1; print('ONBOARDING reminders', _cc)
    _w = _d['expiry']['warnDays']
    if _w != [30, 7, 1] or _d['expiry']['blockAtExpiry'] is not True: bad += 1; print('ONBOARDING expiry', _cc)
    _v = _d['vehicles']; _cats = {r['category']: r for r in _v['categories']}
    if _cats['economy']['minYear'] != _base[_cc] or _cats['comfort']['minYear'] != _base[_cc] + 4 or _cats['premium']['minYear'] != _base[_cc] + 6 or _cats['electric']['minYear'] != _base[_cc] + 2: bad += 1; print('VEHICLE RULES years', _cc)
    if _cats['xl']['minSeats'] != 6 or _cats['electric']['fuels'] != ['electric'] or (_v['warnDays'], _v['autoHold'], _v['photosNeeded']) != (30, True, True): bad += 1; print('VEHICLE RULES', _cc)
    if not set(_cats) <= set(c['categories']['seed']) or any(not set(r['fuels']) <= set(_st['fuels']) for r in _v['categories']): bad += 1; print('VEHICLE RULES ids', _cc)
    if not set(_d['expiringTypes']) <= set(_ty) or {'terms', 'info_session', 'profile_photo'} & set(_d['expiringTypes']): bad += 1; print('ONBOARDING expiringTypes', _cc)
if _do['countries']['TN']['open'] or any(_st['defaults']['TN']['documents'].values()): bad += 1; print('ONBOARDING TN must stay closed with no documents')
if any('info_session' not in _st['defaults'][_cc]['documents']['driver'] for _cc in ['SE', 'FR']): bad += 1; print('INFO SESSION SE and FR (owner item 13)')
if set(_st['defaults']['FR']['expiringTypes']) != {'driving_license', 'national_id', 'vtc_card', 'vehicle_registration', 'insurance', 'rc_pro_insurance', 'urssaf_certificate', 'vtc_sticker', 'vtc_register_certificate'}: bad += 1; print('FR expiringTypes (owner item 14)')
if set(_st['defaults']['SE']['expiringTypes']) & {'terms', 'info_session', 'profile_photo', 'company_registration', 'bank_statement', 'tax_settings'}: bad += 1; print('SE expiringTypes')
if any(_d['customTypes'] != [] or _d['texts'] != {} for _d in _st['defaults'].values()) or _st['customTypes']['owners'] != ['driver', 'fleet', 'vehicle'] or _st['customTypes']['kinds'] != ['file', 'admin_check']: bad += 1; print('CUSTOM TYPES')
if not all(_ty.get(p, {}).get('owner') == 'vehicle' and set(_ty[p]['name']) == {'en', 'sv', 'fr'} for p in _st['photoTypes']) or len(_st['photoTypes']) != 4: bad += 1; print('PHOTO types')
if 'onboarding' not in c['configDocs']['rules'] or c['configDocs']['countryOnly'] != ['onboarding']: bad += 1; print('ONBOARDING config doc')
if 'waiting_for_movera' not in c['documentStatus']['values'] or _do['infoSession']['contentSlot'] not in c['content']['slots'] or c['content']['apps'][_do['infoSession']['contentSlot']] != 'driver': bad += 1; print('INFO SESSION status/slot')
if not set(_do['reminders']['levels']) == {'blocks_online', 'due_soon', 'waiting'} or 'fleet_no_approved_car' not in _do['reminders']['kinds']: bad += 1; print('REMINDERS')
if set(_do['signUpReminders']['text']['title']) != {'sv', 'fr', 'en'} or _do['signUpReminders']['text']['title']['en'] != 'Finish your sign-up': bad += 1; print('SIGN-UP reminder text')
if _do['documentExpiry']['validityHints']['urssaf_certificate']['months'] != 6 or 'vehicle_photos_needed' not in _do['reminders']['kinds'] or set(_do['reminders']['texts']['vehicle_photos_needed']) != {'sv', 'fr', 'en'}: bad += 1; print('v0.18.0 photos / URSSAF')
# v0.17.1 (CONTRACT.md §9): the admin saves their own language.
_ml = c['auth']['admin'].get('meLanguage') or {}
if 'PATCH /admin/auth/me' not in c['auth']['admin']['paths'] or 'every role' not in _ml.get('permission', '') or c['languages']['values'] != ['en', 'fr', 'sv']: bad += 1; print('ADMIN ME LANGUAGE')
_aa = c['driverOnboarding']['adminActions']
if _aa['bankType'] not in c['driverOnboarding']['documents']['types'] or 'Approve all' not in _aa['note'] or any(k not in _aa for k in ['updateVehicle', 'linkDriver', 'driverCategories', 'bankReview']): bad += 1; print('ADMIN ACTIONS v0.18.0')
if c['driverOnboarding']['carDocuments']['reason'] != 'fleet_owner_only': bad += 1; print('CAR DOCUMENTS owner only')
# v0.18.7 (CONTRACT.md §33, contract.json#pickupWaiting): debt per currency, cancel after arrival, ETA distance display, pickup move.
_pw = c['pickupWaiting']
_pwf = json.load(open('fixtures/pickup_waiting.json'))
for _p, _t in _texts(_pw):
    if any(not _t[l].strip() for l in ('sv', 'fr', 'en')): bad += 1; print('EMPTY TEXT', _p)
    if any(w.lower() in _t[l].lower() for l in ('sv', 'fr', 'en') for w in c['driverSurgeMap']['forbiddenWords'][l]): bad += 1; print('SURGE WORD', _p)
def debt(owed, currency):
    same = [f for f in owed if f['currency'] == currency]
    return {'outstandingFee': sum(f['amountMinor'] for f in same) or None, 'sourceTripId': same[0]['tripId'] if same else None}
def rider_debt(owed):
    seen = []
    for f in owed:
        if f['currency'] not in seen: seen.append(f['currency'])
    by = [{'amountMinor': sum(f['amountMinor'] for f in owed if f['currency'] == cur), 'currency': cur} for cur in seen]
    return {'outstanding': by[0] if by else None, 'outstandingByCurrency': by}
for case in _pwf['debtByCurrency']:
    if debt(case['owed'], case['quoteCurrency']) != case['expect']: bad += 1; print('DEBT BY CURRENCY', case['id'])
    if 'riderView' in case and rider_debt(case['owed']) != case['riderView']: bad += 1; print('DEBT RIDER VIEW', case['id'])
def cancel_after_arrived(case):
    rule = case['cancelRule']
    if case['minutesSinceAccept'] < rule['freeMin']: return {'fee': None, 'feeKind': None}
    if case['status'] == 'arrived' and case['switch'] and case['pastFreeWait']:
        return {'fee': case['noShowFee'] or None, 'feeKind': 'no_show' if case['noShowFee'] else None}
    fee = rule['value'] if rule['type'] == 'fixed' else None
    return {'fee': fee or None, 'feeKind': 'cancel' if fee else None}
for case in _pwf['cancelAfterArrived']:
    if cancel_after_arrived(case) != case['expect']: bad += 1; print('CANCEL AFTER ARRIVED', case['id'], cancel_after_arrived(case))
def distance_display(m):
    if m >= 1000: return ('km', (m // 100) / 10)
    if m >= 100: return ('m', (m // 100) * 100)
    return ('m', max(10, (m // 10) * 10))
for case in _pwf['distanceDisplay']:
    if distance_display(case['meters']) != (case['unit'], case['value']): bad += 1; print('DISTANCE DISPLAY', case['meters'])
def pickup_move(case):
    if case['status'] not in _pw['pickupMove']['allowedStatuses']: return 'pickup_fixed_after_arrival'
    return 'moved' if case['meters'] <= case['maxMeters'] else 'pickup_move_too_far'
for case in _pwf['pickupMove']:
    if pickup_move(case) != case['expect']: bad += 1; print('PICKUP MOVE', case['id'])
if not (c['configDefaults']['maxPickupMoveMeters'] == _pw['pickupMove']['default'] == rcfg['booking']['maxPickupMoveMeters'] == dcfg['booking']['maxPickupMoveMeters'] == 300) \
        or not (_pw['pickupMove']['range'][0] <= _pw['pickupMove']['default'] <= _pw['pickupMove']['range'][1]): bad += 1; print('PICKUP MOVE default')
if not (c['configDefaults']['cancelAfterArrivedIsNoShow'] is _pw['servedConfig']['cancelAfterArrivedIsNoShow']['default'] is rcfg['waiting']['cancelAfterArrivedIsNoShow'] is dcfg['waiting']['cancelAfterArrivedIsNoShow'] is True): bad += 1; print('CANCEL AFTER ARRIVED default')
if 'pickup_moved' not in c['realtime']['kinds'] or 'pickup_moved' in c['realtime']['afterTerminal'] or 'eta' not in c['realtime']['optional']: bad += 1; print('REALTIME pickup_moved / eta')
if _pw['eta']['everySeconds'] != 30 or _pw['follow']['pollSeconds'] < _pw['follow']['minPollSeconds'] or _pw['follow']['minPollSeconds'] <= 2: bad += 1; print('ETA / FOLLOW seconds')
if not {'cancelAfterArrivedIsNoShow', 'maxPickupMoveMeters'} <= set(c['bookingSnapshot']['fields']): bad += 1; print('SNAPSHOT fields v0.18.7')

# v0.18.8 (CONTRACT.md §34, contract.json#arrivedWaiting): the effective waiting rule at arrive, free wait at stops, PIN tries, reverse no-show, terms money.
_aw = c['arrivedWaiting']
_awf = json.load(open('fixtures/arrived_waiting.json'))
for _p, _t in _texts(_aw):
    if any(not _t[l].strip() for l in ('sv', 'fr', 'en')): bad += 1; print('EMPTY TEXT', _p)
def effective_wait(base, rules, trip, currency):
    eff = dict(base); applied = []
    def apply(rule, rid):
        applied.append(rid)
        for k in ('freeWaitMin', 'noShowAfterMin'):
            if rule.get(k) is not None: eff[k] = rule[k]
        for k in ('perMin', 'noShowFee'):
            if rule.get(k) is not None and rule[k]['currency'] == currency: eff[k] = rule[k]
        if rule.get('freeWaitMin') is not None and rule.get('noShowAfterMin') is None: eff['noShowAfterMin'] = rule['freeWaitMin']
    rt = rules['rideTypes']
    kind = 'airport' if trip['pickupInAirportZone'] and rt['airport']['on'] else 'scheduled' if trip['kind'] == 'scheduled' and rt['scheduled']['on'] else 'event' if trip['inEvent'] and rt['event']['on'] else None
    if kind: apply(rt[kind], kind)
    far = rules['farPickup']
    if far['on'] and trip['kind'] == 'live' and trip['acceptPickupMeters'] is not None and trip['acceptPickupMeters'] > far['km'] * 1000: apply(far, 'far_pickup')
    eff['noShowAfterMin'] = max(eff['noShowAfterMin'], eff['freeWaitMin'])
    return dict(eff, rules=applied)
for case in _awf['ruleSelection']:
    if effective_wait(case['base'], case['rules'], case['trip'], case['currency']) != case['expect']: bad += 1; print('WAIT RULE', case['id'], effective_wait(case['base'], case['rules'], case['trip'], case['currency']))
for case in _awf['stopFree']:
    if [max(0, s - case['stopFreeWaitMin'] * 60) for s in case['waitedSeconds']] != case['charged']: bad += 1; print('STOP FREE', case['id'])
def pin_tries(case):
    # lockBetween: the lock time passes after each lock (the count restarts); 3 x maxAttempts wrong in all block for good.
    out, wrong, total, locked, blocked = [], 0, 0, False, False
    for t in case['tries']:
        if blocked: out.append('pin_blocked'); continue
        if locked and not case.get('lockBetween'): out.append('pin_locked'); continue
        locked = False
        if t == case['pin']: out.append('ok'); wrong = 0; continue
        wrong += 1; total += 1
        if total >= 3 * case['maxAttempts']: blocked = True; out.append('pin_blocked'); continue
        if wrong >= case['maxAttempts']: locked = True; wrong = 0; out.append('pin_locked'); continue
        out.append(f"pin_wrong:{case['maxAttempts'] - wrong}")
    return out
for case in _awf['pinAttempts']:
    if pin_tries(case) != case['expect']: bad += 1; print('PIN TRIES', case['id'], pin_tries(case))
def reverse(case):
    fee = case['fee']; share = (fee['amountMinor'] * case['sharePct'] * 2 + 100) // 200 if fee else 0
    status = 'waived' if fee and case['feeStatus'] in ('owed', 'paid') else None
    return {'feeStatus': status, 'fare': 0, 'driverEarnings': 0 if case['takeBack'] else share, 'adjustment': -share if case['takeBack'] else 0, 'walletRefund': fee['amountMinor'] if fee and case['feeStatus'] == 'paid' else 0}
for case in _awf['reverseNoShow']:
    if reverse(case) != case['expect']: bad += 1; print('REVERSE NO-SHOW', case['id'], reverse(case))
def terms_money(m, lang):
    # v0.18.90 (P89 supervisor N4): contract.json#moneyDisplay — the format follows the currency, never the language
    # (lang unused), and whole amounts keep their decimals (v0.18.89 wholeAmounts). Thousands as in moneyDisplay.formats.
    f = c['moneyDisplay']['formats'][m['currency']]; v = m['amountMinor']; d = f['decimals']
    whole, part = divmod(abs(v), 10 ** d)
    sep = f.get('thousandsSeparator', '')
    head = f"{whole:,}".replace(',', sep) if sep else str(whole)
    return ('-' if v < 0 else '') + f['pattern'].replace('{amount}', f"{head}{f['decimalSign']}{part:0{d}d}")
for _cur, _ex in list(c['moneyDisplay']['examplesWhole'].items()) + [(k, v['examples']) for k, v in c['moneyDisplay']['formats'].items()]:
    for _minor, _text in _ex.items():
        if terms_money({'amountMinor': int(_minor), 'currency': _cur}, 'en') != _text: bad += 1; print('MONEY DISPLAY example', _cur, _minor, _text)
for case in _awf['termsMoney']:
    if terms_money(case['amount'], case['lang']) != case['text']: bad += 1; print('TERMS MONEY', case)
for _cty in ('SE', 'FR'):
    for _l in ('sv', 'fr', 'en'):
        if '{waitingRules}' not in c['legal']['defaults'][_cty]['terms']['text'][_l]: bad += 1; print('TERMS waitingRules', _cty, _l)
if not (c['configDefaults']['pickupPin'] == {'required': False, 'maxAttempts': 5, 'lockMinutes': 5} == dcfg['pickupPin']): bad += 1; print('PIN defaults')
if not (c['configDefaults']['stopFreeWaitMin'] == _aw['rules']['defaults']['stopFreeWaitMin'] == dcfg['waiting']['stopFreeWaitMin'] == 0): bad += 1; print('STOP FREE default')
if not {'waitingRules', 'stopFreeWaitMin', 'pinRequired'} <= set(c['bookingSnapshot']['fields']): bad += 1; print('SNAPSHOT fields v0.18.8')

# v0.18.9 (CONTRACT.md §35, contract.json#onTrip): ride check and route change settings per zone, max stops, texts in sv / fr / en.
_ot = c['onTrip']
_rcfg = rcfg
import re
if not (c['configDefaults']['rideCheck'] == dcfg['rideCheck'] == _rcfg['rideCheck']) or c['configDefaults']['rideCheck']['offRouteKm'] != 2: bad += 1; print('RIDE CHECK defaults (owner decision 2: 2 km)')
if not (c['configDefaults']['routeChange'] == dcfg['routeChange'] == _rcfg['routeChange'] == {'on': True, 'driverCanRefuse': True, 'answerSeconds': 60, 'beforePickup': True, 'fixedPriceTrips': 'block'}): bad += 1; print('ROUTE CHANGE defaults')
# v0.18.9 owner rule 16: the 4 settings of the G7 open questions.
if set(_ot['routeChange']['settings']['fields']) != set(c['configDefaults']['routeChange']): bad += 1; print('ROUTE CHANGE fields')
if _ot['routeChange']['settings']['values']['fixedPriceTrips'] != ['block', 'switch_to_normal']: bad += 1; print('ROUTE CHANGE fixedPriceTrips values')
if not set(_ot['routeChange']['beforePickupStatuses']) < set(_ot['routeChange']['statuses']): bad += 1; print('ROUTE CHANGE beforePickupStatuses')
if 'route_change_before_pickup_off' not in _ot['errors'] or _ot['rideCheck']['push']['kind'] != 'ride_check': bad += 1; print('G7 rule 16 errors / push')
for _k, (_lo, _hi) in _ot['rideCheck']['settings']['ranges'].items():
    if not (_lo <= c['configDefaults']['rideCheck'][_k] <= _hi): bad += 1; print('RIDE CHECK range', _k)
if set(_ot['rideCheck']['settings']['fields']) != set(c['configDefaults']['rideCheck']): bad += 1; print('RIDE CHECK fields')
# v0.18.100 (BQ-V37, owner W1 Q66 "Yes" = Q-B6: ride check at most every 30 s per trip, an admin setting): the server's
# scan cadence per zone, default 30 s, range 10-60 s (owner 2026-11-15: at most 60 s).
if c['configDefaults']['rideCheck'].get('scanEverySeconds') != 30 or _ot['rideCheck']['settings']['ranges'].get('scanEverySeconds') != [10, 60]: bad += 1; print('RIDE CHECK scanEverySeconds v0.18.100')
if 'scanEverySeconds' not in _ot['rideCheck']['detection'].get('cadence', ''): bad += 1; print('RIDE CHECK cadence rule v0.18.100')
if c['configDefaults']['maxStops'] != 3: bad += 1; print('MAX STOPS default')
if c['configDefaults']['stopFreeWaitMin'] != 0: bad += 1; print('STOP FREE default v0.18.9')
for _grp in (_ot['rideCheck']['texts'], _ot['routeChange']['texts'], _ot['stopWaiting']['texts'], _ot['maxStops']['texts']):
    for _name, _t in _grp.items():
        if set(_t) != {'sv', 'fr', 'en'} or any(not v.strip() for v in _t.values()): bad += 1; print('ON TRIP text langs', _name)
        if 'passagerare' in _t['sv'].lower(): bad += 1; print('ON TRIP sv says passagerare', _name)
for _e in _ot['errors']:
    if not re.match(r'^[a-z][a-z0-9_]*$', _e): bad += 1; print('ON TRIP error code', _e)
if set(_ot['routeChange']['statuses']) - set(c['tripStatus']['values'] if isinstance(c['tripStatus'], dict) else c['tripStatus']): bad += 1; print('ROUTE CHANGE statuses')


# v0.18.10 (CONTRACT.md §36, contract.json#finish): no Google Pay, tips per country, early-end repricing defaults, texts in sv / fr / en.
_fi = c['finish']
# v0.18.223 (owner 2026-12-14, cardPayments.googlePay): google_pay is back after apple_pay; the alias 'google' stays removed.
if 'google_pay' not in c['paymentMethods'] or 'google_pay' not in c['zonePaymentMethods']['values'] or 'google' in c['paymentMethodAliases']: bad += 1; print('GOOGLE PAY v0.18.223')
if c['zonePaymentMethods']['values'] != ['cash', 'card', 'apple_pay', 'google_pay', 'klarna', 'revolut_pay', 'link'] or _fi['paymentMethods']['values'] != c['zonePaymentMethods']['values']: bad += 1; print('PAYMENT METHODS v0.18.10')
for _d in (rcfg, dcfg):
    if not set(_d['paymentMethods']) <= set(c['zonePaymentMethods']['values']): bad += 1; print('FIXTURE payment methods')
if [t['amountMinor'] for t in c['configDefaults']['countries']['SE']['tips']] != [1000, 2000, 3000] or [t['amountMinor'] for t in c['configDefaults']['countries']['FR']['tips']] != [100, 200, 500]: bad += 1; print('TIP defaults SE 10/20/30 kr, FR 1/2/5 EUR')
if c['configDefaults']['earlyEnd'] != {'repriceOverKm': 2, 'repriceOverMin': 10, 'arrivedWithinMeters': 300, 'airportArrivedWithinMeters': 1000} or dcfg['cancelFees']['earlyEnd'] != c['configDefaults']['earlyEnd']: bad += 1; print('EARLY END defaults (owner G8 Q2 2 km; v0.18.33 owner fix-plan Q1: 10 min; v0.18.58 §80: arrived 300 m, airport 1000 m)')
# v0.18.33 (fix job 5): re-price only when BOTH limits are passed; booked next defaults; wallet first per ride.
def _repriced(short_km, short_min, lim=c['configDefaults']['earlyEnd']): return short_km > lim['repriceOverKm'] and short_min > lim['repriceOverMin']
if _repriced(3, 5) or not _repriced(3, 12) or _repriced(1, 30): bad += 1; print('EARLY END rule is BOTH (3 km/5 min no, 3 km/12 min yes)')
if c['configDefaults']['dispatch']['zone'].get('bookedNext') != {'on': True, 'withinMin': 60}: bad += 1; print('BOOKED NEXT defaults on / 60 min (owner Q7)')
if set(c['afterTestRules']) != {'note', 'earlyEnd', 'bookedCancel', 'bookedNext', 'walletFirst', 'onTripOffers'}: bad += 1; print('afterTestRules sections')
if c['configDefaults'].get('onTripOffers') != {'minRouteDonePct': 70, 'lateFreeCancelMin': 10}: bad += 1; print('ON-TRIP OFFERS default 70 % of the route (owner 2026-11-05)')
for _k, (_lo, _hi) in _fi['earlyEnd']['settings']['ranges'].items():
    if not (_lo <= c['configDefaults']['earlyEnd'][_k] <= _hi): bad += 1; print('EARLY END range', _k)
if _fi['paymentMethods']['texts']['cash'] != {'sv': 'Betala i bilen', 'fr': 'Payer à bord', 'en': 'Pay in car'}: bad += 1; print('CASH label (owner G8 item 2)')
for _sec in ('paymentMethods', 'tips', 'earlyEnd', 'receipt', 'driverMoney', 'debt'):
    for _name, _t in _fi[_sec]['texts'].items():
        if set(_t) != {'sv', 'fr', 'en'} or any(not v.strip() for v in _t.values()): bad += 1; print('FINISH text langs', _sec, _name)
        if 'passagerare' in _t['sv'].lower(): bad += 1; print('FINISH sv says passagerare', _name)
for _e in _fi['errors']:
    if not re.match(r'^[a-z][a-z0-9_]*$', _e): bad += 1; print('FINISH error code', _e)
if rcfg['tipRules']['customMax'] != c['configDefaults']['tipRules']['customMax']['SE'] or c['configDefaults']['tipRules']['customMax']['FR'] != {'amountMinor': 2000, 'currency': 'EUR'}: bad += 1; print('TIP RULES defaults')
for _sec in ('tips', 'receipt', 'driverMoney'):
    if not set(_fi[_sec]['errors']) <= set(_fi['errors']): bad += 1; print('FINISH errors listed', _sec)

# v0.18.17 (CONTRACT.md §41, contract.json#bookLater): the booked-ride timeline, free change / cancel, driver times; texts in sv / fr / en.
from datetime import datetime as _dt, timedelta as _td
_bl = c['bookLater']; _blf = json.load(open('fixtures/book_later.json'))
_iso = lambda t: t.strftime('%Y-%m-%dT%H:%M:%SZ')
_p = lambda t: _dt.strptime(t, '%Y-%m-%dT%H:%M:%SZ')
def book_later_plan(booked, at, s):
    ahead = (at - booked).total_seconds() / 60
    if ahead < s['minAheadMin']: return {'error': 'booking_too_soon'}
    if ahead > s['maxAheadDays'] * 1440: return {'error': 'booking_too_far'}
    mode = 'now' if ahead < s['soonBeforeMin'] else 'list'
    dispatch = booked if mode == 'now' else max(booked, at - _td(minutes=s['dispatchBeforeMin']))
    popup = booked + _td(minutes=s['homePopupAfterMin']) if mode == 'list' and s['homePopup'] else None
    if popup is not None and popup >= dispatch: popup = None
    open_all = booked + _td(minutes=s['listOpenAllAfterMin']) if mode == 'list' and s['listTo'] != 'all' and s['listOpenAll'] else None
    if open_all is not None and open_all >= dispatch: open_all = None
    remind = at - _td(minutes=s['riderReminderMin']) if s['riderReminderMin'] > 0 else None
    if remind is not None and remind <= booked: remind = None
    return {'mode': mode, 'dispatchAt': _iso(dispatch), 'popupAt': popup and _iso(popup), 'openAllAt': open_all and _iso(open_all),
            'noDriverAt': _iso(max(booked, at - _td(minutes=s['noDriverAlertMin']))), 'riderReminderAt': remind and _iso(remind),
            'freeChangeUntil': _iso(at - _td(minutes=s['freeChangeBeforeMin']))}
_bd = {k: c['configDefaults']['reservations'][k] for k in _blf['defaults']}
if c['configDefaults']['reservations']['maxTripKm'] is not None or c['configDefaults']['reservations']['dispatchBeforeMin'] != 30: bad += 1; print('BOOK LATER BL-Q2/Q5 defaults')
if _bd != _blf['defaults']: bad += 1; print('BOOK LATER fixture defaults differ from configDefaults.reservations')
for case in _blf['plan']:
    got = book_later_plan(_p(case['bookedAt']), _p(case['scheduledAt']), {**_bd, **case['settings']})
    if got != case['expect']: bad += 1; print('BOOK LATER PLAN', case['id'], got)
for case in _blf['riderCancel']:
    # v0.18.49 §71 (owner Q10): only the category's reservation freeMin decides; freeChangeBeforeMin no longer makes a cancel free.
    if ('free' if case['minutesBefore'] >= case['freeMin'] else 'fee') != case['expect']: bad += 1; print('BOOK LATER CANCEL', case['id'])
for case in _blf['driverTimes']:
    acc, at = _p(case['acceptedAt']), _p(case['scheduledAt'])
    rem = [_iso(at - _td(minutes=m)) for m in sorted(case['reminderMin'], reverse=True) if at - _td(minutes=m) > acc]
    go = at - _td(minutes=case['onlineBeforeMin'])
    if {'reminders': rem, 'goOnlineAt': _iso(go), 'offlineCheckAt': _iso(go + _td(minutes=case['offlineBackupAfterMin']))} != case['expect']: bad += 1; print('BOOK LATER DRIVER', case['id'])
_R = c['configDefaults']['reservations']
if (_R['minAheadMin'], _R['maxAheadDays'], _R['soonBeforeMin'], _R['noDriverAlertMin'], _R['riderReminderMin'], _R['freeChangeBeforeMin'], _R['rideTypes']['normal']['onlineBeforeMin']) != (15, 6, 30, 10, 60, 60, 60): bad += 1; print('BOOK LATER defaults (v0.18.227 maxAheadDays 6; owner Q1-Q6)')
if any(t['reminderMin'][0] != 120 for t in _R['rideTypes'].values()): bad += 1; print('BOOK LATER driver reminder 2 h (owner Q5)')
if dcfg['reservations'] != {k: v for k, v in _R.items() if k != 'note'}: bad += 1; print('BOOK LATER driver fixture reservations')
if (rcfg['booking']['minAheadMin'], rcfg['booking']['maxAheadDays'], rcfg['booking']['freeChangeBeforeMin']) != (15, 6, 60): bad += 1; print('BOOK LATER rider fixture booking')
if set(_bl['push']['texts']) != set(_bl['push']['kinds']): bad += 1; print('BOOK LATER push kinds')
for _name, _t in _bl['push']['texts'].items():
    for _part in ('title', 'body'):
        if set(_t[_part]) != {'sv', 'fr', 'en'} or any(not v.strip() for v in _t[_part].values()): bad += 1; print('BOOK LATER text langs', _name)
        if 'passagerare' in _t[_part]['sv'].lower(): bad += 1; print('BOOK LATER sv says passagerare', _name)
    if '{time}' not in _t['body']['en']: bad += 1; print('BOOK LATER {time}', _name)
if '{driver}' in _bl['push']['texts']['reservation_driver_found']['body']['sv']: bad += 1; print('BOOK LATER owner D: driver found names nobody')
for _e in _bl['errors']:
    if not re.match(r'^[a-z][a-z0-9_]*$', _e): bad += 1; print('BOOK LATER error code', _e)

# v0.18.38 §62 (fix job 8, owner G15 2026-11-05: in-app calls only; both sides call; "Call failed" only).
_ic = c.get('inAppCalls')
if not isinstance(_ic, dict): bad += 1; print('IN-APP CALLS section missing')
else:
    _cd = c['configDefaults'].get('calls', {})
    if _cd != {'on': True, 'mode': 'in_app', 'callWindowAfterTripMin': 60, 'ringSeconds': 30, 'maxCallMin': 15, 'connectTimeoutSeconds': 25, 'adminCallRoles': [], 'phoneProvider': 'none'}: bad += 1; print('IN-APP CALLS defaults', _cd)
    if set(_ic['settings']['ranges']) != {'callWindowAfterTripMin', 'ringSeconds', 'maxCallMin', 'connectTimeoutSeconds'}: bad += 1; print('IN-APP CALLS ranges')
    for _k, (_lo, _hi) in _ic['settings']['ranges'].items():
        if not (_lo <= _cd.get(_k, -1) <= _hi): bad += 1; print('IN-APP CALLS default outside range', _k)
    _kinds = ['call_ringing', 'call_answered', 'call_signal', 'call_ended', 'call_missed']
    if any(_k not in c['realtime']['kinds'] or _k not in c['realtime']['afterTerminal'] for _k in _kinds): bad += 1; print('IN-APP CALLS realtime kinds')
    if set(_ic['endedReasons']) != {'hangup', 'declined', 'failed', 'missed', 'max_length', 'trip_cancelled'}: bad += 1; print('IN-APP CALLS ended reasons')
    if set(_ic['texts']) != {'callFailed', 'incoming', 'calling', 'end', 'mute', 'speaker', 'answer', 'decline', 'call', 'connectFailedHint'} or any(set(v) != {'sv', 'fr', 'en'} for v in _ic['texts'].values()): bad += 1; print('IN-APP CALLS texts sv/fr/en')
    if 'call_window_closed' not in _ic['errors'] or 'calls_off' not in _ic['errors'] or 'call_busy' not in _ic['errors']: bad += 1; print('IN-APP CALLS errors')
    if _ic['texts']['callFailed']['en'] != 'Call failed': bad += 1; print('IN-APP CALLS owner: "Call failed" only')
    if _ic['who'] != ['rider', 'driver']: bad += 1; print('IN-APP CALLS owner: both sides call')

# v0.18.84 (S5 J7, contract.json#debtModel; owner Q-M1, Q-M2, Q-S5-1..5): the unpaid fee is a negative wallet balance, read at
# payment; max rider debt refuses only pay-in-car bookings; the driver owes-limit (OFF by default) and "Driver paid Movera".
_dm, _dmf = c['debtModel'], json.load(open('fixtures/debt_model.json'))
def _pay(bal, cur):   # debtModel.readAtPayment: the debt of the trip's currency becomes the outstanding_fee line; debt_paid brings it to 0
    owed = sum(-min(0, b['amountMinor']) for b in bal if b['currency'] == cur)
    return owed, [{'amountMinor': (b['amountMinor'] + owed if b['currency'] == cur else b['amountMinor']), 'currency': b['currency']} for b in bal]
for _x in _dmf['payment']:
    _o, _after = _pay(_x['balances'], _x['tripCurrency'])
    if (_o, _after) != (_x['expect']['outstandingFee'], _x['expect']['balancesAfter']): bad += 1; print('DEBT PAYMENT', _x['id'], _o, _after)
_floor = _dm['dbFloor']
for _x in _dmf['fee']:   # a fee is always saved (never refused at the max); it stays above the DB floor
    _b = {'amountMinor': _x['balance']['amountMinor'] - _x['fee']['amountMinor'], 'currency': _x['balance']['currency']}
    if _b != _x['expect'] or _b['amountMinor'] < _floor[_b['currency']]: bad += 1; print('DEBT FEE', _x['id'])
for _cc, _mx in c['configDefaults']['maxRiderDebt'].items():
    if _floor[_mx['currency']] != -3 * _mx['amountMinor']: bad += 1; print('DEBT FLOOR not 3 x default max', _cc)
for _x in _dmf['cashBooking']:   # owner Q-S5-4: only pay-in-car bookings at or above the max are refused
    _r = 'rider_debt_above_max' if _x['paymentMethod'] == 'cash' and _x['debt']['amountMinor'] >= _x['max']['amountMinor'] else 'ok'
    if _r != _x['expect'] or _x['paymentMethod'] not in c['paymentMethods']: bad += 1; print('DEBT BOOKING', _x['id'])
for _x in _dmf['walletSwitch']:
    if (_x['walletFirst'] or _x['balance']['amountMinor'] < 0) != _x['expect']: bad += 1; print('DEBT WALLET SWITCH', _x['id'])
for _x in _dmf['driverOwed']:   # owed = −min(0, next payout now + carried rest)
    _o = -min(0, _x['unpaidSum']['amountMinor'] + _x['carried']['amountMinor'])
    if {'amountMinor': _o, 'currency': _x['unpaidSum']['currency']} != _x['expect']: bad += 1; print('DRIVER OWED', _x['id'])
for _x in _dmf['walletApplied']:   # supervisor M2: walletApplied = max(0, min(balance, fare)); the debt only through outstanding_fee
    _b, _f = _x['balance']['amountMinor'], _x['fare']['amountMinor']
    _w = max(0, min(_b, _f)); _o = -min(0, _b)
    if {'walletApplied': _w, 'outstandingFee': _o, 'cashToCollect': _f - _w + _o} != _x['expect']: bad += 1; print('DEBT WALLET APPLIED', _x['id'])
for _x in _dmf['changeover']:   # supervisor M3: a pre-J8 trip drops its copied line at payment and reads the wallet; paid once
    _base = _x['fareWithCopiedLine']['amountMinor'] - _x['copiedLine']['amountMinor']; _d = -min(0, _x['walletBalance']['amountMinor'])
    _r = {'riderPays': _base + _d, 'debtPaid': _d, 'balanceAfter': _x['walletBalance']['amountMinor'] + _d}
    if _r != _x['expect'] or _r['riderPays'] != _base + _d: bad += 1; print('DEBT CHANGEOVER', _x['id'])   # R2-3: whole debt, the copied amount never on top
for _x in _dmf['floorFollowsMax']:   # owner 15:00 + supervisor R2-1/R2-2: the floor only moves down, room for 4 fees; every case: the fee is saved
    _mx, _fee = _x['max']['amountMinor'], _x['largestFee']['amountMinor']
    _fl = min(_x['currentFloor'], -3 * _mx, -(_mx + 4 * _fee))
    _sv = _x['balance']['amountMinor'] - _x['feesOnOpenRides'] * _fee >= _fl and _fl <= _x['currentFloor']
    if {'floor': _fl, 'saved': _sv} != _x['expect'] or not _sv: bad += 1; print('DEBT FLOOR FOLLOWS MAX', _x['id'], _fl, _sv)
for _x in _dmf['cashOffers']:   # owner Q-S5-1 + 2026-11-13 14:54: at or over the limit (only when on): no cash offers; online never refused
    _l = _x['limit']
    _over = bool(_l['enabled'] and _l['max'] and _x['owed']['amountMinor'] >= _l['max']['amountMinor'])
    _r = 'no_offer' if _over and _x['paymentMethod'] == 'cash' else 'offered'
    if _r != _x['expect'] or _x['goOnline'] != 'ok' or _x['paymentMethod'] not in c['paymentMethods']: bad += 1; print('DRIVER CASH OFFERS', _x['id'])
for _x in _dmf['paidMovera']:
    _n, _e, _a = _x['owedNow'], _x['expectedOwed'], _x['amount']
    if _a['amountMinor'] <= 0 or _a['currency'] != _e['currency']: _r = {'error': 'invalid_request'}
    elif _e != _n: _r = {'error': 'owed_changed'}
    elif _a['amountMinor'] > _n['amountMinor']: _r = {'error': 'paid_above_owed'}
    else: _r = {'owedAfter': {'amountMinor': _n['amountMinor'] - _a['amountMinor'], 'currency': _n['currency']}}
    if _r != _x['expect']: bad += 1; print('PAID MOVERA', _x['id'], _r)
if any(v['enabled'] for v in c['configDefaults']['driverOwesLimit'].values()): bad += 1; print('DRIVER OWES LIMIT must ship OFF (owner Q-S5-1)')
if c['configDefaults']['driverOwesLimit']['TN']['max'] != {'amountMinor': 150000, 'currency': 'TND'}: bad += 1; print('DRIVER OWES LIMIT TN 150 DT (owner 2026-11-13 14:22)')
if c['driverOnboarding']['reminders']['texts']['owes_movera_over_limit'] != _dm['texts']['owesMoveraLine']: bad += 1; print('DRIVER OWES home line text')

# ---- v0.18.86 J5b commission steps (contract.json#commissionSteps): validation and the step picked by the commission base
_csf = json.load(open('fixtures/commission_steps.json'))
for _x in _csf['validate']:
    _p = steps_problem(_x['steps']); _r = 'ok' if _p is None else {'step': _p[0], 'problem': _p[1]}
    if _r != _x['expect'] or (_p and _p[1] not in c['commissionSteps']['validation']['problems']): bad += 1; print('COMMISSION STEPS VALIDATE', _x['id'], _r)
for _x in _csf['pick']:
    _cat = {'commissionPct': _x['commissionPct'], 'commissionSteps': _x['steps']}
    _b = Fr(_x['commissionBase'].get('exact', _x['commissionBase']['amountMinor'])); _d = driver_ride_part(_b, _cat)
    _r = {'step': pick_step(_b, _x['steps']), 'driverRidePart': _d, 'commission': _b - _d if 'exact' not in _x['commissionBase'] else str(float(_b - _d))}
    if _r != _x['expect'] or steps_problem(_x['steps']) is not None or _x['commissionBase']['currency'] not in c['currencies']: bad += 1; print('COMMISSION STEPS PICK', _x['id'], _r)
for _x in _csf['warn']:
    _r = steps_warnings(_x['steps'])
    if _r != _x['expect'] or steps_problem(_x['steps']) is not None: bad += 1; print('COMMISSION STEPS WARN', _x['id'], _r)
# v0.18.93 (contract.json#autoArrive, job C9): the waiting clock stops while the driver is away, goes on at a new arrival.
_aa = c['autoArrive']; _aaf = json.load(open('fixtures/auto_arrive.json'))
def auto_clock(x):
    wf = x['waitFromSeconds']; free = wf + x['freeWaitMin'] * 60; no_show = wf + x['noShowAfterMin'] * 60
    away, paused, count, out = None, 0, 0, {}
    def back(at):
        nonlocal free, no_show, paused, count, away
        stopped = max(0, at - max(away, wf)); free += stopped; no_show += stopped; paused += stopped; count += 1; away = None
    for e in x['events']:
        if e['kind'] == 'fix':
            if away is None and e['meters'] > x['leaveMeters']: away = e['at']
            elif away is not None and e['meters'] <= x['arriveMeters']: back(e['at'])
        elif e['kind'] == 'tap' and away is not None: back(e['at'])
        elif e['kind'] == 'board':
            charged = max(0, (away if away is not None else e['at']) - free)
            out.update(chargedSeconds=charged, waitingLine={'amountMinor': _hu(Fr(charged, 60) * x['perMin']['amountMinor']), 'currency': x['currency']})
        elif e['kind'] == 'no_show':
            out['noShow'] = 'driver_away_from_pickup' if away is not None else 'no_show_too_early' if e['at'] < no_show else 'ok'
    return dict(freeUntil=free, noShowAt=no_show, pausedSeconds=paused, pauseCount=count, awayAtEnd=away is not None, **out)
for _x in _aaf['clock']:
    if auto_clock(_x) != _x['expect'] or _x['currency'] not in c['currencies'] or _x['perMin']['currency'] != _x['currency']: bad += 1; print('AUTO ARRIVE CLOCK', _x['id'], auto_clock(_x))
def auto_settings(a, l):
    st = _aa['settings']; ra, rl = st['arriveMeters']['range'], st['leaveMeters']['range']
    ok = all(isinstance(v, int) and not isinstance(v, bool) for v in (a, l)) and ra[0] <= a <= ra[1] and rl[0] <= l <= rl[1] and l > a
    return 'ok' if ok else 'invalid_auto_arrive_distance'
for _x in _aaf['settings']:
    if auto_settings(_x['autoArriveMeters'], _x['leaveMeters']) != _x['expect']: bad += 1; print('AUTO ARRIVE SETTINGS', _x)
_st = _aa['settings']
if auto_settings(_st['arriveMeters']['default'], _st['leaveMeters']['default']) != 'ok' or _aa['maxAccuracyMeters'] != 50: bad += 1; print('AUTO ARRIVE defaults')
if not {'autoArriveMeters', 'leaveMeters'} <= set(c['bookingSnapshot']['fields']): bad += 1; print('SNAPSHOT fields v0.18.93')
for _k, _t in _aa['texts'].items():
    if set(_t) != {'sv', 'fr', 'en'} or any(not _t[l].strip() for l in _t): bad += 1; print('AUTO ARRIVE TEXT', _k)
    if _k == 'driverPaused' and any('{leave}' not in _t[l] or '{arrive}' not in _t[l] for l in _t): bad += 1; print('AUTO ARRIVE placeholders')
# v0.18.108 (contract.json#autoArrive.stops, job C9b): the wait at a middle stop stands still while the driver is away.
_as = _aa['stops']
def stop_clock(x):
    away, paused, count, taps, out = None, 0, 0, [], {}
    def back(at):
        nonlocal away, paused, count
        paused += max(0, at - away); count += 1; away = None
    for e in x['events']:
        if e['kind'] == 'fix':
            if away is None and e['meters'] > x['leaveMeters']: away = e['at']
            elif away is not None and e['meters'] <= x['arriveMeters']: back(e['at'])
        elif e['kind'] == 'tap':
            if away is None: taps.append('stop_already_arrived')
            elif e['meters'] <= x['leaveMeters']: back(e['at']); taps.append('ok')
            else: taps.append('not_at_stop')
        elif e['kind'] in ('leave', 'complete'):
            waited = max(0, (away if away is not None else e['at']) - paused)
            charged = max(0, waited - x['stopFreeWaitMin'] * 60)
            out.update(waitedSeconds=waited, chargedSeconds=charged,
                       stopLine={'amountMinor': _hu(Fr(charged, 60) * x['stopWaitPerMin']['amountMinor']), 'currency': x['currency']})
    return dict(pausedSeconds=paused, pauseCount=count, awayAtEnd=away is not None, taps=taps, **out)
for _x in _aaf['stops']:
    if stop_clock(_x) != _x['expect'] or _x['currency'] not in c['currencies'] or _x['stopWaitPerMin']['currency'] != _x['currency']: bad += 1; print('AUTO ARRIVE STOP CLOCK', _x['id'], stop_clock(_x))
if {_x['currency'] for _x in _aaf['stops']} != {'SEK', 'TND'}: bad += 1; print('AUTO ARRIVE STOP currencies')
def stop_first_tap(x, max_age=60, arrive=100):
    v = x['contractVersion']; sent, stored = x['sent'], x['stored']
    if v is None or tuple(map(int, v.split('.'))) < tuple(map(int, _as['minContractVersion'].split('.'))):
        return 'ok' if stored is None or stored['meters'] <= _as['tapMaxMeters'] else 'not_at_stop'
    fresh = [p for p in (sent, stored) if p is not None and p['ageSeconds'] <= max_age]
    if not fresh: return 'position_stale' if (sent or stored) else 'not_at_stop'
    return 'not_at_stop' if fresh[0]['meters'] > _as['tapMaxMeters'] else 'ok'
for _x in _aaf['firstTap']:
    if stop_first_tap(_x) != _x['expect']: bad += 1; print('AUTO ARRIVE STOP TAP', _x['id'], stop_first_tap(_x))
def next_stop_auto(x, arrive=100):
    if any(m > arrive for m in x['nextStopPairMeters']): return 'none'
    o = x['openStop']
    if o is not None and not o['away'] and any(m <= arrive for m in o['pairMeters']): return 'none'
    return 'auto'
for _x in _aaf['nextStopAuto']:
    if next_stop_auto(_x) != _x['expect']: bad += 1; print('AUTO ARRIVE NEXT STOP', _x['id'], next_stop_auto(_x))
for _k, _t in _as['texts'].items():
    if set(_t) != {'sv', 'fr', 'en'} or any(not _t[l].strip() for l in _t): bad += 1; print('AUTO ARRIVE STOP TEXT', _k)
    if _k == 'driverStopPaused' and any('{leave}' not in _t[l] or '{arrive}' not in _t[l] for l in _t): bad += 1; print('AUTO ARRIVE STOP placeholders')
# v0.18.110 (contract.json#bonusCampaigns, BQ-V44; owner decisions/driver-g10.md:9): bonus campaigns — validation,
# counting (trips, online hours), the award once, payout lines + Driver gets / Movera gets, KPI day row.
from datetime import date as _date, timedelta as _td
from zoneinfo import ZoneInfo as _ZI
_bc = c['bonusCampaigns']; _bcf = json.load(open('fixtures/bonus_campaigns.json'))
def bonus_validate(zone, today, x):
    lo, hi = _bc['limits']['target'][x['measure']]; t, a = x['target'], x['amount']
    if not isinstance(t, int) or isinstance(t, bool) or not lo <= t <= hi: return 'bonus_target_invalid'
    if a['currency'] != zone['currency'] or a['amountMinor'] <= 0: return 'bonus_amount_invalid'
    if a['amountMinor'] > zone['max']['amountMinor']: return 'bonus_amount_above_max'
    s, e = _date.fromisoformat(x['startDate']), _date.fromisoformat(x['endDate'])
    if s > e or s < _date.fromisoformat(today) or (e - s).days + 1 > _bc['limits']['maxDays']: return 'bonus_dates_invalid'
    pg = x['polygon']
    if not 3 <= len(pg) <= 500 or pg[0] == pg[-1]: return 'bonus_area_invalid'
    if not all(in_polygon(la, ln, zone['polygon']) for la, ln in pg): return 'bonus_area_invalid'  # MF6: inside the zone
    return 'ok'
def _bwin(cp):
    tz = _ZI(cp['timeZone']); s = _date.fromisoformat(cp['startDate']); e = _date.fromisoformat(cp['endDate']) + _td(days=1)
    return (datetime(s.year, s.month, s.day, tzinfo=tz).astimezone(timezone.utc), datetime(e.year, e.month, e.day, tzinfo=tz).astimezone(timezone.utc))
def _bactive(cp, at):
    ws, we = _bwin(cp)
    if not ws <= at < we or ('endedAt' in cp and at >= _ts(cp['endedAt'])): return False
    return not any(_ts(a) <= at < _ts(b) for a, b in cp['pauses'])
def _bout(cp, prog, tgt, earned):
    drv = {d: dict(done=v, target=tgt, earned=d in earned, **({'earnedAt': earned[d]} if d in earned else {})) for d, v in prog.items()}
    ents = [dict(driverId=d, kind='bonus', tripId=None, amount=cp['amount'], at=at) for d, at in sorted(earned.items(), key=lambda x: x[1])]
    return {'drivers': drv, 'entries': ents}
def _bwho(cp, drivers, d): return cp['zoneId'] in drivers[d]['zoneIds']  # MF5: his zones include the campaign's zone
def bonus_trips(cp, trips, drivers):
    prog, seen, earned, rider_days = {}, set(), {}, set()
    tz = _ZI(cp['timeZone'])
    for t in sorted(trips, key=lambda t: t['paidEndAt']):
        d = t['driverId']
        if not _bwho(cp, drivers, d): continue
        prog.setdefault(d, 0)
        if d in earned or not t['paidEnd'] or t['tripId'] in seen or not _bactive(cp, _ts(t['paidEndAt'])) or not in_polygon(*t['pickup'], cp['polygon']): continue
        # MF7 riderLimit: one rider once per driver, campaign and zone-local day; never the driver's own phone.
        rd = (d, t['riderId'], _ts(t['paidEndAt']).astimezone(tz).date())
        if t['riderPhone'] == drivers[d]['phone'] or rd in rider_days: continue
        rider_days.add(rd); seen.add(t['tripId']); prog[d] += 1
        if prog[d] >= cp['target']: earned[d] = t['paidEndAt']
    return _bout(cp, prog, cp['target'], earned)
def _km(a, b):
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    return 6371.0 * 2 * math.asin(math.sqrt(math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2))
def bonus_hours(cp, fixes, series, drivers):
    oc = _bc['counting']; allf = list(fixes)
    for sr in series:
        for k in range(1, sr['count'] + 1):
            allf.append(dict(driverId=sr['driverId'], at=(_ts(sr['from']) + _td(seconds=sr['everySeconds'] * (k - 1))).strftime('%Y-%m-%dT%H:%M:%SZ'), point=sr['point'], accuracyMeters=sr['accuracyMeters'], status=sr['status']))
    secs, last, earned, need = {}, {}, {}, cp['target'] * 3600
    for f in allf:  # in arrival order: a fix not later than the last counted one adds nothing
        d, at = f['driverId'], _ts(f['at']); now = _ts(f.get('receivedAt', f['at']))
        if not _bwho(cp, drivers, d): continue
        secs.setdefault(d, 0)
        if d in earned or f['status'] not in ('online', 'on_trip') or f['accuracyMeters'] > oc['accuracyMaxMeters'] or not in_polygon(*f['point'], cp['polygon']): continue
        if not _bactive(cp, at) or not _bactive(cp, now) or at < _ts(drivers[d]['onlineSince']) or at > now: continue  # MF2 + MF3.1
        if d in last:
            lat, lnow, lpt = last[d]; gap = (at - lat).total_seconds()
            if gap <= 0 or gap < oc['writeEverySeconds']: continue  # twice / out of order / waits (Rule 33)
            if _km(lpt, f['point']) / (gap / 3600) > oc['maxSpeedKmh']: continue  # MF3.3 jump
            if gap <= oc['gapMaxSeconds']: secs[d] += int(min(gap, (now - lnow).total_seconds()))  # MF3.2
        last[d] = (at, now, f['point'])
        if secs[d] >= need: earned[d] = now.strftime('%Y-%m-%dT%H:%M:%SZ')  # MF3.4 server time
    return _bout(cp, {d: min(s, need) // 60 for d, s in secs.items()}, cp['target'] * 60, earned)
def bonus_payout(x):
    lines, trips, amount = payout(x['entries'])
    ptm = sum(e['amountMinor'] for e in x['entries'] if e['kind'] == 'paid_to_movera')  # unlinked: in lines + amount only
    if ptm: lines['paid_to_movera'] = ptm; amount += ptm
    # MF4: only kind bonus WITH bonusId (campaign) is taken off, in both views; the lost-driver payment admin view only.
    camp = sum(e['amountMinor'] for e in x['entries'] if e['kind'] == 'bonus' and e.get('campaign'))
    lost = sum(e['amountMinor'] for e in x['entries'] if e['kind'] == 'bonus' and e.get('lostDriver'))
    m = lambda n: {'amountMinor': n, 'currency': x['currency']}
    gets = sum(e['amountMinor'] for e in x['entries'] if e['kind'] != 'paid_to_movera')
    return dict(lines=lines, tripCount=trips, amountMinor=amount, driverGets=m(gets), moveraGets={'admin': m(x['moveraKeepsNowOfTrips'] - camp - lost), 'driver': m(x['moveraKeepsNowOfTrips'] - camp)})
def bonus_kpi(x):
    tz = _ZI(x['timeZone']); n = sum(e['amountMinor'] for e in x['campaignEntries'] if _ts(e['at']).astimezone(tz).date().isoformat() == x['day'])
    return {'driverBonus': x['before']['driverBonus'] + n, 'moveraEarnings': x['before']['moveraEarnings'] - n}
for _x in _bcf['validate']:
    if bonus_validate(_x['zone'], _x['today'], _x['input']) != _x['expect']: bad += 1; print('BONUS VALIDATE', _x['id'], bonus_validate(_x['zone'], _x['today'], _x['input']))
    if _x['zone']['max'] != c['configDefaults']['bonusCampaignMax'][{'SEK': 'SE', 'EUR': 'FR', 'TND': 'TN'}[_x['zone']['currency']]]: bad += 1; print('BONUS MAX default', _x['id'])
for _x in _bcf['trips']:
    if bonus_trips(_x['campaign'], _x['trips'], _x['drivers']) != _x['expect']: bad += 1; print('BONUS TRIPS', _x['id'], bonus_trips(_x['campaign'], _x['trips'], _x['drivers']))
for _x in _bcf['hours']:
    if bonus_hours(_x['campaign'], _x['fixes'], _x['series'], _x['drivers']) != _x['expect']: bad += 1; print('BONUS HOURS', _x['id'], bonus_hours(_x['campaign'], _x['fixes'], _x['series'], _x['drivers']))
for _x in _bcf['payout']:
    if bonus_payout(_x) != _x['expect']: bad += 1; print('BONUS PAYOUT', _x['id'], bonus_payout(_x))
for _x in _bcf['kpi']:
    if bonus_kpi(_x) != _x['expect']: bad += 1; print('BONUS KPI', _x['id'], bonus_kpi(_x))
if not any(x['moveraGets']['admin'] != x['moveraGets']['driver'] for x in (y['expect'] for y in _bcf['payout'])): bad += 1; print('BONUS fixtures: one payout where the admin and driver views differ')
if {x['zone']['currency'] for x in _bcf['validate']} != {'SEK', 'EUR', 'TND'} or not {'SEK', 'TND'} <= {x['currency'] for x in _bcf['payout']}: bad += 1; print('BONUS fixtures must cover SEK, EUR, TND')
for _k, _t in _bc['texts'].items():
    if set(_t) != {'sv', 'fr', 'en'} or any(not _t[l].strip() for l in _t): bad += 1; print('BONUS TEXT', _k)
print('OK' if not bad else f'{bad} mismatches'); sys.exit(1 if bad else 0)
