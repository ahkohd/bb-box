import "./check-test-machine.mjs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Notices } from "../src/app/box-page.tsx";
import { joinAdvice, joinWords } from "../src/app/first-run.tsx";
import { rowLine, rowReasons, rowWords } from "../src/app/row-line.ts";
import { gaveUpWords, serverRequestSentence } from "../src/core/join-tries.ts";
import type { BoxView } from "../src/plugin/views.ts";

function makeServerFailedView(error: string, joinTries: BoxView["joinTries"] = null): BoxView {
  return {
    id: "bx_server_ui",
    name: "calm-oak",
    kind: "linux",
    kindLabel: "Linux",
    backend: "docker",
    backendLabel: "Docker on build-1",
    nature: "virtual",
    form: "Docker",
    role: "box",
    state: "ready",
    os: "linux",
    arch: "x86_64",
    admin: true,
    docker: true,
    displays: [],
    computerUse: false,
    device: null,
    enrols: true,
    enrol: { state: "failed", hostId: null, error },
    joinTries,
    canStopStart: true,
    control: { owner: "agent", holder: null },
    resizing: null,
    size: "2 cores, 4 GiB",
    sizeNow: null,
    address: null,
    error: null,
    createdAt: 1_000,
    readyAt: 2_000,
    stopped: null,
    waitingOn: null,
    timings: {},
    facts: [],
    image: null,
    resize: null,
    restoring: null,
    fork: null,
    home: { is: "none" },
    log: null,
    reach: null,
    shared: false,
    slotHost: null,
    usersMachine: false,
    endsAt: null,
    endsWhy: null,
  } as unknown as BoxView;
}

describe("server join failures in row and box page copy", () => {
  it("never blames the box, DNS, tailnet or backend for a server request failure or legacy fetch failed record", () => {
    const refused = new Error("Cannot connect to BB server.", {
      cause: new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:39200"), { code: "ECONNREFUSED" }) }),
    });
    const sentence = serverRequestSentence(refused)!;
    const error = gaveUpWords({ sentence, failed: 5, verdict: "others joined", backendLabel: "Docker on build-1", setup: false, stopped: false, problem: "server" });
    const view = makeServerFailedView(error, { failed: 5, of: 5, next: 20_000, words: sentence, setup: false });

    expect(joinAdvice(view)).toBe(false);
    const words = joinWords(view.enrol.error, joinAdvice(view));
    expect(words).toContain("BB Box's own request to BB's server failed");
    expect(words).not.toMatch(/Machine access|box's network|DNS|tailnet|backend/i);

    const reasons = rowReasons(rowLine(view, { now: 5_000 }));
    expect(reasons.join(" ")).toContain("BB Box's own request to BB's server failed");
    expect(reasons.join(" ")).not.toMatch(/Machine access|box's network|DNS|tailnet|backend/i);

    const legacy = makeServerFailedView("Enrolling box calm-oak failed: fetch failed", null);
    expect(joinAdvice(legacy)).toBe(false);
    expect(joinWords(legacy.enrol.error, joinAdvice(legacy))).not.toMatch(/Machine access|box's network|DNS|tailnet/i);
  });

  it("shows long BB silence in the row and box page", () => {
    const since = Date.UTC(2026, 11, 26, 12, 0, 0);
    const silentView: BoxView = {
      ...makeServerFailedView("", null),
      enrol: { state: "enrolling", hostId: "host-1", error: null, bbSilentSince: since },
      joinTries: null,
    };
    const line = rowLine(silentView, { now: since + 7 * 60_000 });
    expect(rowWords(line)).toContain("Waiting on BB");
    expect(rowReasons(line).join(" ")).toContain("BB Box has had no answer from BB since 2026-12-26 12:00 UTC and asks on.");

    const html = renderToStaticMarkup(
      <Notices
        page={{ owner: "thread", box: silentView, threadId: "thr_1", events: [], snapshots: [], busy: null } as never}
        box={silentView}
        now={since + 7 * 60_000}
        actions={{ busy: null, ask: () => {}, act: () => {}, remove: () => {} } as never}
        announce={() => {}}
      />,
    );
    expect(html).toContain("BB has not answered");
    expect(html).toContain("BB Box has had no answer from BB since 2026-12-26 12:00 UTC and asks on.");
  });
});
