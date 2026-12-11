import "./check-test-machine.mjs";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { loadPluginApp, renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import type { Contract } from "../src/plugin/contract.ts";
import type { StatsAnswer } from "../src/plugin/stats.ts";
import type { HolderStats, StatsGroupRow, StatsPeriod, StatsTotals } from "../src/core/stats-report.ts";
import type { Holder } from "../src/core/box-stats.ts";
import { forgetLive } from "../src/app/common.tsx";
import { forgetListPlace } from "../src/app/list-place.ts";
import { forgetMoves } from "../src/app/box-route.ts";
import type { StatsAsk } from "../src/app/stats-words.ts";

window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
Element.prototype.scrollIntoView = () => {};
Element.prototype.hasPointerCapture = () => false;
Element.prototype.releasePointerCapture = () => {};

const app = await loadPluginApp(() => import("../app.tsx"));

afterEach(() => {
  cleanup();
  forgetLive();
  forgetMoves();
  forgetListPlace();
  window.localStorage.clear();
});


function totals(patch: Partial<StatsTotals> = {}): StatsTotals {
  return {
    made: 0,
    from: { cold: 0, spare: 0, warm: 0, fork: 0 },
    failed: { acquires: 0, starts: 0, releases: 0 },
    boxHours: 0,
    backfilledHours: 0,
    peak: 0,
    ready: {},
    cost: [],
    ...patch,
  };
}

function group(key: string | null, label: string, patch: Partial<StatsTotals>): StatsGroupRow {
  return { key, label, totals: totals(patch) };
}

const DAYS = ["2026-12-08", "2026-12-09", "2026-12-10"];

function threadPeriods(): StatsPeriod[] {
  return [
    { start: DAYS[0]!, end: DAYS[0]!, totals: totals({ made: 2, boxHours: 3 }), groups: [group("linux", "Linux", { made: 2, boxHours: 3 })] },
    { start: DAYS[1]!, end: DAYS[1]!, totals: totals(), groups: [] },
    { start: DAYS[2]!, end: DAYS[2]!, totals: totals({ made: 3, boxHours: 4.5 }), groups: [group("macos", "macOS", { made: 1, boxHours: 0.5 }), group("linux", "Linux", { made: 2, boxHours: 4 })] },
  ];
}

const THREAD_TOTALS = totals({
  made: 5,
  from: { cold: 3, spare: 2, warm: 0, fork: 0 },
  failed: { acquires: 1, starts: 0, releases: 0 },
  boxHours: 7.5,
  peak: 3,
  ready: { cold: { count: 3, medianSeconds: 48, p90Seconds: 60 }, spare: { count: 2, medianSeconds: 0.036, p90Seconds: 0.04 } },
});

const MACHINE_TOTALS = totals({ made: 1, from: { cold: 1, spare: 0, warm: 0, fork: 0 }, boxHours: 72, peak: 1, ready: { cold: { count: 1, medianSeconds: 30, p90Seconds: 30 } } });

function holder(name: Holder, holderTotals: StatsTotals, periods: StatsPeriod[], groups: StatsGroupRow[]): HolderStats {
  return { holder: name, totals: holderTotals, allTime: holderTotals, periods, groups };
}

function answer(ask: StatsAsk, patch: Partial<StatsAnswer> = {}): StatsAnswer {
  const quietPeriods = DAYS.map((day) => ({ start: day, end: day, totals: totals(), groups: [] }));
  const tableGroups: Record<string, StatsGroupRow[]> = {
    os: [group("linux", "Linux", { made: 4, boxHours: 7, peak: 2, ready: { cold: { count: 2, medianSeconds: 48, p90Seconds: 60 } } }), group("macos", "macOS", { made: 1, boxHours: 0.5, peak: 1 })],
    backend: [group("docker-1", "Docker on build-1", { made: 5, boxHours: 7.5, peak: 3, failed: { acquires: 1, starts: 0, releases: 0 } })],
  };
  return {
    from: DAYS[0]!,
    to: DAYS[2]!,
    by: ask.by as StatsAnswer["by"],
    group: ask.group ?? null,
    timeZone: "UTC",
    filters: {},
    filterLabels: {},
    history: { startsAt: "2026-09-02T08:14:00Z", completeFrom: "2026-11-20T10:00:00Z", livesFrom: "2026-09-02" },
    holders: [
      holder("threads", THREAD_TOTALS, threadPeriods(), tableGroups[ask.group ?? "os"] ?? []),
      holder("machines", MACHINE_TOTALS, quietPeriods, [group(null, "Not known", { made: 1, boxHours: 72 })]),
      holder("spares", totals({ peak: null }), quietPeriods, []),
    ],
    peakAcrossHolders: [],
    notShared: [],
    choices: {
      backends: [
        { id: "docker-1", label: "Docker on build-1" },
        { id: "pve-1", label: "Proxmox on pve1" },
      ],
      systems: [
        { id: "linux", label: "Linux" },
        { id: "macos", label: "macOS" },
      ],
      projects: [{ id: "prj_one", label: "Garden" }],
    },
    ...patch,
  };
}

function page(stats: (ask: StatsAsk) => StatsAnswer | Promise<StatsAnswer>) {
  const asked: StatsAsk[] = [];
  const handlers = {
    allBoxes: () => [],
    "snapshots.tab": () => ({ groups: [], line: { count: 0, undos: 0, byAgents: 0, hosts: [], paid: [], attention: [] }, keepDays: 30, none: [] }),
    stats: (ask: StatsAsk) => {
      asked.push(ask);
      return stats(ask);
    },
  } as unknown as PluginRpcTestHandlers<Contract>;
  const nav = app.navPanels.find((each) => each.id === "boxes")!;
  const slot = renderSlot(nav, { subPath: "stats" }, { rpc: handlers, pluginId: "bb-box" });
  return { slot, asked };
}

function figure(name: string): string {
  return screen.getByRole("region", { name }).textContent ?? "";
}

async function choose(combobox: string, option: string) {
  fireEvent.keyDown(screen.getByRole("combobox", { name: combobox }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: option }));
}

