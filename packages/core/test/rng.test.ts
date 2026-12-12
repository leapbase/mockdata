import { faker } from "@faker-js/faker/locale/en";
import { describe, expect, it } from "vitest";
import { generate } from "../src/index.js";
import { fastNext, randBoolean, randFloat2dp, randInt, randUnit } from "../src/rng.js";

describe("fast RNG draws", () => {
  it("replicates faker.number.int/float and datatype.boolean draw for draw", () => {
    // Interleave fast and faker calls on identically seeded streams: any
    // difference in value or in draws consumed desynchronises the rest.
    const ranges: [number, number][] = [[0, 3], [0, 0], [7, 7], [-5, 5], [10, 20], [0, 999], [1_672_531_200_000, 1_735_603_200_000], [0.2, 3.8], [-2.5, -0.5]];
    for (const seed of [1, 42, 12345]) {
      faker.seed(seed);
      const next = fastNext(faker);
      expect(next, "fakerCore.randomizer.next should be reachable").toBeTypeOf("function");
      const fast: unknown[] = [];
      for (let i = 0; i < 50; i++) {
        for (const [min, max] of ranges) fast.push(randInt(faker, next, min, max));
        fast.push(randUnit(faker, next), randFloat2dp(faker, next, -5, 5), randFloat2dp(faker, next, 0, 1000), randBoolean(faker, next));
      }
      faker.seed(seed);
      const slow: unknown[] = [];
      for (let i = 0; i < 50; i++) {
        for (const [min, max] of ranges) slow.push(faker.number.int({ min, max }));
        slow.push(faker.number.float({ min: 0, max: 1 }), faker.number.float({ min: -5, max: 5, fractionDigits: 2 }), faker.number.float({ min: 0, max: 1000, fractionDigits: 2 }), faker.datatype.boolean());
      }
      expect(fast).toEqual(slow);
    }
  });

  it("falls back to faker (and its errors) without a fast next or for an empty range", () => {
    faker.seed(9);
    expect(randInt(faker, undefined, 0, 3)).toBeTypeOf("number");
    expect(randUnit(faker, undefined)).toBeGreaterThanOrEqual(0);
    expect(randBoolean(faker, undefined)).toBeTypeOf("boolean");
    const next = fastNext(faker);
    expect(() => randInt(faker, next, 5, 4)).toThrow(/greater than min/);
    expect(() => randFloat2dp(faker, next, 5, 4)).toThrow(/greater than min/);
  });

  it("keeps same-seed output identical across every fast path", () => {
    // Pinned combined output: stratified enum/nullRate, true-Zipf fan-out and
    // balanced uniform fan-out (pid2) intentionally change same-seed values
    // for those columns vs the old iid draws; the fast RNG paths themselves
    // are draw-for-draw identical to faker (proven above). This pin guards
    // the combined determinism across
    // zipf + plain refs, plain/weighted/singleton enums, float, integer
    // (incl. min === max, which draws nothing), date, pattern classes and
    // quantifiers, nullable, boolean and lorem picks.
    const schema = {
      seed: 99,
      tables: {
        p: { rows: 5, columns: { id: { type: "integer", primaryKey: true }, name: { type: "string" } } },
        e: {
          rows: 6,
          columns: {
            id: { type: "integer", primaryKey: true },
            pid: { type: "integer", ref: "p.id", distribution: "zipf" },
            pid2: { type: "integer", ref: "p.id" },
            kind: { type: "string", enum: ["a", "b", "c"] },
            wk: { type: "string", enum: ["x", "y"], enumWeights: [3, 1] },
            one: { type: "string", enum: ["only"] },
            amt: { type: "float", min: -5, max: 5 },
            n: { type: "integer", min: 10, max: 20 },
            fixed: { type: "integer", min: 7, max: 7 },
            d: { type: "date", min: "2023-01-01", max: "2023-12-31" },
            code: { type: "string", pattern: "[A-Z]{2}-[0-9]{2}" },
            opt: { type: "string", pattern: "a?d{1,3}e{2}" },
            note: { type: "string", nullable: true, nullRate: 0.5 },
            flag: { type: "boolean" },
          },
        },
      },
    };
    expect(generate(schema)).toEqual(JSON.parse(
      '{"p":[{"id":1,"name":"spectaculum depopulo tremo"},{"id":2,"name":"addo titulus maxime"},{"id":3,"name":"coadunatio adipiscor vulariter"},{"id":4,"name":"absconditus tepesco tametsi"},{"id":5,"name":"crapula depulso vetus"}],"e":[{"id":1,"pid":3,"pid2":3,"kind":"a","wk":"y","one":"only","amt":-4.59,"n":15,"fixed":7,"d":"2023-08-22","code":"UV-29","opt":"dee","note":"inflammatio cotidie barba","flag":false},{"id":2,"pid":1,"pid2":1,"kind":"b","wk":"x","one":"only","amt":4.4,"n":19,"fixed":7,"d":"2023-06-07","code":"SW-04","opt":"adddee","note":"sufficio repellat basium","flag":true},{"id":3,"pid":2,"pid2":1,"kind":"c","wk":"y","one":"only","amt":-3.4,"n":13,"fixed":7,"d":"2023-09-19","code":"YA-30","opt":"adddee","note":"trepide versus argumentum","flag":true},{"id":4,"pid":1,"pid2":5,"kind":"c","wk":"x","one":"only","amt":0.46,"n":15,"fixed":7,"d":"2023-09-20","code":"VG-16","opt":"dddee","note":null,"flag":true},{"id":5,"pid":5,"pid2":4,"kind":"b","wk":"x","one":"only","amt":1.91,"n":13,"fixed":7,"d":"2023-02-07","code":"HE-25","opt":"dddee","note":null,"flag":false},{"id":6,"pid":1,"pid2":2,"kind":"a","wk":"x","one":"only","amt":2.7,"n":18,"fixed":7,"d":"2023-07-11","code":"GZ-14","opt":"ddee","note":null,"flag":false}]}',
    ));
  });
});
