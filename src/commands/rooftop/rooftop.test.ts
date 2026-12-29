import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: number; content: string };
const mocks = vi.hoisted(() => {
  const table = () => {
    const rows: Array<{ id: number; content: string }> = [];
    return {
      rows,
      findMany: async () => [...rows],
      create: async ({ data }: { data: { content: string } }) =>
        void rows.push({ id: (rows.at(-1)?.id ?? 0) + 1, content: data.content }),
      deleteMany: async ({ where }: { where: { id: { in: number[] } } }) => {
        const left = rows.filter((row) => !where.id.in.includes(row.id));
        rows.splice(0, rows.length, ...left);
      },
    };
  };
  return { announcement: table(), spinTheBottleResponse: table(), publish: vi.fn() };
});
vi.mock("../../main.js", () => ({
  prisma: { announcement: mocks.announcement, spinTheBottleResponse: mocks.spinTheBottleResponse },
}));
vi.mock("../../utility/guards.js", () => ({ PermissionNodeGuard: () => async () => undefined }));
vi.mock("../../managers/whitelist/githubPublisher.js", () => ({
  GitHubPublisher: class {
    updateRepositoryWithRooftopFiles = mocks.publish;
  },
}));

import { RooftopCommands } from "./rooftop.js";

describe("/rooftop announcements and wheel answers", () => {
  const commands = new RooftopCommands();
  const interaction = (typed?: string) => ({
    guildId: "g",
    user: { id: "u" },
    options: { getFocused: () => typed },
    isAutocomplete: () => typed !== undefined,
    respond: vi.fn(),
    deferReply: vi.fn(),
    editReply: vi.fn(),
  });
  const run = async (command: "announcement" | "announcementRemove" | "wheelRemove", value: string | number, typed?: string) => {
    const call = interaction(typed);
    await (commands[command] as (value: unknown, call: unknown) => Promise<void>).call(commands, value, call);
    return call;
  };
  const list = async (command: "announcementList" | "wheelList") => {
    const call = interaction();
    await commands[command](call as never);
    return call.editReply.mock.calls[0]![0];
  };
  const fill = (rows: Row[], ...texts: string[]) =>
    rows.splice(0, rows.length, ...texts.map((content, i) => ({ id: i + 1, content })));

  beforeEach(() => {
    mocks.publish.mockReset().mockResolvedValue({ updated: true });
    fill(mocks.announcement.rows, "Cheers!", "VIP is Open!");
    fill(mocks.spinTheBottleResponse.rows, "Water shot", "drink", "Water shot", "Drink");
  });

  it("adds a text and publishes it", async () => {
    await run("announcement", "  Join us!  ");
    expect(mocks.announcement.rows.at(-1)!.content).toBe("Join us!");
    expect(mocks.publish).toHaveBeenCalledWith("g", "chore(rooftop): add announcement");
  });

  it("lists every text once, with how often it is there", async () => {
    expect((await list("announcementList")).embeds[0].data.description).toBe("Cheers!\nVIP is Open!");
    expect((await list("wheelList")).embeds[0].data.description).toBe("Water shot (×2)\ndrink\nDrink");
  });

  it("sends a list that is too long for a message as a file", async () => {
    fill(mocks.spinTheBottleResponse.rows, ...Array.from({ length: 600 }, (_, i) => `Answer number ${i}`));
    const reply = await list("wheelList");
    expect(reply.embeds).toBeUndefined();
    expect(reply.files[0].attachment.toString().split("\n")).toHaveLength(600);
  });

  it("searches while typing", async () => {
    const { respond } = await run("announcementRemove", 0, "vip");
    expect(respond).toHaveBeenCalledWith([{ name: "VIP is Open!", value: 2 }]);
  });

  it("removes a text with its copies, but not one with other capitals", async () => {
    const { editReply } = await run("wheelRemove", 1);
    expect(mocks.spinTheBottleResponse.rows.map((row) => row.content)).toEqual(["drink", "Drink"]);
    expect(editReply.mock.calls[0]![0].content).toContain("2 times");
    expect(mocks.publish).toHaveBeenCalledOnce();
  });

  it("removes nothing when the text is not there", async () => {
    const { editReply } = await run("announcementRemove", 99);
    expect(editReply.mock.calls[0]![0].content).toContain("not in the list");
    expect(mocks.announcement.rows).toHaveLength(2);
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("says that a change is saved when only GitHub fails", async () => {
    mocks.publish.mockRejectedValue(new Error("GitHub is down"));
    const { editReply } = await run("announcementRemove", 1);
    expect(mocks.announcement.rows).toHaveLength(1);
    expect(editReply.mock.calls[0]![0].content).toMatch(/removed.*\n.*not on GitHub yet/);
  });
});