test("the Boxes page opens Stats at its route, with the thread boxes' totals as figures and a line saying where history starts (115)", async () => {
  const { asked } = page((ask) => answer(ask));
  await screen.findByRole("region", { name: "Boxes made" });
  expect(screen.getByRole("tab", { name: "Stats" }).getAttribute("aria-selected")).toBe("true");
  expect(asked[0]).toEqual({ by: "day", group: "os" });
  expect(figure("Boxes made")).toBe("Boxes made53 new, 2 from a spare");
  expect(figure("Box hours")).toBe("Box hours7.5hoursTime boxes ran");
  expect(figure("Most at once")).toBe("Most at once3Running at the same moment");
  expect(figure("Median time to ready")).toBe("Median time to ready48 sNew boxes. 36 ms from a spare");
  expect(figure("Failed")).toBe("Failed11 acquire");
  expect(screen.queryByRole("region", { name: "Estimated cost" })).toBeNull();
  expect(document.querySelector("[data-history-line]")!.textContent).toBe(
    "History starts on 2 September 2026. Counts are complete from 20 November 2026. Boxes released before then are not counted. Acquires refused before a box was made are not counted. Days are in UTC.",
  );
});

test("Day, Month and Year ask for the last 30 days, the last 12 months by the BB machine's date, and every year (115)", async () => {
  const { asked } = page((ask) => answer(ask, { to: "2027-01-05" }));
  await screen.findByRole("region", { name: "Boxes made" });
  fireEvent.click(screen.getByRole("radio", { name: "Month" }));
  await waitFor(() => expect(asked.at(-1)).toEqual({ by: "month", since: "2026-02-01", group: "os" }));
  fireEvent.click(screen.getByRole("radio", { name: "Year" }));
  await waitFor(() => expect(asked.at(-1)).toEqual({ by: "year", since: "all", group: "os" }));
  expect(screen.getByRole("radio", { name: "Year" }).getAttribute("aria-checked")).toBe("true");
});

