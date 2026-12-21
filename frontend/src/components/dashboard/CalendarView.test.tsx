import { afterEach, describe, it, expect } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  CalendarView,
  buildCalendarDays,
  buildWeekDays,
  getEventBadgeClass,
  getStreamsForDate,
  type Stream,
} from "./CalendarView";

const USER = "GAV4A377RAEV6YVAWZVHXF4VZD5ZBXGIKEMNHV5YIMV5LIKSNQVYUBR7";

function stream(overrides: Partial<Stream> = {}): Stream {
  return {
    id: "1",
    streamId: 1,
    sender: USER,
    recipient: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    tokenSymbol: "USDC",
    ratePerSecond: 0.001,
    depositedAmount: "1000",
    withdrawnAmount: "0",
    startTime: Date.UTC(2026, 0, 10) / 1000,
    endTime: Date.UTC(2026, 0, 20) / 1000,
    isActive: true,
    status: "active",
    ...overrides,
  };
}

describe("buildCalendarDays", () => {
  it("always renders a 6x7 grid padded with neighbouring months", () => {
    // January 2026 starts on a Thursday, so the grid opens on 28 December 2025.
    const days = buildCalendarDays(new Date(2026, 0, 15), []);

    expect(days).toHaveLength(42);
    expect(days[0]!.date.getFullYear()).toBe(2025);
    expect(days[0]!.date.getMonth()).toBe(11);
    expect(days[0]!.date.getDate()).toBe(28);
    expect(days[0]!.isCurrentMonth).toBe(false);

    expect(days[4]!.date.getMonth()).toBe(0);
    expect(days[4]!.date.getDate()).toBe(1);
    expect(days[4]!.isCurrentMonth).toBe(true);
  });

  it("keeps the grid a fixed size for a short February", () => {
    const days = buildCalendarDays(new Date(2026, 1, 10), []);

    expect(days).toHaveLength(42);
    const currentMonthDays = days.filter((day) => day.isCurrentMonth);
    expect(currentMonthDays).toHaveLength(28);
    expect(currentMonthDays[0]!.date.getDate()).toBe(1);
    expect(currentMonthDays[27]!.date.getDate()).toBe(28);
  });

  it("flags today only once", () => {
    const now = new Date();
    const days = buildCalendarDays(now, []);

    expect(days.filter((day) => day.isToday)).toHaveLength(1);
  });

  it("attaches start and active events to the right days", () => {
    const days = buildCalendarDays(new Date(2026, 0, 15), [stream()]);
    const byDay = (date: number) => days.find((day) => day.isCurrentMonth && day.date.getDate() === date)!;

    expect(byDay(10).streams.some((event) => event.type === "start")).toBe(true);
    expect(byDay(15).streams.some((event) => event.type === "active")).toBe(true);
    expect(byDay(20).streams.some((event) => event.type === "end")).toBe(true);
    expect(byDay(21).streams).toHaveLength(0);
    expect(byDay(9).streams).toHaveLength(0);
  });
});

describe("getStreamsForDate", () => {
  it("reports an open-ended stream as active after its start", () => {
    const day = new Date(2027, 5, 1);
    const events = getStreamsForDate(day, [stream({ endTime: undefined })]);

    expect(events.map((event) => event.type)).toContain("active");
  });

  it("ignores streams that ended before the day begins", () => {
    const day = new Date(2026, 5, 1);
    const events = getStreamsForDate(day, [stream()]);

    expect(events).toHaveLength(0);
  });
});

describe("buildWeekDays / buildCalendarDays week mode (#2116)", () => {
  it("returns the 7 Sunday–Saturday days containing currentDate", () => {
    // 2026-01-01 is a Thursday -> Sunday is 2025-12-28, Saturday is 2026-01-03
    const days = buildCalendarDays(new Date(2026, 0, 1), [], "week");

    expect(days).toHaveLength(7);
    expect(days[0]!.date.getFullYear()).toBe(2025);
    expect(days[0]!.date.getMonth()).toBe(11);
    expect(days[0]!.date.getDate()).toBe(28);
    expect(days[0]!.date.getDay()).toBe(0);
    expect(days[6]!.date.getFullYear()).toBe(2026);
    expect(days[6]!.date.getMonth()).toBe(0);
    expect(days[6]!.date.getDate()).toBe(3);
    expect(days[6]!.date.getDay()).toBe(6);

    expect(buildWeekDays(new Date(2026, 0, 1), [])).toHaveLength(7);
  });
});

