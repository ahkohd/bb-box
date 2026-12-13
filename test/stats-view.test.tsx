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
import { chartAxis, emptyWords, type StatsAsk } from "../src/app/stats-words.ts";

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
    transfers: { threadToThread: 0, threadToMachines: 0, machinesToThread: 0 },
    boxHours: 0,
    backfilledHours: 0,
    peak: 0,
    ready: {},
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
  transfers: { threadToThread: 2, threadToMachines: 1, machinesToThread: 0 },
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
    os: [group("linux", "Linux", { made: 4, boxHours: 7, peak: 2, ready: { cold: { count: 2, medianSeconds: 48, p90Seconds: 60 } }, transfers: { threadToThread: 2, threadToMachines: 0, machinesToThread: 0 } }), group("macos", "macOS", { made: 1, boxHours: 0.5, peak: 1 })],
    backend: [group("docker-1", "Docker on build-1", { made: 5, boxHours: 7.5, peak: 3, failed: { acquires: 1, starts: 0, releases: 0 } })],
  };
  return {
    from: DAYS[0]!,
    askedFrom: DAYS[0]!,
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

test("the Boxes page opens Stats at its route, with the thread boxes' totals as figures and no cost (115, 129)", async () => {
  const { asked } = page((ask) => answer(ask));
  await screen.findByRole("region", { name: "Boxes made" });
  expect(screen.getByRole("tab", { name: "Stats" }).getAttribute("aria-selected")).toBe("true");
  expect(asked[0]).toEqual({ by: "day", group: "os" });
  expect(figure("Boxes made")).toBe("Boxes made53 new, 2 from a spare");
  expect(figure("Box hours")).toBe("Box hours7.5hoursTime boxes ran");
  expect(figure("Most at once")).toBe("Most at once3Running at the same moment");
  expect(figure("Median time to ready")).toBe("Median time to ready48 sNew boxes. 36 ms from a spare");
  expect(figure("Failed")).toBe("Failed11 acquire");
  expect(figure("Transferred")).toBe("Transferred32 to another thread, 1 to your machines");
  expect(screen.queryByRole("region", { name: "Estimated cost" })).toBeNull();
  await waitFor(() => expect(within(screen.getByRole("table")).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["OS", "Made", "Box hours", "Most at once", "Median ready", "Failed", "Transferred"]));
  expect(document.querySelector("[data-stats]")!.textContent).not.toMatch(/cost|VAT|price|charges/i);
});

async function footerFor(from: string, by: StatsAnswer["by"] = "month", askedFrom = from): Promise<string | null> {
  cleanup();
  page((ask) => answer(ask, { from, askedFrom, by, history: { startsAt: "2026-06-01T08:14:00Z", completeFrom: "2026-11-20T10:00:00Z", livesFrom: "2026-09-01" } }));
  await screen.findByRole("region", { name: "Boxes made" });
  return document.querySelector("[data-history-line]")?.textContent ?? null;
}

test("the line under the chart says counts are complete from a date when the dates shown start on or before that day, and stats before a date are kept by month only when the dates asked for start before that date, and is not shown otherwise (129)", async () => {
  expect(await footerFor("2026-12-08")).toBeNull();
  expect(await footerFor("2026-11-21")).toBeNull();
  expect(await footerFor("2026-11-20")).toBe("Counts are complete from 20 November 2026. Before then, they count only the boxes the box log still held.");
  expect(await footerFor("2026-09-02")).toBe("Counts are complete from 20 November 2026. Before then, they count only the boxes the box log still held.");
  expect(await footerFor("2026-09-01")).toBe("Counts are complete from 20 November 2026. Before then, they count only the boxes the box log still held.");
  expect(await footerFor("2026-08-31")).toBe("Counts are complete from 20 November 2026. Before then, they count only the boxes the box log still held. Before 1 September 2026, stats are kept by month only.");
  expect(await footerFor("2026-09-01", "day"), "days asked for from the date were not cut").toBe("Counts are complete from 20 November 2026. Before then, they count only the boxes the box log still held.");
  expect(await footerFor("2026-09-01", "day", "2026-08-20"), "days asked for before the date were cut to it").toBe("Counts are complete from 20 November 2026. Before then, they count only the boxes the box log still held. Before 1 September 2026, stats are kept by month only.");
  expect(await footerFor("2026-09-01", "week", "2026-08-20"), "weeks asked for before the date were cut to it").toBe("Counts are complete from 20 November 2026. Before then, they count only the boxes the box log still held. Before 1 September 2026, stats are kept by month only.");
  expect(await footerFor("2026-06-01")).not.toMatch(/History starts|refused|Days are in/);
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
  expect(figure("Transferred")).toBe("Transferred0None handed on");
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
    ["OS", "Made", "Box hours", "Most at once", "Median ready", "Failed", "Transferred"],
    ["Linux", "Made 4", "Box hours 7", "Most at once 2", "Median ready 48 s", "Failed 0", "Transferred 2"],
    ["macOS", "Made 1", "Box hours 0.5", "Most at once 1", "Median ready -", "Failed 0", "Transferred 0"],
  ]);
  expect(table).toBeTruthy();
  await choose("Group by", "Backend");
  await waitFor(() => expect(asked.at(-1)).toEqual({ by: "day", group: "backend" }));
  await waitFor(() => expect(rows()[1]).toEqual(["Docker on build-1", "Made 5", "Box hours 7.5", "Most at once 3", "Median ready -", "Failed 1", "Transferred 0"]));
  expect(screen.getByRole("heading", { name: "By backend" })).toBeTruthy();
});

