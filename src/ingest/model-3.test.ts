import { test } from "vitest";
import { explore } from "./model.fixture.ts";

test("random histories match the model", explore, 600_000);
