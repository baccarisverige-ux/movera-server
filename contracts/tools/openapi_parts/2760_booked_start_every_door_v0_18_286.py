# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.286 (job W1-14): the generic
# head-to-pickup step of a booked ride kept for later follows the booked start (contract.json#bookLater.driver.start).
_HP = PATHS["/trips/{tripId}/head-to-pickup"]["post"]
_HS = C["bookLater"]["driver"]["start"]
_HP["description"] = (_HP.get("description", "") + " " + _HS[_HS.index("v0.18.286"):].replace("follows this same rule", "follows the same rule as POST /driver/reservations/{tripId}/start").replace("it is this start", "it is that start")).strip()