test("the Stats view shows iOS and Android in their own chart colours, legend, table and OS filter", async () => {
  const { asked } = page((ask) =>
    answer(ask, {
      choices: {
        backends: [{ id: "tart-1", label: "Tart on mac1" }],
        systems: [
          { id: "android", label: "Android" },
          { id: "ios", label: "iOS" },
          { id: "linux", label: "Linux" },
        ],
        projects: [],
      },
      holders: [
        holder(
          "threads",
          THREAD_TOTALS,
          [
            { start: DAYS[0]!, end: DAYS[0]!, totals: totals(), groups: [] },
            { start: DAYS[1]!, end: DAYS[1]!, totals: totals(), groups: [] },
            {
              start: DAYS[2]!,
              end: DAYS[2]!,
              totals: totals({ made: 3, boxHours: 4.5 }),
              groups: [group("linux", "Linux", { made: 1, boxHours: 1.5 }), group("ios", "iOS", { made: 1, boxHours: 2 }), group("android", "Android", { made: 1, boxHours: 1 })],
            },
          ],
          [
            group("ios", "iOS", { made: 1, boxHours: 2, peak: 1 }),
            group("linux", "Linux", { made: 1, boxHours: 1.5, peak: 1 }),
            group("android", "Android", { made: 1, boxHours: 1, peak: 1 }),
          ],
        ),
        holder("machines", totals(), [], []),
        holder("spares", totals({ peak: null }), [], []),
      ],
    }),
  );
  const chart = await screen.findByRole("application", { name: "Boxes made, the last 30 days" });
  const last = document.querySelector('[data-bar="2026-12-10"]')!;
  expect(Array.from(last.querySelectorAll("[data-part]")).map((part) => [part.getAttribute("data-part"), (part as HTMLElement).style.backgroundColor])).toEqual([
    ["linux", "var(--chart-cpu)"],
    ["ios", "var(--chart-memory)"],
    ["android", "var(--chart-gpu-2)"],
  ]);
  const legend = screen.getByRole("list", { name: "OS" });
  expect(Array.from(legend.querySelectorAll("li")).map((item) => item.textContent)).toEqual(["Linux", "iOS", "Android"]);
  fireEvent.focus(chart);
  expect(chart.querySelector("[data-read-out]")!.textContent).toBe("10 December 2026: Linux 1 box, iOS 1 box, Android 1 box. 3 boxes in all.");
  expect(within(screen.getByRole("table")).getAllByRole("rowheader").map((cell) => cell.textContent)).toEqual(["iOS", "Linux", "Android"]);
  await choose("OS", "iOS");
  await waitFor(() => expect(asked.at(-1)).toEqual({ by: "day", group: "os", os: "ios" }));
  await choose("OS", "Android");
  await waitFor(() => expect(asked.at(-1)).toEqual({ by: "day", group: "os", os: "android" }));
});

test("under a table with a Not known row by OS, kind, backend or size, a line says what Not known means, from when counts became complete (#1604)", async () => {
  page((ask) => answer(ask));
  await screen.findByRole("table");
  expect(document.querySelector("[data-not-known]")).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "Your machines" }));
  await waitFor(() => expect(document.querySelector("[data-not-known]")?.textContent).toBe('"Not known" counts boxes from before 20 November 2026 whose OS was not recorded.'));
  await choose("Group by", "Size");
  await waitFor(() => expect(document.querySelector("[data-not-known]")?.textContent).toBe('"Not known" counts boxes whose size was not recorded: boxes from before 20 November 2026, and boxes whose record was rebuilt after it was lost.'));
  await choose("Group by", "Project");
  await waitFor(() => expect(screen.getByRole("heading", { name: "By project" })).toBeTruthy());
  expect(document.querySelector("[data-not-known]")).toBeNull();
});

