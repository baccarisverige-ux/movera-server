/** v0.18.211 (contract.json#homeCards, migration 0164): Home cards per country, their sealed pictures and the serve switch. */
import type { ColumnType } from "kysely";
import type { Timestamp } from "./common.js";

export type Localized = { sv: string; en: string; fr: string };
type NullJson = ColumnType<Localized | null, string | null | undefined, string | null>;

export interface HomeCardsTable {
  card_id: string;
  country: string;
  kind: "plan_ahead" | "default";
  is_on: ColumnType<boolean, boolean | undefined, boolean>;
  sort_order: number;
  title: NullJson;
  body: NullJson;
  button: NullJson;
  alt: NullJson;
  action: string;
  colour: string;
  image_version: ColumnType<number, number | undefined, number>;
  created_at: ColumnType<Date, Date | undefined, Date>;
  updated_at: ColumnType<Date, Date | undefined, Date>;
  updated_by: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface HomeCardImagesTable {
  card_id: string;
  version: number;
  media_type: string;
  width: number;
  height: number;
  byte_size: number;
  key_id: string;
  iv: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
  uploaded_at: Timestamp;
  uploaded_by: string | null;
}

export interface HomeCardSettingsTable {
  country: string;
  serve: ColumnType<boolean, boolean | undefined, boolean>;
  updated_at: ColumnType<Date, Date | undefined, Date>;
  updated_by: ColumnType<string | null, string | null | undefined, string | null>;
}
