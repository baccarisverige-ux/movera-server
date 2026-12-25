# Runs inside tools/gen_openapi.py in name order with its globals (rule 25 split). v0.18.287 (YEAR FILE PAYEE): the mark of
# a payee row whose payee is only today's answer (contract.json#driverIncomeYear.payee). Additive, optional.
S["DriverIncomeRow"]["allOf"][1]["properties"]["unstampedCheck"] = obj(
    {"entries": i(minimum=0), "payouts": i(minimum=0), "driverIds": arr(ref("Id"))}, ["entries", "payouts", "driverIds"],
    "v0.18.287 (contract.json#driverIncomeYear.payee): entries and payouts of this row that stand under today's payee because the server cannot prove the company of then, and their drivers: check by hand. Absent when there is none.")