test("a holder whose only figure is a transfer shows its figures, not the empty line (#1604)", async () => {
  page((ask) => {
    const plain = answer(ask);
    const handedOn = totals({ peak: null, transfers: { threadToThread: 0, threadToMachines: 0, machinesToThread: 1 } });
    return { ...plain, holders: plain.holders.map((each) => (each.holder === "machines" ? { ...each, totals: handedOn } : each)) };
  });
  await screen.findByRole("region", { name: "Boxes made" });
  fireEvent.click(screen.getByRole("radio", { name: "Your machines" }));
  expect(figure("Transferred")).toBe("Transferred11 to a thread");
});

test("Spares show no Transferred figure or column, as a spare is never handed on (#1604)", async () => {
  page((ask) => {
    const plain = answer(ask);
    const made = totals({ made: 2, from: { cold: 2, spare: 0, warm: 0, fork: 0 }, boxHours: 3, peak: 2 });
    return { ...plain, holders: plain.holders.map((each) => (each.holder === "spares" ? { ...each, totals: made, groups: [group("linux", "Linux", { made: 2, boxHours: 3, peak: 2 })] } : each)) };
  });
  await screen.findByRole("region", { name: "Boxes made" });
  fireEvent.click(screen.getByRole("radio", { name: "Spares" }));
  expect(figure("Boxes made")).toBe("Boxes made22 new");
  expect(screen.queryByRole("region", { name: "Transferred" })).toBeNull();
  await waitFor(() => expect(within(screen.getByRole("table")).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["OS", "Made", "Box hours", "Most at once", "Median ready", "Failed"]));
});

const WINDOW_WIDTH_VARIANT = /^(?:max-)?(?:sm|md|lg|xl|2xl):/;

function classesIn(root: Element): string[] {
  return [root, ...Array.from(root.querySelectorAll("*"))].flatMap((each) => (each.getAttribute("class") ?? "").split(/\s+/).filter(Boolean));
}

test("the Stats view lays out by its own width, not the window's, so a narrow panel in a wide window wraps its table rows (#1571)", async () => {
  page((ask) => answer(ask));
  await screen.findByRole("table");
  await choose("Group by", "Backend");
  await waitFor(() => expect(within(screen.getByRole("table")).getAllByRole("rowheader").map((cell) => cell.textContent)).toEqual(["Docker on build-1"]));
  const view = document.querySelector("[data-stats]")!;
  expect(view.classList.contains("@container")).toBe(true);
  expect(classesIn(view).filter((each) => WINDOW_WIDTH_VARIANT.test(each))).toEqual([]);
  const row = within(screen.getByRole("table")).getAllByRole("row")[1]!;
  expect(row.closest("[class~='@container']")).toBe(view);
  expect(row.className.split(" ")).toEqual(expect.arrayContaining(["@max-2xl:flex", "@max-2xl:flex-wrap"]));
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

const NARROW_SURFACE_PX = 209;
const TIP_PX = 144;

function sizedLike(widths: { surface: number; tip: number }) {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const width = this.hasAttribute("data-stats-chart") ? widths.surface : this.hasAttribute("data-chart-tip") ? widths.tip : 0;
    return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 0, width, height: 0, toJSON: () => ({}) } as DOMRect;
  });
}

function tipSpan(chart: HTMLElement): { left: number; right: number } {
  const placed = (chart.querySelector("[data-chart-tip]") as HTMLElement).style.left;
  const left = placed.endsWith("%") ? (Number.parseFloat(placed) / 100) * NARROW_SURFACE_PX : Number.parseFloat(placed);
  return { left, right: left + TIP_PX };
}

test("the chart's tip stays inside a narrow chart for a bar near the middle, and sits beside the bar where it fits (115)", async () => {
  const sizes = sizedLike({ surface: NARROW_SURFACE_PX, tip: TIP_PX });
  try {
    page((ask) => answer(ask));
    const chart = await screen.findByRole("application", { name: "Boxes made, the last 30 days" });
    fireEvent.focus(chart);
    fireEvent.keyDown(chart, { key: "ArrowLeft" });
    expect(chart.querySelector("[data-read-out]")!.textContent).toBe("9 December 2026: none.");
    const middle = tipSpan(chart);
    expect(middle.left).toBeGreaterThanOrEqual(0);
    expect(middle.right).toBeLessThanOrEqual(NARROW_SURFACE_PX);
    fireEvent.keyDown(chart, { key: "End" });
    const last = tipSpan(chart);
    const lastBarCentre = (2.5 / 3) * NARROW_SURFACE_PX;
    expect(last.left).toBeGreaterThanOrEqual(0);
    expect(last.right).toBeLessThan(lastBarCentre);
    fireEvent.keyDown(chart, { key: "Home" });
    const first = tipSpan(chart);
    expect(first.left).toBeGreaterThan((0.5 / 3) * NARROW_SURFACE_PX);
    expect(first.right).toBeLessThanOrEqual(NARROW_SURFACE_PX);
  } finally {
    sizes.mockRestore();
  }
});

