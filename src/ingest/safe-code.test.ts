import { expect, test } from "vitest";
import { db } from "../db.ts";
import { safeCode } from "./safe-code.ts";

test("useful codes pass, and nothing that could quote private text does", async () => {
  const fromPostgres = await db().query("INSERT INTO messages VALUES ('m', 'Private words', NULL)").catch((error: unknown) => error);
  expect(safeCode(fromPostgres)).toBe("23502");
  expect(safeCode(Object.assign(new Error("connect to 10.0.0.1"), { code: "ECONNREFUSED" }))).toBe("ECONNREFUSED");
  expect(safeCode(new Error("Missing or invalid settings: PAIRING_CODE, CRON_SECRET"))).toBe("Missing or invalid settings: PAIRING_CODE, CRON_SECRET");
  expect(safeCode(new Error("timeout exceeded when trying to connect"))).toBe("database_connect_timeout");
  expect(safeCode(new Error("instagram_token_rejected"))).toBe("instagram_token_rejected");
  expect(safeCode(new TypeError("cannot read Private words"))).toBe("TypeError");
  for (const error of [new Error("Private words"), new Error("Missing or invalid settings: a value"), Object.assign(new Error("x y"), { code: "https://host/?token=1" }), "Private words", null]) {
    expect(safeCode(error)).toBe("unexpected");
  }
});
