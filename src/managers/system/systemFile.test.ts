import { describe, expect, it } from "vitest";
import { buildSystemEvents, buildSystemMembers, type MemberSource } from "./systemFile.js";

const roles = [
  { id: "captain", name: "Captain", color: "#e67e22" },
  { id: "nobody", name: "Not in use", color: "#123456" },
  { id: "host", name: "Host", color: "#3498db" },
  { id: "member", name: "Shield Member", color: "#000000" },
];
const person = (change: Partial<MemberSource>): MemberSource => ({
  accounts: [{ name: "Alex", vrcUserId: "usr_1", main: true }],
  roleIds: ["member"],
  hours: null,
  ...change,
});

describe("buildSystemMembers", () => {
  it("gives every account the member's roles, highest first, and only names roles that are in use", () => {
    const result = buildSystemMembers("December 2026", roles, [person({ roleIds: ["member", "pings", "captain"] })]);
    expect(result).toEqual({
      month: "December 2026",
      roles: ["Captain", "Shield Member"],
      colors: ["#e67e22", ""], // black is how Discord says that a role has no colour
      list: { Alex: { r: [0, 1] } },
    });
  });

  it("only has hours when they are shared, and never on an alt", () => {
    const accounts = [
      { name: "Main", vrcUserId: "usr_1", main: true },
      { name: "Alt", vrcUserId: "usr_2", main: false },
    ];
    const hours = { monthMs: 90 * 60_000 + 59_999, totalMs: 600 * 60_000 };
    const { list } = buildSystemMembers("x", roles, [
      person({ accounts, hours }),
      person({ accounts: [{ name: "Private", vrcUserId: "usr_3", main: true }] }),
    ]);
    expect(list).toEqual({ Main: { r: [0], m: 90, t: 600 }, Alt: { r: [0] }, Private: { r: [0] } });
  });

  it("leaves out accounts whose name is not known yet", () => {
    const accounts = [
      { name: "usr_1", vrcUserId: "usr_1", main: true },
      { name: null, vrcUserId: "usr_2", main: false },
      { name: "  ", vrcUserId: "usr_4", main: false },
    ];
    expect(buildSystemMembers("x", roles, [person({ accounts })]).list).toEqual({});
  });

  it("prefers the main account when two accounts have the same name", () => {
    const alt = { name: "Same", vrcUserId: "usr_2", main: false };
    const main = { name: "Same", vrcUserId: "usr_1", main: true };
    const hours = { monthMs: 60_000, totalMs: 60_000 };
    for (const order of [[main, alt], [alt, main]]) {
      const people = order.map((account) => person({ accounts: [account], hours, roleIds: account.main ? ["host"] : ["member"] }));
      const result = buildSystemMembers("x", roles, people);
      expect(result.list.Same).toEqual({ r: [result.roles.indexOf("Host")], m: 1, t: 1 });
    }
  });

  it("survives names that are special in JavaScript", () => {
    const names = ["constructor", "__proto__", "toString"];
    const people = names.map((name, i) => person({ accounts: [{ name, vrcUserId: `usr_${i}`, main: true }] }));
    const text = JSON.stringify(buildSystemMembers("x", roles, people));
    for (const name of names) {
      expect(text).toContain(`"${name}":{"r":[0]}`);
    }
  });
});

describe("buildSystemEvents", () => {
  const HOUR = 3_600_000;
  const now = Date.UTC(2026, 11, 27, 20);
  const event = (title: string, startsIn: number, change = {}) => ({
    title, startMs: now + startsIn * HOUR, endMs: now + (startsIn + 2) * HOUR, ...change,
  });
  const titles = (...events: Parameters<typeof buildSystemEvents>[0]) => buildSystemEvents(events, now).list.map((e) => e.n);

  it("lists the next events in order, with the one that is going on, without those that are over", () => {
    expect(titles(event("Later", 30), event("Over", -2), event("Next", 1), event("Now", -1))).toEqual(["Now", "Next", "Later"]);
    expect(titles(...Array.from({ length: 20 }, (_, i) => event(`Event ${i}`, 20 - i)))).toHaveLength(12);
  });

  it("says who hosts and whether it is on duty, when that is known", () => {
    const { list } = buildSystemEvents(
      [event("A", 1, { host: "Host", coHost: "Second", onDuty: true }), event("B", 2, { host: "Host", onDuty: false }), event("C", 3)],
      now,
    );
    const start = now / 1000;
    expect(JSON.parse(JSON.stringify(list))).toEqual([
      { n: "A", s: start + 3600, e: start + 3 * 3600, h: "Host", c: "Second", d: 1 },
      { n: "B", s: start + 2 * 3600, e: start + 4 * 3600, h: "Host", d: 0 },
      { n: "C", s: start + 3 * 3600, e: start + 5 * 3600 },
    ]);
  });

  it("makes titles that the letters in the station can show", () => {
    expect(titles(event("🎊 Special  Points Event 🎊", 1))).toEqual(["Special Points Event"]);
    expect(titles(event("<:shield:123> 𝓟𝓪𝓽𝓻𝓸𝓵 Event 👮🏽‍♀️🇳🇱", 1))).toEqual(["Patrol Event"]);
    expect(titles(event("Squad #7 * Émile's 2nd 1️⃣", 1))).toEqual(["Squad #7 * Émile's 2nd 1"]);
    expect(titles(event("🎲", 1))).toEqual(["Event"]);
  });
});