describe("getEventBadgeClass legend alignment (#2116)", () => {
  const OTHER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

  it("colors start and end events yellow to match the Start/End legend", () => {
    const s = stream();
    expect(getEventBadgeClass({ stream: s, type: "start", date: new Date() }, USER)).toContain(
      "yellow",
    );
    expect(getEventBadgeClass({ stream: s, type: "end", date: new Date() }, USER)).toContain(
      "yellow",
    );
  });

  it("colors outgoing active streams blue and incoming active streams green", () => {
    const outgoing = stream({ sender: USER, recipient: OTHER });
    const incoming = stream({ sender: OTHER, recipient: USER });

    expect(
      getEventBadgeClass({ stream: outgoing, type: "active", date: new Date() }, USER),
    ).toContain("blue");
    expect(
      getEventBadgeClass({ stream: incoming, type: "active", date: new Date() }, USER),
    ).toContain("green");
  });
});

describe("CalendarView component (#2116)", () => {
  const OTHER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

  afterEach(() => {
    cleanup();
  });

  it("switches between 42-day month grid and 7-day week grid and steps by 7 days in week mode", () => {
    const { container } = render(<CalendarView streams={[]} userPublicKey={USER} />);

    expect(container.querySelectorAll("[data-calendar-day]")).toHaveLength(42);
    expect(screen.getByRole("button", { name: "Previous month" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next month" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Week" }));

    const weekCells = container.querySelectorAll("[data-calendar-day]");
    expect(weekCells).toHaveLength(7);
    const firstWeekStart = weekCells[0]!.getAttribute("data-calendar-day");

    const nextWeekBtn = screen.getByRole("button", { name: "Next week" });
    const prevWeekBtn = screen.getByRole("button", { name: "Previous week" });
    expect(nextWeekBtn).toBeInTheDocument();
    expect(prevWeekBtn).toBeInTheDocument();

    fireEvent.click(nextWeekBtn);
    const nextWeekCells = container.querySelectorAll("[data-calendar-day]");
    expect(nextWeekCells).toHaveLength(7);
    const nextWeekStart = nextWeekCells[0]!.getAttribute("data-calendar-day");
    expect(nextWeekStart).not.toBe(firstWeekStart);

    // Stepping back returns to the original week
    fireEvent.click(prevWeekBtn);
    expect(
      container.querySelectorAll("[data-calendar-day]")[0]!.getAttribute("data-calendar-day"),
    ).toBe(firstWeekStart);
  });

  it("renders incoming, outgoing, and start/end event badges with colors matching the legend", () => {
    const now = new Date();
    const todayNoonSec = Math.floor(
      new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0).getTime() / 1000,
    );

    const incomingActive = stream({
      id: "in-1",
      streamId: 1,
      sender: OTHER,
      recipient: USER,
      tokenSymbol: "XLM",
      startTime: todayNoonSec - 86400 * 5,
      endTime: todayNoonSec + 86400 * 5,
    });
    const outgoingStartingToday = stream({
      id: "out-1",
      streamId: 2,
      sender: USER,
      recipient: OTHER,
      tokenSymbol: "USDC",
      startTime: todayNoonSec,
      endTime: todayNoonSec + 86400 * 5,
    });

    const { container } = render(
      <CalendarView
        streams={[incomingActive, outgoingStartingToday]}
        userPublicKey={USER}
      />,
    );

    // Switch to week view so today's cell is easy to inspect
    fireEvent.click(screen.getByRole("button", { name: "Week" }));

    const todayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
    const todayCell = container.querySelector(`[data-calendar-day="${todayKey}"]`)!;
    expect(todayCell).not.toBeNull();

    const incomingBadge = todayCell.querySelector('[title="XLM stream (incoming)"]');
    const outgoingBadge = todayCell.querySelector('[title="USDC stream (outgoing)"]');
    const startBadge = todayCell.querySelector('[title="USDC stream (start)"]');

    expect(incomingBadge?.className).toContain("bg-green-500/20");
    expect(outgoingBadge?.className).toContain("bg-blue-500/20");
    expect(startBadge?.className).toContain("bg-yellow-500/20");
  });
});