test("Thread boxes, Your machines and Spares switch the totals without asking again, and a holder with no boxes says so (115)", async () => {
  const { asked } = page((ask) => answer(ask));
  await screen.findByRole("region", { name: "Boxes made" });
  const before = asked.length;
  fireEvent.click(screen.getByRole("radio", { name: "Your machines" }));
  expect(figure("Box hours")).toBe("Box hours72hoursTime boxes ran");
  fireEvent.click(screen.getByRole("radio", { name: "Spares" }));
  expect(screen.getByText("No spare was made or ran in the last 30 days.")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Boxes made" })).toBeNull();
  expect(asked.length).toBe(before);
});

test("the backend, OS and project filters offer the names people see and ask by ID (115)", async () => {
  const { asked } = page((ask) => answer(ask));
  await screen.findByRole("region", { name: "Boxes made" });
  expect(screen.getByRole("combobox", { name: "Backend" }).textContent).toBe("All backends");
  await choose("Backend", "Proxmox on pve1");
  await waitFor(() => expect(asked.at(-1)).toEqual({ by: "day", group: "os", backend: "pve-1" }));
  await choose("Project", "Garden");
  await waitFor(() => expect(asked.at(-1)).toEqual({ by: "day", group: "os", backend: "pve-1", project: "prj_one" }));
  await choose("Backend", "All backends");
  await waitFor(() => expect(asked.at(-1)).toEqual({ by: "day", group: "os", project: "prj_one" }));
});

test("the chart stacks each day by OS in the Activity view's colours, and focusing it reads a bar's numbers, moving with the arrow keys (115)", async () => {
  page((ask) => answer(ask));
  const chart = await screen.findByRole("application", { name: "Boxes made, the last 30 days" });
  const last = document.querySelector('[data-bar="2026-12-10"]')!;
  expect(Array.from(last.querySelectorAll("[data-part]")).map((part) => [part.getAttribute("data-part"), (part as HTMLElement).style.backgroundColor])).toEqual([
    ["linux", "var(--chart-cpu)"],
    ["macos", "var(--chart-up)"],
  ]);
  const readOut = () => chart.querySelector("[data-read-out]")!.textContent;
  fireEvent.focus(chart);
  expect(readOut()).toBe("10 December 2026: Linux 2 boxes, macOS 1 box. 3 boxes in all.");
  fireEvent.keyDown(chart, { key: "ArrowLeft" });
  expect(readOut()).toBe("9 December 2026: none.");
  fireEvent.keyDown(chart, { key: "Home" });
  expect(readOut()).toBe("8 December 2026: Linux 2 boxes.");
  expect(chart.querySelector("[data-chart-tip]")!.textContent).toBe("8 December 2026Linux2 boxes");
  fireEvent.click(screen.getByRole("radio", { name: "Box hours" }));
  const hours = screen.getByRole("application", { name: "Box hours, the last 30 days" });
  fireEvent.keyDown(hours, { key: "End" });
  expect(hours.querySelector("[data-read-out]")!.textContent).toBe("10 December 2026: Linux 4 hours, macOS 0.5 hours. 4.5 hours in all.");
  fireEvent.keyDown(hours, { key: "Escape" });
  expect(hours.querySelector("[data-chart-tip]")).toBeNull();
});

test("the table by group gives the same figures for each group, and Group by asks for another grouping (115)", async () => {
  const { asked } = page((ask) => answer(ask));
  const table = await screen.findByRole("table");
  const rows = () => within(screen.getByRole("table")).getAllByRole("row").map((row) => Array.from(row.querySelectorAll("th, td")).map((cell) => cell.textContent));
  expect(screen.getByRole("heading", { name: "By OS" })).toBeTruthy();
  expect(rows()).toEqual([
    ["OS", "Made", "Box hours", "Most at once", "Median ready", "Failed"],
    ["Linux", "Made 4", "Box hours 7", "Most at once 2", "Median ready 48 s", "Failed 0"],
    ["macOS", "Made 1", "Box hours 0.5", "Most at once 1", "Median ready -", "Failed 0"],
  ]);
  expect(table).toBeTruthy();
  await choose("Group by", "Backend");
  await waitFor(() => expect(asked.at(-1)).toEqual({ by: "day", group: "backend" }));
  await waitFor(() => expect(rows()[1]).toEqual(["Docker on build-1", "Made 5", "Box hours 7.5", "Most at once 3", "Median ready -", "Failed 1"]));
  expect(screen.getByRole("heading", { name: "By backend" })).toBeTruthy();
});

test("estimated cost shows as a figure, a column and a line only when the stats JSON has a cost (115)", async () => {
  page((ask) => {
    const plain = answer(ask);
    const cost = [{ currency: "USD", amount: 1.2, estimated: true }];
    return { ...plain, holders: plain.holders.map((each) => (each.holder === "threads" ? { ...each, totals: { ...each.totals, cost }, groups: each.groups!.map((row) => ({ ...row, totals: { ...row.totals, cost } })) } : each)) };
  });
  expect((await screen.findByRole("region", { name: "Estimated cost" })).textContent).toBe("Estimated costUS$1.20Before VAT");
  expect(within(screen.getByRole("table")).getAllByRole("columnheader").at(-1)!.textContent).toBe("Cost");
  expect(document.querySelector("[data-history-line]")!.textContent).toContain("Cost is an estimate before VAT, in each backend's own currency.");
});

test("Stats says when there is no history yet, says what went wrong when stats do not load, and reads again (115)", async () => {
  let fail = true;
  page((ask) => {
    if (fail) return Promise.reject(new Error("The box log could not be read."));
    return answer(ask, { history: { startsAt: null, completeFrom: null, livesFrom: null } });
  });
  expect((await screen.findByRole("alert")).textContent).toContain("Box stats did not load.The box log could not be read.");
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("No box stats yet")).toBeTruthy();
  expect(screen.getByText("Stats count every box BB Box makes, from the first one on. Make a box and it shows here.")).toBeTruthy();
});