function axisTicks(chart: HTMLElement): string[] {
  const axis = chart.parentElement!.parentElement!.querySelector("[data-axis]")!;
  return Array.from(axis.children).map((tick) => tick.textContent ?? "");
}

test("the chart's axis reads whole boxes and small hours in minutes, with no two ticks the same (115)", async () => {
  const small = (ask: StatsAsk) => {
    const base = answer(ask);
    const periods = DAYS.map((day, index) => ({ start: day, end: day, totals: totals({ made: index === 2 ? 1 : 0, boxHours: index === 2 ? 0.05 : 0 }), groups: index === 2 ? [group("linux", "Linux", { made: 1, boxHours: 0.05 })] : [] }));
    return { ...base, holders: base.holders.map((each) => (each.holder === "threads" ? { ...each, periods } : each)) };
  };
  page(small);
  const made = await screen.findByRole("application", { name: "Boxes made, the last 30 days" });
  expect(axisTicks(made)).toEqual(["2", "1", "0"]);
  fireEvent.click(screen.getByRole("radio", { name: "Box hours" }));
  expect(axisTicks(screen.getByRole("application", { name: "Box hours, the last 30 days" }))).toEqual(["4 min", "2 min", "0 min"]);
});

test("every axis reads true: ticks are distinct, the top is at least the tallest bar, and boxes are whole (115)", () => {
  const mosts = [0, 0.001, 0.01, 0.03, 0.05, 0.1, 0.2, 0.25, 0.3, 0.5, 0.9, 1, 1.2, 2, 3, 4.5, 5, 7, 9.99, 12, 26, 99, 101, 2500];
  for (const most of mosts) {
    for (const measure of ["made", "hours"] as const) {
      const axis = chartAxis(measure === "made" ? Math.ceil(most) : most, measure);
      expect(new Set(axis.ticks).size, `${measure} ${most}: ${axis.ticks.join(", ")}`).toBe(3);
      expect(axis.ceiling).toBeGreaterThanOrEqual(measure === "made" ? Math.ceil(most) : most);
      if (measure === "made") for (const tick of axis.ticks) expect(tick, `${most}: ${tick}`).toMatch(/^[\d,]+$/);
    }
  }
  expect(chartAxis(1.2, "hours").ticks).toEqual(["2 h", "1 h", "0 h"]);
  expect(chartAxis(0.3, "hours").ticks).toEqual(["20 min", "10 min", "0 min"]);
});

test("a holder with nothing says so for Day, Month and Year, with and without filters (115)", async () => {
  page((ask) => answer(ask));
  await screen.findByRole("region", { name: "Boxes made" });
  fireEvent.click(screen.getByRole("radio", { name: "Spares" }));
  expect(await screen.findByText("No spare was made or ran in the last 30 days.")).toBeTruthy();
  fireEvent.click(screen.getByRole("radio", { name: "Month" }));
  expect(await screen.findByText("No spare was made or ran in the last 12 months.")).toBeTruthy();
  fireEvent.click(screen.getByRole("radio", { name: "Year" }));
  expect(await screen.findByText("No spare has been made or run since history began.")).toBeTruthy();
  await choose("Backend", "Proxmox on pve1");
  expect(await screen.findByText("With these filters, no spare has been made or run since history began.")).toBeTruthy();
});

test("the empty line reads right for each holder and date range (115)", () => {
  const lines = (["threads", "machines", "spares"] as const).flatMap((holder) => (["day", "month", "year"] as const).flatMap((span) => [emptyWords(holder, span, false), emptyWords(holder, span, true)]));
  expect(lines).toEqual([
    "No thread had a box in the last 30 days.",
    "With these filters, no thread had a box in the last 30 days.",
    "No thread had a box in the last 12 months.",
    "With these filters, no thread had a box in the last 12 months.",
    "No thread has had a box since history began.",
    "With these filters, no thread has had a box since history began.",
    "None of your machines ran in the last 30 days.",
    "With these filters, none of your machines ran in the last 30 days.",
    "None of your machines ran in the last 12 months.",
    "With these filters, none of your machines ran in the last 12 months.",
    "None of your machines has run since history began.",
    "With these filters, none of your machines has run since history began.",
    "No spare was made or ran in the last 30 days.",
    "With these filters, no spare was made or ran in the last 30 days.",
    "No spare was made or ran in the last 12 months.",
    "With these filters, no spare was made or ran in the last 12 months.",
    "No spare has been made or run since history began.",
    "With these filters, no spare has been made or run since history began.",
  ]);
});
