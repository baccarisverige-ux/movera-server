/** v0.18.178 (contract.json#carCatalogue, migrations/0145_car_catalogue.sql): the car makes and models a driver picks from. */
import type { ColumnType, Generated } from "kysely";

export type CarSource = "eea" | "admin";

export interface CarMakesTable {
  make_id: string;
  name: string;
  name_key: string;
  hidden: Generated<boolean>;
  source: CarSource;
  created_at: Generated<Date>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface CarModelsTable {
  model_id: string;
  make_id: string;
  name: string;
  name_key: string;
  hidden: Generated<boolean>;
  source: CarSource;
  created_at: Generated<Date>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface CarCatalogueSeedRunsTable {
  manifest_sha: string;
  makes: number;
  models: number;
  seeded_at: Generated<Date>;
}
