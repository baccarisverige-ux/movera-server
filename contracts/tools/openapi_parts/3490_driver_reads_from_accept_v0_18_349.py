# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.349 (job TEN OF TEN,
# contract.json#chat.appStorage.driverFrom): a driver reads a trip's messages and events from his own accept on. Words only.
for _p in ("/trips/{tripId}/messages", "/trips/{tripId}/events"):
    PATHS[_p]["get"]["description"] += " " + C["chat"]["appStorage"]["driverFrom"]
PATHS["/trips/{tripId}/messages/translate"]["post"]["description"] += " v0.18.349 (chat.appStorage.driverFrom): for a driver, a message from before his own accept is 404 not_found, reason message_not_found."
