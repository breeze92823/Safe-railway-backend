import assert from "assert";

import { __setRewardVerifierForTest } from "../src/platform/rewarded.js";
import { __setRailwayForTest, adReward, loadSave, videoState, watchVideo } from "../src/railway/store.js";

// Rewarded videos: the server grants only for a token Boxity vouches for (placement and account checked).
describe("rewarded videos", () => {
  beforeEach(() => __setRailwayForTest(null));
  after(() => {
    __setRewardVerifierForTest(null);
    __setRailwayForTest(undefined);
  });

  it("counts verified videos and gives the item at its count, resetting progress", async () => {
    __setRewardVerifierForTest(async (t) => ({ valid: t.startsWith("ok"), userId: "u1", placement: "item-whistle-chime" }));
    const a = await watchVideo("u1", "whistle-chime", "ok-1");
    assert.ok(a.ok && !a.granted);
    assert.strictEqual((await videoState("u1")).videos["whistle-chime"], 1);
    const b = await watchVideo("u1", "whistle-chime", "ok-2");
    assert.ok(b.ok && b.granted);
    assert.ok((await loadSave("u1")).owned.includes("whistle-chime"));
    assert.strictEqual((await videoState("u1")).videos["whistle-chime"], undefined);
    assert.strictEqual((await watchVideo("u1", "whistle-chime", "ok-3")).reason, "owned");
  });

  it("refuses a bad token, another item's token, another account's token and unknown items", async () => {
    __setRewardVerifierForTest(async (t) => ({ valid: t !== "bad", userId: t === "other" ? "u2" : "u1", placement: "item-coat-duster" }));
    assert.strictEqual((await watchVideo("u1", "coat-duster", "bad")).ok, false);
    assert.strictEqual((await watchVideo("u1", "rifle", "fine")).ok, false); // a small item's token cannot pay for the rifle
    assert.strictEqual((await watchVideo("u1", "coat-duster", "other")).ok, false);
    assert.strictEqual((await watchVideo("u1", "paint-gilt", "fine")).reason, "item");
    assert.strictEqual((await watchVideo("u1", "coat-duster", "fine")).granted, true); // 1 video
  });

  it("pays the cash bonus only for a cash token, at most a few a day", async () => {
    __setRewardVerifierForTest(async (t) => ({ valid: true, userId: null, placement: t === "wrong" ? "revive" : "cash" }));
    assert.strictEqual((await adReward("u3", "wrong")).ok, false);
    let last: any;
    for (let i = 0; i < 5; i++) last = await adReward("u3", "t");
    assert.ok(last.ok && last.left === 0);
    assert.strictEqual((await adReward("u3", "t")).reason, "limit");
    assert.strictEqual((await loadSave("u3")).wallet, 200);
  });
});
