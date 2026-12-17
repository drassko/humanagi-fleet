import { describe, expect, it } from "vitest";
import { firstKeyword } from "./audited-tx.js";

describe("firstKeyword (the statement guard)", () => {
  it.each([
    ["COMMIT", "COMMIT"],
    ["  end;", "END"],
    ["/* a */ /* b */ Rollback", "ROLLBACK"],
    ["-- note\n  savepoint s", "SAVEPOINT"],
    ["((begin))", "BEGIN"],
    ["SELECT 1", "SELECT"],
    ["insert into x values (1)", "INSERT"],
    ["/* unterminated", ""],
    ["", ""],
  ])("%j → %j", (sql, keyword) => {
    expect(firstKeyword(sql)).toBe(keyword);
  });
});
