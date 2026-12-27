/**
 * The parts of the v2 file next to "users". The station reads everything it needs as text from that one file, because
 * VRChat lets a world download one text per 5 seconds.
 */

/** Members of S.H.I.E.L.D. by VRChat name: what the station's PDA shows them about themselves. */
export type SystemMembers = {
  /** The month that "m" is about, e.g. "December 2026" (UTC). */
  month: string;
  /** Role names, highest first. */
  roles: string[];
  /** The colour that each of those roles has in Discord, such as "#e67e22". "" = it has none. */
  colors: string[];
  list: Record<string, SystemMember>;
};

export type SystemMember = {
  /** Places in the list of role names. */
  r: number[];
  /** Whole minutes on patrol this month and in total. Only there when the member has a public card. */
  m?: number;
  t?: number;
};

export type MemberSource = {
  /** Verified accounts. The hours go with the main account only: on an alt they would show whose alt it is. */
  accounts: Array<{ name: string | null; vrcUserId: string; main: boolean }>;
  roleIds: string[];
  /** Null: the member does not share them. */
  hours: { monthMs: number; totalMs: number } | null;
};

const minutes = (ms: number): number => Math.max(0, Math.floor(ms / 60_000));

/** Discord stores "no colour" as black. */
const NO_COLOR = "#000000";

/** `roles`: the ones to show, highest first. Members' other roles are left out. */
export function buildSystemMembers(
  month: string,
  roles: Array<{ id: string; name: string; color: string }>,
  people: MemberSource[],
): SystemMembers {
  const used = new Set(people.flatMap((person) => person.roleIds));
  const shown = roles.filter((role) => used.has(role.id));
  const place = new Map(shown.map((role, index) => [role.id, index]));

  const list = new Map<string, SystemMember>();
  for (const person of people) {
    const r = person.roleIds.flatMap((id) => place.get(id) ?? []).sort((a, b) => a - b);
    for (const account of person.accounts) {
      const name = account.name?.trim();
      // Without a known name the bot stores the account's id there.
      if (!name || name === account.vrcUserId) {continue;}
      if (list.has(name) && !account.main) {continue;}
      const hours = account.main && person.hours;
      list.set(name, hours ? { r, m: minutes(hours.monthMs), t: minutes(hours.totalMs) } : { r });
    }
  }
  return {
    month,
    roles: shown.map((role) => role.name),
    colors: shown.map((role) => (role.color === NO_COLOR ? "" : role.color)),
    list: Object.fromEntries([...list].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}
